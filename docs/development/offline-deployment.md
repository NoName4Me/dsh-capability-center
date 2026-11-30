# 管理台部署与联调

本地 Node 24、pnpm 10.18.3。无需部署任何制品私服。

```sh
git pull
pnpm install --frozen-lockfile --ignore-scripts
pnpm pack:target auto-continue
pnpm dev
```

首次启动先执行 `cp .env.example .env`。`pnpm dev`、`pnpm start:admin`、`pnpm pack:target` 和 `pnpm dev:preview` 都会读取根目录 `.env`。

`pnpm dev` 默认启用局域网访问：管理台监听全部接口，DSH Web 绑定当前局域网 IPv4，启动终端会打印本机与局域网管理台地址和 DSH Web 地址，并把当前地址写入 `.dev/runtime.json`。未配置 `CAPABILITY_CENTER_ADMIN_TOKEN` 时，开发令牌写入 `.dev/admin-token` 并显示在启动日志中；配置后则直接使用 `.env` 中的固定令牌。局域网内其他设备可使用打印出的地址；只在本机联调时运行 `pnpm dev --host 127.0.0.1`，不自动打开浏览器时运行 `pnpm dev --no-open`。打开管理台上传 `dist-independent/auto-continue` 中的 `.upload.zip`，确认草稿详情，点击发布。DSH 侧栏进入能力中心并刷新；检查安装、激活、去使用、卸载及重启恢复。测试第二个新能力和新版本是否出现红点。

一体部署使用 `CAPABILITY_CENTER_ADMIN_TOKEN`、`CAPABILITY_CENTER_ADMIN_DATA`、`CAPABILITY_CENTER_ADMIN_HOST` 和 `CAPABILITY_CENTER_ADMIN_PORT`。测试允许 `CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=1`；生产删除该选项，生成 Ed25519 私钥，并让终端信任公钥：

```sh
openssl genpkey -algorithm ED25519 -out catalog-private.pem
openssl pkey -in catalog-private.pem -pubout -out catalog-public.pem
chmod 600 catalog-private.pem
export CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE="$PWD/catalog-private.pem"
pnpm start:admin
```

在构建机上把终端可访问的 HTTPS 分发地址写入引导插件：

```sh
CAPABILITY_CENTER_CATALOG_URL=https://capabilities.intranet.example/ pnpm pack:target center
```

也可以把 `CAPABILITY_CENTER_CATALOG_URL` 写入构建机根目录 `.env` 后执行 `pnpm pack:target center`。本地开发时该项留空，启动器会自动启动管理台，并把此次局域网管理台地址注入 DSH 进程。

把生成的 `dist-independent/center/packages/capability-center-*.tgz` 交给终端首次安装。打开能力中心后会自动加载目录。分发地址和离线管理位于右上角「设置」。已有引导包的终端需要替换引导 TGZ 才能获得新的内置地址，核心上传 ZIP 用于更新核心页面与逻辑。用户已保存的地址优先于包内默认值，显式离线选择会保留。

终端通过 `CAPABILITY_CENTER_CATALOG_PUBLIC_KEY_FILE` 配置信任公钥。如果部署方在 DSH **运行时**另外设置了 `CAPABILITY_CENTER_CATALOG_URL`，终端会锁定该地址。构建环境变量留空时包内没有默认地址，适用于本地开发或手动联调。终端安装无需管理令牌。

数据目录包括 catalog.sqlite（WAL）、packages、uploads，需要一起备份；停止写入或使用一致性快照。管理台默认本机监听，生产反向代理/网络访问控制由部署侧配置。

### 上传与存储路径

以下路径均相对于 `CAPABILITY_CENTER_ADMIN_DATA`，开发环境默认为仓库根目录 `.admin-data`：

| 路径 | 内容 | 规则 |
| --- | --- | --- |
| `uploads/<能力 ID>/<版本>/source.zip` | 管理台上传的原始 ZIP | 文件权限 `0600`，仅服务端留存 |
| `packages/<能力 ID>/<版本>/plugin.tgz` | npm Bundle | 主制品 |
| `packages/<能力 ID>/<版本>/skill.zip` 或 `core.zip` | Skill 或核心更新包 | 主制品 |
| `packages/<能力 ID>/<版本>/assets/<资源名>.<zip\|bin>` | wheelhouse 或其他随包运行资源 | 文件名取自资源声明 |
| `catalog.sqlite` | 版本状态、上传回执、目录修订和审计记录 | 同 ID/version 只登记一次；声明或摘要变化会被拒绝 |

上传包内部的制品必须声明为 `payload/*`。服务校验摘要后，为新版本记录按能力 ID 和版本生成的制品路径。普通能力通过 `catalog.json` 提供版本路径和 SHA-256，核心更新继续使用 `core-release-index.json` 中的兼容地址。同一能力的同一版本不可覆盖。

验收顺序：无依赖插件、OCR（随包 npm 依赖和模型）、Office（包内 wheel）、组合引用、Core 上传更新、撤回和失联缓存。用实际 DSH Mac/Win10/Win7、干净 profile 和空 pnpm 缓存，阻断公网；检查请求日志与真实激活。构建能力时可预先在受控机器下载依赖，但上传后的安装不需要私服。任何未通过实机验收的平台不得标记已支持。
