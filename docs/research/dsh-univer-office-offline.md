# Univer Office 内网离线交付

## 结论

`dsh-cc-univer-office` 1.0.1 是固定在上游 0.6.2 提交
`98966af4524c0dda55e44b45a8efec173a10ee52` 上的内网交付补丁版，可以在断公网
环境中随能力中心分发。正式 npm TGZ 为
**77,109,079 bytes（约 73.54 MiB）**，低于单个 payload 96 MiB 上限；管理台上传
ZIP 为 **76,889,007 bytes（约 73.33 MiB）**，低于 128 MiB 上限；解包后为
**374,513,552 bytes（约 357.17 MiB）**，低于发布端 512 MiB 的 npm 解包上限。

正式制品摘要：

- npm TGZ：`fb348398a17a37059affe17a33f4c7e9d73dca61cb8ae8b5874e7110592c497a`
- 管理台上传 ZIP：`60e53f183615c95ac3a2983f80449f86345965f59744255505662b2995afd9dd`

本结论的本地构建和资源工具断网测试已通过。Windows 目标机安装、DSH 宿主加载、
Gateway 启停、浏览器渲染和分栏交互仍需按
[离线部署联调](../development/offline-deployment.md)在断公网机器上实机验收，不能
仅凭本记录标为平台已验证。

## DSH 兼容

1.0.1 声明兼容 `>=0.2.1-rc.2 <0.2.3`。宿主包
`peerDependencies` 同步放宽到
`^0.2.0-rc.1 || ^0.2.1-rc.2 || ^0.2.2-rc.1`，避免目录兼容检查通过后，
宿主安装器仍因上游原始的 rc.3 起始 peer 范围拒绝安装。已核对 DSH
`0.2.1-rc.2` 对应的
`@deepseek-ai/dsh-client-ui-layout@0.2.1-rc.2` 和
`@deepseek-ai/dsh-client-ui-chat@0.2.1-rc.2` 发布包，所需接口均已存在：

- `ctx.layout.selectPanel(panelId | null)`
- `ctx.layout.toggleSidebar()`
- `main.conversation` 的 `single`、`session-maybe` 槽位
- `conversation.input.dock` 列表槽位
- `ChatSnapshot.nodes` 中已结算的 `tool-call`
- `ToolResultNode.call.argsRaw` 与工具结果文本

客户端直接从 rc.2 公共 Chat 工具节点重建 `univer_*` 操作，不再依赖自定义
`uiConversation` Turn 投影。输入区入口在成功写操作进入 Chat 快照后打开左侧
分栏，Turn 已结束也不会漏掉。Turn 尾审阅卡片使用同一数据源。以上是发布包
API 级核对与本地构建验证，不等同于 rc.2 实机运行验证。

## 资源库用途

资源库由 `univer_resources` Agent 工具使用，供 Slide、Board 和 Doc 查找、读取与
导出 SVG，包括品牌 Logo、Tabler 图标、OpenMoji Emoji 和 unDraw 插画。它不是
纯界面装饰资源。上游默认清单中的资源只保存 URL，读取时才从 jsDelivr 或 unDraw
CDN 下载，因此内网直接安装会在资源工具第一次读取时失败。

调用链：

- `src/host/tools/definitions/resources.ts`
- `ctx.univer.resources`
- `src/host/provider/resource-operations.ts`
- `@univer-cli/resource-library`

离线包把上游清单中的 **17,935** 项固化到
`offline-resources/resources/<registryId>/<resourceId>.svg`，并把运行时清单替换为
包内 `offline-resources/manifest.json`。上游 10 项无可用文件，因此最终清单和
资源目录均为 **17,925** 项：

- 1 项 Tabler 别名映射到包内已有文件
- 9 项 Tabler 在固定的 3.45.0 包中不存在
- 1 项 SVGL 上游返回 404

所有可用文件均校验 UTF-8、SVG 根元素、文件 ID、大小和 SHA-256。扫描未发现 SVG
内部引用外部图片、CSS、字体或网络 URL。`provenance.json` 保留每项原始 URL、
归档路径、大小和摘要，`licenses/` 保留 Tabler、OpenMoji、SVGL 与 unDraw 许可。

SVGL 来源固定到 commit `d11faf16e695c805b87920c496a1746401e23e4b`。Tabler
3.45.0 和 OpenMoji 17.0.0 使用固定 npm 归档，构建时核对归档与许可摘要。

## 运行时缓存

默认缓存目录为：

```text
$DSH_HOME/cache/dsh-cc-univer-office/resources
```

文件路径为：

```text
<cacheRoot>/<registryId>/<resourceId>.svg
```

宿主在资源 `read` 和 `export` 前先从安装包复制到缓存，因此首次使用不访问公网。
`clear-cache` 删除本地缓存后，下一次读取仍会从安装包恢复。SVG 校验允许 XML
声明、注释、合法的 SVG DOCTYPE 和根元素，避免带 DOCTYPE 的资源被误判后回源。

从正式 TGZ 抽出的资源模块已执行断网测试，全局 `fetch` 直接抛错。结果：

| 操作 | 结果 |
| --- | --- |
| `registries` | 返回 6 个注册库 |
| `find` | 找到 SVGL 品牌图标 |
| `read` | 普通 SVG 和带 DOCTYPE 的 SVG 均成功 |
| `export` | 两个 SVG 写入会话工作区 |
| `clear-cache` | 删除 2 个缓存文件，共 8,778 bytes |
| 清缓存后 `read` | 从包内恢复，缓存目录重建 |
| 网络调用 | 0 |

该测试覆盖资源库模块本身，不等同于完整 DSH 宿主实机验收。

## 分栏界面

客户端把 `main` 替换为左右两个真实分栏。左侧运行 Univer Viewer，右侧直接渲染
原 `main.conversation`，包括聊天记录和输入框。默认比例为 70/30，可拖动分隔条
调整到 34%–82%。打开分栏时收起全局侧栏，退出时恢复。正式 `lib/client.js`
包含 `uvf_workspace`、`uvf_workspacePreview`、`uvf_workspaceChat` 和
`main.conversation`，同时包含 `tool-call` 与 `argsRaw` 的 Chat 工具重建代码。
没有旧浮动 dock 或 floating window 的可见 UI，自动打开也不再要求 Turn 仍处于
`running` 状态。

## 发布限制

| 限制 | 当前值 |
| --- | --- |
| 单个制品 | 96 MiB |
| 管理台上传 ZIP | 128 MiB |
| npm TGZ 解包 | 512 MiB |
| 普通上传 ZIP 解包 | 192 MiB |
| Skill ZIP 解包 | 48 MiB |

构建器提高了子进程 stdout 缓冲，以容纳 `npm pack --json` 对这个包的约 3 MiB
文件清单。该值不是下载或安装限制。

## 许可与来源风险

unDraw 2026-10-09 的官方许可允许在项目中免费使用，包括商业用途，但明确禁止
把其素材编译、打包或重新分发为资源包。Univer 上游清单包含 1,718 张 unDraw
插画。本能力保留这些资源以满足上游功能，并随包保留许可文本和存档来源。
正式对外发布前应由产品与法务向 unDraw 确认整库随产品分发的书面授权。若未获
授权，应从离线清单和资源目录中移除 `example-undraw-illustrations`，并在工具
结果中明确该注册库不可用。

许可文本存档：

- 官方许可：<https://undraw.co/license>
- 2026-10-09 快照：<https://web.archive.org/web/20261009200727id_/https://undraw.co/license>
- 上游资源清单：`@univerjs-pro/cli-assets@0.1.0`
- SVGL：<https://github.com/pheralb/svgl/tree/d11faf16e695c805b87920c496a1746401e23e4b>
- Tabler：`@tabler/icons@3.45.0`
- OpenMoji：`openmoji@17.0.0`

## 已执行验证

```sh
npm run pack:target -- univer-office
npm run typecheck
npm test
```

结果：

- 正式 TGZ、上传 ZIP 和管理台发布端校验通过
- 依赖闭包、rc.2 peer range、Bundle patch 和摘要校验通过
- TypeScript 检查通过
- 测试 97 项，96 项通过，1 项因环境条件跳过，0 项失败
- 两个 Windows x64 原生模块存在
- `lib/client.js` 来自分栏 overlay，包含 Chat 工具节点重建
- `telemetryEndpoint` 为空，npm manifest 无安装或卸载生命周期脚本
- 资源模块断网查找、读取、导出、清缓存和恢复通过，网络调用为 0

## 待实机验收

- DSH `0.2.1-rc.2`
- DSH `0.2.1-rc.3`
- Win7 `0.2.1-rc.5-win7`
- 断公网安装、激活与卸载
- Windows 原生 binding 加载
- Gateway 启停与 Viewer 同源代理
- 左侧 Univer、右侧原会话分栏渲染
- 中文输入法
- Edge/Chromium 截图、PDF 与 Slide 导出
- 真实宿主中的 `univer_resources` 查找、读取、导出和清缓存恢复
