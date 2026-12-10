# 部署与运维手册

本文档是内网部署、上线加固、日常运维及目标机验收的唯一权威说明。

## 一、生产推荐：零依赖离线部署包（`pack:deploy`）

目标内网服务器**不需要安装 pnpm、Git 或克隆源码**，只需安装 **Node.js ≥ 22**。

### 1. 在构建机（或有网打包环境）生成产物

```sh
# 1) 生成 Ed25519 目录签名密钥对（仅首次；无需系统安装 OpenSSL）
pnpm capability:keygen ./keys

# 2) 构建能力中心核心与首次引导包，并把终端实际访问地址写进引导包
CAPABILITY_CENTER_CATALOG_URL=https://capabilities.intranet.example/ \
  CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE="$PWD/keys/catalog-public.pem" \
  pnpm pack:target center

# 3) 构建需要分发的官方能力（或用 pnpm pack:all 全部构建）
pnpm pack:all

# 4) 生成目标服务器的免依赖部署包（自动带入 uploads/*.upload.zip 与 data/bootstrap/*.tgz）
pnpm pack:deploy:win      # 目标服务器为 Windows → 输出在 dist-deploy/win32/
# 或
pnpm pack:deploy:linux    # 目标服务器为 Linux   → 输出在 dist-deploy/linux/
```

> - 只更新服务端程序时可追加 `--no-uploads`，避免重复复制上传包。
> - 引导包生成在 `dist-independent/center/packages/dsh-cc-bootstrap-<版本>.tgz`，已自动拷入部署包的 `data/bootstrap/`。

### 2. 拷贝到内网服务器启动并加固

1. 将整份 `dist-deploy/<platform>/` 拷贝至内网服务器并放入 `./keys/catalog-private.pem`（权限 `0600`）。
2. 默认 `start.cmd` / `start.sh` 以**内网联调模式**（允许未签名目录、`CAPABILITY_CENTER_ADMIN_HOST=127.0.0.1`）启动；生产环境上线前请改为：
   - 设置强随机 `CAPABILITY_CENTER_ADMIN_TOKEN`（至少 24 字符）；
   - **删除** `CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=1`；
   - 设置 `CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE` 指向 `catalog-private.pem`；
   - 外层挂接 Nginx / IIS / Caddy 提供内网 HTTPS 反向代理，并在代理层限制管理接口 `/api/admin/*` 与管理首页 `/` 的访问来源，对外只放开只读目录、核心索引、引导包与制品路由（`/catalog.json`、`/core-release-index.json`、`/bootstrap-index.json`、`/bootstrap/*`、`/packages/*`、`/core/*`、`/healthz`）。
3. 启动服务：Windows 运行 `start.cmd`，Linux 运行 `sh start.sh`。首次默认会在 `data/token.txt` 生成管理员令牌。
4. 浏览器打开管理台，使用令牌登录后进入「上传版本」，把 `uploads/` 下所有 `*.upload.zip` 拖入批量校验（后台在 `worker_threads` 工作线程校验，不阻塞终端拉取目录），在概览或能力详情核对草稿并发布。

### 3. 内网终端首次接入

在新终端执行一次引导包安装即可（直接从内网服务拉取，无需管理员令牌，无需拷 `.tgz`）：

```sh
dsh plugin --profile web add --offline https://capabilities.intranet.example/bootstrap/dsh-cc-bootstrap-<版本>.tgz
```

- 终端通过环境变量 `CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE` 信任发布方公钥；在 DSH 运行时若额外设置 `CAPABILITY_CENTER_CATALOG_URL` 会覆盖并锁定分发地址。
- 首次以 URL 安装时建议断公网并清空 pnpm 缓存验证无外网回源；如终端暂时无法通过 HTTP 访问服务，再退回拷贝 `.tgz` 使用本地绝对路径离线安装。
- 已有老版本引导包的终端，后续更新能力中心本身只需在管理台上传发布 `dsh-cc-core-<版本>.upload.zip`，终端支持在线热更新与失败自动回退。

---

## 二、源码联调与本地运行

适合本机开发或源码部署机使用（`pnpm dev`、`pnpm start:admin`、`pnpm pack:target` 与 `pnpm dev:preview` 会自动读取仓库根目录 `.env`，变量模板见 [.env.example](../../.env.example)）：

```sh
cp .env.example .env
pnpm install --frozen-lockfile --ignore-scripts
pnpm dev
```

- **本地开发（`pnpm dev`）**：`CAPABILITY_CENTER_CATALOG_URL` 留空即可，启动器会自动拉起管理台并注入当前局域网地址，将管理台与 DSH Web 地址写入 `.dev/runtime.json`。只允许本机访问使用 `pnpm dev --host 127.0.0.1`，不自动开浏览器使用 `pnpm dev --no-open`。
- **源码直跑生产/预览（`pnpm start:admin`）**：构建管理台前端并运行 `apps/admin/server.js`。
- **持久化隔离**：已发布版本与原件存储在 `.admin-data/`（由 `CAPABILITY_CENTER_ADMIN_DATA` 控制）；`.dev/` 与 `.build*` 可随时删除重建。

---

## 三、环境变量参考

| 变量 | 用途 |
| --- | --- |
| `CAPABILITY_CENTER_ADMIN_TOKEN` | 管理台登录令牌（至少 24 字符）。`pnpm dev` 留空自动生成并写入 `.dev/admin-token` |
| `CAPABILITY_CENTER_ADMIN_DATA` | 数据目录路径（默认 `./.admin-data`，部署包默认 `./data`） |
| `CAPABILITY_CENTER_ADMIN_HOST` / `CAPABILITY_CENTER_ADMIN_PORT` | 服务监听地址与端口（默认 `127.0.0.1` / `8780`） |
| `CAPABILITY_CENTER_CATALOG_URL` | 构建时写入引导包的默认目录地址；若设在 DSH 运行时会强制锁定该地址 |
| `CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE` | 管理台 Ed25519 私钥 PEM 路径（签名 `catalog.json` 与 `core-release-index.json`） |
| `CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE` | 终端 Ed25519 公钥 PEM 路径（校验目录签名） |
| `CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG` | 设为 `1` 时仅用于隔离联调允许未签名目录；**生产环境必须移除** |
| `CAPABILITY_CENTER_DEV_HOST` | 本地开发局域网绑定偏好（默认 `0.0.0.0`） |
| `CAPABILITY_CENTER_FEEDBACK_EMAIL` | 可选：写入引导包/运行时的反馈邮箱地址 |
| `DSH_HOST_VERSION` | 可选：在终端显式声明 DSH 宿主版本（默认自动从上下文探测） |

---

## 四、服务端数据目录与上传存储布局

以下路径均相对于 `CAPABILITY_CENTER_ADMIN_DATA`：

| 路径 | 内容 | 说明 |
| --- | --- | --- |
| `catalog.sqlite`（含 `-wal`、`-shm`） | 版本状态、上传回执、下载统计（`download_stats`）、修订号与审计 | 事务持久化；同 ID/version 发布前可删草稿，发布后不可覆盖 |
| `uploads/<能力 ID>/<版本>/source.zip` | 原始上传 `.upload.zip` | 权限 `0600`（Windows 需配合 `icacls` 收紧），仅服务端审计留存 |
| `packages/<能力 ID>/<版本>/plugin.tgz \| skill.zip \| core.zip` | 主制品 | 同源 HTTP 下载，支持 `Range` 206 / `HEAD` / `ETag` |
| `packages/<能力 ID>/<版本>/assets/<资源名>.<zip\|bin>` | 随包 wheelhouse 或离线模型等运行资源 | 按声明校验 SHA-256 与字节数 |
| `bootstrap/dsh-cc-bootstrap-<版本>.tgz` | 终端首次引导安装包 | 可通过 `/bootstrap-index.json` 与管理台直接上传更新 |
| `backups/backup-<时间戳>/` | 一致性快照目录 | 含 `catalog.sqlite`（`VACUUM INTO`）、`packages/`、`uploads/`、`bootstrap/` 与 `backup-manifest.json` |

上传包内的文件必须严格落在 `capability.json` 与 `payload/*`，上传时经 `worker_threads` 异步校验摘要与依赖闭包，不阻塞 `/catalog.json` 分发。

---

## 五、日常运维、备份、迁移与终端自救

1. **在线一致性备份**
   - Web 方式：登录管理台「概览」页，在「存储与制品完整性」卡片点击 **「立即备份」**，服务端自动执行 SQLite 在线快照（`VACUUM INTO`）并整套拷贝制品与引导包至 `backups/`。
   - 定时任务方式：直接调度 `pnpm admin:backup` 或 `node tools/backup-admin.mjs --data <数据目录> --out <备份输出目录>`，无需停服。
2. **引导包更新与无用草稿清理**
   - 新的 `dsh-cc-bootstrap-*.tgz` 可直接在管理台「概览」页点击「上传新引导包 (.tgz)」上线；
   - 仅上传检查但**从未发布过**的草稿版本，可在能力详情页点击「删除草稿」释放磁盘空间（已发布/已下架/已撤回版本禁止物理删除，保证审计可追溯）。
3. **服务器迁移与备份恢复（防回滚兼容说明）**
   - **标准迁移**：停写后把整个 `CAPABILITY_CENTER_ADMIN_DATA`（含 `catalog.sqlite`、`packages/`、`uploads/`、`bootstrap/`）一起迁往新机即可，终端完全无感知。
   - **防回滚保护与恢复机制**：服务端每次发布变更都会将目录 `revision` 推进至不低于当前 Unix 秒级时间戳的单调值，防止跨机重装或恢复昨天的历史备份后出现「新库修订号比终端旧缓存还小」的问题；若恢复历史备份后未立即发布新版本，管理员只需在管理台「概览」右上角点击 **「提升修订号」**（`POST /api/admin/bump-revision`），所有已接入终端即自动无感重同步。
4. **终端侧版本回退、空间清理与排查**
   - **切换/回退历史版本**：能力中心详情页支持明确确认后切换到目录中其他未撤回的兼容版本（`POST /api/actions/switch-version`），同时保留普通一键更新严格拒绝隐式降级（`DOWNGRADE_DETECTED`）。
   - **终端安全缓存清理（GC）**：设置弹窗提供「清理过期缓存」（`POST /api/storage/gc`），严格保护当前在用能力与 cores（`current`/`previous`/`pending`）及恢复现场，仅回收孤儿缓存与旧核心目录。
   - **脱敏诊断报告**：设置弹窗可一键复制或导出脱敏 JSON 诊断报告（`GET /api/diagnostics`）。
   - **终端手动重置目录缓存**：极少数情况下某台终端仍因历史环境遗留旧修订号缓存报错，可在错误提示条或「设置」弹窗中点击带二次确认的 **「重置目录缓存」**（`POST /api/catalog/reset-cache`），不影响已安装能力。

---

## 六、目标机实机验收清单

自动化测试通过不能替代目标机实机结论。上线前必须按以下环境与顺序在**断公网 + 空 pnpm 缓存 + 干净 DSH profile** 下实机验证：

- **目标终端基线**：Windows 10 x64（`deepseek-harness-0.2.1-rc.2`）、Windows 7 x64（`deepseek-harness-0.2.1-rc.5-win7`）、macOS（如适用）。
- **验证顺序**：
  1. 无外部依赖插件（如 `auto-continue`「对话守护」）安装、激活、提示刷新与卸载；
  2. 带随包 npm 与原生运行资产插件（如 `offline-ocr`、`drawio`、`genui`、`univer-office`）；
  3. 带独立 Python wheelhouse 技能（`office-enhancement`、`ofd-tools`、`doc-search`）与宿主内置 Office/WPS 调用；
  4. 组合能力依赖安装、共享所有权保护与卸载；
  5. 核心包（`dsh-cc-core`）在线热更新、失败回退与重启恢复；
  6. 安全撤回（`revoke`）、断网只读管理、签名校验拒绝篡改目录、恢复备份后「提升修订号」全量终端重同步。
