---
name: doc-search
description: Inventory a local folder and build an incremental offline full-text index (SQLite FTS5) across DOCX/XLSX/PPTX/PDF/OFD/EML/TXT/CSV files, returning hits with file and page/sheet/paragraph locations; also unpacks local .eml emails and their attachments.
---

# 本地文档检索

当用户需要在一个包含大量 Word、Excel、PowerPoint、PDF、OFD、TXT/CSV 或 `.eml` 邮件的本地文件夹中，**盘点文件清单、跨文件检索关键词并定位出处，或批量解包邮件附件**时使用本技能。

固定脚本必须使用本技能末尾由能力中心注入的独立 Python 解释器（`$DSH_PYTHON`）。该环境继承 DSH 随包的 `python-docx`、`openpyxl`、`python-pptx`，并额外安装固定版本 `pypdf 7.1.0`。全文检索使用 Python 标准库 `sqlite3` 的 FTS5 扩展；若当前解释器的 SQLite 未启用 FTS5，`index` 会直接报错，不做降级。不访问网络，不修改源文件。

## 安全约束

- 源文件夹只读。所有导出（清单 `.xlsx`、邮件汇总 `.xlsx`、邮件解包目录）必须是全新路径或空目录。
- **索引库会保存被索引文件的全文。** 只放在用户有权限、受控的工作目录，不要放在共享盘或源文件夹内；用完后可直接删除该 `.sqlite` 文件（同目录的 `-wal`、`-shm` 一并删除）。
- 纯扫描 PDF（无文字层）和纯图片 OFD 会出现在 `scannedFilesLikely` 中。不得臆测其内容；需要时先用 `offline-ocr` 识别，把识别结果保存为 `.txt` 放回文件夹后重新 `index`。
- 加密 PDF 跳过并在清单备注中标出。

## 固定命令

下面以 `$DOC_SEARCH_SKILL` 表示本技能安装目录。Windows 使用 PowerShell 写法，含空格的路径要加引号：

```powershell
& $DSH_PYTHON -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" inventory --dir "./资料" --output "./文件清单.xlsx"
& $DSH_PYTHON -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" index --dir "./资料" --db "./work/index.sqlite"
& $DSH_PYTHON -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" query --db "./work/index.sqlite" --query "验收 第一阶段" --limit 20
& $DSH_PYTHON -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" query --db "./work/index.sqlite" --query "接口" --ext ".docx,.pdf"
& $DSH_PYTHON -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" extract-emails --output-dir "./邮件解包" --excel "./邮件汇总.xlsx" "./资料"
```

```sh
"$DSH_PYTHON" -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" inventory --dir ./docs --output ./inventory.xlsx
"$DSH_PYTHON" -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" index --dir ./docs --db ./work/index.sqlite
"$DSH_PYTHON" -s "$DOC_SEARCH_SKILL/scripts/doc_search.py" query --db ./work/index.sqlite --query "验收 第一阶段"
```

## 检索规则与限制

- 以空格分隔的多个词按“同时包含”匹配；中文词按短语匹配。单个汉字（如“股”）单独作为一个词时也能匹配。
- `index` 是增量的：按文件大小和修改时间跳过未变化的文件，并清理已删除或已修改文件的旧索引。
- 回答问题时引用 `query` 返回的相对路径和位置（如 `Paragraph 12`、`Sheet:进度表 Rows 1-25`、`Page 3`），不要凭记忆补充命中之外的内容。
- 只支持 `.eml`，不支持 Outlook `.msg`。Excel 读取公式缓存值；没有缓存值的公式单元格不会被检索到。
- `inventory` 会对每个文件计算 SHA-256 并解析 Office/PDF/OFD 页数，大文件夹耗时较长。
