---
name: ofd-tools
description: Parse GB/T 33190 OFD documents, embedded attachments, and e-invoice fields offline, and batch-export OFD invoices into an Excel summary with duplicate detection.
---

# OFD 文档与发票

当用户需要离线读取 `.ofd`（GB/T 33190）文件、提取正文或内嵌附件、提取 OFD 电子发票字段，或把一个文件夹内的多张 OFD 发票汇总为 Excel 表格时使用本技能。

本技能为纯 Python 实现，不创建独立虚拟环境；调用 `load_workspace_dependencies` 获取 DSH 随包 Python 解释器（`$DSH_PYTHON`，复用随包 `openpyxl` 与标准库 `zipfile`/`xml`）。不访问网络，不覆盖源文件。

## 安全约束

- 输入 `.ofd` 文件只读，所有输出（`.txt`、`.json`、`.xlsx`、解包附件目录）必须为全新路径。
- 拒绝容器内路径穿越和超大 XML/附件；不执行任何脚本或宏。
- 如 `extract-text` 返回 `scannedPagesLikely` 非空，说明对应页面缺少正文文字对象且包含图片对象（疑似扫描/纯图版式），应明确告知用户并改用 `offline-ocr`。
- 若 `extract-invoice` 返回 `warnings`（例如仅依靠页面文本启发式匹配，未读取到结构化发票 XML 或 `CustomDatas`），须提示用户人工核对购销方名称和金额；不同税控/数电票模板应在目标机用真实样本确认。

## 固定命令

下面以 `$OFD_SKILL` 表示本技能安装目录（Windows 下对含空格路径加引号）：

```powershell
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" inspect --input sample.ofd
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" extract-text --input doc.ofd --output doc.txt --format txt
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" extract-invoice --input invoice.ofd --output invoice.json
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" batch-invoices --output invoices.xlsx --recursive ./invoices/
& $DSH_PYTHON -s "$OFD_SKILL/scripts/ofd_tools.py" extract-attachments --input doc.ofd --output-dir ./attachments/
```

```sh
"$DSH_PYTHON" -s "$OFD_SKILL/scripts/ofd_tools.py" inspect --input sample.ofd
"$DSH_PYTHON" -s "$OFD_SKILL/scripts/ofd_tools.py" extract-text --input doc.ofd --output doc.txt --format txt
"$DSH_PYTHON" -s "$OFD_SKILL/scripts/ofd_tools.py" batch-invoices --output invoices.xlsx --recursive ./invoices/
```

## 说明

- 解析页面正文时会一并读取页面引用的模板页（`TemplatePage`）文字对象，使模板标签与填充内容按坐标合并。
- `extract-invoice` 按优先级依次读取内嵌 XML 附件、`DocInfo/CustomDatas` 与页面正文；金额汇总使用 `Decimal` 避免浮点累积误差。
- `batch-invoices` 输出含「发票汇总台账」与「异常与重复提示」两张表的 Excel，对重复发票号标红预警。
