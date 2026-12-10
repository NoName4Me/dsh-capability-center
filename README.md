# DSH 能力中心

面向内网 DSH 终端的能力发现、安装、版本管理与统一分发平台。所有能力统一以离线 `.upload.zip` 通过管理台校验、落盘与发布，不部署 Nexus、Verdaccio、PyPI 或 Raw 私服。

## 环境要求

- 构建与开发机：**Node.js ≥ 22**、`pnpm 10.18.3`、Python 3（构建部分能力与 Office 回归测试用）、DSH CLI（本地 `pnpm dev` 用）
- 内网目标服务器（运行部署包时）：只需 **Node.js ≥ 22**（无需安装 `pnpm`、Git 或源码）

## 本地开发快速启动

```sh
cp .env.example .env
pnpm install --frozen-lockfile --ignore-scripts
pnpm dev
```

`pnpm dev` 会构建 `center` 核心与引导包、启动本地管理台（默认 `8780`）、将引导包离线安装到隔离的 `.dev/dsh-home` 并拉起 DSH Web（默认 `4174`）。

- 管理台默认监听 `0.0.0.0:8780`，DSH Web 默认绑定当前局域网 IPv4（只允许本机访问可加 `--host 127.0.0.1`，不自动开浏览器加 `--no-open`）。
- 首次启动若 `.admin-data` 为空，会自动构建并导入全部官方能力（已包含「对话守护」等），并清理 `.dev/dsh-home/dsh-cc/catalog-cache` 避免触发防回滚锁定。
- 当前开发地址与访问入口保存在 `.dev/runtime.json`；未在 `.env` 配置固定 `CAPABILITY_CENTER_ADMIN_TOKEN` 时，随机令牌写入 `.dev/admin-token` 并在终端输出。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 一键构建核心并启动本地管理台 + DSH Web 联调 |
| `pnpm dev:preview` | 仅预览能力中心前端页面（读取 `CAPABILITY_CENTER_CATALOG_URL` 或本机 `8780`） |
| `pnpm pack:target <目标>` | 独立打包指定能力：`center`、`auto-continue`、`offline-ocr`、`drawio`、`office-enhancement`、`ofd-tools`、`doc-search`、`genui`、`univer-office` |
| `pnpm pack:all` | 构建全部官方能力（输出至 `dist-independent/<目标>/*.upload.zip`） |
| `pnpm pack:deploy:win` / `pnpm pack:deploy:linux` | 生成目标平台免 `pnpm` 零依赖服务端部署包（`dist-deploy/<platform>/`） |
| `pnpm start:admin` | 在源码目录直接构建前端并启动管理台/分发服务 |
| `pnpm admin:backup` | 对管理端数据目录执行一致快照备份（SQLite `VACUUM INTO` + 制品文件） |
| `pnpm capability:init <skill\|plugin\|composite> <id>` | 生成第三方能力脚手架模板 |
| `pnpm capability:keygen [outDir]` | 生成 Ed25519 目录签名公私钥对（无需系统安装 OpenSSL） |
| `pnpm capability:validate <文件>` | 校验插件 `package.json` 或能力描述 `capability.json` |
| `pnpm pack:capability <capability.json> <output.zip>` | 打包第三方 `.upload.zip` 上传包 |
| `pnpm inspect:capability <upload.zip>` | 检查上传包内容摘要、资源列表与协议字段 |
| `pnpm typecheck` | TypeScript 类型检查（核心页 + 管理台） |
| `pnpm test:packages` | 快速包级与核心逻辑测试 |
| `pnpm test` | 完整构建夹具并运行全量测试（Office 回归需真实 Python 环境） |

## 核心文档

- **[能力中心交互式说明（推荐浏览器打开）](docs/capability-center.html)** — 架构、上传协议、生命周期、本地体验演示与检查清单
- **[部署与运维手册（权威部署文档）](docs/development/offline-deployment.md)** — `pack:deploy` 离线部署、Ed25519 签名、HTTPS、备份迁移、修订号恢复与目标机验收
- **[离线能力包协议与命名](docs/architecture/target-design.md)** — ZIP/TGZ/wheelhouse 结构、命名规范、校验与信任边界
- **[架构设计、生命周期与宿主兼容](DESIGN.md)** — `EngineSupervisor`、账本事务恢复、启停语义与 [内网终端环境](DESIGN.md#内网终端环境)（Win10 `0.2.1-rc.2` / Win7 `0.2.1-rc.5-win7`）
- **[完整文档索引](docs/README.md)**
