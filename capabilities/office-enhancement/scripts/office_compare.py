#!/usr/bin/env python3
"""Compare two Word documents and produce a tracked-changes (redline) DOCX.

Routing: Microsoft Word's own CompareDocuments engine is preferred on Windows.
The pure-Python engine below is a text-level fallback. It never rewrites
content it cannot represent faithfully: paragraphs containing images, fields,
hyperlinks, bookmarks or similar are shown as a whole deleted copy followed by
the new paragraph, so nothing in the revised document is dropped.
"""

from __future__ import annotations

import copy
import datetime
import difflib
import re
import sys
from pathlib import Path
from typing import Any

from office_tools import OfficeToolError, atomic_target, require_file, require_output

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML_NS = "http://www.w3.org/XML/1998/namespace"
ENGINES = ("auto", "word", "wps", "python")

TOKEN_RE = re.compile(r"[\u4e00-\u9fff]|[A-Za-z0-9_.,/%-]+|\s+|.", re.DOTALL)
# Paragraph children the text engine can rebuild without losing anything.
SIMPLE_PARAGRAPH_CHILDREN = {"pPr", "r", "proofErr"}
SIMPLE_RUN_CHILDREN = {"rPr", "t", "tab", "br", "cr", "lastRenderedPageBreak"}
PAIR_SIMILARITY = 0.4


def w(tag: str) -> str:
    return f"{{{W_NS}}}{tag}"


def local(elem: Any) -> str:
    tag = elem.tag
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def text_of(elem: Any) -> str:
    parts: list[str] = []
    for node in elem.iter():
        name = local(node)
        if name in {"t", "delText"} and node.text:
            parts.append(node.text)
        elif name == "tab":
            parts.append("\t")
        elif name in {"br", "cr"}:
            parts.append("\n")
        elif name == "p" and node is not elem and parts:
            parts.append("\n")
    return "".join(parts)


def signature(elem: Any) -> str:
    return f"{local(elem)}:{text_of(elem)}"


def similarity(left: str, right: str) -> float:
    return difflib.SequenceMatcher(None, left, right, autojunk=False).ratio()


class Redline:
    """Builds w:ins / w:del markup into the revised document tree."""

    def __init__(self, document: Any, author: str) -> None:
        self.author = author
        self.date = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        existing = [
            int(value)
            for node in document.element.iter()
            for value in [node.get(w("id"))]
            if value is not None and value.lstrip("-").isdigit()
        ]
        self.next_id = max(existing, default=0) + 1
        self.counts = {
            "insertedParagraphs": 0,
            "deletedParagraphs": 0,
            "modifiedParagraphs": 0,
            "insertedTables": 0,
            "deletedTables": 0,
            "insertedRows": 0,
            "deletedRows": 0,
            "modifiedCells": 0,
            "wholeBlockReplacements": 0,
            "unsupportedBlocks": 0,
        }

    def mark(self, kind: str) -> Any:
        from docx.oxml import OxmlElement

        node = OxmlElement(f"w:{kind}")
        node.set(w("id"), str(self.next_id))
        node.set(w("author"), self.author)
        node.set(w("date"), self.date)
        self.next_id += 1
        return node

    # ---- run construction -------------------------------------------------

    def run(self, text: str, rpr: Any, *, deleted: bool) -> Any:
        from docx.oxml import OxmlElement

        node = OxmlElement("w:r")
        if rpr is not None:
            node.append(copy.deepcopy(rpr))
        for piece in re.split(r"(\t|\n)", text):
            if piece == "\t":
                node.append(OxmlElement("w:tab"))
            elif piece == "\n":
                node.append(OxmlElement("w:br"))
            elif piece:
                t = OxmlElement("w:delText" if deleted else "w:t")
                t.set(f"{{{XML_NS}}}space", "preserve")
                t.text = piece
                node.append(t)
        return node

    def emit(self, parent: Any, chars: list[tuple[str, Any]], kind: str | None) -> None:
        """Append runs for (char, rPr) pairs, grouping by identical formatting."""
        if not chars:
            return
        container = parent
        if kind is not None:
            container = self.mark(kind)
            parent.append(container)
        group: list[str] = []
        current = chars[0][1]
        current_key = _rpr_key(current)
        for char, rpr in chars:
            key = _rpr_key(rpr)
            if key != current_key and group:
                container.append(self.run("".join(group), current, deleted=kind == "del"))
                group = []
            current, current_key = rpr, key
            group.append(char)
        if group:
            container.append(self.run("".join(group), current, deleted=kind == "del"))

    # ---- whole-block marking ---------------------------------------------

    def mark_paragraph_mark(self, paragraph: Any, kind: str) -> None:
        from docx.oxml import OxmlElement

        ppr = paragraph.find(w("pPr"))
        if ppr is None:
            ppr = OxmlElement("w:pPr")
            paragraph.insert(0, ppr)
        rpr = ppr.find(w("rPr"))
        if rpr is None:
            rpr = OxmlElement("w:rPr")
            anchor = ppr.find(w("sectPr"))
            if anchor is None:
                anchor = ppr.find(w("pPrChange"))
            if anchor is not None:
                anchor.addprevious(rpr)
            else:
                ppr.append(rpr)
        rpr.append(self.mark(kind))

    def wrap_runs(self, root: Any, kind: str) -> None:
        for run in [node for node in root.iter(w("r"))]:
            if kind == "del":
                for node in run.iter():
                    if local(node) == "t":
                        node.tag = w("delText")
                    elif local(node) == "instrText":
                        node.tag = w("delInstrText")
            wrapper = self.mark(kind)
            run.addprevious(wrapper)
            wrapper.append(run)

    def mark_block(self, block: Any, kind: str) -> None:
        """Mark a whole paragraph or table as inserted/deleted, keeping all its content."""
        if local(block) == "tbl":
            for row in block.findall(w("tr")):
                self.mark_row(row, kind)
            self.counts["insertedTables" if kind == "ins" else "deletedTables"] += 1
            return
        self.wrap_runs(block, kind)
        for paragraph in [block] if local(block) == "p" else block.iter(w("p")):
            self.mark_paragraph_mark(paragraph, kind)
        self.counts["insertedParagraphs" if kind == "ins" else "deletedParagraphs"] += 1

    def mark_row(self, row: Any, kind: str) -> None:
        from docx.oxml import OxmlElement

        trpr = row.find(w("trPr"))
        if trpr is None:
            trpr = OxmlElement("w:trPr")
            tbl_pr_ex = row.find(w("tblPrEx"))
            if tbl_pr_ex is not None:
                tbl_pr_ex.addnext(trpr)
            else:
                row.insert(0, trpr)
        trpr.append(self.mark(kind))
        self.wrap_runs(row, kind)
        for paragraph in row.iter(w("p")):
            self.mark_paragraph_mark(paragraph, kind)

    def deleted_copy(self, block: Any) -> Any:
        clone = copy.deepcopy(block)
        self.mark_block(clone, "del")
        return clone

    # ---- paragraph diff ---------------------------------------------------

    def diff_paragraph(self, old: Any, new: Any) -> None:
        """Rewrite `new` in place with inline revisions against `old`."""
        if not (_is_simple(old) and _is_simple(new)):
            new.addprevious(self.deleted_copy(old))
            self.counts["deletedParagraphs"] -= 1  # counted as one replacement below
            self.mark_block(new, "ins")
            self.counts["insertedParagraphs"] -= 1
            self.counts["wholeBlockReplacements"] += 1
            return
        old_chars = _paragraph_chars(old)
        new_chars = _paragraph_chars(new)
        old_tokens = _token_spans("".join(c for c, _ in old_chars))
        new_tokens = _token_spans("".join(c for c, _ in new_chars))
        for child in list(new):
            if local(child) != "pPr":
                new.remove(child)
        matcher = difflib.SequenceMatcher(
            None, [t for t, _, _ in old_tokens], [t for t, _, _ in new_tokens], autojunk=False
        )
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            old_span = _span(old_tokens, i1, i2)
            new_span = _span(new_tokens, j1, j2)
            if tag == "equal":
                self.emit(new, new_chars[new_span[0] : new_span[1]], None)
                continue
            if tag in {"delete", "replace"}:
                self.emit(new, old_chars[old_span[0] : old_span[1]], "del")
            if tag in {"insert", "replace"}:
                self.emit(new, new_chars[new_span[0] : new_span[1]], "ins")
        self.counts["modifiedParagraphs"] += 1

    # ---- table diff -------------------------------------------------------

    def diff_table(self, old: Any, new: Any) -> None:
        old_rows = old.findall(w("tr"))
        new_rows = new.findall(w("tr"))
        matcher = difflib.SequenceMatcher(
            None, [signature(r) for r in old_rows], [signature(r) for r in new_rows], autojunk=False
        )
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                continue
            pairs, deleted, inserted = _pair_blocks(old_rows[i1:i2], new_rows[j1:j2], _rows_comparable)
            for old_row, new_row in pairs:
                self.diff_row(old_row, new_row)
            for old_row, anchor_index in deleted:
                anchor = new_rows[j1 + anchor_index] if j1 + anchor_index < len(new_rows) else None
                clone = copy.deepcopy(old_row)
                self.mark_row(clone, "del")
                if anchor is not None:
                    anchor.addprevious(clone)
                else:
                    new.append(clone)
                self.counts["deletedRows"] += 1
            for new_row in inserted:
                self.mark_row(new_row, "ins")
                self.counts["insertedRows"] += 1

    def diff_row(self, old_row: Any, new_row: Any) -> None:
        # Iterate real w:tc elements (python-docx row.cells repeats merged cells).
        for old_cell, new_cell in zip(old_row.findall(w("tc")), new_row.findall(w("tc"))):
            if text_of(old_cell) == text_of(new_cell):
                continue
            old_paras = old_cell.findall(w("p"))
            new_paras = new_cell.findall(w("p"))
            if len(old_paras) == 1 and len(new_paras) == 1:
                self.diff_paragraph(old_paras[0], new_paras[0])
            else:
                anchor = new_paras[0] if new_paras else None
                for paragraph in old_paras:
                    clone = self.deleted_copy(paragraph)
                    if anchor is not None:
                        anchor.addprevious(clone)
                    else:
                        new_cell.append(clone)
                for paragraph in new_paras:
                    self.mark_block(paragraph, "ins")
                self.counts["wholeBlockReplacements"] += 1
            self.counts["modifiedCells"] += 1


def _rpr_key(rpr: Any) -> bytes:
    if rpr is None:
        return b""
    from lxml import etree

    return etree.tostring(rpr)


def _is_simple(paragraph: Any) -> bool:
    for child in paragraph:
        name = local(child)
        if name not in SIMPLE_PARAGRAPH_CHILDREN:
            return False
        if name == "r" and any(local(node) not in SIMPLE_RUN_CHILDREN for node in child):
            return False
    return True


def _paragraph_chars(paragraph: Any) -> list[tuple[str, Any]]:
    chars: list[tuple[str, Any]] = []
    for run in paragraph.findall(w("r")):
        rpr = run.find(w("rPr"))
        for node in run:
            name = local(node)
            if name == "t" and node.text:
                chars.extend((char, rpr) for char in node.text)
            elif name == "tab":
                chars.append(("\t", rpr))
            elif name in {"br", "cr"}:
                chars.append(("\n", rpr))
    return chars


def _token_spans(text: str) -> list[tuple[str, int, int]]:
    return [(m.group(0), m.start(), m.end()) for m in TOKEN_RE.finditer(text)]


def _span(tokens: list[tuple[str, int, int]], start: int, end: int) -> tuple[int, int]:
    if start >= end:
        position = tokens[start][1] if start < len(tokens) else (tokens[-1][2] if tokens else 0)
        return position, position
    return tokens[start][1], tokens[end - 1][2]


def _rows_comparable(old_row: Any, new_row: Any) -> bool:
    return len(old_row.findall(w("tc"))) == len(new_row.findall(w("tc")))


def _blocks_comparable(old: Any, new: Any) -> bool:
    return local(old) == local(new) and local(old) in {"p", "tbl"}


def _pair_blocks(
    old_items: list[Any],
    new_items: list[Any],
    comparable: Any,
) -> tuple[list[tuple[Any, Any]], list[tuple[Any, int]], list[Any]]:
    """Greedy, order-preserving pairing of changed blocks by text similarity.

    Returns (pairs, deleted items with the index of the new item they precede, inserted items).
    """
    pairs: list[tuple[Any, Any]] = []
    deleted: list[tuple[Any, int]] = []
    inserted: list[Any] = []
    i = j = 0
    while i < len(old_items) and j < len(new_items):
        old, new = old_items[i], new_items[j]
        if comparable(old, new) and similarity(text_of(old), text_of(new)) >= PAIR_SIMILARITY:
            pairs.append((old, new))
            i += 1
            j += 1
        elif len(old_items) - i >= len(new_items) - j:
            deleted.append((old, j))
            i += 1
        else:
            inserted.append(new)
            j += 1
    deleted.extend((old, j) for old in old_items[i:])
    inserted.extend(new_items[j:])
    return pairs, deleted, inserted


def _body_blocks(document: Any) -> list[Any]:
    return [child for child in document.element.body if local(child) != "sectPr"]


def _reject_existing_revisions(document: Any, label: Path) -> None:
    for node in document.element.body.iter():
        if local(node) in {"ins", "del", "moveFrom", "moveTo"}:
            raise OfficeToolError(
                f"{label.name} already contains tracked changes; accept or reject them before comparing"
            )


def compare_python(left: Path, right: Path, target: Path, author: str) -> dict[str, Any]:
    from docx import Document

    if left.suffix.lower() != ".docx" or right.suffix.lower() != ".docx":
        raise OfficeToolError("the Python compare engine accepts only .docx inputs")
    old_doc = Document(str(left))
    new_doc = Document(str(right))
    _reject_existing_revisions(old_doc, left)
    _reject_existing_revisions(new_doc, right)
    redline = Redline(new_doc, author)

    old_blocks = _body_blocks(old_doc)
    new_blocks = _body_blocks(new_doc)
    body = new_doc.element.body
    sect_pr = body.find(w("sectPr"))

    def insert_before(index: int, node: Any) -> None:
        if index < len(new_blocks):
            new_blocks[index].addprevious(node)
        elif sect_pr is not None:
            sect_pr.addprevious(node)
        else:
            body.append(node)

    matcher = difflib.SequenceMatcher(
        None, [signature(b) for b in old_blocks], [signature(b) for b in new_blocks], autojunk=False
    )
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        pairs, deleted, inserted = _pair_blocks(old_blocks[i1:i2], new_blocks[j1:j2], _blocks_comparable)
        for old, new in pairs:
            if local(old) == "p":
                redline.diff_paragraph(old, new)
            else:
                redline.diff_table(old, new)
        for old, offset in deleted:
            if local(old) in {"p", "tbl"}:
                insert_before(j1 + offset, redline.deleted_copy(old))
            else:
                redline.counts["unsupportedBlocks"] += 1
        for new in inserted:
            if local(new) in {"p", "tbl"}:
                redline.mark_block(new, "ins")
            else:
                redline.counts["unsupportedBlocks"] += 1

    def write(path: Path) -> None:
        new_doc.save(str(path))

    atomic_target(target, write, ".docx")
    counts = redline.counts
    changes = sum(value for key, value in counts.items() if key != "unsupportedBlocks")
    limitations = [
        "Text-level comparison of the main body only; headers, footers, footnotes and text boxes are not compared.",
        "Formatting-only changes are not detected.",
        "Paragraphs containing images, fields, hyperlinks or bookmarks are shown as a whole deleted copy plus the new paragraph.",
    ]
    if counts["unsupportedBlocks"]:
        limitations.append(
            "Some changed blocks (for example content controls) could not be marked and are left as in the revised document."
        )
    return {
        "operation": "docx-compare",
        "engine": "python-text",
        "author": author,
        "hasChanges": changes > 0 or counts["unsupportedBlocks"] > 0,
        **counts,
        "limitations": limitations,
        "output": str(target),
    }


def docx_compare(
    left_path: str,
    right_path: str,
    output: str,
    *,
    author: str = "Compare",
    engine: str = "auto",
    timeout: int = 180,
) -> dict[str, Any]:
    """Compare two documents. `auto` uses Microsoft Word when available, else the Python engine."""
    if engine not in ENGINES:
        raise OfficeToolError(f"unsupported compare engine {engine!r}; expected one of {', '.join(ENGINES)}")
    if not author.strip():
        raise OfficeToolError("author cannot be empty")
    left = require_file(left_path, "left Word input")
    right = require_file(right_path, "right Word input")
    target = require_output(output, [left, right])

    fallback_reason = None
    if engine in {"word", "wps"} or (engine == "auto" and sys.platform == "win32"):
        from office_native import OfficeNativeError, compare_native

        backend = "wps" if engine == "wps" else "office"
        try:
            return compare_native(
                str(left), str(right), str(target), backend=backend, author=author, timeout=timeout
            )
        except OfficeNativeError as error:
            if engine != "auto":
                raise
            fallback_reason = str(error)
    elif engine == "auto":
        fallback_reason = "Microsoft Word automation requires Windows"

    result = compare_python(left, right, target, author)
    if fallback_reason is not None:
        result["fallbackReason"] = fallback_reason
    return result
