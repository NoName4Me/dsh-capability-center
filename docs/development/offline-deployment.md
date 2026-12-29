# 部署与运维手册

本文档是内网部署、首次发布、后续增量发布、上线加固及目标机验收的唯一权威说明。

## 发布场景速查

| 发布场景 | 构建机命令 | 交付产物 | 内网服务端操作 | 服务端停服 | 终端动作 |
| --- | --- | --- | --- | --- | --- |
| **首次发布（从 0 到 1）** | `pnpm keygen` + `pnpm build:deploy` | `dist/deploy/` | 启动加固后登录管理台，上传并发布 `uploads/*.upload.zip` | 首次启动 | 在 DSH 桌面端插件管理中填入引导包 URL 安装一次 |
| **增量发能力（官方）** | 升能力版本号 → `pnpm build <目标>` | `dist/capabilities/<目标>/<id>-<ver>.upload.zip` | 管理台「上传版本」拖入 ZIP，核对草稿后发布 | **不停服** | **免重装**：目录自动同步更新 |
| **增量发能力（第三方）** | `pnpm convert:ui` / `convert:tui`（或 `cap:init` + `cap:pack`）→ `pnpm cap:inspect` | `<id>-<ver>.upload.zip` | 管理台「上传版本」拖入 ZIP，核对草稿后发布 | **不停服** | **免重装**：目录自动同步更新 |
| **增量发管理台 / 服务端** | `pnpm build:deploy --no-uploads` | `dist/deploy/` | 先在线备份 → 停服 → **保留 `data/` 与私钥/脚本配置**，整目录替换 `app/` → 启动 | 短暂重启 | **无感知** |
| **增量发终端（核心热更新）** | 升 `core/manifest.json` 版本 → `pnpm build center` | `dsh-cc-core-<ver>.upload.zip` | 管理台「上传版本」拖入发布 | **不停服** | **免重装**：页面检测新核心并热切换（失败自动回退） |
| **增量发终端（引导壳）** | 升 `bootstrap/package.json` 版本 → `pnpm build center` | `dsh-cc-bootstrap-<ver>.tgz` | 管理台「概览」点击「上传新引导包 (.tgz)」 | **不停服** | 新机直接装新包；存量机仅改引导壳时重跑一次 `dsh plugin add` |

---

## 一、首次发布（从 0 到 1 上线）

目标内网 Linux 服务器**不需要安装 pnpm、Git 或克隆源码**，只需安装 **Node.js ≥ 22**。

### 1. 在构建机（或有网打包环境）生成产物

```sh
# 1) 生成 Ed25519 目录签名密钥对（仅首次；无需系统安装 OpenSSL）
pnpm keygen ./keys

# 2) 一键全量构建核心、引导包、全部官方能力，并生成 Linux 免依赖服务端部署包
#    自动带入 uploads/*.upload.zip 与 data/bootstrap/dsh-cc-bootstrap-<版本>.tgz
CAPABILITY_CENTER_CATALOG_URL=https://capabilities.intranet.example/ \
  CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE="$PWD/keys/catalog-public.pem" \
  pnpm build:deploy         # 输出在 dist/deploy/
```

> - 引导包生成在 `dist/capabilities/center/dsh-cc-bootstrap-<版本>.tgz`，已自动拷入部署包的 `data/bootstrap/`。
> - 若只需单独升级管理台服务端（不重打能力），可使用 `pnpm build:deploy --no-uploads`；若需复用已有 `dist/capabilities/` 产物，可加 `--skip-build`。
> - 如需在首次上线时一并带上第三方能力，可提前用 `pnpm convert:ui` 或 `pnpm convert:tui`（兼容别名 `import:ui` / `import:tui`）打好 `.upload.zip` 放入部署包的 `uploads/` 目录。

### 2. 拷贝到内网 Linux 服务器启动并加固

1. 将整份 `dist/deploy/` 拷贝至内网 Linux 服务器并放入 `./keys/catalog-private.pem`（权限 `0600`）。
2. 默认 `start.sh` 以**内网联调模式**（允许未签名目录、`CAPABILITY_CENTER_ADMIN_HOST=127.0.0.1`）启动；生产环境上线前请改为：
   - 设置强随机 `CAPABILITY_CENTER_ADMIN_TOKEN`（至少 24 字符）；
   - **删除** `CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=1`；
   - 设置 `CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE` 指向 `catalog-private.pem`；
   - 如构建部署包时未预先写入终端地址（或内网地址/反代域名变更），可在启动时设置 `CAPABILITY_CENTER_CATALOG_URL`（例如 `CAPABILITY_CENTER_CATALOG_URL=https://capabilities.intranet.example/ sh start.sh`），服务端下发引导包时会自动将默认目录地址注入 `catalog-config.json`（不修改磁盘原包，无需重新构建引导包）；
   - 外层挂接 Nginx / Caddy 提供内网 HTTPS 反向代理，并在代理层限制管理接口 `/api/admin/*` 与管理首页 `/` 的访问来源，对外只放开只读目录、核心索引、引导包与制品路由（`/catalog.json`、`/core-release-index.json`、`/bootstrap-index.json`、`/bootstrap/*`、`/packages/*`、`/core/*`、`/healthz`）。
3. 运行 `sh start.sh` 启动服务。首次默认会在 `data/token.txt` 生成管理员令牌。
4. 浏览器打开管理台，使用令牌登录后进入「上传版本」，把 `uploads/` 下所有 `*.upload.zip` 拖入批量校验（后台在 `worker_threads` 工作线程校验，不阻塞终端拉取目录），在概览或能力详情核对草稿并发布。

### 3. 内网终端首次接入

在新终端执行一次引导包安装即可（直接从内网服务拉取，无需管理员令牌，无需拷 `.tgz`）：

```sh
dsh plugin --profile web add --offline https://capabilities.intranet.example/bootstrap/dsh-cc-bootstrap.tgz
```

- 上述无版本号地址始终自动返回服务端最新已上传的引导包；指定版本号的地址（`/bootstrap/dsh-cc-bootstrap-<版本>.tgz`）仍受支持，且在请求的版本不存在时会自动回退返回最新版。

- 终端通过环境变量 `CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE` 信任发布方公钥；在 DSH 运行时若额外设置 `CAPABILITY_CENTER_CATALOG_URL` 会覆盖并锁定分发地址。
- 首次以 URL 安装时建议断公网并清空 pnpm 缓存验证无外网回源；如终端暂时无法通过 HTTP 访问服务，再退回拷贝 `.tgz` 使用本地绝对路径离线安装。

---

## 二、后续增量发布（按变更对象操作）

首次上线后，能力、管理台服务端和终端能力中心**各自独立演进和发布**，互不强制捆绑重启。

### 2.1 增量发能力（官方能力升级 / 第三方与外部能力导入）

- **官方能力升级**：修改 `capabilities/<目标>/` 源码并递增版本号（`capability.meta.json` 或 `package.json`），执行：
  ```sh
  pnpm build <目标>   # 输出至 dist/capabilities/<目标>/<id>-<version>.upload.zip
  ```
- **第三方 / 外部能力转制品**（内网终端不直接拉取 npm/GitHub/外网资源，须先在构建机转为标准 `.upload.zip`）：
  - **已有外部能力**（支持本地目录、`.zip`、`.tgz`、npm 包名、GitHub URL 或 HTTP(S) URL）：
    ```sh
    # 启动本地可视化转换工作台（兼容别名 pnpm import:ui）
    pnpm convert:ui

    # 或终端交互向导模式（兼容别名 pnpm import:tui；加 --yes 可非交互，--dry-run 仅预检）
    pnpm convert:tui <来源>
    ```
  - **从零新建能力**：
    ```sh
    pnpm cap:init <skill|plugin|composite> <id> [targetDir]
    # 编辑源码与 capability.json / package.json 后校验并打包
    pnpm cap:validate <capability.json|package.json>
    pnpm cap:pack <capability.json> <output.upload.zip>
    ```
- **预检与上线（不停服、终端免重装）**：
  1. 执行 `pnpm cap:inspect <output.upload.zip>` 核对声明字段、兼容矩阵、制品摘要与随包运行资源；
  2. 将 `.upload.zip` 拷入内网，在管理台「上传版本」页拖入校验（生成草稿，**不可覆盖已发布的同 ID 同版本**）；
  3. 核对草稿后点击发布，服务端单调推进 `revision`，所有终端自动同步目录并可一键安装/更新。

### 2.2 增量发管理台 / 分发服务端

仅修改了 `apps/admin/`、`packages/protocol/`、`packages/publisher/`、`packages/ui/` 或服务端工具时，**不需要重发能力和重装终端**：

1. **在构建机打纯运行时包**（追加 `--no-uploads` 跳过重复复制能力上传包）：
   ```sh
   pnpm build:deploy --no-uploads
   ```
2. **在内网服务器升级**：
   - 先做在线一致性备份：在管理台「概览」页点击 **「立即备份」**，或运行 `node app/backup.js`；
   - 停止当前管理台进程；
   - **严格保留现有 `data/` 目录（含 `catalog.sqlite`、`packages/`、`uploads/`、`bootstrap/`、`token.txt`）以及生产私钥/反向代理配置与定制后的 `start.sh`**，仅用新包中的 `app/` 整目录替换旧 `app/`；
   - 重新启动服务，检查 `GET /healthz` 返回正常及管理台首页可打开。升级期间已发布的目录与制品保持不变，终端无感知。

### 2.3 增量发终端能力中心（核心热更新 vs 引导壳升级）

终端能力中心拆为**可热更新的核心（`dsh-cc-core`）**和**极少变更的引导壳（`dsh-cc-bootstrap`）**：

- **场景 A：常规终端能力中心升级（只改了 `apps/dsh-plugin/core/`、UI 页面或安装器逻辑）**
  1. 在 `apps/dsh-plugin/core/manifest.json` 中递增 `version`；
  2. 运行 `pnpm build center`，生成 `dist/capabilities/center/dsh-cc-core-<版本>.upload.zip`；
  3. 登录管理台「上传版本」上传并发布该核心 ZIP（**服务端不停服**）；
  4. 已接入终端轮询或手动检查后自动拉取核心并热切换，按页面提示刷新即可生效；若新核心启动或自检失败，会**自动隔离并回退到上一可用核心**，无需重跑 `dsh plugin add`。
- **场景 B：引导壳变更或刷新新机装机包（改了 `apps/dsh-plugin/bootstrap/` 或需更新默认内置地址/公钥）**
  1. 在 `apps/dsh-plugin/bootstrap/package.json`（及按需同步 `core/manifest.json`）递增版本；
  2. 携带 `CAPABILITY_CENTER_CATALOG_URL`（及可选公钥/反馈邮箱环境变量）运行 `pnpm build center`；
  3. 登录管理台「概览」页，在引导包卡片点击 **「上传新引导包 (.tgz)」**，上传 `dist/capabilities/center/dsh-cc-bootstrap-<版本>.tgz`；
  4. **新接入终端**直接通过固定地址 `/bootstrap/dsh-cc-bootstrap.tgz` 安装最新版（无需修改安装文档中的版本号）；**存量终端**在能力中心内即可直接收到更新提示并一键更新，或重新执行一次 `dsh plugin --profile web add --offline https://capabilities.intranet.example/bootstrap/dsh-cc-bootstrap.tgz`（已有核心状态与本地账本保留）。

---

## 三、源码联调与本地运行

适合本机开发或源码部署机使用（`pnpm dev`、`pnpm build` 与 `node tools/preview.mjs` 会自动读取仓库根目录 `.env`，变量模板见 [.env.example](../../.env.example)）：

```sh
cp .env.example .env
pnpm install --frozen-lockfile --ignore-scripts
pnpm dev
```

- **本地开发（`pnpm dev`）**：`CAPABILITY_CENTER_CATALOG_URL` 留空即可，启动器会自动拉起管理台并注入当前局域网地址，将管理台与 DSH Web 地址写入 `.dev/runtime.json`。只允许本机访问使用 `pnpm dev --host 127.0.0.1`，不自动开浏览器使用 `pnpm dev --no-open`。
- **源码直跑预览（`node tools/preview.mjs`）**：离线预览已构建的核心前端页面。
- **持久化隔离**：已发布版本与原件存储在 `.admin-data/`（由 `CAPABILITY_CENTER_ADMIN_DATA` 控制）；`.dev/`、`.cache/` 与 `dist/` 可随时删除重建（删除 `.cache/deps/` 后下次构建将重新拉取运行依赖）。

---

## 四、环境变量参考

| 变量 | 用途 |
| --- | --- |
| `CAPABILITY_CENTER_ADMIN_TOKEN` | 管理台登录令牌（至少 24 字符）。`pnpm dev` 留空自动生成并写入 `.dev/admin-token` |
| `CAPABILITY_CENTER_ADMIN_DATA` | 数据目录路径（默认 `./.admin-data`，部署包默认 `./data`） |
| `CAPABILITY_CENTER_ADMIN_HOST` / `CAPABILITY_CENTER_ADMIN_PORT` | 服务监听地址与端口（默认 `127.0.0.1` / `8780`） |
| `CAPABILITY_CENTER_CATALOG_URL` | 构建时写入引导包的默认目录地址；服务端运行 `start.sh` 时设置同样会在下发引导包时动态注入该默认地址（不改磁盘原包）；若设在 DSH 终端运行时则会强制锁定该地址 |
| `CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE` | 管理台 Ed25519 私钥 PEM 路径（签名 `catalog.json` 与 `core-release-index.json`） |
| `CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE` | 终端 Ed25519 公钥 PEM 路径（校验目录签名） |
| `CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG` | 设为 `1` 时仅用于隔离联调允许未签名目录；**生产环境必须移除** |
| `CAPABILITY_CENTER_DEV_HOST` | 本地开发局域网绑定偏好（默认 `0.0.0.0`） |
| `CAPABILITY_CENTER_FEEDBACK_EMAIL` | 可选：写入引导包/运行时的反馈邮箱地址 |
| `DSH_HOST_VERSION` | 可选：在终端显式声明 DSH 宿主版本（默认自动从上下文探测） |

---

## 五、服务端数据目录与上传存储布局

以下路径均相对于 `CAPABILITY_CENTER_ADMIN_DATA`：

| 路径 | 内容 | 说明 |
| --- | --- | --- |
| `catalog.sqlite`（含 `-wal`、`-shm`） | 版本状态、上传回执、下载统计（`download_stats`）、遥测汇总、系统配置（`admin_settings`）、能力运营覆写（`capability_overrides`）、修订号与审计 | 事务持久化；同 ID/version 不可覆盖，可删除版本或整项能力后重新上传 |
| `uploads/<能力 ID>/<版本>/source.zip` | 原始上传 `.upload.zip` | 权限 `0600`（Windows 需配合 `icacls` 收紧），仅服务端审计留存 |
| `packages/<能力 ID>/<版本>/plugin.tgz \| skill.zip \| core.zip` | 主制品 | 同源 HTTP 下载，支持 `Range` 206 / `HEAD` / `ETag` |
| `packages/<能力 ID>/<版本>/assets/<资源名>.<zip\|bin>` | 随包 wheelhouse 或离线模型等运行资源 | 按声明校验 SHA-256 与字节数 |
| `bootstrap/dsh-cc-bootstrap-<版本>.tgz` | 终端首次引导安装包 | 可通过 `/bootstrap-index.json` 与管理台直接上传更新 |
| `backups/backup-<时间戳>/` | 一致性快照目录 | 含 `catalog.sqlite`（`VACUUM INTO`）、`packages/`、`uploads/`、`bootstrap/` 与 `backup-manifest.json` |

上传包内的文件必须严格落在 `capability.json` 与 `payload/*`，上传时经 `worker_threads` 异步校验摘要与依赖闭包，不阻塞 `/catalog.json` 分发。

---

## 六、日常运维、备份、迁移与终端自救

0. **系统设置、业务分类字典与能力运营配置（即时生效）**
   - **终端默认分发 URL**：可在管理台「系统设置」页在线维护默认分发服务器地址；保存后立即清空引导包内存缓存，新下载的 `dsh-cc-bootstrap.tgz` 自动嵌入最新地址（留空时回退到启动环境变量 `CAPABILITY_CENTER_CATALOG_URL`）。
   - **标准业务分类字典治理**：在「系统设置」页统一维护普通员工看到的业务分类列表，支持查看各分类的关联能力数、行内重命名同步更新所有关联能力，以及删除时按需选择「仅从预设移除」或「删除并从能力中级联移除」（涉及已发布能力时自动推进 `revision` 并重新签名目录）。
   - **能力标签与「去使用」配置**：在「上传版本」队列和「能力详情」页均可在不修改原制品 SHA-256 的前提下覆写业务场景标签、「去使用」开关及业务试用提示词；若该能力已发布，保存后会立即推进目录 `revision`，终端刷新或重新进入能力中心即可生效（含已安装能力）。
   - **可选大模型运营辅助**：在「系统设置」接入 OpenAI 兼容接口（如内网 vLLM / Ollama / DeepSeek API）后，可一键获取基于标准分类字典的标签推荐与面向普通员工的「去使用」提示词建议；所有 AI 结果均需管理员点击采纳，不会自动覆盖，纯离线环境保持关闭即可。
1. **在线一致性备份**
   - Web 方式：登录管理台「概览」页，在「存储与制品完整性」卡片点击 **「立即备份」**，服务端自动执行 SQLite 在线快照（`VACUUM INTO`）并整套拷贝制品与引导包至 `backups/`。
   - 定时任务方式：直接在部署机器调度 `node app/backup.js --data <数据目录> --out <备份输出目录>`，无需停服。
2. **引导包更新与包/版本清理**
   - 新的 `dsh-cc-bootstrap-*.tgz` 可直接在管理台「概览」页点击「上传新引导包 (.tgz)」上线；
   - 未发布草稿可点击「删除草稿」快速清理；需要清理测试引入的有问题版本或整项能力时，可在能力详情页执行单版本删除、勾选后「批量删除」或「删除该能力」。删除会同步清除数据库版本/回执/下载与遥测记录以及磁盘 `packages/` 与 `uploads/` 目录，并保留审计留痕；若目标版本仍被已发布的组合能力引用则会被阻止，需先下架或删除对应组合能力。
3. **服务器迁移与备份恢复（防回滚兼容说明）**
   - **标准迁移**：停写后把整个 `CAPABILITY_CENTER_ADMIN_DATA`（含 `catalog.sqlite`、`packages/`、`uploads/`、`bootstrap/`）一起迁往新机即可，终端完全无感知。
   - **防回滚保护与恢复机制**：服务端每次发布变更都会将目录 `revision` 推进至不低于当前 Unix 秒级时间戳的单调值，防止跨机重装或恢复昨天的历史备份后出现「新库修订号比终端旧缓存还小」的问题；若恢复历史备份后未立即发布新版本，管理员只需在管理台「概览」右上角点击 **「提升修订号」**（`POST /api/admin/bump-revision`），所有已接入终端即自动无感重同步。
4. **终端侧版本回退、空间清理与排查**
   - **切换/回退历史版本**：能力中心详情页支持明确确认后切换到目录中其他未撤回的兼容版本（`POST /api/actions/switch-version`），同时保留普通一键更新严格拒绝隐式降级（`DOWNGRADE_DETECTED`）。
   - **终端安全缓存清理（GC）**：设置弹窗提供「清理过期缓存」（`POST /api/storage/gc`），严格保护当前在用能力与 cores（`current`/`previous`/`pending`）及恢复现场，仅回收孤儿缓存与旧核心目录。
   - **脱敏诊断报告**：设置弹窗可一键复制或导出脱敏 JSON 诊断报告（`GET /api/diagnostics`）。
   - **终端手动重置目录缓存**：极少数情况下某台终端仍因历史环境遗留旧修订号缓存报错，可在错误提示条或「设置」弹窗中点击带二次确认的 **「重置目录缓存」**（`POST /api/catalog/reset-cache`），不影响已安装能力。

---

## 七、目标机实机验收清单

自动化测试通过不能替代目标机实机结论。上线前必须按以下环境与顺序在**断公网 + 空 pnpm 缓存 + 干净 DSH profile** 下实机验证：

- **目标终端基线**：Windows 10 x64（`deepseek-harness-0.2.1-rc.2`）、Windows 7 x64（`deepseek-harness-0.2.1-rc.5-win7`）、macOS（如适用）。
- **验证顺序**：
  1. 纯静态或无外部依赖插件安装、激活、提示刷新与卸载；
  2. 带随包 npm 与原生运行资产插件（如 `offline-ocr`）；
  3. 带独立 Python wheelhouse 技能（`office-enhancement`）、纯 Python 技能（`ofd-tools`）与宿主内置 Office/WPS 调用；
  4. 组合能力依赖安装、共享所有权保护与卸载；
  5. 核心包（`dsh-cc-core`）在线热更新、失败回退与重启恢复；
  6. 安全撤回（`revoke`）、断网只读管理、签名校验拒绝篡改目录、恢复备份后「提升修订号」全量终端重同步。
