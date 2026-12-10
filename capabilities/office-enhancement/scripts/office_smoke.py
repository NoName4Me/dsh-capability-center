#!/usr/bin/env python3
"""Fixed local smoke test for DSH's pinned Office Python environment."""

from __future__ import annotations

import base64
import importlib.metadata
import json
import tempfile
from pathlib import Path

from office_excel import excel_audit, excel_reconcile, excel_split_by_column
from office_pdf import pdf_extract_tables, pdf_paginate, pdf_watermark
from office_tools import (
    OfficeToolError,
    docx_fill,
    docx_replace,
    excel_combine,
    excel_compare_by_key,
    excel_dedupe,
    excel_split_sheets,
    pdf_extract_pages,
    pdf_extract_text,
    pdf_merge,
    pdf_rotate,
    pdf_split,
    pptx_fill,
)
from office_compare import docx_compare
from office_word import docx_qa


EXPECTED = {
    "python-docx": "1.2.0",
    "openpyxl": "3.1.5",
    "python-pptx": "1.0.2",
    "pypdf": "7.1.0",
}

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk"
    "+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


def verify_versions() -> dict[str, str]:
    actual: dict[str, str] = {}
    for distribution, expected in EXPECTED.items():
        version = importlib.metadata.version(distribution)
        if version != expected:
            raise RuntimeError(
                f"{distribution} version {version} does not match fixed {expected}"
            )
        actual[distribution] = version
    return actual


def verify_all_operations(root: Path) -> dict[str, int]:
    from docx import Document
    from openpyxl import Workbook, load_workbook
    from pptx import Presentation
    from pypdf import PdfReader, PdfWriter

    input_dir = root / "input"
    output_dir = root / "output"
    input_dir.mkdir()
    output_dir.mkdir()

    pdf_a = input_dir / "a.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    with pdf_a.open("wb") as handle:
        writer.write(handle)
    pdf_b = input_dir / "b.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    with pdf_b.open("wb") as handle:
        writer.write(handle)
    merged = output_dir / "merged.pdf"
    merge_res = pdf_merge([str(pdf_a), str(pdf_b)], str(merged), bookmarks=True)
    if len(PdfReader(str(merged)).pages) != 2 or len(merge_res.get("bookmarks", [])) != 2:
        raise RuntimeError("PDF merge did not produce two pages with bookmarks")
    watermarked = output_dir / "watermarked.pdf"
    pdf_watermark(str(merged), str(watermarked), "INTERNAL", tile=True)
    paginated = output_dir / "paginated.pdf"
    pdf_paginate(str(watermarked), str(paginated), fmt="Page {page} / {total}")
    pdf_extract_tables(str(paginated), str(output_dir / "pdf-tables.json"), fmt="json")
    extracted = output_dir / "extracted.pdf"
    pdf_extract_pages(str(merged), str(extracted), "2")
    rotated = output_dir / "rotated.pdf"
    pdf_rotate(str(extracted), str(rotated), "1", 90)
    split_dir = output_dir / "split"
    pdf_split(str(merged), str(split_dir))
    pdf_extract_text(str(merged), str(output_dir / "text.txt"))
    encrypted_pdf = input_dir / "encrypted.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt("secret")
    with encrypted_pdf.open("wb") as handle:
        writer.write(handle)
    try:
        pdf_rotate(
            str(encrypted_pdf),
            str(output_dir / "encrypted-rotated.pdf"),
            "1",
            90,
        )
    except OfficeToolError as error:
        if "encrypted PDF" not in str(error):
            raise RuntimeError(f"unexpected encrypted PDF error: {error}") from error
    else:
        raise RuntimeError("encrypted PDF was accepted")

    data = input_dir / "data.json"
    data.write_text(json.dumps({"name": "DSH", "team": "Office"}), encoding="utf-8")
    docx_template = input_dir / "template.docx"
    document = Document()
    document.add_paragraph("Hello {{name}}")
    document.add_paragraph("DSH DSH")
    table = document.add_table(rows=1, cols=1)
    table.cell(0, 0).text = "{{team}}"
    document.sections[0].header.paragraphs[0].text = "{{name}}"
    document.sections[0].footer.paragraphs[0].text = "{{team}}"
    document.save(docx_template)
    filled_docx = output_dir / "filled.docx"
    docx_fill(str(docx_template), str(filled_docx), str(data))
    replaced_docx = output_dir / "replaced.docx"
    replacement = docx_replace(str(filled_docx), str(replaced_docx), "DSH", "DSH Office")
    replaced_body = "\n".join(
        paragraph.text for paragraph in Document(str(replaced_docx)).paragraphs
    )
    if replacement["replacements"] != 4 or "DSH Office DSH Office" not in replaced_body:
        raise RuntimeError("DOCX replacement did not handle repeated expanded matches")
    redline_docx = output_dir / "redline.docx"
    redline = docx_compare(str(filled_docx), str(replaced_docx), str(redline_docx), engine="python")
    if not redline["hasChanges"]:
        raise RuntimeError("DOCX compare did not detect expected changes")
    qa_result = docx_qa(str(replaced_docx))
    if qa_result["paragraphsScanned"] < 1:
        raise RuntimeError("DOCX QA did not scan paragraphs")

    left = input_dir / "left.xlsx"
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Data"
    sheet.append(["key", "name", "amount"])
    sheet.append(["A", "Alpha", 10])
    sheet.append(["A", "Alpha duplicate", 10])
    sheet.append(["B", "Beta", 20])
    workbook.save(left)
    right = input_dir / "right.xlsx"
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Data"
    sheet.append(["key", "name", "amount"])
    sheet.append(["A", "Alpha", 10])
    sheet.append(["B", "Beta", 25])
    workbook.save(right)
    excel_dedupe(
        str(left),
        str(output_dir / "deduped.xlsx"),
        "key",
        "values",
        "Data",
        False,
    )
    deduped = output_dir / "deduped.xlsx"
    excel_compare_by_key(
        str(deduped),
        str(right),
        str(output_dir / "comparison.xlsx"),
        "key",
        "values",
        "Deduplicated",
        "Data",
    )
    excel_combine(
        [str(left), str(right)],
        str(output_dir / "combined.xlsx"),
        "values",
        "Data",
        False,
    )
    excel_split_sheets(
        str(left),
        str(output_dir / "sheets"),
        "Data",
        "formulas",
    )
    audit_res = excel_audit(str(left))
    if audit_res["sheetsAudited"] != 1:
        raise RuntimeError("XLSX audit did not inspect sheet")
    split_col_res = excel_split_by_column(str(left), "key", str(output_dir / "by-key"))
    if split_col_res["groupCount"] != 2:
        raise RuntimeError("XLSX split-by-column did not produce two groups")
    reconcile_res = excel_reconcile(
        str(deduped),
        str(right),
        str(output_dir / "reconcile.xlsx"),
        "key",
        left_sheet="Deduplicated",
        right_sheet="Data",
    )
    if reconcile_res["changedRows"] != 1:
        raise RuntimeError("XLSX reconcile did not report changed row")
    combined_book = load_workbook(output_dir / "combined.xlsx", read_only=True)
    try:
        combined_rows = combined_book.active.max_row
    finally:
        combined_book.close()
    if combined_rows != 6:
        raise RuntimeError("XLSX combine did not retain expected rows")

    image = input_dir / "pixel.png"
    image.write_bytes(PNG)
    pptx_data = input_dir / "pptx.json"
    pptx_data.write_text(
        json.dumps({"title": "DSH", "logo": {"image": str(image)}}),
        encoding="utf-8",
    )
    template = input_dir / "template.pptx"
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[6])
    textbox = slide.shapes.add_textbox(0, 0, 2_000_000, 500_000)
    textbox.text = "{{title}}"
    imagebox = slide.shapes.add_textbox(0, 600_000, 2_000_000, 2_000_000)
    imagebox.text = "{{logo}}"
    presentation.save(template)
    pptx_fill(str(template), str(output_dir / "filled.pptx"), str(pptx_data))
    if len(Presentation(str(output_dir / "filled.pptx")).slides) != 1:
        raise RuntimeError("PPTX operation did not preserve slide count")

    comparison_book = load_workbook(output_dir / "comparison.xlsx", read_only=True)
    try:
        comparison_rows = comparison_book.active.max_row
        if comparison_rows < 2:
            raise RuntimeError("XLSX comparison produced no meaningful difference")
    finally:
        comparison_book.close()
    summary = {
        "pdfPages": len(PdfReader(str(merged)).pages),
        "docxParagraphs": len(Document(str(replaced_docx)).paragraphs),
        "xlsxDiffRows": comparison_rows,
        "pptxSlides": len(Presentation(str(output_dir / "filled.pptx")).slides),
    }
    return summary


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="dsh-office-smoke-") as temporary:
        result = {
            "packages": verify_versions(),
            "operations": verify_all_operations(Path(temporary)),
        }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
