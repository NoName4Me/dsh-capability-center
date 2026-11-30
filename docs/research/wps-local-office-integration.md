# WPS 本地办公集成评估

核对日期：2026-11-18。场景：Windows 内网台式机、DSH 0.2.1-rc.2、无互联网，能力中心提供 PDF、Word、Excel、PPT 通用办公能力。

## 结论与范围

WPS 提供客户端自动化与应用集成接口，可以成为可选的本地执行后端。但“电脑安装了 WPS”不足以证明可从 DSH 调用；需要验证实际版本、接口开放情况和离线运行条件。本轮没有内网 Windows WPS 实测。

用户明确表示：如果集成复杂或能力不足，可以不用 WPS。首版基础办公能力不以 WPS 为依赖，优先复用 DSH 自带的库和文档引擎。

产品方向已进一步明确：当终端安装了 Microsoft Office 或 WPS，并且当前任务使用原生应用更可靠时，Office 增强可以自动选择原生后端。原生应用仍是可选加速与兼容层，不是安装前置条件；固定 PDF 操作、表格转换和模板填充继续优先使用可复现的本地脚本。

## 可选原生后端

默认采用“自动”模式，并可通过 `CAPABILITY_CENTER_OFFICE_BACKEND` 固定为 `builtin`、`office` 或 `wps`。选择依据是任务类型、文件格式和实际可用性，而不是只检查软件是否安装。

| 任务 | 首选执行方式 | 使用原生应用的条件 |
| --- | --- | --- |
| PDF 合并、拆分、抽页、旋转、文字层提取 | pypdf | 通常不使用 Office/WPS |
| Word/PPT 固定占位符、Excel 规范化数据转换 | Python 固定脚本 | 用户明确要求应用原生能力时才切换 |
| Word 域、目录、页码、内容控件、修订或复杂排版 | Microsoft Office；WPS 可用时作为候选 | COM 自动化探测通过且输入结构受支持 |
| Excel 公式重算、图表、数据透视表或复杂工作簿保真 | Microsoft Office；WPS 可用时作为候选 | 文件在副本上处理，保存后重新读取验证 |
| PPT 动画、SmartArt、母版或精确视觉导出 | Microsoft Office；WPS 可用时作为候选 | 原生应用实际可启动并完成无弹窗任务 |
| Office 转 PDF 和页面渲染 | 先复用 DSH 随包转换引擎 | 仅在视觉差异明确或任务要求目标应用排版时使用原生应用 |
| `.wps`、`.et`、`.dps` 等 WPS 原生格式 | WPS | 目标机 WPS 的外部自动化能力已单独验证 |

自动路由遵守以下顺序：

1. 先判断任务是否必须依赖应用排版或复杂对象。
2. 能从本地文件稳定完成的 PDF、文本和数据操作继续使用 Python，避免启动桌面应用。
3. 需要原生应用时，优先使用部署环境或当前任务明确指定的应用；未指定时，OOXML 文件优先 Microsoft Office，WPS 原生格式优先 WPS，其余情况使用实际探测可用的应用。
4. DSH 随包渲染、转换和重算仍是零安装基线。只有这些结果不足，或任务明确要求源应用排版时才使用 Office/WPS。
5. 原生后端失败后，只有任务允许视觉或结构降级时才回退到脚本；不能把低保真结果冒充原生应用结果。

安全探测只在当前任务需要原生应用时执行。只有能创建应用对象且没有复用已打开文档的会话才视为可用；仅发现安装目录或注册表卸载项不构成可用结论。

COM 自动化必须遵守以下边界：

- 只在 Windows 用户会话内调用，打开隐藏副本，禁用交互弹窗，使用超时和固定退出清理。
- 调用前先检查同类 Office/WPS 进程；已经在运行时直接拒绝，避免 COM 复用用户会话。创建 COM 对象后还会再次检查是否已有打开的文档。超时只终止本次 PowerShell 进程树，不强制结束用户已有的 Office/WPS 进程。
- 始终写入新文件，不覆盖输入。处理完成后关闭文档和应用，不保存临时打开的原文件。
- 默认禁用宏和外部数据刷新。只有用户明确要求且安全策略允许时，才执行宏或更新外部链接。
- 不依赖 DDE，不操作当前打开的活动窗口，不把文件上传到 WPS 或 Microsoft 云服务。
- 遇到加密、权限保护、模态对话框或自动化接口不可用时保留原文件并报告原因。
- 旧版 `.doc/.xls/.ppt` 和 WPS `.wps/.et/.dps` 无法像 OOXML 一样做完整包结构审计；只能依赖应用的自动化安全设置，并用目标机样例验证不执行宏、不刷新外部数据。
- 每个目标版本必须用真实业务样例验证打开、计算、渲染、保存和退出；检测到应用不等于自动化已验收。

## 官方证据

1. [WPS 客户端开发概述](https://open.wps.cn/documents/app-integration-dev/wps365/client/wpsoffice/wps-integration-mode/wps-client-dev-introduction) 列出 JS 加载项、宏、C++/Java 应用集成等方案。它们是不同的集成通道，不能混同为某个版本均可调用的通用接口。
2. [C++ 应用集成概述](https://open.wps.cn/documents/app-integration-dev/wps365/client/wpsoffice/wps-integration-mode/c-app-integration-wps-guide/c-app-integration-overview) 明确支持进程内与进程外方案；进程外程序可启动 WPS 并执行任务。
3. [CreateObject](https://open.wps.cn/documents/app-integration-dev/wps365/client/wpsoffice/jsapi/macro-editor-api/function/createobject) 给出文字、表格、演示的应用标识。该页介绍宏环境下的跨进程对象创建，不能单独证明所有安装版本均向外部 PowerShell 注册 COM。
4. [Document.ExportAsFixedFormat](https://open.wps.cn/documents/app-integration-dev/wps365/client/wpsoffice/jsapi/wps/Document/member/ExportAsFixedFormat) 提供文档导出 PDF/XPS 的接口。
5. [表格 Application](https://open.wps.cn/documents/app-integration-dev/wps365/client/wpsoffice/jsapi/et/Application/obj) 提供工作簿、单元格访问和公式重算等接口。这证明对象模型有相应功能，不代表已验证 DSH 外部调用。
6. [加载项开发说明](https://open.wps.cn/documents/app-integration-dev/wps365/client/wpsoffice/wps-integration-mode/wps-addin-development/wps-addin-development-instructions) 介绍 publish 部署与离线压缩包模式，并明确版本支持条件；不能把加载项当成一个直接装入 DSH 即可运行的普通网页。
7. [PowerShell New-Object](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/new-object) 提供 Windows COM 对象创建机制。外部 PowerShell 调用 WPS 的可行性仍取决于 WPS 是否在目标机器注册并支持对应的 COM 接口。

## 两种适用方式

| 方案 | 适用范围 | 额外工作 |
|---|---|---|
| DSH 插件调用本机自动化接口 | 对指定文件副本执行转换、重算、模板填充等批处理 | 检测版本与接口、参数封装、任务串行、超时、错误反馈与进程清理 |
| WPS JS 加载项与 DSH 桥接 | 与正在打开的文档、当前选择区域交互 | 额外部署 WPS 加载项、建立本机通信、维护两侧生命周期与兼容性 |

以上为根据官方接口推导的集成设计，尚未实施或通过目标 Windows 版本验收。COM 进程外自动化与 COM 加载项是不同机制，不把加载项认证规则直接套到所有外部自动化场景。

## 建议

- PDF、Word、Excel、PPT 入口保持与具体办公软件解耦。
- 基础读写和批量处理先使用 DSH 已打包的离线环境。
- 在原应用排版、特定公式、复杂对象或旧格式方面出现明确需求时，优先使用已安装且探测可用的 Microsoft Office/WPS 原生后端。
- WPS 确有价值时，先验证少量指定文件的操作，不以控制用户当前活动窗口作为首版基础。
- WPS 的 PDF 导出接口不能代表所有 PDF 编辑、OCR 或云端服务均可离线自动化。
- 目标机未验证前，产品不显示“WPS 已就绪”，也不将 WPS 或 Microsoft Office 作为 Office 增强的必装依赖。
