# 仓库目录与制品说明

管理后台与 HTTP 分发由 `apps/admin/` 一体部署。开发者构建能力包，管理员在后台发布，终端从后台获取索引并下载制品。

| 目录/文件 | 用途 |
| --- | --- |
| `apps/admin/` | 管理端入口、上传与版本 API、SQLite 状态、索引生成和制品下载 |
| `apps/dsh-plugin/bootstrap/` | DSH 首次安装的引导插件，注册入口并监督核心版本 |
| `apps/dsh-plugin/core/` | 能力中心页面、目录同步、本机账本、安装卸载与恢复 |
| `apps/dsh-plugin/core/page/` | 能力中心 React 页面入口与静态 HTML |
| `apps/web/` | 两端共用的 shadcn/ui 组件、Tailwind 设计令牌和样式 |
| `capabilities/` | 官方能力源码，包括自动续跑、OCR、Draw.io 和 Office 增强 |
| `integrations/` | 外部能力集成材料，例如 GenUI |
| `packages/protocol/` | 能力标识、发布声明与签名协议 |
| `packages/publisher/` | 上传 ZIP 校验、摘要校验和依赖检查 |
| `packages/capability-sdk/` | 第三方能力打包、检查及运行环境读取工具 |
| `tools/` | 本地 DSH 联调和页面预览 |
| `vendor/` | 构建所需的固定第三方制品及来源记录 |
| `tests/`、`tests/fixtures/` | 自动化回归及夹具 |
| `build.mjs` | 官方能力按目标构建的入口 |

运行链路分为四段：

1. `pnpm pack:target <目标>` 从对应源码和固定依赖生成 `.upload.zip`。
2. 管理员把 ZIP 上传到 `apps/admin/`。一体服务校验声明、摘要和依赖闭包，把原始上传、制品和草稿状态写入数据目录。
3. 管理员确认后发布。服务更新 SQLite 中的版本状态，并生成 `catalog.json` 或 `core-release-index.json`。
4. DSH 中的能力中心读取内置的分发地址，拉取目录并下载制品。管理页面、API、索引和制品都由同一个 HTTP 服务提供。

`pnpm dev` 默认启用局域网访问：管理台监听全部接口，DSH Web 自动绑定当前局域网 IPv4。只允许本机访问时使用 `pnpm dev --host 127.0.0.1`。生产环境由反向代理或网络访问控制限制管理 API，并显式配置管理员令牌、签名密钥和持久数据目录。

管理端和能力中心均使用 React、Tailwind CSS 与本地 shadcn/ui 组件。`vite.admin.config.mjs` 生成 `.build/admin/app.js` 和 `style.css`，由管理服务直接提供；`vite.core.config.mjs` 生成能力中心脚本和样式，构建核心 ZIP 时写入 `page/`。这些生成物不提交。Node 后端继续使用 `.js`；新增 UI 代码使用 TypeScript/TSX，并复用 `apps/web/components/ui/` 与 `apps/web/styles.css`。

`pnpm pack:target <目标>` 的产物在 `dist-independent/<目标>/` 下。`*.upload.zip` 交给管理后台，后台发布后通过 `catalog.json` 或 `core-release-index.json` 告知终端下载哪些文件。`center` 额外生成首次安装用的引导 TGZ。只有 `pnpm test` 使用的夹具构建会生成 `dist/`。

后台的 `CAPABILITY_CENTER_ADMIN_DATA` 目录保存全部持久数据，开发环境默认使用根目录 `.admin-data`：

| 路径 | 内容 |
| --- | --- |
| `uploads/<能力 ID>/<版本>/source.zip` | 原始上传包，权限 `0600` |
| `packages/<能力 ID>/<版本>/` | 主制品 `plugin.tgz`、`skill.zip` 或 `core.zip` |
| `packages/<能力 ID>/<版本>/assets/` | 按资源名保存的随包 ZIP 和二进制文件 |
| `catalog.sqlite` | 版本状态、上传回执、目录修订和审计记录 |

新上传的制品经摘要校验后按能力 ID 和版本落盘。`.dev` 和 `.build*` 只含可删除的缓存及隔离 profile。首次空数据目录启动会自动导入当前官方能力。部署、默认目录地址、备份和发布步骤见[管理台部署与联调](offline-deployment.md)。
