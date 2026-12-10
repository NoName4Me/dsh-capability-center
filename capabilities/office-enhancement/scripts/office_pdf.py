#!/usr/bin/env python3
"""PDF utilities: bookmarked merge, pagination, watermarks, and heuristic table extraction."""

from __future__ import annotations

import io
import json
import os
import re
import zlib
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from office_tools import (
    OfficeToolError,
    atomic_target,
    parse_page_spec,
    require_file,
    require_output,
    require_unencrypted_pdf,
)

CJK_FONT_CANDIDATES = [
    # Windows (Win7 / Win10 / Win11)
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\msyh.ttf",
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\simsun.ttc",
    r"C:\Windows\Fonts\simfang.ttf",
    # macOS
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    # Linux
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
]

ASCII_FONT_CANDIDATES = [
    r"C:\Windows\Fonts\arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]

POSITIONS = {"bottom-center", "bottom-right", "bottom-left", "top-right", "top-center"}


def _find_font(size_px: int, *, needs_cjk: bool) -> tuple[Any, str | None]:
    """Locate a matching font; never silently fall back to an ASCII-only font for CJK text."""
    from PIL import ImageFont

    env_font = os.environ.get("CAPABILITY_CENTER_PDF_FONT", "").strip()
    candidates = ([env_font] if env_font else []) + (
        CJK_FONT_CANDIDATES if needs_cjk else (ASCII_FONT_CANDIDATES + CJK_FONT_CANDIDATES)
    )
    for candidate in candidates:
        if not candidate:
            continue
        path = Path(candidate)
        if not path.is_file():
            continue
        try:
            return ImageFont.truetype(str(path), size_px), None
        except OSError:
            continue
    try:
        fallback = ImageFont.load_default(size=size_px)
    except TypeError:
        fallback = ImageFont.load_default()
    warning = (
        "未找到支持中文的系统字体，中文文本可能显示异常；可通过 CAPABILITY_CENTER_PDF_FONT 指定字体路径。"
        if needs_cjk
        else "未找到系统矢量字体，已回退到默认位图字体。"
    )
    return fallback, warning


def _escape_pdf_literal(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _visible_page_geometry(page: Any) -> tuple[float, float, Any]:
    """Return (visual_width_pt, visual_height_pt, ctm) mapping visual coords onto the page's CropBox/Rotate."""
    from pypdf import Transformation

    box = page.cropbox if page.cropbox is not None else page.mediabox
    llx = float(box.left)
    lly = float(box.bottom)
    urx = float(box.right)
    ury = float(box.top)
    raw_w = max(1.0, urx - llx)
    raw_h = max(1.0, ury - lly)
    rotation = int(page.get("/Rotate", 0) or 0) % 360

    if rotation == 90:
        return raw_h, raw_w, Transformation().rotate(-90).translate(llx, ury)
    if rotation == 180:
        return raw_w, raw_h, Transformation().rotate(180).translate(urx, ury)
    if rotation == 270:
        return raw_h, raw_w, Transformation().rotate(90).translate(urx, lly)
    return raw_w, raw_h, Transformation().translate(llx, lly)


def _ascii_text_overlay_page(
    width_pt: float,
    height_pt: float,
    text: str,
    *,
    x_pt: float,
    y_pt: float,
    font_size: float,
    gray: float = 0.25,
) -> Any:
    """Create a tiny vector PDF page using built-in Helvetica for pure ASCII text."""
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

    writer = PdfWriter()
    page = writer.add_blank_page(width=width_pt, height=height_pt)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
    )
    stream = DecodedStreamObject()
    escaped = _escape_pdf_literal(text)
    stream.set_data(
        f"q {gray:.3f} g BT /F1 {font_size:.2f} Tf {x_pt:.2f} {y_pt:.2f} Td ({escaped}) Tj ET Q\n".encode(
            "ascii"
        )
    )
    page[NameObject("/Contents")] = writer._add_object(stream)
    buf = io.BytesIO()
    writer.write(buf)
    buf.seek(0)
    return PdfReader(buf).pages[0]


def _tight_image_overlay_page(
    width_pt: float,
    height_pt: float,
    image: Any,
    placements: list[tuple[float, float, float, float]],
    *,
    opacity: float = 1.0,
) -> Any:
    """Place a lossless FlateDecode white-background RGB stamp at specific rects using /BM /Multiply.

    Unlike full-page Pillow JPEG PDFs, pure white (255,255,255) stays exact (no gray haze)
    and only the tight stamp rectangle is encoded (~1-2 KB per label instead of ~34 KB).
    """
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import (
        DecodedStreamObject,
        DictionaryObject,
        EncodedStreamObject,
        FloatObject,
        NameObject,
        NumberObject,
    )

    rgb = image.convert("RGB")
    img_w, img_h = rgb.size
    compressed = zlib.compress(rgb.tobytes(), level=6)

    writer = PdfWriter()
    page = writer.add_blank_page(width=width_pt, height=height_pt)

    xobj = EncodedStreamObject()
    xobj._data = compressed
    xobj.update(
        {
            NameObject("/Type"): NameObject("/XObject"),
            NameObject("/Subtype"): NameObject("/Image"),
            NameObject("/Width"): NumberObject(img_w),
            NameObject("/Height"): NumberObject(img_h),
            NameObject("/ColorSpace"): NameObject("/DeviceRGB"),
            NameObject("/BitsPerComponent"): NumberObject(8),
            NameObject("/Filter"): NameObject("/FlateDecode"),
        }
    )
    xobj_ref = writer._add_object(xobj)

    gs = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/ExtGState"),
            NameObject("/BM"): NameObject("/Multiply"),
            NameObject("/ca"): FloatObject(opacity),
            NameObject("/CA"): FloatObject(opacity),
        }
    )
    gs_ref = writer._add_object(gs)

    page[NameObject("/Resources")] = DictionaryObject(
        {
            NameObject("/XObject"): DictionaryObject({NameObject("/ImOvl"): xobj_ref}),
            NameObject("/ExtGState"): DictionaryObject({NameObject("/GSOvl"): gs_ref}),
        }
    )

    ops = ["q /GSOvl gs"]
    for x_pt, y_pt, draw_w, draw_h in placements:
        ops.append(f"q {draw_w:.2f} 0 0 {draw_h:.2f} {x_pt:.2f} {y_pt:.2f} cm /ImOvl Do Q")
    ops.append("Q")
    stream = DecodedStreamObject()
    stream.set_data(("\n".join(ops) + "\n").encode("ascii"))
    page[NameObject("/Contents")] = writer._add_object(stream)

    buf = io.BytesIO()
    writer.write(buf)
    buf.seek(0)
    return PdfReader(buf).pages[0]


def pdf_merge_bookmarked(
    inputs: list[str],
    output: str,
    *,
    bookmarks: bool = False,
    bookmark_names: list[str] | None = None,
) -> dict[str, Any]:
    """Merge PDF files with optional automatic top-level bookmarks per source file."""
    from pypdf import PdfReader, PdfWriter

    sources = [require_file(path, "PDF input") for path in inputs]
    if len(sources) < 2:
        raise OfficeToolError("merge requires at least two PDF inputs")
    if bookmark_names is not None and len(bookmark_names) != len(sources):
        raise OfficeToolError(
            "bookmark-names count must match the number of input PDF files"
        )
    target = require_output(output, sources)
    writer = PdfWriter()
    page_count = 0
    outline_entries: list[dict[str, Any]] = []
    for idx, source in enumerate(sources):
        reader = PdfReader(str(source))
        require_unencrypted_pdf(reader, source)
        start_page = page_count
        for page in reader.pages:
            writer.add_page(page)
            page_count += 1
        if bookmarks and page_count > start_page:
            title = (
                bookmark_names[idx].strip()
                if bookmark_names is not None and bookmark_names[idx].strip()
                else source.stem
            )
            writer.add_outline_item(title, start_page)
            outline_entries.append({"title": title, "page": start_page + 1})
    if page_count < 1:
        raise OfficeToolError("merged PDF contains no pages")

    def write(path: Path) -> None:
        with path.open("wb") as handle:
            writer.write(handle)

    atomic_target(target, write, ".pdf")
    result: dict[str, Any] = {
        "operation": "pdf-merge",
        "pages": page_count,
        "output": str(target),
    }
    if bookmarks:
        result["bookmarks"] = outline_entries
    return result


def pdf_watermark(
    input_path: str,
    output: str,
    text: str,
    *,
    opacity: float = 0.18,
    angle: int = 35,
    font_size: int = 36,
    tile: bool = False,
    pages: str = "all",
) -> dict[str, Any]:
    """Stamp a single centered or tiled diagonal watermark onto PDF pages."""
    from PIL import Image, ImageDraw
    from pypdf import PdfReader, PdfWriter

    if not text.strip():
        raise OfficeToolError("watermark text cannot be empty")
    if not (0.02 <= opacity <= 1.0):
        raise OfficeToolError("opacity must be between 0.02 and 1.0")
    if not (-180 <= angle <= 180):
        raise OfficeToolError("angle must be between -180 and 180")
    if not (8 <= font_size <= 200):
        raise OfficeToolError("font-size must be between 8 and 200")

    source = require_file(input_path, "PDF input")
    target = require_output(output, [source])
    reader = PdfReader(str(source))
    require_unencrypted_pdf(reader, source)
    selected = set(parse_page_spec(pages, len(reader.pages)))

    needs_cjk = any(ord(ch) > 127 for ch in text)
    dpi = 144
    scale = dpi / 72.0
    font, font_warning = _find_font(max(12, int(round(font_size * scale))), needs_cjk=needs_cjk)

    # Render the tight rotated watermark stamp ONCE on pure white background.
    probe = Image.new("RGB", (10, 10), (255, 255, 255))
    bbox = ImageDraw.Draw(probe).textbbox((0, 0), text, font=font)
    tw = max(1, bbox[2] - bbox[0])
    th = max(1, bbox[3] - bbox[1])
    pad = 12
    stamp_rgba = Image.new("RGBA", (tw + pad * 2, th + pad * 2), (255, 255, 255, 0))
    ImageDraw.Draw(stamp_rgba).text(
        (pad - bbox[0], pad - bbox[1]), text, fill=(60, 68, 82, 255), font=font
    )
    rotated_rgba = stamp_rgba.rotate(angle, expand=True, resample=Image.Resampling.BICUBIC)
    stamp_rgb = Image.new("RGB", rotated_rgba.size, (255, 255, 255))
    stamp_rgb.paste(rotated_rgba, (0, 0), rotated_rgba)
    stamp_w_pt = rotated_rgba.size[0] / scale
    stamp_h_pt = rotated_rgba.size[1] / scale

    overlay_cache: dict[tuple[int, int], Any] = {}

    def build_overlay(vis_w: float, vis_h: float) -> Any:
        key = (round(vis_w), round(vis_h))
        if key in overlay_cache:
            return overlay_cache[key]
        placements: list[tuple[float, float, float, float]] = []
        if tile:
            step_x = max(stamp_w_pt + 48.0, vis_w / 2.2)
            step_y = max(stamp_h_pt + 54.0, vis_h / 3.2)
            row_idx = 0
            y = -stamp_h_pt * 0.25
            while y < vis_h:
                x_offset = (step_x * 0.5) if (row_idx % 2 == 1) else 0.0
                x = -stamp_w_pt * 0.25 + x_offset
                while x < vis_w:
                    placements.append((x, y, stamp_w_pt, stamp_h_pt))
                    x += step_x
                y += step_y
                row_idx += 1
        else:
            cx = (vis_w - stamp_w_pt) / 2.0
            cy = (vis_h - stamp_h_pt) / 2.0
            placements.append((cx, cy, stamp_w_pt, stamp_h_pt))
        overlay = _tight_image_overlay_page(
            vis_w, vis_h, stamp_rgb, placements, opacity=opacity
        )
        overlay_cache[key] = overlay
        return overlay

    writer = PdfWriter()
    for idx, page in enumerate(reader.pages):
        writer.add_page(page)
        if idx in selected:
            out_page = writer.pages[-1]
            vis_w, vis_h, ctm = _visible_page_geometry(out_page)
            out_page.merge_transformed_page(build_overlay(vis_w, vis_h), ctm)

    def write(path: Path) -> None:
        with path.open("wb") as handle:
            writer.write(handle)

    atomic_target(target, write, ".pdf")
    result: dict[str, Any] = {
        "operation": "pdf-watermark",
        "text": text,
        "opacity": opacity,
        "angle": angle,
        "tile": tile,
        "pagesStamped": len(selected),
        "totalPages": len(reader.pages),
        "output": str(target),
    }
    if font_warning:
        result["warnings"] = [font_warning]
    return result


def pdf_paginate(
    input_path: str,
    output: str,
    *,
    fmt: str = "第 {page} 页 / 共 {total} 页",
    position: str = "bottom-center",
    start_number: int = 1,
    font_size: int = 10,
    pages: str = "all",
) -> dict[str, Any]:
    """Stamp sequential page numbers onto PDF pages, respecting CropBox and /Rotate."""
    from PIL import Image, ImageDraw
    from pypdf import PdfReader, PdfWriter

    if position not in POSITIONS:
        raise OfficeToolError(
            f"unsupported position {position!r}; expected one of {', '.join(sorted(POSITIONS))}"
        )
    if font_size < 6 or font_size > 48:
        raise OfficeToolError("font-size must be between 6 and 48")
    if start_number < 1:
        raise OfficeToolError("start-number must be >= 1")

    source = require_file(input_path, "PDF input")
    target = require_output(output, [source])
    reader = PdfReader(str(source))
    require_unencrypted_pdf(reader, source)
    total_pages = len(reader.pages)
    selected = set(parse_page_spec(pages, total_pages))

    dpi = 144
    scale = dpi / 72.0
    cjk_font: Any = None
    font_warning: str | None = None

    writer = PdfWriter()
    for idx, page in enumerate(reader.pages):
        writer.add_page(page)
        if idx not in selected:
            continue
        out_page = writer.pages[-1]
        vis_w, vis_h, ctm = _visible_page_geometry(out_page)
        label = fmt.format(page=start_number + idx, total=total_pages + start_number - 1)
        is_ascii = all(32 <= ord(ch) < 127 for ch in label)
        margin_x = 36.0
        margin_y = 22.0

        if is_ascii:
            approx_width = len(label) * font_size * 0.52
            if position.endswith("center"):
                x_pt = max(margin_x, (vis_w - approx_width) / 2.0)
            elif position.endswith("right"):
                x_pt = max(margin_x, vis_w - margin_x - approx_width)
            else:
                x_pt = margin_x
            y_pt = (vis_h - margin_y - font_size) if position.startswith("top") else margin_y
            overlay = _ascii_text_overlay_page(
                vis_w, vis_h, label, x_pt=x_pt, y_pt=y_pt, font_size=float(font_size)
            )
        else:
            if cjk_font is None:
                cjk_font, font_warning = _find_font(
                    max(10, int(round(font_size * scale))), needs_cjk=True
                )
            probe = Image.new("RGB", (10, 10), (255, 255, 255))
            bbox = ImageDraw.Draw(probe).textbbox((0, 0), label, font=cjk_font)
            tw = max(1, bbox[2] - bbox[0])
            th = max(1, bbox[3] - bbox[1])
            pad = 4
            strip = Image.new("RGB", (tw + pad * 2, th + pad * 2), (255, 255, 255))
            ImageDraw.Draw(strip).text(
                (pad - bbox[0], pad - bbox[1]), label, fill=(55, 60, 68), font=cjk_font
            )
            draw_w = strip.size[0] / scale
            draw_h = strip.size[1] / scale
            if position.endswith("center"):
                x_pt = max(margin_x, (vis_w - draw_w) / 2.0)
            elif position.endswith("right"):
                x_pt = max(margin_x, vis_w - margin_x - draw_w)
            else:
                x_pt = margin_x
            y_pt = (vis_h - margin_y - draw_h) if position.startswith("top") else margin_y
            overlay = _tight_image_overlay_page(
                vis_w, vis_h, strip, [(x_pt, y_pt, draw_w, draw_h)], opacity=0.92
            )
        out_page.merge_transformed_page(overlay, ctm)

    def write(path: Path) -> None:
        with path.open("wb") as handle:
            writer.write(handle)

    atomic_target(target, write, ".pdf")
    result: dict[str, Any] = {
        "operation": "pdf-paginate",
        "position": position,
        "format": fmt,
        "pagesNumbered": len(selected),
        "totalPages": total_pages,
        "output": str(target),
    }
    if font_warning:
        result["warnings"] = [font_warning]
    return result


def _extract_page_table_rows(page: Any) -> tuple[list[list[str]], int]:
    """Extract aligned tabular rows from a text-layer PDF page using coordinate clustering."""
    fragments: list[tuple[float, float, str]] = []

    def visitor(text: str, cm: list[float], tm: list[float], font_dict: Any, font_size: float) -> None:
        cleaned = text.strip()
        if not cleaned:
            return
        tx = float(tm[4])
        ty = float(tm[5])
        x = float(cm[0]) * tx + float(cm[2]) * ty + float(cm[4])
        y = float(cm[1]) * tx + float(cm[3]) * ty + float(cm[5])
        fragments.append((x, y, cleaned))

    plain_text = page.extract_text(visitor_text=visitor) or ""
    non_ws_chars = len(re.sub(r"\s+", "", plain_text))
    if non_ws_chars < 6:
        return [], non_ws_chars

    fragments.sort(key=lambda item: (-round(item[1], 1), item[0]))
    lines: list[list[tuple[float, float, str]]] = []
    for frag in fragments:
        if not lines or abs(lines[-1][0][1] - frag[1]) > 3.5:
            lines.append([frag])
        else:
            lines[-1].append(frag)

    line_cells: list[list[tuple[float, str]]] = []
    for line in lines:
        line.sort(key=lambda item: item[0])
        merged: list[tuple[float, str]] = []
        for x, _y, text in line:
            if not merged:
                merged.append((x, text))
                continue
            prev_x, prev_text = merged[-1]
            est_width = sum(9.0 if ord(ch) > 127 else 5.2 for ch in prev_text)
            if x - (prev_x + est_width) < 10.0:
                sep = "" if (ord(prev_text[-1]) > 127 or ord(text[0]) > 127) else " "
                merged[-1] = (prev_x, prev_text + sep + text)
            else:
                merged.append((x, text))
        if len(merged) >= 2:
            line_cells.append(merged)

    if len(line_cells) >= 2:
        all_xs = sorted(x for row in line_cells for x, _ in row)
        col_anchors: list[float] = []
        for x in all_xs:
            if not col_anchors or x - col_anchors[-1] > 18.0:
                col_anchors.append(x)
            else:
                col_anchors[-1] = (col_anchors[-1] + x) / 2.0
        rows: list[list[str]] = []
        for row in line_cells:
            cells = [""] * len(col_anchors)
            for x, text in row:
                col_idx = min(range(len(col_anchors)), key=lambda i: abs(col_anchors[i] - x))
                cells[col_idx] = (cells[col_idx] + " " + text).strip() if cells[col_idx] else text
            if sum(1 for c in cells if c) >= 2:
                rows.append(cells)
        if len(rows) >= 2:
            return rows, non_ws_chars

    try:
        layout_text = page.extract_text(extraction_mode="layout") or ""
    except TypeError:
        layout_text = plain_text
    fallback_rows: list[list[str]] = []
    for raw_line in layout_text.splitlines():
        parts = [part.strip() for part in re.split(r"\s{2,}", raw_line.strip()) if part.strip()]
        if len(parts) >= 2:
            fallback_rows.append(parts)
    if len(fallback_rows) >= 2:
        max_cols = max(len(r) for r in fallback_rows)
        normalized = [r + [""] * (max_cols - len(r)) for r in fallback_rows]
        return normalized, non_ws_chars
    return [], non_ws_chars


def _table_numeric_sums(rows: list[list[str]]) -> dict[str, str]:
    """Compute column sums for numeric cells (rows 2..N) to help manual cross-checking."""
    if len(rows) < 2:
        return {}
    headers = rows[0]
    sums: dict[str, str] = {}
    max_cols = max(len(r) for r in rows)
    for col in range(max_cols):
        total = Decimal(0)
        count = 0
        for row in rows[1:]:
            if col >= len(row):
                continue
            cleaned = re.sub(r"[¥￥,\s]", "", row[col].strip())
            if not cleaned or not re.fullmatch(r"[+-]?\d+(?:\.\d+)?", cleaned):
                continue
            try:
                total += Decimal(cleaned)
                count += 1
            except InvalidOperation:
                continue
        if count >= 2:
            label = headers[col].strip() if col < len(headers) and headers[col].strip() else f"Col_{col + 1}"
            sums[label] = str(total)
    return sums


def pdf_extract_tables(
    input_path: str,
    output: str,
    *,
    pages: str = "all",
    fmt: str = "xlsx",
) -> dict[str, Any]:
    """Heuristic (experimental) extraction of aligned text-layer tables from PDF pages."""
    from pypdf import PdfReader

    if fmt not in {"xlsx", "json"}:
        raise OfficeToolError("format must be 'xlsx' or 'json'")
    source = require_file(input_path, "PDF input")
    target = require_output(output, [source])
    reader = PdfReader(str(source))
    require_unencrypted_pdf(reader, source)
    selected = parse_page_spec(pages, len(reader.pages))

    extracted_tables: list[dict[str, Any]] = []
    scanned_pages_likely: list[int] = []

    for index in selected:
        page_number = index + 1
        rows, non_ws_chars = _extract_page_table_rows(reader.pages[index])
        if non_ws_chars < 6:
            scanned_pages_likely.append(page_number)
        if rows:
            extracted_tables.append(
                {
                    "page": page_number,
                    "rows": len(rows),
                    "columns": max(len(r) for r in rows),
                    "numericColumnSums": _table_numeric_sums(rows),
                    "data": rows,
                }
            )

    summary: dict[str, Any] = {
        "operation": "pdf-extract-tables",
        "experimental": True,
        "verificationNotice": "基于 PDF 文字层坐标的启发式表格提取，可能出现跨行合并或列偏移，请对照原件核对行列数与数值列合计。",
        "format": fmt,
        "pagesScanned": len(selected),
        "tablesExtracted": len(extracted_tables),
        "tableChecks": [
            {
                "page": t["page"],
                "rows": t["rows"],
                "columns": t["columns"],
                "numericColumnSums": t["numericColumnSums"],
            }
            for t in extracted_tables
        ],
        "scannedPagesLikely": scanned_pages_likely,
        "output": str(target),
    }

    if fmt == "json":
        payload = {**summary, "tables": extracted_tables}
        atomic_target(
            target,
            lambda path: path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            ),
            ".json",
        )
    else:
        from openpyxl import Workbook
        from openpyxl.styles import Border, Font, PatternFill, Side

        wb = Workbook()
        ws_summary = wb.active
        ws_summary.title = "提取摘要与核对"
        header_fill = PatternFill("solid", fgColor="1F4E78")
        header_font = Font(bold=True, color="FFFFFF")
        thin = Side(border_style="thin", color="D0D7DE")
        border = Border(left=thin, right=thin, top=thin, bottom=thin)

        ws_summary.append(["提示", summary["verificationNotice"]])
        ws_summary.append(["来源文件", source.name])
        ws_summary.append(["扫描页数", len(selected)])
        ws_summary.append(["提取表格数", len(extracted_tables)])
        ws_summary.append(
            [
                "疑似扫描页（建议走 offline-ocr）",
                ", ".join(str(p) for p in scanned_pages_likely) if scanned_pages_likely else "无",
            ]
        )

        for idx, table in enumerate(extracted_tables, 1):
            ws = wb.create_sheet(f"Page_{table['page']}_T{idx}"[:31])
            for r_idx, row in enumerate(table["data"], 1):
                for c_idx, val in enumerate(row, 1):
                    cell = ws.cell(r_idx, c_idx, val)
                    if isinstance(val, str) and val.startswith("="):
                        cell.data_type = "s"
                    cell.border = border
                    if r_idx == 1:
                        cell.fill = header_fill
                        cell.font = header_font
            ws.freeze_panes = "A2"

        def write(path: Path) -> None:
            wb.save(str(path))

        try:
            atomic_target(target, write, ".xlsx")
        finally:
            wb.close()

    return summary
