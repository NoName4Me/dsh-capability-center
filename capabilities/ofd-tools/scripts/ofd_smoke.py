#!/usr/bin/env python3
"""Self-contained smoke test for the offline OFD skill."""

from __future__ import annotations

import json
import tempfile
import zipfile
from pathlib import Path

from ofd_tools import (
    ofd_batch_invoices,
    ofd_extract_attachments,
    ofd_extract_invoice,
    ofd_extract_text,
    ofd_inspect,
)


def create_sample_ofd(path: Path, *, invoice_no: str, amount: str, tax: str, total: str) -> None:
    ofd_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" Version="1.1" DocType="OFD">
  <ofd:DocBody>
    <ofd:DocInfo>
      <ofd:DocID>sample-{invoice_no}</ofd:DocID>
      <ofd:Title>增值税电子普通发票</ofd:Title>
      <ofd:CustomDatas>
        <ofd:CustomData Name="发票号码">{invoice_no}</ofd:CustomData>
        <ofd:CustomData Name="开票日期">2026年06月15日</ofd:CustomData>
      </ofd:CustomDatas>
    </ofd:DocInfo>
    <ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot>
  </ofd:DocBody>
</ofd:OFD>"""
    doc_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Pages>
    <ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/>
  </ofd:Pages>
  <ofd:Attachments>Attachs/Attachments.xml</ofd:Attachments>
</ofd:Document>"""
    page_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Content>
    <ofd:Layer ID="2">
      <ofd:TextObject ID="3" Boundary="10 10 180 10">
        <ofd:TextCode X="0" Y="5">增值税电子普通发票 发票号码：{invoice_no}</ofd:TextCode>
      </ofd:TextObject>
      <ofd:TextObject ID="4" Boundary="10 25 180 10">
        <ofd:TextCode X="0" Y="5">价税合计（小写）¥{total}</ofd:TextCode>
      </ofd:TextObject>
    </ofd:Layer>
  </ofd:Content>
</ofd:Page>"""
    attachments_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Attachments xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Attachment ID="1" Name="original_invoice.xml" Format="XML">
    <ofd:FileLoc>original_invoice.xml</ofd:FileLoc>
  </ofd:Attachment>
</ofd:Attachments>"""
    invoice_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<eInvoice>
  <InvoiceCode>011002300111</InvoiceCode>
  <InvoiceNo>{invoice_no}</InvoiceNo>
  <IssueDate>2026-06-15</IssueDate>
  <BuyerName>示例采购方有限公司</BuyerName>
  <BuyerTaxID>911100007109254543</BuyerTaxID>
  <SellerName>示例销售方有限公司</SellerName>
  <SellerTaxID>91110105MA00TEST1X</SellerTaxID>
  <ItemName>*信息技术服务*软件服务费</ItemName>
  <TaxExclusiveTotalAmount>{amount}</TaxExclusiveTotalAmount>
  <TaxTotalAmount>{tax}</TaxTotalAmount>
  <TaxInclusiveTotalAmount>{total}</TaxInclusiveTotalAmount>
</eInvoice>"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("OFD.xml", ofd_xml)
        zf.writestr("Doc_0/Document.xml", doc_xml)
        zf.writestr("Doc_0/Pages/Page_0/Content.xml", page_xml)
        zf.writestr("Doc_0/Attachs/Attachments.xml", attachments_xml)
        zf.writestr("Doc_0/Attachs/original_invoice.xml", invoice_xml)


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="dsh-ofd-smoke-") as td:
        root = Path(td)
        inv1 = root / "inv1.ofd"
        inv2 = root / "inv2.ofd"
        inv_dup = root / "inv1_copy.ofd"
        create_sample_ofd(inv1, invoice_no="26110001", amount="1000.00", tax="60.00", total="1060.00")
        create_sample_ofd(inv2, invoice_no="26110002", amount="2000.00", tax="120.00", total="2120.00")
        create_sample_ofd(inv_dup, invoice_no="26110001", amount="1000.00", tax="60.00", total="1060.00")

        insp = ofd_inspect(str(inv1))
        txt = ofd_extract_text(str(inv1), str(root / "out.txt"))
        inv = ofd_extract_invoice(str(inv1))
        att = ofd_extract_attachments(str(inv1), str(root / "atts"))
        batch = ofd_batch_invoices([str(inv1), str(inv2), str(inv_dup)], str(root / "ledger.xlsx"))
        if insp["pages"] != 1 or txt["characters"] < 10:
            raise RuntimeError("OFD text/inspect check failed")
        if inv["invoiceNumber"] != "26110001" or inv["totalAmount"] != 1060.0:
            raise RuntimeError("OFD invoice field extraction failed")
        if att["count"] != 1 or batch["duplicateCount"] != 1:
            raise RuntimeError("OFD attachment or duplicate detection failed")
        print(
            json.dumps(
                {
                    "ok": True,
                    "pages": insp["pages"],
                    "invoiceNumber": inv["invoiceNumber"],
                    "batchTotal": batch["totalAmountSum"],
                    "duplicatesDetected": batch["duplicateCount"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
