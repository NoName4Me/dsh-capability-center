---
name: ofd-tools
description: Parse GB/T 33190 OFD documents, embedded attachments, page images, and e-invoice fields (including legacy VAT, fully-digitalized 数电票, and rail/air e-tickets) offline, and batch-export OFD invoices into an Excel summary with duplicate and unrecognized-file alerts.
---

# OFD 文档与发票

当用户需要离线读取 `.ofd`（GB/T 33190）文件、提取正文/内嵌附件/页内嵌图片、识别 OFD 电子发票字段（支持传统税控电子发票、数电票/全电发票及铁路/航空电子客票），或把文件夹内的多张 OFD 发票汇总为 Excel 台账时使用本技能。

本技能为纯 Python 实现，不创建独立虚拟环境；调用 `load_workspace_dependencies` 获取 DSH 随包 Python 解释器（`$DSH_PYTHON`，复用随包 `openpyxl` 与标准库 `zipfile`/`xml`）。不访问网络，不覆盖源文件。

## 安全约束

- 输入 `.ofd` 文件只读，所有输出（`.txt`、`.json`、`.xlsx`、解包附件/图片目录）必须为全新路径。
- 拒绝容器内路径穿越和超大 XML/附件/图片；不执行任何脚本或宏。
- 如 `extract-text` 返回 `scannedPagesLikely` 非空，说明对应页面为纯图/扫描版式：先用 `extract-images` 导出页内嵌图片，再将导出的 PNG/JPEG 目录直接交给 `offline-ocr` 批量识别。
- 若 `extract-invoice` 返回 `warnings`（例如仅依靠页面文本启发式匹配，未读取到结构化发票 XML 或 `CustomDatas`），须提示用户人工核对购销方名称和金额；不同税控/数电票模板应在目标机用真实样本确认。

## 固定命令

下面以 `$OFD_SKILL` 表示本技能安装目录（Windows 下对含空格路径加引号）：

```powershell
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" inspect --input sample.ofd
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" extract-text --input doc.ofd --output doc.txt --format txt
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" extract-images --input scan.ofd --output-dir ./ofd_images/
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" extract-invoice --input invoice.ofd --output invoice.json
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" batch-invoices --output invoices.xlsx --recursive ./invoices/
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" extract-attachments --input doc.ofd --output-dir ./attachments/
```

```sh
"$DSH_PYTHON" -s "$OFD_SKILL/scripts/ofd_tools.py" inspect --input sample.ofd
"$DSH_PYTHON" -s "$OFD_SKILL/scripts/ofd_tools.py" extract-text --input doc.ofd --output doc.txt --format txt
"$DSH_PYTHON" -s "$OFD_SKILL/scripts/ofd_tools.py" extract-images --input scan.ofd --output-dir ./ofd_images/ --pages 1-3
"$DSH_PYTHON" -s "$OFD_SKILL/scripts/ofd_tools.py" batch-invoices --output invoices.xlsx --recursive ./invoices/
```

## 说明

- 解析页面正文时会一并读取页面引用的模板页（`TemplatePage`）文字对象，使模板标签与填充内容按坐标合并。
- `extract-invoice` 按优先级依次读取内嵌 XML 附件（兼容传统税控 XML、数电票 `EIid`/`TotalAmWithoutTax`/`TotalTax-includedAmount` 及客票字段）、`DocInfo/CustomDatas` 与页面正文；金额汇总使用 `Decimal` 避免浮点累积误差。
- `batch-invoices` 大小写不敏感扫描 `.ofd`/`.OFD` 文件，输出含「发票汇总台账」与「异常与重复提示」两张表的 Excel，对重复发票号标红预警、对未识别为发票的文件（如纯图扫描版）标黄并在异常表中列出。
- `extract-images` 按页导出内嵌图片（支持 `--pages 1,3-5`）并标记 `ocrReady`，方便与 `offline-ocr` 衔接处理扫描版 OFD。
