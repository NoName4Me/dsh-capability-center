#!/usr/bin/env python3
"""Offline local document inventory, SQLite FTS5 full-text search, and EML archive unpacker."""

from __future__ import annotations

import argparse
import csv
import datetime
import email
import email.header
import email.policy
import hashlib
import html
import json
import os
import posixpath
import re
import sqlite3
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, Callable, Iterable


class DocSearchError(RuntimeError):
    """A user-facing document search or inventory error."""


SUPPORTED_EXTENSIONS = {
    ".docx",
    ".xlsx",
    ".pptx",
    ".pdf",
    ".ofd",
    ".eml",
    ".txt",
    ".md",
    ".csv",
    ".json",
}
IGNORED_DIR_NAMES = {".git", "__pycache__", "node_modules", ".venv", ".dsh"}
MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024
MAX_ATTACH_BYTES = 64 * 1024 * 1024

CJK_RUN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+")
WORD_RUN_RE = re.compile(r"[A-Za-z0-9_]+")
HTML_TAG_RE = re.compile(r"<[^>]+>")


def require_dir(path: str | Path, label: str) -> Path:
    value = Path(path).expanduser().resolve()
    if not value.is_dir():
        raise DocSearchError(f"{label} does not exist or is not a directory: {value}")
    return value


def require_file(path: str | Path, label: str) -> Path:
    value = Path(path).expanduser().resolve()
    if not value.is_file():
        raise DocSearchError(f"{label} does not exist or is not a file: {value}")
    return value


def require_output(output: str | Path, inputs: Iterable[str | Path]) -> Path:
    target = Path(output).expanduser().resolve()
    for source in inputs:
        if target == Path(source).expanduser().resolve():
            raise DocSearchError(f"output must differ from every input: {target}")
    if os.path.lexists(target):
        raise DocSearchError(f"refusing to overwrite existing output: {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


def atomic_target(target: Path, writer: Callable[[Path], None], suffix: str = "") -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(target):
        raise DocSearchError(f"refusing to overwrite existing output: {target}")
    descriptor, temporary_name = tempfile.mkstemp(
        dir=target.parent,
        prefix=f".{target.name}.",
        suffix=suffix,
    )
    os.close(descriptor)
    temporary = Path(temporary_name)
    try:
        writer(temporary)
        try:
            os.link(temporary, target)
        except FileExistsError as error:
            raise DocSearchError(f"refusing to overwrite existing output: {target}") from error
        except OSError:
            try:
                destination = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
            except FileExistsError as error:
                raise DocSearchError(f"refusing to overwrite existing output: {target}") from error
            try:
                with os.fdopen(destination, "wb") as output, temporary.open("rb") as source:
                    while chunk := source.read(1024 * 1024):
                        output.write(chunk)
                    output.flush()
                    os.fsync(output.fileno())
            except Exception:
                target.unlink(missing_ok=True)
                raise
        finally:
            temporary.unlink(missing_ok=True)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise


def fts_tokenize(text: str, *, unigrams: bool = False) -> str:
    """Convert mixed Chinese/English text into FTS5-friendly tokens.

    ASCII words are kept whole. CJK runs become overlapping bigrams by default
    (good phrase precision), or single characters when ``unigrams`` is set, so
    that one-character queries such as "股" can still match.
    """
    tokens: list[str] = []
    pos = 0
    length = len(text)
    while pos < length:
        m_cjk = CJK_RUN_RE.match(text, pos)
        if m_cjk:
            run = m_cjk.group(0)
            if unigrams or len(run) == 1:
                tokens.extend(run)
            else:
                tokens.extend(run[i : i + 2] for i in range(len(run) - 1))
            pos = m_cjk.end()
            continue
        m_word = WORD_RUN_RE.match(text, pos)
        if m_word:
            tokens.append(m_word.group(0).lower())
            pos = m_word.end()
            continue
        pos += 1
    return " ".join(tokens)


def build_fts_query(raw_query: str) -> str:
    """Build a safe FTS5 MATCH expression: whitespace-separated terms are ANDed.

    A term that is a single CJK character is matched against the unigram column;
    every other term is matched as a phrase against the bigram column.
    """
    terms = [part.strip() for part in re.split(r"\s+", raw_query.strip()) if part.strip()]
    if not terms:
        raise DocSearchError("search query cannot be empty")
    clauses: list[str] = []
    for term in terms:
        single_cjk = len(term) == 1 and CJK_RUN_RE.fullmatch(term) is not None
        tokenized = fts_tokenize(term, unigrams=single_cjk).replace('"', "")
        if not tokenized:
            continue
        column = "unigrams" if single_cjk else "bigrams"
        clauses.append(f'{column} : "{tokenized}"')
    if not clauses:
        raise DocSearchError("search query contains no indexable characters")
    return " AND ".join(clauses)


def _walk_files(root: Path, *, exclude: set[Path] | None = None) -> list[Path]:
    excluded = exclude or set()
    files: list[Path] = []
    for current, dirs, filenames in os.walk(root):
        dirs[:] = sorted(
            d for d in dirs if not d.startswith(".") and d not in IGNORED_DIR_NAMES
        )
        for name in sorted(filenames):
            if name.startswith(".") or name.startswith("~$"):
                continue
            path = (Path(current) / name).resolve()
            if path in excluded or path.is_symlink():
                continue
            files.append(path)
    return files


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _decode_header(value: str | None) -> str:
    if not value:
        return ""
    try:
        return str(email.header.make_header(email.header.decode_header(value))).strip()
    except Exception:
        return str(value).strip()


def _extract_eml_parts(path: Path) -> tuple[dict[str, Any], str, list[tuple[str, bytes]]]:
    raw = path.read_bytes()
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    meta = {
        "subject": _decode_header(msg.get("Subject")),
        "from": _decode_header(msg.get("From")),
        "to": _decode_header(msg.get("To")),
        "cc": _decode_header(msg.get("Cc")),
        "date": _decode_header(msg.get("Date")),
    }
    body_parts: list[str] = []
    attachments: list[tuple[str, bytes]] = []

    if msg.is_multipart():
        for part in msg.walk():
            if part.is_multipart():
                continue
            disposition = str(part.get_content_disposition() or "").lower()
            filename = part.get_filename()
            content_type = part.get_content_type()
            payload = part.get_payload(decode=True) or b""
            if filename or disposition == "attachment":
                clean_name = _decode_header(filename) if filename else "attachment.bin"
                attachments.append((clean_name, payload))
            elif content_type == "text/plain":
                charset = part.get_content_charset() or "utf-8"
                body_parts.append(payload.decode(charset, errors="replace"))
            elif content_type == "text/html" and not body_parts:
                charset = part.get_content_charset() or "utf-8"
                text = HTML_TAG_RE.sub(" ", payload.decode(charset, errors="replace"))
                body_parts.append(html.unescape(text))
    else:
        payload = msg.get_payload(decode=True) or b""
        charset = msg.get_content_charset() or "utf-8"
        text = payload.decode(charset, errors="replace")
        if msg.get_content_type() == "text/html":
            text = html.unescape(HTML_TAG_RE.sub(" ", text))
        body_parts.append(text)

    body = "\n".join(part.strip() for part in body_parts if part.strip())
    return meta, body, attachments


def _extract_ofd_chunks(path: Path) -> tuple[list[tuple[str, str]], bool, int]:
    """Return (page chunks, scanned-likely, total page count) for an OFD file."""
    chunks: list[tuple[str, str]] = []
    if not zipfile.is_zipfile(path):
        return chunks, False, 0
    local = lambda elem: elem.tag.split("}")[-1]  # noqa: E731

    def resolve(base_dir: str, loc: str) -> str:
        # OFD (GB/T 33190): a leading "/" is container-absolute, otherwise relative to the referring file.
        loc = loc.strip().replace("\\", "/")
        joined = loc.lstrip("/") if loc.startswith("/") else posixpath.join(base_dir, loc)
        return posixpath.normpath(joined)

    def text_of(xml: ET.Element) -> list[str]:
        return [
            el.text.strip()
            for el in xml.iter()
            if local(el) == "TextCode" and el.text and el.text.strip()
        ]

    with zipfile.ZipFile(path, "r") as zf:
        names = set(zf.namelist())
        if "OFD.xml" not in names:
            return chunks, False, 0
        ofd_xml = ET.fromstring(zf.read("OFD.xml"))
        doc_root = next(
            (resolve("", el.text) for el in ofd_xml.iter() if local(el) == "DocRoot" and el.text),
            None,
        )
        if not doc_root or doc_root not in names:
            return chunks, False, 0
        doc_dir = posixpath.dirname(doc_root)
        doc_xml = ET.fromstring(zf.read(doc_root))
        # Template pages hold shared static text (e.g. invoice field labels).
        templates: dict[str, list[str]] = {}
        for el in doc_xml.iter():
            if local(el) == "TemplatePage" and el.attrib.get("BaseLoc"):
                tpl_path = resolve(doc_dir, el.attrib["BaseLoc"])
                if tpl_path in names:
                    templates[el.attrib.get("ID", "")] = text_of(ET.fromstring(zf.read(tpl_path)))
        page_count = 0
        non_empty_pages = 0
        for elem in doc_xml.iter():
            if local(elem) != "Page" or not elem.attrib.get("BaseLoc"):
                continue
            page_count += 1
            page_path = resolve(doc_dir, elem.attrib["BaseLoc"])
            if page_path not in names:
                continue
            p_xml = ET.fromstring(zf.read(page_path))
            page_texts = text_of(p_xml)
            tpl_texts = [
                text
                for tpl in p_xml.iter()
                if local(tpl) == "Template"
                for text in templates.get(tpl.attrib.get("TemplateID", ""), [])
            ]
            if page_texts:
                non_empty_pages += 1
            joined = " ".join(tpl_texts + page_texts)
            if joined:
                chunks.append((f"Page {page_count}", joined))
    return chunks, page_count > 0 and non_empty_pages == 0, page_count


def extract_document_chunks(path: Path) -> tuple[list[tuple[str, str]], dict[str, Any]]:
    """Extract (location, text) chunks and metadata from any supported document."""
    ext = path.suffix.lower()
    chunks: list[tuple[str, str]] = []
    meta: dict[str, Any] = {"unitCount": None, "scannedLikely": False}

    if ext == ".docx":
        from docx import Document

        doc = Document(str(path))
        meta["unitCount"] = len(doc.paragraphs)
        for idx, para in enumerate(doc.paragraphs, 1):
            text = para.text.strip()
            if text:
                chunks.append((f"Paragraph {idx}", text))
        for t_idx, table in enumerate(doc.tables, 1):
            for r_idx, row in enumerate(table.rows, 1):
                cells = [c.text.strip() for c in row.cells if c.text.strip()]
                if cells:
                    chunks.append((f"Table {t_idx} Row {r_idx}", " | ".join(cells)))
    elif ext == ".xlsx":
        from openpyxl import load_workbook

        wb = load_workbook(path, data_only=True, read_only=True)
        try:
            meta["unitCount"] = len(wb.sheetnames)
            for sheet_name in wb.sheetnames:
                ws = wb[sheet_name]
                batch: list[str] = []
                batch_start = 1
                for r_idx, row in enumerate(ws.iter_rows(values_only=True), 1):
                    vals = [str(v).strip() for v in row if v is not None and str(v).strip()]
                    if vals:
                        batch.append(" | ".join(vals))
                    if len(batch) >= 25:
                        chunks.append((f"Sheet:{sheet_name} Rows {batch_start}-{r_idx}", "\n".join(batch)))
                        batch = []
                        batch_start = r_idx + 1
                if batch:
                    chunks.append((f"Sheet:{sheet_name} Rows {batch_start}+", "\n".join(batch)))
        finally:
            wb.close()
    elif ext == ".pptx":
        from pptx import Presentation

        prs = Presentation(str(path))
        meta["unitCount"] = len(prs.slides)
        for s_idx, slide in enumerate(prs.slides, 1):
            parts: list[str] = []
            for shape in slide.shapes:
                if getattr(shape, "has_text_frame", False) and shape.text.strip():
                    parts.append(shape.text.strip())
                if getattr(shape, "has_table", False):
                    for row in shape.table.rows:
                        cells = [c.text.strip() for c in row.cells if c.text.strip()]
                        if cells:
                            parts.append(" | ".join(cells))
            if parts:
                chunks.append((f"Slide {s_idx}", "\n".join(parts)))
    elif ext == ".pdf":
        from pypdf import PdfReader

        reader = PdfReader(str(path))
        if reader.is_encrypted:
            meta["encrypted"] = True
            return [], meta
        page_count = len(reader.pages)
        meta["unitCount"] = page_count
        text_pages = 0
        for p_idx, page in enumerate(reader.pages, 1):
            text = (page.extract_text() or "").strip()
            if len(re.sub(r"\s+", "", text)) >= 6:
                text_pages += 1
                chunks.append((f"Page {p_idx}", text))
        if page_count > 0 and text_pages == 0:
            meta["scannedLikely"] = True
    elif ext == ".ofd":
        ofd_chunks, scanned, page_count = _extract_ofd_chunks(path)
        chunks.extend(ofd_chunks)
        meta["unitCount"] = page_count
        meta["scannedLikely"] = scanned
    elif ext == ".eml":
        eml_meta, body, attachments = _extract_eml_parts(path)
        header_line = (
            f"主题：{eml_meta['subject']} | 发件人：{eml_meta['from']} | "
            f"收件人：{eml_meta['to']} | 日期：{eml_meta['date']}"
        )
        chunks.append(("Email Header", header_line))
        if body:
            chunks.append(("Email Body", body[:100_000]))
        if attachments:
            chunks.append(("Email Attachments", ", ".join(name for name, _ in attachments)))
        meta["unitCount"] = 1
    elif ext in {".txt", ".md", ".csv", ".json"}:
        if path.stat().st_size > MAX_TEXT_FILE_BYTES:
            return [], meta
        raw_text = path.read_text(encoding="utf-8", errors="replace")
        lines = raw_text.splitlines()
        meta["unitCount"] = len(lines)
        step = 60
        for start in range(0, len(lines), step):
            block = "\n".join(lines[start : start + step]).strip()
            if block:
                chunks.append((f"Lines {start + 1}-{min(start + step, len(lines))}", block))
    return chunks, meta


def _init_db(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS files (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rel_path TEXT UNIQUE NOT NULL,
            ext TEXT NOT NULL,
            size INTEGER NOT NULL,
            mtime_ns INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            unit_count INTEGER,
            scanned_likely INTEGER NOT NULL DEFAULT 0,
            indexed_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_id INTEGER NOT NULL,
            location TEXT NOT NULL,
            raw_text TEXT NOT NULL,
            bigrams TEXT,
            unigrams TEXT,
            FOREIGN KEY(file_id) REFERENCES files(id) ON DELETE CASCADE
        )
        """
    )
    # Contentless FTS5: deleting a row requires re-supplying the exact indexed
    # values, which is why chunks keeps the token strings above.
    conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
            bigrams,
            unigrams,
            content='',
            tokenize='unicode61'
        )
        """
    )
    conn.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES ('schema', ?)",
        (INDEX_SCHEMA,),
    )


INDEX_SCHEMA = "dsh-doc-search-index-v1"


def _drop_file(conn: sqlite3.Connection, file_id: int) -> None:
    rows = conn.execute(
        "SELECT id, bigrams, unigrams FROM chunks WHERE file_id = ? AND bigrams IS NOT NULL",
        (file_id,),
    ).fetchall()
    for chunk_id, bigrams, unigrams in rows:
        conn.execute(
            "INSERT INTO chunks_fts(chunks_fts, rowid, bigrams, unigrams) VALUES('delete', ?, ?, ?)",
            (chunk_id, bigrams, unigrams),
        )
    conn.execute("DELETE FROM files WHERE id = ?", (file_id,))


def _open_index_db(db_path: Path, *, create: bool) -> sqlite3.Connection:
    if not create and not db_path.is_file():
        raise DocSearchError(f"index database does not exist: {db_path}")
    if create and db_path.exists():
        # Verify existing file is our search index rather than clobbering an arbitrary user file
        conn = sqlite3.connect(str(db_path))
        try:
            row = conn.execute(
                "SELECT value FROM meta WHERE key = 'schema'"
            ).fetchone()
            if not row or row[0] != INDEX_SCHEMA:
                conn.close()
                raise DocSearchError(
                    f"refusing to modify non-index SQLite file: {db_path}"
                )
        except sqlite3.DatabaseError as error:
            conn.close()
            raise DocSearchError(
                f"refusing to overwrite non-index file: {db_path}"
            ) from error
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA foreign_keys=ON")
    if create:
        _init_db(conn)
    return conn


def doc_index(directory: str, db_path_str: str) -> dict[str, Any]:
    """Build or incrementally update a local SQLite FTS5 index for a project folder."""
    root = require_dir(directory, "document directory")
    db_path = Path(db_path_str).expanduser().resolve()
    conn = _open_index_db(db_path, create=True)

    files_indexed = 0
    files_skipped = 0
    files_removed = 0
    chunks_indexed = 0
    scanned_files: list[str] = []
    errors: list[dict[str, str]] = []
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    try:
        existing = {
            row[0]: (row[1], row[2], row[3])
            for row in conn.execute("SELECT rel_path, id, size, mtime_ns FROM files")
        }
        all_files = _walk_files(root, exclude={db_path})
        supported_files = [f for f in all_files if f.suffix.lower() in SUPPORTED_EXTENSIONS]
        current_rel_paths: set[str] = set()

        for file_path in supported_files:
            rel_path = file_path.relative_to(root).as_posix()
            current_rel_paths.add(rel_path)
            st = file_path.stat()
            prev = existing.get(rel_path)
            if prev is not None and prev[1] == st.st_size and prev[2] == st.st_mtime_ns:
                files_skipped += 1
                continue

            try:
                chunks, meta = extract_document_chunks(file_path)
            except Exception as exc:
                errors.append({"file": rel_path, "error": str(exc)})
                continue

            digest = _file_sha256(file_path)
            with conn:
                if prev is not None:
                    _drop_file(conn, prev[0])

                cur = conn.execute(
                    """
                    INSERT INTO files(rel_path, ext, size, mtime_ns, sha256, unit_count, scanned_likely, indexed_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        rel_path,
                        file_path.suffix.lower(),
                        st.st_size,
                        st.st_mtime_ns,
                        digest,
                        meta.get("unitCount"),
                        1 if meta.get("scannedLikely") else 0,
                        now,
                    ),
                )
                file_id = cur.lastrowid
                for location, raw_text in chunks:
                    bigrams = fts_tokenize(raw_text) or None
                    unigrams = fts_tokenize(raw_text, unigrams=True) or None
                    c_cur = conn.execute(
                        "INSERT INTO chunks(file_id, location, raw_text, bigrams, unigrams) VALUES (?, ?, ?, ?, ?)",
                        (file_id, location, raw_text, bigrams, unigrams),
                    )
                    if bigrams is not None:
                        conn.execute(
                            "INSERT INTO chunks_fts(rowid, bigrams, unigrams) VALUES (?, ?, ?)",
                            (c_cur.lastrowid, bigrams, unigrams),
                        )
                    chunks_indexed += 1
            files_indexed += 1

        # Remove deleted files from index
        stale_paths = set(existing) - current_rel_paths
        if stale_paths:
            with conn:
                for rel_path in sorted(stale_paths):
                    _drop_file(conn, existing[rel_path][0])
                    files_removed += 1

        scanned_files = [
            row[0]
            for row in conn.execute(
                "SELECT rel_path FROM files WHERE scanned_likely = 1 ORDER BY rel_path"
            )
        ]
        total_files = conn.execute("SELECT COUNT(*) FROM files").fetchone()[0]
        total_chunks = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
        with conn:
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('root', ?)",
                (str(root),),
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('updated_at', ?)",
                (now,),
            )
    finally:
        conn.close()

    return {
        "operation": "doc-search-index",
        "directory": str(root),
        "database": str(db_path),
        "filesIndexed": files_indexed,
        "filesSkippedUnchanged": files_skipped,
        "filesRemoved": files_removed,
        "chunksIndexedNow": chunks_indexed,
        "totalFilesInIndex": total_files,
        "totalChunksInIndex": total_chunks,
        "scannedFilesLikely": scanned_files,
        "errors": errors,
    }


def _make_snippet(raw_text: str, query: str, max_len: int = 180) -> str:
    compact = re.sub(r"\s+", " ", raw_text).strip()
    if len(compact) <= max_len:
        return compact
    terms = [t.strip() for t in re.split(r"\s+", query.strip()) if t.strip()]
    pos = -1
    lowered = compact.lower()
    for term in terms:
        idx = lowered.find(term.lower())
        if idx >= 0:
            pos = idx
            break
    if pos < 0:
        return compact[:max_len] + "…"
    start = max(0, pos - 40)
    end = min(len(compact), start + max_len)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(compact) else ""
    return prefix + compact[start:end] + suffix


def doc_query(
    db_path_str: str,
    query: str,
    *,
    limit: int = 20,
    extensions: list[str] | None = None,
    path_contains: str | None = None,
) -> dict[str, Any]:
    """Query the SQLite FTS5 document index and return ranked hits with exact locations."""
    if limit < 1 or limit > 200:
        raise DocSearchError("limit must be between 1 and 200")
    db_path = require_file(db_path_str, "index database")
    fts_expr = build_fts_query(query)
    conn = _open_index_db(db_path, create=False)
    try:
        sql = """
            SELECT f.rel_path, f.ext, c.location, c.raw_text, bm25(chunks_fts) AS rank
            FROM chunks_fts
            JOIN chunks c ON c.id = chunks_fts.rowid
            JOIN files f ON f.id = c.file_id
            WHERE chunks_fts MATCH ?
        """
        params: list[Any] = [fts_expr]
        if extensions:
            norm_exts = [e.lower() if e.startswith(".") else f".{e.lower()}" for e in extensions]
            placeholders = ",".join("?" for _ in norm_exts)
            sql += f" AND f.ext IN ({placeholders})"
            params.extend(norm_exts)
        if path_contains:
            sql += " AND LOWER(f.rel_path) LIKE ?"
            params.append(f"%{path_contains.lower()}%")
        sql += " ORDER BY rank ASC LIMIT ?"
        params.append(limit)

        rows = conn.execute(sql, params).fetchall()
        hits = [
            {
                "file": row[0],
                "ext": row[1],
                "location": row[2],
                "snippet": _make_snippet(row[3], query),
                "score": round(float(row[4]), 4),
            }
            for row in rows
        ]
    finally:
        conn.close()

    return {
        "operation": "doc-search-query",
        "database": str(db_path),
        "query": query,
        "ftsExpression": fts_expr,
        "hitCount": len(hits),
        "hits": hits,
    }


def doc_inventory(directory: str, *, output: str | None = None) -> dict[str, Any]:
    """Inventory all files in a project folder, flagging duplicates and scanned PDFs."""
    root = require_dir(directory, "document directory")
    target = require_output(output, [root]) if output else None

    all_files = _walk_files(root)
    records: list[dict[str, Any]] = []
    by_hash: dict[str, list[str]] = {}
    scanned_files: list[str] = []

    for path in all_files:
        rel = path.relative_to(root).as_posix()
        st = path.stat()
        ext = path.suffix.lower() or "(无扩展名)"
        digest = _file_sha256(path)
        by_hash.setdefault(digest, []).append(rel)

        unit_count: int | None = None
        scanned_likely = False
        note = ""
        if ext in {".pdf", ".docx", ".xlsx", ".pptx", ".ofd"}:
            try:
                _chunks, meta = extract_document_chunks(path)
                unit_count = meta.get("unitCount")
                scanned_likely = bool(meta.get("scannedLikely"))
                if meta.get("encrypted"):
                    note = "加密PDF"
                elif scanned_likely:
                    note = "疑似扫描件（建议走 offline-ocr）"
                    scanned_files.append(rel)
            except Exception as exc:
                note = f"解析异常：{exc}"

        records.append(
            {
                "relPath": rel,
                "name": path.name,
                "ext": ext,
                "bytes": st.st_size,
                "modified": datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M:%S"),
                "unitCount": unit_count,
                "scannedLikely": scanned_likely,
                "sha256": digest,
                "note": note,
            }
        )

    duplicates = {h: paths for h, paths in by_hash.items() if len(paths) > 1}
    if target is not None:
        from openpyxl import Workbook
        from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
        from openpyxl.utils import get_column_letter

        wb = Workbook()
        ws = wb.active
        ws.title = "文件目录清单"
        thin = Side(border_style="thin", color="D0D7DE")
        border = Border(left=thin, right=thin, top=thin, bottom=thin)
        header_fill = PatternFill("solid", fgColor="1F4E78")
        header_font = Font(bold=True, color="FFFFFF")
        warn_fill = PatternFill("solid", fgColor="FEF7E0")

        headers = ["序号", "相对路径", "扩展名", "大小(KB)", "修改时间", "页数/Sheet数", "重复标记", "备注"]
        for c_idx, label in enumerate(headers, 1):
            cell = ws.cell(1, c_idx, label)
            cell.fill = header_fill
            cell.font = header_font
            cell.alignment = Alignment(horizontal="center")
            cell.border = border

        for r_idx, rec in enumerate(records, 2):
            is_dup = rec["sha256"] in duplicates
            row_vals = [
                r_idx - 1,
                rec["relPath"],
                rec["ext"],
                round(rec["bytes"] / 1024.0, 1),
                rec["modified"],
                rec["unitCount"] if rec["unitCount"] is not None else "",
                "内容重复" if is_dup else "",
                rec["note"],
            ]
            for c_idx, val in enumerate(row_vals, 1):
                cell = ws.cell(r_idx, c_idx, val)
                if isinstance(val, str) and val.startswith("="):
                    cell.data_type = "s"
                cell.border = border
                if is_dup or rec["scannedLikely"]:
                    cell.fill = warn_fill
        ws.freeze_panes = "A2"
        for c_idx in range(1, len(headers) + 1):
            letter = get_column_letter(c_idx)
            best = 12
            for r in range(1, min(len(records) + 2, 200)):
                v = ws.cell(r, c_idx).value
                if v is not None:
                    best = max(best, min(sum(2 if ord(ch) > 127 else 1 for ch in str(v)) + 4, 48))
            ws.column_dimensions[letter].width = best

        ws_dup = wb.create_sheet("重复与扫描件提示")
        for c_idx, label in enumerate(["类型", "文件列表", "说明"], 1):
            cell = ws_dup.cell(1, c_idx, label)
            cell.fill = header_fill
            cell.font = header_font
            cell.border = border
        row_cursor = 2
        for h, paths in duplicates.items():
            ws_dup.cell(row_cursor, 1, "内容完全重复").border = border
            ws_dup.cell(row_cursor, 2, " ; ".join(paths)).border = border
            ws_dup.cell(row_cursor, 3, f"SHA-256 前缀：{h[:12]}").border = border
            row_cursor += 1
        for sf in scanned_files:
            ws_dup.cell(row_cursor, 1, "疑似扫描件").border = border
            ws_dup.cell(row_cursor, 2, sf).border = border
            ws_dup.cell(row_cursor, 3, "未检出文字层，建议使用 offline-ocr 识别").border = border
            row_cursor += 1
        if row_cursor == 2:
            ws_dup.cell(2, 1, "正常")
            ws_dup.cell(2, 2, "-")
            ws_dup.cell(2, 3, "未发现重复文件或纯扫描件")

        def write(path: Path) -> None:
            wb.save(str(path))

        try:
            atomic_target(target, write, ".xlsx")
        finally:
            wb.close()

    by_ext: dict[str, int] = {}
    for rec in records:
        by_ext[rec["ext"]] = by_ext.get(rec["ext"], 0) + 1

    result: dict[str, Any] = {
        "operation": "doc-search-inventory",
        "directory": str(root),
        "totalFiles": len(records),
        "totalBytes": sum(rec["bytes"] for rec in records),
        "byExtension": by_ext,
        "duplicateGroups": len(duplicates),
        "scannedFilesLikely": scanned_files,
    }
    if target is not None:
        result["output"] = str(target)
    return result


def _safe_name(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")
    return (cleaned or "item")[:100]


def doc_extract_emails(
    inputs: list[str],
    output_dir: str,
    *,
    excel_output: str | None = None,
) -> dict[str, Any]:
    """Extract .eml messages and attachments into a clean directory and optional Excel summary."""
    eml_files: list[Path] = []
    for raw in inputs:
        p = Path(raw).expanduser().resolve()
        if p.is_dir():
            eml_files.extend(sorted(f for f in p.rglob("*.eml") if f.is_file()))
        elif p.is_file():
            eml_files.append(p)
        else:
            raise DocSearchError(f"email input does not exist: {p}")
    unique_emls = list(dict.fromkeys(eml_files))
    if not unique_emls:
        raise DocSearchError("no .eml files found")

    out_root = Path(output_dir).expanduser().resolve()
    if os.path.lexists(out_root) and any(out_root.iterdir()):
        raise DocSearchError(f"refusing to write into non-empty output-dir: {out_root}")
    excel_target = require_output(excel_output, unique_emls) if excel_output else None

    out_root.mkdir(parents=True, exist_ok=True)
    summary_rows: list[dict[str, Any]] = []
    total_attachments = 0

    for idx, eml_path in enumerate(unique_emls, 1):
        meta, body, attachments = _extract_eml_parts(eml_path)
        item_dir = out_root / f"{idx:03d}_{_safe_name(eml_path.stem)}"
        item_dir.mkdir(parents=True, exist_ok=True)
        body_path = item_dir / "body.txt"
        body_content = (
            f"主题：{meta['subject']}\n"
            f"发件人：{meta['from']}\n"
            f"收件人：{meta['to']}\n"
            f"抄送：{meta['cc']}\n"
            f"日期：{meta['date']}\n"
            f"{'-' * 40}\n"
            f"{body}\n"
        )
        atomic_target(body_path, lambda p, text=body_content: p.write_text(text, encoding="utf-8"), ".txt")

        saved_attachments: list[str] = []
        if attachments:
            att_dir = item_dir / "attachments"
            att_dir.mkdir(parents=True, exist_ok=True)
            seen_att: set[str] = set()
            for a_idx, (raw_name, data) in enumerate(attachments, 1):
                if len(data) > MAX_ATTACH_BYTES:
                    raise DocSearchError(f"email attachment exceeds 64 MiB: {raw_name}")
                safe = _safe_name(raw_name)
                if safe in seen_att:
                    stem, suffix = os.path.splitext(safe)
                    safe = f"{stem}_{a_idx}{suffix}"
                seen_att.add(safe)
                att_path = att_dir / safe
                atomic_target(att_path, lambda p, b=data: p.write_bytes(b))
                saved_attachments.append(safe)
                total_attachments += 1

        summary_rows.append(
            {
                "file": eml_path.name,
                "date": meta["date"],
                "from": meta["from"],
                "to": meta["to"],
                "subject": meta["subject"],
                "attachments": "; ".join(saved_attachments),
                "attachmentCount": len(saved_attachments),
                "outputDir": str(item_dir),
            }
        )

    if excel_target is not None:
        from openpyxl import Workbook
        from openpyxl.styles import Border, Font, PatternFill, Side

        wb = Workbook()
        ws = wb.active
        ws.title = "邮件汇总清单"
        header_fill = PatternFill("solid", fgColor="1F4E78")
        header_font = Font(bold=True, color="FFFFFF")
        thin = Side(border_style="thin", color="D0D7DE")
        border = Border(left=thin, right=thin, top=thin, bottom=thin)
        headers = ["源文件", "日期", "发件人", "收件人", "主题", "附件数", "附件清单"]
        for c_idx, label in enumerate(headers, 1):
            cell = ws.cell(1, c_idx, label)
            cell.fill = header_fill
            cell.font = header_font
            cell.border = border
        for r_idx, row in enumerate(summary_rows, 2):
            vals = [row["file"], row["date"], row["from"], row["to"], row["subject"], row["attachmentCount"], row["attachments"]]
            for c_idx, val in enumerate(vals, 1):
                cell = ws.cell(r_idx, c_idx, val)
                if isinstance(val, str) and val.startswith("="):
                    cell.data_type = "s"
                cell.border = border
        ws.freeze_panes = "A2"
        try:
            atomic_target(excel_target, lambda p: wb.save(str(p)), ".xlsx")
        finally:
            wb.close()

    result: dict[str, Any] = {
        "operation": "doc-search-extract-emails",
        "emailsProcessed": len(summary_rows),
        "attachmentsExtracted": total_attachments,
        "outputDir": str(out_root),
        "emails": summary_rows,
    }
    if excel_target is not None:
        result["excelOutput"] = str(excel_target)
    return result


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Offline local document inventory, FTS5 full-text search, and EML unpacker."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    inv = sub.add_parser("inventory")
    inv.add_argument("--dir", required=True)
    inv.add_argument("--output")

    idx = sub.add_parser("index")
    idx.add_argument("--dir", required=True)
    idx.add_argument("--db", required=True)

    qry = sub.add_parser("query")
    qry.add_argument("--db", required=True)
    qry.add_argument("--query", required=True)
    qry.add_argument("--limit", type=int, default=20)
    qry.add_argument("--ext", help="Comma-separated extensions, e.g. .pdf,.docx")
    qry.add_argument("--path-contains")

    eml = sub.add_parser("extract-emails")
    eml.add_argument("--output-dir", required=True)
    eml.add_argument("--excel")
    eml.add_argument("inputs", nargs="+")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "inventory":
            result = doc_inventory(args.dir, output=args.output)
        elif args.command == "index":
            result = doc_index(args.dir, args.db)
        elif args.command == "query":
            exts = [e.strip() for e in args.ext.split(",") if e.strip()] if args.ext else None
            result = doc_query(
                args.db,
                args.query,
                limit=args.limit,
                extensions=exts,
                path_contains=args.path_contains,
            )
        else:
            result = doc_extract_emails(
                args.inputs,
                args.output_dir,
                excel_output=args.excel,
            )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (DocSearchError, FileNotFoundError, ValueError) as error:
        print(f"doc-search-search: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
