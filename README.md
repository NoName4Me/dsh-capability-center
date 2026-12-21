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
- 首次启动若 `.admin-data` 为空，会自动构建并导入全部官方能力，并清理 `.dev/dsh-home/dsh-cc/catalog-cache` 避免触发防回滚锁定。
- 当前开发地址与访问入口保存在 `.dev/runtime.json`；未在 `.env` 配置固定 `CAPABILITY_CENTER_ADMIN_TOKEN` 时，随机令牌写入 `.dev/admin-token` 并在终端输出。

## 发布速查（首次发布与增量发布）

详细步骤见 **[部署与运维手册](docs/development/offline-deployment.md)**：

| 场景 | 构建机产出命令 | 内网发布与终端动作 |
| --- | --- | --- |
| **首次发布** | `pnpm keygen ./keys` → `pnpm build center` → `pnpm build all` → `pnpm build:deploy` | 将 Linux 部署包 `dist/deploy/` 拷入内网启动加固，管理台上传发布 `uploads/*.upload.zip`；终端执行一次 `dsh plugin --profile web add --offline <bootstrap URL>` |
| **增量发能力（官方）** | 升能力版本 → `pnpm build <目标>` | 管理台「上传版本」发布 `.upload.zip`（不停服，终端自动同步） |
| **增量发能力（第三方）** | `pnpm import:ui` 或 `pnpm import:tui <来源>`（手写走 `cap:init`+`cap:pack`）→ `pnpm cap:inspect <zip>` | 管理台「上传版本」发布 `.upload.zip`（不停服，终端自动同步） |
| **增量发管理台** | `pnpm build:deploy --no-uploads` | 先 `node app/backup.js` → 停服 → **保留 `data/` 与私钥/配置**，整目录替换 `app/` → 启动 |
| **增量发终端核心** | 升 `core/manifest.json` 版本 → `pnpm build center` | 管理台「上传版本」发布 `dsh-cc-core-<版本>.upload.zip`，终端热更新生效（无需重跑 `dsh plugin add`） |
| **增量发终端引导壳** | 升 `bootstrap/package.json` 版本 → `pnpm build center` | 管理台「概览」上传新 `.tgz` 供新机装机；存量终端仅在改引导壳时重跑一次 `dsh plugin add` |

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 本地全套联调（管理台 + DSH Web） |
| `pnpm build [目标\|all]` | 打本仓能力包（默认 `center`，可选 `offline-ocr`/`office-enhancement`/`ofd-tools`/`doc-search`/`all`，输出至 `dist/capabilities/`） |
| `pnpm build:deploy` | 打 Linux 服务端部署包（输出至 `dist/deploy/`，可加 `--no-uploads`） |
| `pnpm import:ui` | 启动外部能力导入 Web 工作台 |
| `pnpm import:tui <来源>` | 启动外部能力导入终端交互向导 |
| `pnpm keygen [outDir]` | 生成 Ed25519 目录签名公私钥对（无需系统安装 OpenSSL） |
| `pnpm cap:init <skill\|plugin\|composite> <id>` | 生成能力脚手架模板 |
| `pnpm cap:validate <文件>` | 校验插件 `package.json` 或能力描述 `capability.json` |
| `pnpm cap:pack <capability.json> <output.zip>` | 将脚手架打包为 `.upload.zip` |
| `pnpm cap:inspect <upload.zip>` | 检查上传包内容摘要、资源列表与协议字段 |
| `pnpm typecheck` | TypeScript 类型检查（核心页 + 管理台 + 共享 UI） |
| `pnpm test:unit` | 快速包级与核心逻辑单元测试 |
| `pnpm test` | 完整构建夹具并运行全量测试（Office 回归需真实 Python 环境） |

## 核心文档

- **[能力中心交互式说明（推荐浏览器打开）](docs/capability-center.html)** — 架构、上传协议、生命周期、本地体验演示与检查清单
- **[部署与运维手册（权威部署文档）](docs/development/offline-deployment.md)** — `build:deploy` 离线部署、Ed25519 签名、HTTPS、备份迁移、修订号恢复与目标机验收
- **[离线能力包协议与命名](docs/architecture/target-design.md)** — ZIP/TGZ/wheelhouse 结构、命名规范、校验与信任边界
- **[架构设计、生命周期与宿主兼容](DESIGN.md)** — `EngineSupervisor`、账本事务恢复、启停语义与 [内网终端环境](DESIGN.md#内网终端环境)（Win10 `0.2.1-rc.2` / Win7 `0.2.1-rc.5-win7`）
- **[完整文档索引](docs/README.md)**
