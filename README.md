# DSH 能力中心

面向内网 DSH 的能力发现、安装、更新和管理。自本次架构调整起，**所有能力统一以 ZIP 通过管理台上传并发布**。不部署 Nexus、Verdaccio、PyPI 或 Raw 私服；能力安装不从公网补齐依赖。

## 开发启动

需要 Node.js 24、pnpm 10.18.3、Python 3（用于构建）、实际 DSH CLI。

```sh
cp .env.example .env
pnpm install --frozen-lockfile --ignore-scripts
pnpm dev
```

开发启动器构建中心引导插件，启动本地管理台（默认 8780），将引导插件离线安装到隔离的 DSH Web profile，打开 DSH Web（默认 4174）。如果 `.env` 中没有 `CAPABILITY_CENTER_ADMIN_TOKEN`，启动器会生成开发令牌，写入 `.dev/admin-token`，同时在终端显示一次。当前管理台、目录和 DSH Web 地址写入 `.dev/runtime.json`。管理台默认监听全部接口，DSH Web 自动绑定当前局域网 IPv4 地址，终端会打印局域网访问地址；只允许本机访问时使用 `pnpm dev --host 127.0.0.1`，不自动打开浏览器时使用 `pnpm dev --no-open`。进入侧栏能力中心；在管理台上传并发布后，终端刷新目录。

已发布版本、目录索引和上传原件保存在根目录 `.admin-data`，不会因为删除 `.dev` 或 `.build*` 丢失。首次启动发现空目录时，开发启动器会构建并导入当前官方能力。`.dev/dsh-home` 只保存可重建的隔离 DSH profile。

`pnpm dev`、`pnpm dev:preview`、`pnpm pack:target`、`pnpm start:admin` 都会自动读取根目录 `.env`。变量模板见 [.env.example](.env.example)，常用配置如下：

| 变量 | 用途 |
| --- | --- |
| `CAPABILITY_CENTER_ADMIN_TOKEN` | 管理台登录令牌。开发环境可留空自动生成；长期部署必须设置至少 24 个字符 |
| `CAPABILITY_CENTER_CATALOG_URL` | 打包进终端的默认分发地址。本地 `pnpm dev` 留空时会自动启动管理台并注入局域网地址 |
| `CAPABILITY_CENTER_ADMIN_HOST` / `CAPABILITY_CENTER_ADMIN_PORT` | 管理台与分发服务的监听地址和端口 |
| `CAPABILITY_CENTER_ADMIN_DATA` | SQLite、上传原件和制品的持久数据目录 |
| `CAPABILITY_CENTER_DEV_HOST` | 本地开发局域网绑定偏好，默认 `0.0.0.0` |
| `CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE` | 管理台使用的目录签名私钥路径 |
| `CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE` | 终端使用的目录验签公钥路径 |
| `CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG` | 仅为隔离联调允许未签名目录；生产环境应删除 |

仅预览能力中心页面可运行 `pnpm dev:preview`。预览从管理后台读取目录，默认地址为 `http://127.0.0.1:8780/`，可通过 `CAPABILITY_CENTER_CATALOG_URL` 指定其他地址。

## 独立打包

```sh
pnpm pack:target center
pnpm pack:target auto-continue
pnpm pack:target offline-ocr
pnpm pack:target drawio
pnpm pack:target office-enhancement
pnpm pack:target genui
pnpm pack:target univer-office
```

每项生成 `dist-independent/<目标>/*.upload.zip`。在管理台上传并检查草稿，点击发布后后台更新目录或核心索引，DSH 刷新目录后按需下载。直接运行 `pnpm build` 等同于构建 `center`。中心的 packages/dsh-cc-bootstrap-1.0.0.tgz 是首次引导安装的 DSH 原生文件；后续核心更新通过 center 的上传 ZIP 发布。第三方能力参见 [离线能力包协议](docs/architecture/target-design.md)，一般使用 `pnpm pack:capability capability.json output.zip`。

命名规则：能力 ID 不带前缀（如 `drawio`、`univer-office`），官方插件包名统一为 `dsh-cc-<能力 ID>`，Skill 制品为 `<能力 ID>-<版本>-skill.zip`。上游包名只记录在 `provenance` 中，不作为安装身份。完整对照表见[命名](docs/architecture/target-design.md#命名)。

## 一体部署管理后台与分发

```sh
export CAPABILITY_CENTER_ADMIN_TOKEN="$(openssl rand -hex 32)"
export CAPABILITY_CENTER_ADMIN_DATA="$HOME/dsh-cc-admin"
# 仅本机联调可显式允许未签名目录
export CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=1
pnpm start:admin
```

一个后台进程管理版本、生成索引并提供 HTTP 制品下载。版本状态存于 SQLite，制品存于本地文件系统。后台默认绑定 127.0.0.1:8780，生产部署使用可信 HTTPS 及 Ed25519 签名、持久存储和受控终端访问。打包中心时通过 `CAPABILITY_CENTER_CATALOG_URL` 内置分发地址。终端安装生成的引导包即可读取目录，无需输入管理令牌。详见 [部署与联调](docs/development/offline-deployment.md)。

[完整交互文档](docs/capability-center.html)

## 验证

```sh
pnpm typecheck
pnpm test:packages
# 全量回归需要 Python Office 测试依赖
pnpm test
```

真实 DSH 的原生插件管理、Win10/Win7、空 pnpm 缓存和断公网验证仍需在目标机执行。中心包代码没有提供公网依赖回退；DSH 自身配置、作用域 registry 和网络策略也必须验证。

[完整文档索引](docs/README.md)
