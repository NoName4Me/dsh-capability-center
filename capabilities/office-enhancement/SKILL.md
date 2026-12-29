---
name: office-enhancement
description: Local offline PDF, Word, Excel, and PowerPoint processing (PDF merge/bookmarks/watermark/pagination/text/heuristic tables, Word compare/proofreading/template loops, Excel audit/split/reconcile, PPTX fill), using DSH bundled libraries first and an optional local Microsoft Office or WPS backend on Windows.
---

# Office 增强

当用户要求处理本机 Word、Excel、PowerPoint、PDF 或历史 `.doc/.xls/.ppt/.wps/.et/.dps/.rtf` 文件时使用本技能。固定脚本必须使用本技能末尾由能力中心注入的独立 Python 解释器（`$DSH_PYTHON`）；不要改用系统 Python、在线 `pip install` 或未声明的 shell 片段。

本技能继承 DSH `0.2.1-rc.2` 随包的 `python-docx 1.2.0`、`openpyxl 3.1.5`、`python-pptx 1.0.2`、`Pillow 12.3.0` 和 `lxml 6.1.3`，并在独立环境中安装固定版本 `pypdf 7.1.0`。DSH 原生 Office 库不会被修改。

## 与 DSH 内置 Office 技能的分工路由

不要用本技能重复造轮子；接到 Office / PDF 任务时按下面边界分工：

| 任务类型 | 优先使用 | 说明 |
|---|---|---|
| 常规新建或精细排版 Word / Excel / PPT | DSH 内置 `office-docx` / `office-xlsx` / `office-pptx` | 复杂样式、图表、批注、新建文档与演示文稿优先走内置技能 |
| 常规导出 PDF / 页面渲染 / 公式重算 | DSH 内置 `office-export-pdf` / `office-render` / `office-recalculate` | 无须启动桌面 Office/WPS，跨平台可用 |
| PDF 合并加书签、拆分、旋转、水印、页码、文本/启发式表格提取 | 本技能 `office_tools.py pdf ...` | 填补 DSH 无原生 PDF 编辑与处理脚本的空白 |
| Word 版本比对（含修订标记）、中文合规校对（大写金额/证件号/编号/占位符）、模板循环/条件填充 | 本技能 `office_tools.py docx ...` | 面向中文办公与合同/公文批处理的确定性脚本 |
| Excel 深度审计、按列保样式拆分、三表对账看板、批量合并/去重/拆表 | 本技能 `office_tools.py excel ...` | 适合台账、财务核对与按部门分发 |
| PPTX 文本与图片占位符批量填充 | 本技能 `office_tools.py pptx fill` | 在现有母版上批量替换，不重建整套演示文稿 |
| Windows 旧格式转换（`.doc/.xls/.ppt/.wps/.et/.dps/.rtf`）或源应用高保真域更新/PDF 导出 | 本技能 `office_native.py`（仅 Windows） | 仅在内置引擎无法保真或遇到旧版二进制格式时调用 |

## 安全约束

- 输入文件只读。输出必须是全新的本地路径；脚本会拒绝覆盖任何已存在文件、符号链接，以及模板、数据 JSON、图片等输入路径。
- 不猜测缺失文件、页码、工作表、列名、占位符或图片路径。冲突和歧义必须报告给用户。
- 不上传文件，不执行文档内的宏、ActiveX、嵌入脚本或外部数据刷新。
- 原生应用只在 Windows 用户会话内调用，并且只打开隔离副本、把结果写到全新输出路径。
- 对加密 PDF、宏工作簿、损坏文件、扫描件或不受支持的复杂 OOXML 特性明确报告限制。
- 操作完成后打开或重新读取输出，核对页数、行列、幻灯片数、占位符残留和文件格式。

固定脚本位于本技能 `scripts/office_tools.py`（纯本地处理）和 `scripts/office_native.py`（Windows 原生 Office/WPS 自动化）。下面以 `$OFFICE_SKILL` 表示已安装技能目录；Windows 桌面使用 PowerShell 写法，所有含空格的解释器和路径都要加引号。

## 原生应用路由与旧格式转换

简单、可复现的 PDF 和数据操作始终先使用 `office_tools.py`。Windows 上安装了可安全自动化的 Microsoft Office 或 WPS，且任务需要原生域更新、公式重算、旧格式转换（`.doc/.xls/.ppt/.wps/.et/.dps/.rtf` → `.docx/.xlsx/.pptx`）、复杂排版或源应用 PDF 导出时，才使用 `scripts/office_native.py`。

默认模式为 `auto`，可通过 `CAPABILITY_CENTER_OFFICE_BACKEND` 或 `--backend` 固定为 `builtin`、`office`、`wps`：

- `.docx/.xlsx/.pptx/.doc/.xls/.ppt/.rtf` 在 `auto` 模式下优先 Microsoft Office，不可用时尝试 WPS。
- `.wps/.et/.dps` 在 `auto` 模式下优先 WPS，不可用时尝试 Microsoft Office。
- `builtin` 表示使用 DSH 随包 Office 技能，不启动桌面应用。
- 固定后端不可用时报告原因，不把降级结果冒充为原生应用结果。

先探测当前任务需要的单个应用，不要仅凭安装目录、注册表或文件关联判断可用：

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" probe --backend auto --capability word
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" convert --input old.doc --output new.docx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" docx update-fields --input in.docx --output fields.docx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" xlsx recalculate --input in.xlsx --output calculated.xlsx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" export pdf --input in.pptx --output out.pdf
```

脚本会拒绝已有输出、宏、ActiveX 和外部数据关系，复制输入后启动应用并优先隐藏窗口，禁用交互提示、宏和链接刷新，并在成功后检查 OOXML 或 PDF 文件结构。若同类 Office/WPS 进程已经在运行，或 COM 复用到已打开文档的用户会话，脚本立即拒绝，不隐藏或退出现有应用——此时应明确告知用户当前有正在运行的 Office/WPS 窗口（为保护未保存文档已中止原生自动化），请用户保存并关闭对应应用后重试，或询问是否改用 DSH 内置技能（`office-export-pdf` / `office-recalculate`）或纯 Python 模式处理。超时会终止本次 PowerShell 进程树，不强制结束用户已有的 Office/WPS 进程。旧版二进制文件无法做完整包结构审计；遇到权限保护、模态框或自动化接口不可用时保留原文件并报告错误。探测成功不等于目标机实机已验收，`automationVerifiedOnThisHost` 在完成真实文件回归前保持 `false`。

## PDF

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf merge --bookmarks --output merged.pdf a.pdf b.pdf
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf split --input in.pdf --output-dir pages/
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-pages --input in.pdf --output picked.pdf --pages 1,3-5
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf rotate --input in.pdf --output rotated.pdf --pages 1,3 --degrees 90
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-text --input in.pdf --output text.txt
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf watermark --input in.pdf --output marked.pdf --text "内部资料" --tile --opacity 0.18
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf paginate --input in.pdf --output numbered.pdf --format "第 {page} 页 / 共 {total} 页" --position bottom-center
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-tables --input report.pdf --output tables.xlsx --format xlsx
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf merge --bookmarks --output merged.pdf a.pdf b.pdf
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-text --input in.pdf --output text.txt
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf watermark --input in.pdf --output marked.pdf --text "INTERNAL" --tile
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf paginate --input in.pdf --output numbered.pdf --format "Page {page} / {total}"
```

- 页码从 1 开始，范围闭区间。`merge --bookmarks` 按源文件名（或 `--bookmark-names`）生成顶层书签。
- `watermark` 和 `paginate` 依据页面 CropBox 与 `/Rotate` 定位；非 ASCII 文本使用本地系统字体生成无损小块叠加层，若缺失中文字体会在结果 `warnings` 中提示，可通过 `CAPABILITY_CENTER_PDF_FONT` 指定字体。打印效果需在目标环境核对。
- `extract-text` 只提取文字层，不承诺 OCR。`extract-tables` 为**实验性启发式提取**（返回 `experimental: true` 和 `tableChecks`），可能出现合并单元格错列，必须提示用户核对行列数和数值列合计；若 `scannedPagesLikely` 非空，明确告知用户这些页疑似扫描件并改用 `offline-ocr`。

## Word

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" docx compare --left v1.docx --right v2.docx --output diff.docx --engine auto --author "修订"
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" docx qa --input draft.docx --output qa.json
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" docx fill --template template.docx --output filled.docx --data values.json
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" docx replace --input in.docx --output replaced.docx --find OLD --replacement NEW
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" docx compare --left v1.docx --right v2.docx --output diff.docx --engine python
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" docx qa --input draft.docx --output qa.json
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" docx fill --template template.docx --output filled.docx --data values.json
```

- `docx compare`：`--engine auto` 在 Windows 上优先调用 Microsoft Word 原生 `CompareDocuments`（不自动选用 WPS，因 WPS 对该 COM 接口的支持未实机验证；如需尝试须显式传 `--engine wps`），不可用时回退到纯 Python 文本比对引擎并在结果 `fallbackReason` 与 `limitations` 中说明限制。纯 Python 引擎只比对正文与表格文字，不检测纯格式变更，不比对页眉/页脚/脚注/文本框；对含图片、域、超链接或书签的修改段落会保留原内容做整段删除+新增，不会丢弃对象。含未接受修订的输入会被拒绝。最终在目标 Word/WPS 中的展示效果需在目标机确认。
- `docx qa`：只读文本校对，核查中文大写金额与阿拉伯数字（含 `¥`/`RMB` 无单位写法）是否一致、18 位身份证号与统一社会信用代码校验位、常见中文/数字编号连续性以及残留占位符和括号/标点异常；可用 `--checks amounts,ids,headings,placeholders` 指定子项。
- `docx fill`：支持普通 `{{key}}`（正文、表格、页眉页脚及跨 run 占位符）、表格循环行（模板行首尾写 `{{#items}}` 与 `{{/items}}`，行内可用 `{{@index}}`）和条件段落块（独立段落写 `{{#if flag}}` / `{{#unless flag}}` 与对应闭合标签）。必须原样核对 `replacements`、`expandedTables`、`unusedKeys`、`unresolvedPlaceholders` 和 `status`；零替换直接失败，未替换占位符使状态为 `partial`。复杂域、修订记录、内容控件和排版保真需另行验证。

## Excel

`--mode` 在所有写入类 Excel 子命令中均为必填：`values` 只读取公式缓存值（无缓存则为空，不在 Python 中计算）；`formulas` 保留实际公式并把普通 `=...` 字符串继续作为文本（不刷新缓存）。`combine`、`dedupe`、`split-by-column` 会移动行，公式模式必须显式传 `--allow-formula-shift` 并在输出后检查相对引用。`compare-by-key` 和 `reconcile` 报告把公式序列化为纯文本，避免报告执行公式。

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel audit --input book.xlsx --output audit.json
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel split-by-column --input book.xlsx --column 部门 --header-row 2 --output-dir split/ --mode values
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel split-by-column --input book.xlsx --column 部门 --output-dir split/ --mode formulas --allow-formula-shift
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel reconcile --left old.xlsx --right new.xlsx --keys id --output reconcile.xlsx --mode values
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel combine --output combined.xlsx --mode values a.xlsx b.xlsx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel combine --output formulas.xlsx --mode formulas --allow-formula-shift a.xlsx b.xlsx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel compare-by-key --left old.xlsx --right new.xlsx --output diff.xlsx --keys id --mode formulas
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel dedupe --input in.xlsx --output deduped.xlsx --keys id --mode values
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel split-sheets --input in.xlsx --output-dir sheets/ --mode formulas
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" excel audit --input book.xlsx
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" excel split-by-column --input book.xlsx --column dept --output-dir split/ --mode values
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" excel reconcile --left old.xlsx --right new.xlsx --keys id --output reconcile.xlsx --mode values
```

- `audit`：只读结构检查，识别多级合并表头、公式错误（`#REF!/#DIV/0!/#VALUE!/#N/A` 等）、无缓存公式、数值列中的文本型数字、隐藏行列，并分别核对小计/合计行（自动跳过比率/单价/序号等非可加列并在 `totalCheckSkippedColumns` 中列出）。
- `split-by-column`：按指定列拆分并复制 `1..header-row` 合并表头、单元格样式、列宽、行高、冻结窗格与纸张方向/大小；合计行及分组列为空的行不猜分，记入 `skippedRows`。数据行内的合并单元格、条件格式、数据验证、图表图片及页边距/打印标题行不迁移（详见输出 `notCopied`）。
- `reconcile`：生成含「汇总看板」「明细对比」「字段变更清单」三张表的对账工作簿，对新增/移除/变动行标色并在变动单元格附旧值批注。
- `combine`、`dedupe`、`split-sheets` 生成规范化数据工作簿，不迁移样式、图表、图片、合并单元格、数据验证、批注、超链接和条件格式；需要保留这些结构时改用 DSH 内置 `office-xlsx`。公式重算请走 DSH 原生重算流程或 Windows 原生 `office_native.py xlsx recalculate`。

## PowerPoint

文本占位符使用 `{{key}}`。图片占位符在形状文本中写 `{{logo}}`，数据 JSON 中对应值为 `{"image":"/local/image.png"}`。

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pptx fill --template template.pptx --output filled.pptx --data values.json
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pptx fill --template template.pptx --output filled.pptx --data values.json
```

脚本在现有幻灯片上替换文字和图片，不重建整套演示文稿。被替换段落内的 run 级字体差异可能被收平；图片按占位形状的位置和尺寸添加。零替换直接失败；`unresolvedPlaceholders` 非空时状态为 `partial`。动画、SmartArt、复杂组和母版逻辑仍需在目标 Office 环境中检查。

## DSH 原生导出、渲染与重算

文件操作完成后，按任务加载对应的 DSH 内置技能，而不是用本技能的 Python 脚本替代：

- 导出 PDF：`office-export-pdf`
- 页面或工作表范围渲染：`office-render`（仅在当前模型支持图像输入时直接检查图片）
- Excel 公式重算：`office-recalculate`（完成后重读目标单元格并报告真实结果）
- Word/Excel/PPT 常规编辑：`office-docx`、`office-xlsx`、`office-pptx`

调用失败时保留真实错误，不声称未执行的渲染或重算已完成。只有任务需要源应用保真或旧格式转换且原生后端探测可用时才切换 Microsoft Office 或 WPS；不需要时保持 DSH 内置引擎。
