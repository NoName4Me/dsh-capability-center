#!/usr/bin/env python3
"""Self-contained smoke test for the offline OFD skill."""

from __future__ import annotations

import base64
import json
import tempfile
import zipfile
from pathlib import Path

from ofd_tools import (
    ofd_batch_invoices,
    ofd_extract_attachments,
    ofd_extract_images,
    ofd_extract_invoice,
    ofd_extract_text,
    ofd_inspect,
)

TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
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


def create_shudian_ofd(path: Path) -> None:
    """Create a fully-digitalized (数电票) OFD fixture with 20-digit EIid and no InvoiceCode."""
    ofd_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" Version="1.1" DocType="OFD">
  <ofd:DocBody>
    <ofd:DocInfo><ofd:Title>电子发票（普通发票）</ofd:Title></ofd:DocInfo>
    <ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot>
  </ofd:DocBody>
</ofd:OFD>"""
    doc_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>
  <ofd:Attachments>Attachs/Attachments.xml</ofd:Attachments>
</ofd:Document>"""
    page_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016"><ofd:Content><ofd:Layer ID="1"/></ofd:Content></ofd:Page>"""
    att_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Attachments xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Attachment ID="1" Name="e_invoice.xml" Format="XML"><ofd:FileLoc>e_invoice.xml</ofd:FileLoc></ofd:Attachment>
</ofd:Attachments>"""
    shudian_xml = """<?xml version="1.0" encoding="UTF-8"?>
<EInvoice>
  <Header><EIid>26112000000123456789</EIid></Header>
  <EInvoiceData>
    <SellerInformation><SellerIdNum>91110105MA00SD001X</SellerIdNum><SellerName>数电销方有限公司</SellerName></SellerInformation>
    <BuyerInformation><BuyerIdNum>911100007109254543</BuyerIdNum><BuyerName>数电购方有限公司</BuyerName></BuyerInformation>
    <BasicInformation>
      <TotalAmWithoutTax>500.00</TotalAmWithoutTax>
      <TotalTaxAm>30.00</TotalTaxAm>
      <TotalTax-includedAmount>530.00</TotalTax-includedAmount>
      <RequestTime>2026-07-01</RequestTime>
    </BasicInformation>
    <IssuItemInformation><ItemName>*云服务*算力租赁</ItemName></IssuItemInformation>
  </EInvoiceData>
</EInvoice>"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("OFD.xml", ofd_xml)
        zf.writestr("Doc_0/Document.xml", doc_xml)
        zf.writestr("Doc_0/Pages/Page_0/Content.xml", page_xml)
        zf.writestr("Doc_0/Attachs/Attachments.xml", att_xml)
        zf.writestr("Doc_0/Attachs/e_invoice.xml", shudian_xml)


def create_scanned_ofd(path: Path) -> None:
    """Create an image-only scanned OFD fixture to test scannedPagesLikely + extract-images."""
    ofd_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" Version="1.1" DocType="OFD">
  <ofd:DocBody><ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot></ofd:DocBody>
</ofd:OFD>"""
    doc_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:CommonData><ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData>
  <ofd:Pages><ofd:Page ID="1" BaseLoc="Pages/Page_0/Content.xml"/></ofd:Pages>
</ofd:Document>"""
    pub_res = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res">
  <ofd:MultiMedias>
    <ofd:MultiMedia ID="5" Type="Image" Format="PNG"><ofd:MediaFile>scan1.png</ofd:MediaFile></ofd:MultiMedia>
  </ofd:MultiMedias>
</ofd:Res>"""
    page_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Content><ofd:Layer ID="1"><ofd:ImageObject ID="9" Boundary="0 0 210 297" ResourceID="5"/></ofd:Layer></ofd:Content>
</ofd:Page>"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("OFD.xml", ofd_xml)
        zf.writestr("Doc_0/Document.xml", doc_xml)
        zf.writestr("Doc_0/PublicRes.xml", pub_res)
        zf.writestr("Doc_0/Res/scan1.png", TINY_PNG)
        zf.writestr("Doc_0/Pages/Page_0/Content.xml", page_xml)


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="dsh-ofd-smoke-") as td:
        root = Path(td)
        batch_dir = root / "invoices"
        batch_dir.mkdir()
        inv1 = batch_dir / "inv1.ofd"
        inv2 = batch_dir / "inv2.OFD"
        inv_dup = batch_dir / "inv1_copy.ofd"
        inv_sd = batch_dir / "shudian.ofd"
        scanned = batch_dir / "scanned.ofd"
        create_sample_ofd(inv1, invoice_no="26110001", amount="1000.00", tax="60.00", total="1060.00")
        create_sample_ofd(inv2, invoice_no="26110002", amount="2000.00", tax="120.00", total="2120.00")
        create_sample_ofd(inv_dup, invoice_no="26110001", amount="1000.00", tax="60.00", total="1060.00")
        create_shudian_ofd(inv_sd)
        create_scanned_ofd(scanned)

        insp = ofd_inspect(str(inv1))
        txt = ofd_extract_text(str(inv1), str(root / "out.txt"))
        inv = ofd_extract_invoice(str(inv1))
        sd_inv = ofd_extract_invoice(str(inv_sd))
        att = ofd_extract_attachments(str(inv1), str(root / "atts"))
        scan_txt = ofd_extract_text(str(scanned), str(root / "scan.txt"))
        imgs = ofd_extract_images(str(scanned), str(root / "imgs"))
        batch = ofd_batch_invoices([str(batch_dir)], str(root / "ledger.xlsx"))
        if insp["pages"] != 1 or txt["characters"] < 10:
            raise RuntimeError("OFD text/inspect check failed")
        if inv["invoiceNumber"] != "26110001" or inv["totalAmount"] != 1060.0:
            raise RuntimeError("OFD invoice field extraction failed")
        if (
            sd_inv["invoiceNumber"] != "26112000000123456789"
            or sd_inv["totalAmount"] != 530.0
            or sd_inv["sellerTaxId"] != "91110105MA00SD001X"
            or sd_inv["recognized"] is not True
        ):
            raise RuntimeError(f"数电票 OFD extraction failed: {sd_inv}")
        if scan_txt["scannedPagesLikely"] != [1] or "nextStepHint" not in scan_txt:
            raise RuntimeError(f"Scanned OFD detection failed: {scan_txt}")
        if imgs["count"] != 1 or imgs["ocrReadyCount"] != 1:
            raise RuntimeError(f"OFD extract-images failed: {imgs}")
        if (
            att["count"] != 1
            or batch["filesProcessed"] != 5
            or batch["duplicateCount"] != 1
            or batch["unrecognizedCount"] != 1
        ):
            raise RuntimeError(f"OFD batch/duplicate/unrecognized check failed: {batch}")
        print(
            json.dumps(
                {
                    "ok": True,
                    "pages": insp["pages"],
                    "invoiceNumber": inv["invoiceNumber"],
                    "shudianNumber": sd_inv["invoiceNumber"],
                    "extractedImages": imgs["count"],
                    "batchTotal": batch["totalAmountSum"],
                    "duplicatesDetected": batch["duplicateCount"],
                    "unrecognizedDetected": batch["unrecognizedCount"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
