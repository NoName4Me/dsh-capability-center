---
name: office-enhancement
description: Perform validated local PDF, Word, Excel, and PowerPoint enhancements, using DSH bundled engines first and an optional local Microsoft Office or WPS backend on Windows when native application fidelity is needed.
---

# Office 增强

当用户要求处理本机 Word、Excel、PowerPoint 或 PDF 文件时使用本技能。固定脚本必须使用本技能末尾由能力中心注入的独立 Python 解释器；不要改用系统 Python、在线 `pip install` 或未声明的 shell 片段。

本技能复用 DSH `0.2.1-rc.2` 内置的 `python-docx 1.2.0`、`openpyxl 3.1.5` 和 `python-pptx 1.0.2`，并在独立环境中安装 `pypdf 7.1.0`。DSH 原生 Office 库不会被修改。

## 安全约束

- 输入文件只读。输出必须是全新的本地路径；脚本会拒绝覆盖任何已存在文件、符号链接，以及模板、数据 JSON、图片等输入路径。
- 不猜测缺失文件、页码、工作表、列名、占位符或图片路径。冲突和歧义必须报告给用户。
- 不上传文件，不执行文档内的宏、ActiveX、嵌入脚本或外部数据刷新。
- 原生应用只在 Windows 用户会话内调用，并且只打开隔离副本、把结果写到全新输出路径。
- 对加密 PDF、宏工作簿、损坏文件或不受支持的复杂 OOXML 特性明确报告限制。
- 操作完成后打开或重新读取输出，核对页数、行列、幻灯片数、占位符残留和文件格式。

固定脚本位于本技能 `scripts/office_tools.py`。下面的路径以已安装技能目录 `$OFFICE_SKILL` 表示；命令只调用该脚本的固定子命令。Windows 桌面必须使用 PowerShell 写法；所有含空格的解释器和技能路径都要加引号。

## 原生应用路由

简单、可复现的 PDF 和数据操作始终先使用 `office_tools.py`。Windows 上安装了可安全自动化的 Microsoft Office 或 WPS，且任务需要原生域更新、公式重算、复杂排版、动画、SmartArt、WPS 原生格式或源应用 PDF 导出时，才使用 `scripts/office_native.py`。

默认模式为 `auto`。也可以通过 `CAPABILITY_CENTER_OFFICE_BACKEND` 或命令参数固定为 `builtin`、`office`、`wps`：

- `.docx/.xlsx/.pptx` 在 `auto` 模式下优先 Microsoft Office，不可用时尝试 WPS。
- `.wps/.et/.dps` 在 `auto` 模式下优先 WPS，不可用时尝试 Microsoft Office。
- `builtin` 明确要求使用 DSH 随包 Office 技能，不启动桌面应用。
- 固定后端不可用时报告原因，不把降级结果冒充为原生应用结果。

先探测当前任务需要的单个应用，不要仅凭安装目录、注册表卸载项或文件关联判断可用：

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" probe --backend auto --capability word
```

原生自动化命令的域更新和重算入口名为 `docx`、`xlsx`，但输入可以是 Microsoft Office 或 WPS 对应的旧格式；输出分别固定为 `.docx`、`.xlsx`。PDF 导出接受 Word、Excel、PowerPoint 及 WPS 对应格式：

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" docx update-fields --input in.docx --output fields.docx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" xlsx recalculate --input in.xlsx --output calculated.xlsx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_native.py" export pdf --input in.pptx --output out.pdf
```

脚本会拒绝已有输出、宏、ActiveX 和外部数据关系，复制输入后启动应用并优先隐藏窗口，禁用交互提示、宏和链接刷新，并在成功后检查 OOXML 或 PDF 文件结构。若同类 Office/WPS 进程已经在运行，或 COM 仍复用到已经打开文档的用户会话，脚本立即拒绝，不隐藏或退出现有应用。超时会终止本次 PowerShell 进程树；脚本不强制结束用户已有的 Office/WPS 进程。旧版二进制 Office/WPS 文件无法像 OOXML 一样做完整包结构审计，只能依赖应用的自动化安全设置并在目标机样例验收。探测成功不等于目标机业务样例已验收；结果中的 `automationVerifiedOnThisHost` 在完成真实文件回归前保持 `false`。遇到权限保护、模态框或自动化接口不可用时保留原文件并报告错误。

## PDF

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf merge --output out.pdf a.pdf b.pdf
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf split --input in.pdf --output-dir pages/
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-pages --input in.pdf --output picked.pdf --pages 1,3-5
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf rotate --input in.pdf --output rotated.pdf --pages 1,3 --degrees 90
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-text --input in.pdf --output text.txt
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf merge --output out.pdf a.pdf b.pdf
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf split --input in.pdf --output-dir pages/
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-pages --input in.pdf --output picked.pdf --pages 1,3-5
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf rotate --input in.pdf --output rotated.pdf --pages 1,3 --degrees 90
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pdf extract-text --input in.pdf --output text.txt
```

页码从 1 开始，范围闭区间。PDF 文本提取只提取文字层；不承诺 OCR。扫描件应明确说明需要单独 OCR，本技能首版不提供 OCR 依赖。

## Word

模板占位符格式为 `{{key}}`，数据文件是 UTF-8 JSON 对象。填充覆盖正文、表格、页眉和页脚中的普通段落 run，包括被拆分到多个 run 的占位符。

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" docx fill --template template.docx --output filled.docx --data values.json
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" docx replace --input in.docx --output replaced.docx --find OLD --replacement NEW
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" docx fill --template template.docx --output filled.docx --data values.json
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" docx replace --input in.docx --output replaced.docx --find OLD --replacement NEW
```

填充结果中的 `replacements`、`unusedKeys`、`unresolvedPlaceholders` 和 `status` 必须原样核对。零替换直接失败；未替换占位符会使状态显示为 `partial`，不能声称模板已完整填充。复杂域、修订记录、内容控件和排版保真需要另行验证。需要 PDF 时优先使用下面的 DSH 原生导出技能。

## Excel

`--mode values` 只读取公式缓存值并写成普通值；公式没有缓存时会成为空值，不会在 Python 中计算。`--mode formulas` 只保留实际公式单元格，并把普通字符串 `=...` 继续作为文本；不会刷新缓存。combine 和 dedupe 会移动行，公式模式必须显式增加 `--allow-formula-shift`，并在输出后检查或修正相对引用。compare 报告把实际公式序列化为普通文本，避免报告自身执行公式。

combine、dedupe 和 split-sheets 生成的是规范化数据工作簿，只保留表头和单元格值或公式。原工作簿的样式、图表、图片、合并单元格、数据验证、批注、超链接和条件格式不会迁移。需要保留这些结构时，改用 DSH 内置 `office-xlsx` 做定点编辑，不要使用这些批量命令。

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel combine --output combined.xlsx --mode values a.xlsx b.xlsx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel combine --output formulas.xlsx --mode formulas --allow-formula-shift a.xlsx b.xlsx
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel compare-by-key --left old.xlsx --right new.xlsx --output diff.xlsx --keys id --mode formulas
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel dedupe --input in.xlsx --output deduped.xlsx --keys id --mode values
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" excel split-sheets --input in.xlsx --output-dir sheets/ --mode formulas
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" excel combine --output combined.xlsx --mode values a.xlsx b.xlsx
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" excel compare-by-key --left old.xlsx --right new.xlsx --output diff.xlsx --keys id --mode values
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" excel dedupe --input in.xlsx --output deduped.xlsx --keys id --mode values
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" excel split-sheets --input in.xlsx --output-dir sheets/ --mode formulas
```

需要公式最终值或缓存时，先完成公式模式编辑，再使用 DSH 原生重算流程；不要让 `openpyxl` 或 `pandas` 假装完成重算。

## PowerPoint

文本占位符使用 `{{key}}`。图片占位符在形状文本中写 `{{logo}}`，数据 JSON 中对应值为 `{"image":"/local/image.png"}`。

```powershell
& $DSH_PYTHON -s "$OFFICE_SKILL/scripts/office_tools.py" pptx fill --template template.pptx --output filled.pptx --data values.json
```

```sh
"$DSH_PYTHON" -s "$OFFICE_SKILL/scripts/office_tools.py" pptx fill --template template.pptx --output filled.pptx --data values.json
```

脚本在现有幻灯片上替换文字和图片，不重建整套演示文稿，通常可保留该幻灯片上的其他可编辑对象。被替换段落内的 run 级字体差异可能被收平；图片会按占位形状的位置和尺寸添加。零替换直接失败；`unresolvedPlaceholders` 非空时状态为 `partial`。动画、SmartArt、复杂组和母版逻辑仍需在目标 Office 环境中检查。

## DSH 原生导出、渲染与重算

文件操作完成后，按任务加载对应的 DSH 内置技能，而不是用本技能的 Python 脚本替代：

- 导出 PDF：使用 `office-export-pdf`，将生成的 Office 文件交给 DSH 已配置的转换引擎。
- 页面或工作表范围渲染：使用 `office-render` 生成图片，并确认真实视觉结果；只有当前模型支持图像时才能直接检查图片。
- Excel 公式重算：使用 `office-recalculate`，完成后重新读取目标单元格并报告真实计算结果。
- Word/Excel/PPT 常规编辑与验证可继续使用 `office-docx`、`office-xlsx`、`office-pptx` 的内置说明和 DSH 运行时。

使用 DSH 返回的 Node、Python 和转换引擎路径；调用失败时保留真实错误，不声称未执行的渲染或重算已完成。只有任务需要源应用保真且原生后端探测可用时才切换 Microsoft Office 或 WPS；不需要原生应用时保持 DSH 内置引擎。
