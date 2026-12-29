#!/usr/bin/env python3
"""Pure-Python GB/T 33190 OFD parser, e-invoice extractor, and batch Excel ledger tool."""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Callable, Iterable


class OfdToolError(RuntimeError):
    """A user-facing OFD validation or parsing error."""


MAX_XML_BYTES = 16 * 1024 * 1024
MAX_ATTACH_EXTRACT_BYTES = 64 * 1024 * 1024


def require_file(path: str | Path, label: str) -> Path:
    value = Path(path).expanduser().resolve()
    if not value.is_file():
        raise OfdToolError(f"{label} does not exist or is not a file: {value}")
    return value


def require_output(output: str | Path, inputs: Iterable[str | Path]) -> Path:
    target = Path(output).expanduser().resolve()
    for source in inputs:
        if target == Path(source).expanduser().resolve():
            raise OfdToolError(f"output must differ from every input: {target}")
    if os.path.lexists(target):
        raise OfdToolError(f"refusing to overwrite existing output: {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


def atomic_target(target: Path, writer: Callable[[Path], None], suffix: str = "") -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(target):
        raise OfdToolError(f"refusing to overwrite existing output: {target}")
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
            raise OfdToolError(f"refusing to overwrite existing output: {target}") from error
        except OSError:
            try:
                destination = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
            except FileExistsError as error:
                raise OfdToolError(f"refusing to overwrite existing output: {target}") from error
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


def _local(tag: str) -> str:
    if "}" in tag:
        return tag.split("}", 1)[1]
    return tag


def _norm_zip_path(base_dir: str, rel: str) -> str:
    cleaned = rel.strip().replace("\\", "/")
    if cleaned.startswith("/"):
        normalized = posixpath.normpath(cleaned.lstrip("/"))
    else:
        normalized = posixpath.normpath(posixpath.join(base_dir, cleaned)) if base_dir else posixpath.normpath(cleaned)
    if normalized.startswith("../") or normalized == "..":
        raise OfdToolError(f"unsafe relative path inside OFD container: {rel}")
    return normalized


def _open_ofd(path: Path) -> zipfile.ZipFile:
    if not zipfile.is_zipfile(path):
        raise OfdToolError(f"not a valid OFD (ZIP) container: {path}")
    return zipfile.ZipFile(path, "r")


def _find_entry(archive: zipfile.ZipFile, target: str) -> str | None:
    names = archive.namelist()
    if target in names:
        return target
    lowered = target.lower()
    for name in names:
        if name.replace("\\", "/").lstrip("/").lower() == lowered:
            return name
    return None


def _read_xml(archive: zipfile.ZipFile, entry_path: str) -> ET.Element:
    found = _find_entry(archive, entry_path)
    if found is None:
        raise OfdToolError(f"OFD container is missing expected XML entry: {entry_path}")
    info = archive.getinfo(found)
    if info.file_size > MAX_XML_BYTES:
        raise OfdToolError(f"OFD XML entry exceeds size limit: {found}")
    raw = archive.read(found)
    try:
        return ET.fromstring(raw)
    except ET.ParseError as error:
        raise OfdToolError(f"malformed XML in OFD entry {found}: {error}") from error


def _parse_boundary(value: str | None) -> tuple[float, float, float, float]:
    if not value:
        return (0.0, 0.0, 0.0, 0.0)
    parts = value.strip().split()
    if len(parts) < 4:
        return (0.0, 0.0, 0.0, 0.0)
    try:
        return (float(parts[0]), float(parts[1]), float(parts[2]), float(parts[3]))
    except ValueError:
        return (0.0, 0.0, 0.0, 0.0)


def _ofd_structure(archive: zipfile.ZipFile) -> dict[str, Any]:
    ofd_root = _read_xml(archive, "OFD.xml")
    doc_bodies = [el for el in ofd_root.iter() if _local(el.tag) == "DocBody"]
    if not doc_bodies:
        raise OfdToolError("OFD.xml contains no DocBody")
    body = doc_bodies[0]

    doc_info: dict[str, Any] = {}
    custom_datas: dict[str, str] = {}
    for elem in body.iter():
        name = _local(elem.tag)
        if name in {"DocID", "Title", "Author", "Subject", "Abstract", "CreationDate", "ModDate", "Creator", "CreatorVersion"}:
            if elem.text and elem.text.strip():
                doc_info[name] = elem.text.strip()
        elif name == "CustomData":
            key = elem.attrib.get("Name") or elem.attrib.get("name")
            if key and elem.text is not None:
                custom_datas[key.strip()] = elem.text.strip()

    doc_root_rel = None
    signatures_rel = None
    for elem in body:
        tag = _local(elem.tag)
        if tag == "DocRoot" and elem.text:
            doc_root_rel = elem.text.strip()
        elif tag == "Signatures" and elem.text:
            signatures_rel = elem.text.strip()
    if not doc_root_rel:
        raise OfdToolError("OFD.xml DocBody is missing DocRoot")

    doc_root_path = _norm_zip_path("", doc_root_rel)
    doc_dir = posixpath.dirname(doc_root_path)
    doc_xml = _read_xml(archive, doc_root_path)

    page_paths: list[str] = []
    template_pages: dict[str, str] = {}
    res_paths: list[str] = []
    attachments_rel: str | None = None
    for elem in doc_xml.iter():
        tag = _local(elem.tag)
        if tag == "Page":
            base_loc = elem.attrib.get("BaseLoc")
            if base_loc:
                page_paths.append(_norm_zip_path(doc_dir, base_loc))
        elif tag == "TemplatePage":
            tpl_id = elem.attrib.get("ID")
            base_loc = elem.attrib.get("BaseLoc")
            if tpl_id and base_loc:
                template_pages[tpl_id] = _norm_zip_path(doc_dir, base_loc)
        elif tag in {"PublicRes", "DocumentRes"} and elem.text and elem.text.strip():
            res_paths.append(_norm_zip_path(doc_dir, elem.text.strip()))
        elif tag == "Attachments" and elem.text and elem.text.strip():
            attachments_rel = _norm_zip_path(doc_dir, elem.text.strip())

    media_map: dict[str, dict[str, str]] = {}
    for res_path in dict.fromkeys(res_paths):
        if _find_entry(archive, res_path) is None:
            continue
        res_xml = _read_xml(archive, res_path)
        res_dir = posixpath.dirname(res_path)
        res_base = (res_xml.attrib.get("BaseLoc") or "").strip()
        for elem in res_xml.iter():
            if _local(elem.tag) != "MultiMedia":
                continue
            media_id = (elem.attrib.get("ID") or "").strip()
            if not media_id:
                continue
            media_file = None
            for child in elem:
                if _local(child.tag) == "MediaFile" and child.text and child.text.strip():
                    media_file = child.text.strip()
                    break
            if not media_file:
                continue
            candidate = _norm_zip_path(res_dir, posixpath.join(res_base, media_file) if res_base else media_file)
            if _find_entry(archive, candidate) is None and res_base:
                fallback = _norm_zip_path(res_dir, media_file)
                if _find_entry(archive, fallback) is not None:
                    candidate = fallback
            media_map[media_id] = {
                "id": media_id,
                "type": (elem.attrib.get("Type") or "Image").strip(),
                "format": (elem.attrib.get("Format") or Path(candidate).suffix.lstrip(".")).strip(),
                "path": candidate,
            }

    attachments: list[dict[str, Any]] = []
    if attachments_rel and _find_entry(archive, attachments_rel) is not None:
        att_xml = _read_xml(archive, attachments_rel)
        att_dir = posixpath.dirname(attachments_rel)
        for elem in att_xml.iter():
            if _local(elem.tag) != "Attachment":
                continue
            file_loc = None
            for child in elem:
                if _local(child.tag) == "FileLoc" and child.text:
                    file_loc = _norm_zip_path(att_dir, child.text.strip())
            if file_loc:
                attachments.append(
                    {
                        "id": elem.attrib.get("ID", ""),
                        "name": elem.attrib.get("Name") or posixpath.basename(file_loc),
                        "format": elem.attrib.get("Format", ""),
                        "path": file_loc,
                    }
                )

    signatures_count = 0
    if signatures_rel:
        sig_path = _norm_zip_path("", signatures_rel)
        if _find_entry(archive, sig_path) is not None:
            sig_xml = _read_xml(archive, sig_path)
            signatures_count = sum(1 for el in sig_xml.iter() if _local(el.tag) == "Signature")

    return {
        "docInfo": doc_info,
        "customDatas": custom_datas,
        "docRoot": doc_root_path,
        "pages": page_paths,
        "templatePages": template_pages,
        "mediaMap": media_map,
        "attachments": attachments,
        "signaturesCount": signatures_count,
    }


def _collect_text_items(xml_root: ET.Element) -> tuple[list[tuple[float, float, str]], int, int]:
    items: list[tuple[float, float, str]] = []
    text_objects = 0
    image_objects = 0
    for elem in xml_root.iter():
        tag = _local(elem.tag)
        if tag == "ImageObject":
            image_objects += 1
        elif tag == "TextObject":
            text_objects += 1
            bx, by, _bw, _bh = _parse_boundary(elem.attrib.get("Boundary"))
            for child in elem.iter():
                if _local(child.tag) == "TextCode" and child.text:
                    tx = bx + float(child.attrib.get("X", "0") or 0)
                    ty = by + float(child.attrib.get("Y", "0") or 0)
                    items.append((ty, tx, child.text))
    return items, text_objects, image_objects


def _extract_page_text(
    archive: zipfile.ZipFile,
    page_path: str,
    template_pages: dict[str, str] | None = None,
) -> tuple[str, int, int, int]:
    """Return (text, text_object_count, image_object_count, page_own_text_chars) for one OFD page."""
    page_xml = _read_xml(archive, page_path)
    items, text_objects, image_objects = _collect_text_items(page_xml)
    own_chars = sum(len(re.sub(r"\s+", "", chunk[2])) for chunk in items)

    if template_pages:
        for elem in page_xml.iter():
            if _local(elem.tag) != "Template":
                continue
            tpl_id = elem.attrib.get("TemplateID", "")
            tpl_path = template_pages.get(tpl_id)
            if tpl_path and _find_entry(archive, tpl_path) is not None:
                tpl_items, tpl_text_objs, tpl_img_objs = _collect_text_items(
                    _read_xml(archive, tpl_path)
                )
                items.extend(tpl_items)
                text_objects += tpl_text_objs
                image_objects += tpl_img_objs

    # Group by Y coordinate (OFD coordinates increase top-to-bottom in mm)
    items.sort(key=lambda item: (round(item[0], 1), item[1]))
    lines: list[list[tuple[float, float, str]]] = []
    for item in items:
        if not lines or abs(lines[-1][0][0] - item[0]) > 2.2:
            lines.append([item])
        else:
            lines[-1].append(item)

    output_lines: list[str] = []
    for line in lines:
        line.sort(key=lambda item: item[1])
        parts = [chunk[2] for chunk in line if chunk[2]]
        joined = " ".join(part.strip() for part in parts if part.strip())
        if joined:
            output_lines.append(joined)
    return "\n".join(output_lines), text_objects, image_objects, own_chars


def ofd_inspect(input_path: str) -> dict[str, Any]:
    source = require_file(input_path, "OFD input")
    with _open_ofd(source) as archive:
        struct = _ofd_structure(archive)
        return {
            "operation": "ofd-inspect",
            "input": str(source),
            "pages": len(struct["pages"]),
            "docInfo": struct["docInfo"],
            "customDatas": struct["customDatas"],
            "attachments": struct["attachments"],
            "signaturesCount": struct["signaturesCount"],
        }


def ofd_extract_text(
    input_path: str,
    output: str,
    *,
    fmt: str = "txt",
) -> dict[str, Any]:
    if fmt not in {"txt", "json"}:
        raise OfdToolError("format must be 'txt' or 'json'")
    source = require_file(input_path, "OFD input")
    target = require_output(output, [source])

    pages_data: list[dict[str, Any]] = []
    scanned_pages: list[int] = []
    with _open_ofd(source) as archive:
        struct = _ofd_structure(archive)
        for idx, page_path in enumerate(struct["pages"], 1):
            text, text_objs, img_objs, own_chars = _extract_page_text(
                archive, page_path, struct["templatePages"]
            )
            if own_chars < 5 and img_objs > 0:
                scanned_pages.append(idx)
            pages_data.append(
                {
                    "page": idx,
                    "textObjects": text_objs,
                    "imageObjects": img_objs,
                    "characters": len(text),
                    "text": text,
                }
            )

    next_step_hint = (
        "检测到疑似纯图像/扫描页，建议先运行 ofd_tools.py extract-images 导出页内嵌图片，再交给 offline-ocr 识别文字。"
        if scanned_pages
        else None
    )
    if fmt == "json":
        payload = {
            "operation": "ofd-extract-text",
            "input": str(source),
            "pages": len(pages_data),
            "scannedPagesLikely": scanned_pages,
            "docInfo": struct["docInfo"],
            "customDatas": struct["customDatas"],
            "pageContents": pages_data,
        }
        if next_step_hint:
            payload["nextStepHint"] = next_step_hint
        atomic_target(
            target,
            lambda path: path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            ),
            ".json",
        )
    else:
        combined = "\n\n".join(
            f"--- 第 {p['page']} 页 ---\n{p['text']}" for p in pages_data
        )
        atomic_target(
            target,
            lambda path: path.write_text(combined, encoding="utf-8"),
            ".txt",
        )

    summary: dict[str, Any] = {
        "operation": "ofd-extract-text",
        "format": fmt,
        "pages": len(pages_data),
        "characters": sum(p["characters"] for p in pages_data),
        "scannedPagesLikely": scanned_pages,
        "output": str(target),
    }
    if next_step_hint:
        summary["nextStepHint"] = next_step_hint
    return summary


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")
    return (cleaned or "attachment")[:120]


def ofd_extract_attachments(input_path: str, output_dir: str) -> dict[str, Any]:
    source = require_file(input_path, "OFD input")
    destination = Path(output_dir).expanduser().resolve()
    extracted: list[dict[str, Any]] = []
    with _open_ofd(source) as archive:
        struct = _ofd_structure(archive)
        if not struct["attachments"]:
            return {
                "operation": "ofd-extract-attachments",
                "count": 0,
                "outputs": [],
            }
        planned: list[tuple[dict[str, Any], str, Path]] = []
        seen: set[Path] = set()
        for att in struct["attachments"]:
            entry_name = _find_entry(archive, att["path"])
            if entry_name is None:
                continue
            info = archive.getinfo(entry_name)
            if info.file_size > MAX_ATTACH_EXTRACT_BYTES:
                raise OfdToolError(f"attachment exceeds 64 MiB limit: {att['name']}")
            out_name = _safe_filename(att["name"])
            out_path = destination / out_name
            if out_path.resolve() in seen:
                stem = out_path.stem
                suffix = out_path.suffix
                out_path = destination / f"{stem}_{att['id'] or len(seen)}{suffix}"
            if out_path.resolve() == source:
                raise OfdToolError("attachment output must differ from the input")
            if os.path.lexists(out_path):
                raise OfdToolError(f"refusing to overwrite existing output: {out_path}")
            seen.add(out_path.resolve())
            planned.append((att, entry_name, out_path))

        destination.mkdir(parents=True, exist_ok=True)
        for att, entry_name, out_path in planned:
            data = archive.read(entry_name)
            atomic_target(out_path, lambda path, b=data: path.write_bytes(b), out_path.suffix)
            extracted.append(
                {
                    "name": att["name"],
                    "format": att["format"],
                    "bytes": len(data),
                    "output": str(out_path),
                }
            )
    return {
        "operation": "ofd-extract-attachments",
        "count": len(extracted),
        "outputs": extracted,
    }


def _parse_page_selection(spec: str | None, total_pages: int) -> list[int]:
    if not spec:
        return list(range(1, total_pages + 1))
    selected: list[int] = []
    seen: set[int] = set()
    for part in spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            pieces = token.split("-", 1)
            if not (pieces[0].strip().isdigit() and pieces[1].strip().isdigit()):
                raise OfdToolError(f"invalid page range: {token}")
            start, end = int(pieces[0].strip()), int(pieces[1].strip())
            if start < 1 or end < start or end > total_pages:
                raise OfdToolError(f"page range out of bounds (1..{total_pages}): {token}")
            for p in range(start, end + 1):
                if p not in seen:
                    seen.add(p)
                    selected.append(p)
        else:
            if not token.isdigit():
                raise OfdToolError(f"invalid page number: {token}")
            p = int(token)
            if p < 1 or p > total_pages:
                raise OfdToolError(f"page number out of bounds (1..{total_pages}): {p}")
            if p not in seen:
                seen.add(p)
                selected.append(p)
    if not selected:
        raise OfdToolError("no valid pages selected")
    return selected


def ofd_extract_images(
    input_path: str,
    output_dir: str,
    *,
    pages: str | None = None,
) -> dict[str, Any]:
    """Extract embedded page images from an OFD file for downstream OCR (e.g. offline-ocr)."""
    source = require_file(input_path, "OFD input")
    destination = Path(output_dir).expanduser().resolve()
    extracted: list[dict[str, Any]] = []
    warnings: list[str] = []
    ocr_formats = {"png", "jpg", "jpeg"}

    with _open_ofd(source) as archive:
        struct = _ofd_structure(archive)
        total_pages = len(struct["pages"])
        selected_pages = _parse_page_selection(pages, total_pages) if total_pages else []
        media_map = struct["mediaMap"]

        planned: list[tuple[int, str, str, str, Path]] = []
        for page_num in selected_pages:
            page_xml = _read_xml(archive, struct["pages"][page_num - 1])
            page_img_idx = 0
            seen_res_on_page: set[str] = set()
            for elem in page_xml.iter():
                if _local(elem.tag) != "ImageObject":
                    continue
                res_id = (elem.attrib.get("ResourceID") or "").strip()
                if not res_id or res_id in seen_res_on_page:
                    continue
                seen_res_on_page.add(res_id)
                media = media_map.get(res_id)
                if not media:
                    warnings.append(f"第 {page_num} 页引用的图片资源 ID={res_id} 未在资源清单中找到。")
                    continue
                entry_name = _find_entry(archive, media["path"])
                if entry_name is None:
                    warnings.append(f"第 {page_num} 页图片资源文件缺失：{media['path']}。")
                    continue
                info = archive.getinfo(entry_name)
                if info.file_size > MAX_ATTACH_EXTRACT_BYTES:
                    raise OfdToolError(f"embedded image exceeds 64 MiB limit: {entry_name}")
                fmt = (media["format"] or Path(entry_name).suffix.lstrip(".") or "bin").lower()
                ext = "jpg" if fmt == "jpeg" else re.sub(r"[^a-z0-9]", "", fmt) or "bin"
                page_img_idx += 1
                out_path = destination / f"page-{page_num:03d}-img-{page_img_idx:02d}.{ext}"
                if out_path.resolve() == source:
                    raise OfdToolError("image output must differ from the input")
                if os.path.lexists(out_path):
                    raise OfdToolError(f"refusing to overwrite existing output: {out_path}")
                planned.append((page_num, res_id, ext, entry_name, out_path))

        if planned:
            destination.mkdir(parents=True, exist_ok=True)
            for page_num, res_id, ext, entry_name, out_path in planned:
                data = archive.read(entry_name)
                atomic_target(out_path, lambda path, b=data: path.write_bytes(b), out_path.suffix)
                ocr_ready = ext in ocr_formats
                if not ocr_ready:
                    warnings.append(
                        f"第 {page_num} 页导出的图片格式为 .{ext}（非 PNG/JPEG），offline-ocr 无法直接识别。"
                    )
                extracted.append(
                    {
                        "page": page_num,
                        "resourceId": res_id,
                        "format": ext,
                        "bytes": len(data),
                        "ocrReady": ocr_ready,
                        "output": str(out_path),
                    }
                )

    result: dict[str, Any] = {
        "operation": "ofd-extract-images",
        "input": str(source),
        "pagesScanned": len(selected_pages),
        "count": len(extracted),
        "ocrReadyCount": sum(1 for item in extracted if item["ocrReady"]),
        "outputs": extracted,
    }
    if warnings:
        result["warnings"] = warnings
    return result


def _parse_money(value: str | None) -> Decimal | None:
    if not value:
        return None
    cleaned = re.sub(r"[¥￥,\s元圆]", "", value.strip())
    if not cleaned:
        return None
    try:
        return Decimal(cleaned)
    except InvalidOperation:
        return None


def _parse_invoice_xml(xml_bytes: bytes) -> dict[str, Any]:
    """Extract fields from legacy e-invoice XML, 数电票 (fully digitalized) XML, and rail/air e-ticket XML."""
    result: dict[str, Any] = {}
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        return result

    tag_map = {
        "InvoiceType": "invoiceType",
        "InvoiceTypeName": "invoiceType",
        "TypeName": "invoiceType",
        "InvoiceCode": "invoiceCode",
        "InvoiceNo": "invoiceNumber",
        "InvoiceNumber": "invoiceNumber",
        "EIid": "invoiceNumber",
        "TicketNumber": "invoiceNumber",
        "ElectronicTicketNum": "invoiceNumber",
        "IssueDate": "issueDate",
        "IssueTime": "issueDate",
        "RequestTime": "issueDate",
        "BillingDate": "issueDate",
        "InvoiceCheckCode": "checkCode",
        "BuyerName": "buyerName",
        "BuyerTaxID": "buyerTaxId",
        "BuyerTaxpayerNumber": "buyerTaxId",
        "BuyerIdNum": "buyerTaxId",
        "SellerName": "sellerName",
        "SellerTaxID": "sellerTaxId",
        "SellerTaxpayerNumber": "sellerTaxId",
        "SellerIdNum": "sellerTaxId",
        "TaxExclusiveTotalAmount": "amountExclTax",
        "TotalAmWithoutTax": "amountExclTax",
        "TaxTotalAmount": "taxAmount",
        "TotalTax": "taxAmount",
        "TotalTaxAm": "taxAmount",
        "TaxInclusiveTotalAmount": "totalAmount",
        "TotalTaxIncludedAmount": "totalAmount",
        "TotalTax-includedAmount": "totalAmount",
        "Fare": "totalAmount",
        "TotalPrice": "totalAmount",
        "Note": "remarks",
        "Remark": "remarks",
        "ItemName": "itemName",
        "GoodsName": "itemName",
    }
    items: list[str] = []
    passenger_name: str | None = None
    ambiguous_total: str | None = None
    for elem in root.iter():
        local = _local(elem.tag)
        if not elem.text or not elem.text.strip():
            continue
        val = elem.text.strip()
        if local == "PassengerName" and passenger_name is None:
            passenger_name = val
            continue
        if local == "TotalAmount" and ambiguous_total is None:
            ambiguous_total = val
            continue
        if local not in tag_map:
            continue
        field = tag_map[local]
        if field == "itemName":
            items.append(val)
        elif field not in result:
            result[field] = val
    if "buyerName" not in result and passenger_name:
        result["buyerName"] = passenger_name
    # Disambiguate generic TotalAmount: only assign when the companion field makes its meaning certain.
    if ambiguous_total is not None:
        if "amountExclTax" not in result and "totalAmount" in result:
            result["amountExclTax"] = ambiguous_total
        elif "totalAmount" not in result and "amountExclTax" in result:
            result["totalAmount"] = ambiguous_total
    if items:
        result["itemName"] = "；".join(dict.fromkeys(items))
    return result


def _parse_invoice_from_text(text: str) -> dict[str, Any]:
    """Regex fallback extraction from rendered OFD page text."""
    result: dict[str, Any] = {}
    type_match = re.search(
        r"(电子发票[（(](?:增值税专用发票|普通发票)[）)]|增值税电子(?:专用|普通)发票|铁路电子客票|航空运输电子客票行程单)",
        text,
    )
    if type_match:
        result["invoiceType"] = type_match.group(1)
    patterns = {
        "invoiceCode": r"发票代码[：:]\s*([0-9]{10,12})",
        "invoiceNumber": r"发票号码[：:]\s*([0-9]{8,20})",
        "issueDate": r"开票日期[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}[-/]\d{1,2}[-/]\d{1,2})",
        "checkCode": r"校\s*验\s*码[：:]\s*([0-9\s]{16,25})",
        "totalAmount": r"(?:价税合计|（小写）|\(小写\)|票价)[：:\s]*[¥￥]?\s*([0-9,]+\.\d{2})",
    }
    for key, pattern in patterns.items():
        match = re.search(pattern, text)
        if match:
            result[key] = re.sub(r"\s+", "", match.group(1))
    subtotal_match = re.search(
        r"合\s*计\s*[¥￥]\s*([0-9,]+\.\d{2})\s+[¥￥]\s*([0-9,]+\.\d{2})",
        text,
    )
    if subtotal_match:
        result["amountExclTax"] = subtotal_match.group(1)
        result["taxAmount"] = subtotal_match.group(2)
    tax_ids = re.findall(
        r"(?:统一社会信用代码/纳税人识别号|纳税人识别号|统一社会信用代码)[：:]\s*([0-9A-Za-z]{15,20})",
        text,
    )
    if len(tax_ids) >= 1:
        result["buyerTaxId"] = tax_ids[0]
    if len(tax_ids) >= 2:
        result["sellerTaxId"] = tax_ids[1]
    names = re.findall(r"名\s*称[：:]\s*([^\s\n]{2,60})", text)
    if len(names) >= 1:
        result["buyerName"] = names[0]
    if len(names) >= 2:
        result["sellerName"] = names[1]
    return result


def ofd_extract_invoice(input_path: str, output: str | None = None) -> dict[str, Any]:
    """Extract structured Chinese e-invoice fields from an OFD invoice file."""
    source = require_file(input_path, "OFD invoice input")
    target = require_output(output, [source]) if output else None

    fields: dict[str, Any] = {
        "file": source.name,
        "path": str(source),
        "invoiceType": "",
        "invoiceCode": "",
        "invoiceNumber": "",
        "issueDate": "",
        "buyerName": "",
        "buyerTaxId": "",
        "sellerName": "",
        "sellerTaxId": "",
        "itemName": "",
        "amountExclTax": None,
        "taxAmount": None,
        "totalAmount": None,
        "checkCode": "",
        "remarks": "",
        "sourceLayer": [],
    }

    with _open_ofd(source) as archive:
        struct = _ofd_structure(archive)

        # Layer 1: Embedded XML attachments (highest fidelity, e.g. original_invoice.xml)
        for att in struct["attachments"]:
            if att["path"].lower().endswith(".xml") or att["format"].lower() == "xml":
                entry_name = _find_entry(archive, att["path"])
                if entry_name is not None:
                    xml_fields = _parse_invoice_xml(archive.read(entry_name))
                    if xml_fields:
                        fields["sourceLayer"].append(f"attachment:{att['name']}")
                        for k, v in xml_fields.items():
                            if not fields.get(k):
                                fields[k] = v

        # Layer 2: DocInfo CustomDatas & Title
        custom = struct["customDatas"]
        custom_map = {
            "发票类型": "invoiceType",
            "票种": "invoiceType",
            "发票代码": "invoiceCode",
            "发票号码": "invoiceNumber",
            "开票日期": "issueDate",
            "购买方名称": "buyerName",
            "购买方纳税人识别号": "buyerTaxId",
            "销售方名称": "sellerName",
            "销售方纳税人识别号": "sellerTaxId",
            "合计金额": "amountExclTax",
            "合计税额": "taxAmount",
            "价税合计": "totalAmount",
            "校验码": "checkCode",
            "备注": "remarks",
            "货物或应税劳务名称": "itemName",
        }
        doc_title = struct["docInfo"].get("Title", "")
        if not fields["invoiceType"] and doc_title and ("发票" in doc_title or "客票" in doc_title or "行程单" in doc_title):
            fields["invoiceType"] = doc_title
        used_custom = False
        for cn_key, target_key in custom_map.items():
            if cn_key in custom and custom[cn_key] and not fields.get(target_key):
                fields[target_key] = custom[cn_key]
                used_custom = True
        if used_custom:
            fields["sourceLayer"].append("customDatas")

        # Layer 3: Page text fallback (includes TemplatePage labels)
        all_text = "\n".join(
            _extract_page_text(archive, p, struct["templatePages"])[0]
            for p in struct["pages"]
        )
        text_fields = _parse_invoice_from_text(all_text)
        used_text = False
        for k, v in text_fields.items():
            if not fields.get(k):
                fields[k] = v
                used_text = True
        if used_text:
            fields["sourceLayer"].append("pageText")

    # Normalize money fields using Decimal to avoid floating-point drift
    dec_values: dict[str, Decimal | None] = {}
    for money_key in ("amountExclTax", "taxAmount", "totalAmount"):
        raw_val = fields.get(money_key)
        dec = _parse_money(raw_val) if isinstance(raw_val, str) else (
            Decimal(str(raw_val)) if isinstance(raw_val, (int, float, Decimal)) else None
        )
        dec_values[money_key] = dec
    if (
        dec_values["totalAmount"] is None
        and dec_values["amountExclTax"] is not None
        and dec_values["taxAmount"] is not None
    ):
        dec_values["totalAmount"] = dec_values["amountExclTax"] + dec_values["taxAmount"]
    for money_key, dec in dec_values.items():
        fields[money_key] = float(dec.quantize(Decimal("0.01"))) if dec is not None else None

    warnings: list[str] = []
    if "pageText" in fields["sourceLayer"] and not any(
        layer.startswith("attachment:") or layer == "customDatas" for layer in fields["sourceLayer"]
    ):
        warnings.append("发票字段仅来自页面文本启发式提取，请人工核对购销方名称与金额。")

    corroborating = sum(
        1
        for flag in (
            bool(fields["issueDate"]),
            fields["totalAmount"] is not None,
            bool(fields["buyerName"] or fields["sellerName"]),
            bool(fields["invoiceCode"]),
        )
        if flag
    )
    fields["recognized"] = bool(fields["invoiceNumber"]) and corroborating >= 1
    if warnings:
        fields["warnings"] = warnings
    result = {"operation": "ofd-extract-invoice", **fields}
    if target is not None:
        atomic_target(
            target,
            lambda path: path.write_text(
                json.dumps(result, ensure_ascii=False, indent=2),
                encoding="utf-8",
            ),
            ".json",
        )
        result["output"] = str(target)
    return result


def ofd_batch_invoices(
    inputs: list[str],
    output: str,
    *,
    recursive: bool = False,
) -> dict[str, Any]:
    """Batch-extract OFD invoices from folders/files into a styled Excel ledger with duplicate detection."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    ofd_files: list[Path] = []
    for raw in inputs:
        p = Path(raw).expanduser().resolve()
        if p.is_dir():
            iterator = p.rglob("*") if recursive else p.iterdir()
            ofd_files.extend(
                sorted(f for f in iterator if f.is_file() and f.suffix.lower() == ".ofd")
            )
        elif p.is_file():
            ofd_files.append(p)
        else:
            raise OfdToolError(f"input path does not exist: {p}")

    # Deduplicate input paths while preserving order
    unique_files = list(dict.fromkeys(ofd_files))
    if not unique_files:
        raise OfdToolError("no .ofd files found in the specified inputs")
    target = require_output(output, unique_files)

    records: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    unrecognized_files: list[str] = []
    seen_numbers: dict[str, list[str]] = {}

    for ofd_file in unique_files:
        try:
            rec = ofd_extract_invoice(str(ofd_file))
            records.append(rec)
            if not rec.get("recognized"):
                unrecognized_files.append(ofd_file.name)
            inv_key = f"{rec.get('invoiceCode', '')}:{rec.get('invoiceNumber', '')}".strip(":")
            if inv_key:
                seen_numbers.setdefault(inv_key, []).append(ofd_file.name)
        except Exception as exc:
            errors.append({"file": str(ofd_file), "error": str(exc)})

    duplicates = {
        key: files for key, files in seen_numbers.items() if len(files) > 1
    }

    wb = Workbook()
    ws = wb.active
    ws.title = "发票汇总台账"
    thin = Side(border_style="thin", color="D0D7DE")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    header_fill = PatternFill("solid", fgColor="1F4E78")
    header_font = Font(bold=True, color="FFFFFF")
    dup_fill = PatternFill("solid", fgColor="FCE8E6")
    warn_fill = PatternFill("solid", fgColor="FEF7E0")
    total_fill = PatternFill("solid", fgColor="F0F4F8")
    bold_font = Font(bold=True)

    columns = [
        ("文件名", "file"),
        ("发票类型", "invoiceType"),
        ("发票代码", "invoiceCode"),
        ("发票号码", "invoiceNumber"),
        ("开票日期", "issueDate"),
        ("购买方名称", "buyerName"),
        ("购买方税号", "buyerTaxId"),
        ("销售方名称", "sellerName"),
        ("销售方税号", "sellerTaxId"),
        ("货物或服务名称", "itemName"),
        ("不含税金额", "amountExclTax"),
        ("税额", "taxAmount"),
        ("价税合计", "totalAmount"),
        ("状态提示", "_status"),
        ("备注", "remarks"),
    ]
    for c_idx, (label, _key) in enumerate(columns, 1):
        cell = ws.cell(1, c_idx, label)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center")
        cell.border = border

    sum_excl = Decimal("0.00")
    sum_tax = Decimal("0.00")
    sum_total = Decimal("0.00")
    for r_idx, rec in enumerate(records, 2):
        inv_key = f"{rec.get('invoiceCode', '')}:{rec.get('invoiceNumber', '')}".strip(":")
        is_dup = inv_key in duplicates
        is_unrecognized = not rec.get("recognized")
        if isinstance(rec.get("amountExclTax"), (int, float)):
            sum_excl += Decimal(str(rec["amountExclTax"]))
        if isinstance(rec.get("taxAmount"), (int, float)):
            sum_tax += Decimal(str(rec["taxAmount"]))
        if isinstance(rec.get("totalAmount"), (int, float)):
            sum_total += Decimal(str(rec["totalAmount"]))

        status_label = "重复发票号" if is_dup else ("未识别为发票" if is_unrecognized else "")
        for c_idx, (_label, key) in enumerate(columns, 1):
            val = status_label if key == "_status" else rec.get(key)
            cell = ws.cell(r_idx, c_idx, val)
            if isinstance(val, str) and val.startswith("="):
                cell.data_type = "s"
            cell.border = border
            if key in {"amountExclTax", "taxAmount", "totalAmount"} and isinstance(val, (int, float)):
                cell.number_format = "#,##0.00"
            if is_dup:
                cell.fill = dup_fill
            elif is_unrecognized:
                cell.fill = warn_fill

    # Summary row
    total_row = len(records) + 2
    ws.cell(total_row, 1, "合计").font = bold_font
    ws.cell(total_row, 11, float(sum_excl.quantize(Decimal("0.01")))).number_format = "#,##0.00"
    ws.cell(total_row, 12, float(sum_tax.quantize(Decimal("0.01")))).number_format = "#,##0.00"
    ws.cell(total_row, 13, float(sum_total.quantize(Decimal("0.01")))).number_format = "#,##0.00"
    for c_idx in range(1, len(columns) + 1):
        cell = ws.cell(total_row, c_idx)
        cell.fill = total_fill
        cell.font = bold_font
        cell.border = border
    ws.freeze_panes = "A2"

    for c_idx in range(1, len(columns) + 1):
        letter = get_column_letter(c_idx)
        best = 12
        for r in range(1, total_row + 1):
            v = ws.cell(r, c_idx).value
            if v is not None:
                width = sum(2 if ord(ch) > 127 else 1 for ch in str(v))
                best = max(best, min(width + 4, 40))
        ws.column_dimensions[letter].width = best

    ws_alerts = wb.create_sheet("异常与重复提示")
    for c_idx, label in enumerate(["类型", "标识/文件", "说明"], 1):
        cell = ws_alerts.cell(1, c_idx, label)
        cell.fill = header_fill
        cell.font = header_font
        cell.border = border
    alert_row = 2
    for inv_key, files in duplicates.items():
        ws_alerts.cell(alert_row, 1, "重复发票").border = border
        ws_alerts.cell(alert_row, 2, inv_key).border = border
        ws_alerts.cell(alert_row, 3, f"重复出现在：{', '.join(files)}").border = border
        alert_row += 1
    for fname in unrecognized_files:
        ws_alerts.cell(alert_row, 1, "未识别为发票").border = border
        ws_alerts.cell(alert_row, 2, fname).border = border
        ws_alerts.cell(alert_row, 3, "未提取到有效发票号码或金额（可能为纯图扫描版或非发票 OFD，可先 extract-images 再用 offline-ocr 核对）").border = border
        alert_row += 1
    for err in errors:
        ws_alerts.cell(alert_row, 1, "解析失败").border = border
        ws_alerts.cell(alert_row, 2, err["file"]).border = border
        ws_alerts.cell(alert_row, 3, err["error"]).border = border
        alert_row += 1
    if alert_row == 2:
        ws_alerts.cell(2, 1, "正常")
        ws_alerts.cell(2, 2, "-")
        ws_alerts.cell(2, 3, "未发现重复发票、未识别文件或解析失败文件")

    def write(path: Path) -> None:
        wb.save(str(path))

    try:
        atomic_target(target, write, ".xlsx")
    finally:
        wb.close()

    return {
        "operation": "ofd-batch-invoices",
        "filesProcessed": len(unique_files),
        "invoicesExtracted": len(records),
        "duplicateCount": len(duplicates),
        "duplicates": duplicates,
        "unrecognizedCount": len(unrecognized_files),
        "unrecognizedFiles": unrecognized_files,
        "errorCount": len(errors),
        "errors": errors,
        "totalAmountSum": float(sum_total.quantize(Decimal("0.01"))),
        "output": str(target),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Parse GB/T 33190 OFD documents, e-invoices, and attachments offline."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    insp = sub.add_parser("inspect")
    insp.add_argument("--input", required=True)

    txt = sub.add_parser("extract-text")
    txt.add_argument("--input", required=True)
    txt.add_argument("--output", required=True)
    txt.add_argument("--format", dest="fmt", choices=["txt", "json"], default="txt")

    inv = sub.add_parser("extract-invoice")
    inv.add_argument("--input", required=True)
    inv.add_argument("--output")

    batch = sub.add_parser("batch-invoices")
    batch.add_argument("--output", required=True)
    batch.add_argument("--recursive", action="store_true")
    batch.add_argument("inputs", nargs="+")

    att = sub.add_parser("extract-attachments")
    att.add_argument("--input", required=True)
    att.add_argument("--output-dir", required=True)

    imgs = sub.add_parser("extract-images")
    imgs.add_argument("--input", required=True)
    imgs.add_argument("--output-dir", required=True)
    imgs.add_argument("--pages", help="Optional 1-based page selection, e.g. 1,3-5")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "inspect":
            result = ofd_inspect(args.input)
        elif args.command == "extract-text":
            result = ofd_extract_text(args.input, args.output, fmt=args.fmt)
        elif args.command == "extract-invoice":
            result = ofd_extract_invoice(args.input, args.output)
        elif args.command == "batch-invoices":
            result = ofd_batch_invoices(args.inputs, args.output, recursive=args.recursive)
        elif args.command == "extract-images":
            result = ofd_extract_images(args.input, args.output_dir, pages=args.pages)
        else:
            result = ofd_extract_attachments(args.input, args.output_dir)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (OfdToolError, FileNotFoundError, ValueError) as error:
        print(f"ofd-tools: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
