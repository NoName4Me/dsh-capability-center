#!/usr/bin/env python3
"""Self-contained smoke test for offline document inventory, FTS5 search, and EML unpacker."""

from __future__ import annotations

import email.message
import json
import os
import tempfile
from pathlib import Path

from doc_search import (
    doc_extract_emails,
    doc_index,
    doc_inventory,
    doc_query,
)


def main() -> int:
    from docx import Document
    from openpyxl import Workbook
    from pptx import Presentation
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

    with tempfile.TemporaryDirectory(prefix="dsh-doc-search-smoke-") as td:
        root = Path(td)
        folder = root / "docs"
        folder.mkdir()

        d = Document()
        d.add_paragraph("会议纪要：项目第一阶段已完成验收，A股市场数据接口下周上线。")
        d.save(folder / "01_会议纪要.docx")

        wb = Workbook()
        ws = wb.active
        ws.title = "进度表"
        ws.append(["编号", "任务", "状态"])
        ws.append(["T-01", "数据接口", "第一阶段完成"])
        wb.save(folder / "02_进度表.xlsx")

        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        tb = slide.shapes.add_textbox(0, 0, 2_000_000, 500_000)
        tb.text = "季度汇报：第一阶段目标达成率 92%"
        prs.save(folder / "03_汇报.pptx")

        wr = PdfWriter()
        pg = wr.add_blank_page(595, 842)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        pg[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): wr._add_object(font)})}
        )
        st = DecodedStreamObject()
        st.set_data(b"BT /F1 12 Tf 72 720 Td (Quarterly Interface Report T-01) Tj ET")
        pg[NameObject("/Contents")] = wr._add_object(st)
        with (folder / "04_report.pdf").open("wb") as fh:
            wr.write(fh)

        wr_scan = PdfWriter()
        wr_scan.add_blank_page(595, 842)
        with (folder / "05_扫描件.pdf").open("wb") as fh:
            wr_scan.write(fh)

        msg = email.message.EmailMessage()
        msg["Subject"] = "关于第一阶段验收的补充说明"
        msg["From"] = "alice@example.local"
        msg["To"] = "team@example.local"
        msg["Date"] = "Mon, 15 Jun 2026 09:00:00 +0800"
        msg.set_content("请查收第一阶段验收记录。")
        msg.add_attachment(b"record", maintype="application", subtype="octet-stream", filename="记录.bin")
        (folder / "06_邮件.eml").write_bytes(msg.as_bytes())

        inv = doc_inventory(str(folder), output=str(root / "inventory.xlsx"))
        db = root / "index.sqlite"
        idx1 = doc_index(str(folder), str(db))
        idx2 = doc_index(str(folder), str(db))
        q_cn = doc_query(str(db), "第一阶段")
        q_en = doc_query(str(db), "Interface Report")
        q_single = doc_query(str(db), "股")

        # Re-index after an edit: the old text must no longer match.
        d = Document()
        d.add_paragraph("会议纪要：内容已更新。")
        d.save(folder / "01_会议纪要.docx")
        st_info = (folder / "01_会议纪要.docx").stat()
        os.utime(folder / "01_会议纪要.docx", ns=(st_info.st_atime_ns, st_info.st_mtime_ns + 1_000_000_000))
        idx3 = doc_index(str(folder), str(db))
        q_stale = doc_query(str(db), "股")

        emls = doc_extract_emails([str(folder)], str(root / "emails_out"), excel_output=str(root / "emails.xlsx"))

        if inv["totalFiles"] != 6 or inv["scannedFilesLikely"] != ["05_扫描件.pdf"]:
            raise RuntimeError(f"unexpected inventory result: {inv}")
        if idx1["filesIndexed"] != 6 or idx2["filesSkippedUnchanged"] != 6 or idx3["filesIndexed"] != 1:
            raise RuntimeError("incremental indexing check failed")
        if q_cn["hitCount"] < 4 or q_en["hitCount"] != 1:
            raise RuntimeError(f"unexpected FTS5 query hits: cn={q_cn}, en={q_en}")
        if q_single["hitCount"] != 1 or q_stale["hitCount"] != 0:
            raise RuntimeError(f"single-char or stale-entry check failed: {q_single} {q_stale}")
        if emls["emailsProcessed"] != 1 or emls["attachmentsExtracted"] != 1:
            raise RuntimeError(f"unexpected email unpack result: {emls}")

        print(
            json.dumps(
                {
                    "ok": True,
                    "filesIndexed": idx1["filesIndexed"],
                    "chineseHits": q_cn["hitCount"],
                    "englishHits": q_en["hitCount"],
                    "singleCharHits": q_single["hitCount"],
                    "scannedDetected": inv["scannedFilesLikely"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
