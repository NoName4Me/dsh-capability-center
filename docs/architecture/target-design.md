# 离线能力包架构与协议

## 边界

管理后台是唯一上传和发布入口。开发者构建自包含 ZIP，管理员上传，后台只解析、检查及持久化，不运行上传代码。终端同步目录、下载所需制品，使用 DSH 原生插件管理、Skill 注册或独立 Python 环境安装。组合能力仅引用已经发布的能力，不重复内嵌子能力。

```mermaid
flowchart LR
  O["官方能力 (capabilities/)"] -->|pnpm build &lt;目标&gt; / all| Z["统一离线包 (*.upload.zip)"]
  E["外部 / 第三方能力<br/>(目录 / zip / tgz / npm / GitHub / URL)"] -->|pnpm convert:ui / convert:tui<br/>或 cap:init + cap:pack| Z
  Z --> U[管理台上传]
  U --> V[结构、身份、依赖及摘要校验]
  V --> S[草稿与制品存储]
  S -->|管理员发布| C[签名目录]
  C --> T[DSH 终端]
  T -->|按需下载同源制品| S
  T --> N[原生 DSH Bundle]
  T --> P[本地 wheelhouse / venv]
  T --> K[Skill 注册 / 组合账本]
```

Monorepo 结构：`apps/admin`、`apps/dsh-plugin`、`packages/protocol`、`packages/publisher`、`packages/ui`、`capabilities`、`tools`（含 `tools/cli` 内部导入打包 CLI）。运行端与管理台之间只需 HTTP(S)，无 npm、PyPI、Raw 服务。后台采用 Node HTTP、SQLite 与按能力 ID 和版本组织的本地文件，不引入额外中间件。

## 上传协议 v1

ZIP 根目录必须有 capability.json，结构为 {"schemaVersion":1,"item":{...}}。其他文件位于 payload/，全部必须在 item 中声明，无任意未声明文件。目录仍使用 schemaVersion 2，发布服务校验并将 payload 路径转换为自己的同源内容摘要路径；原 ZIP 保留供审计，终端下载校验过的内部原生制品，不必重复下载组合中的其他能力。

| 类型 | 内容 |
| --- | --- |
| plugin | 原生 .tgz（含第三方 npm 运行依赖及静态资源），可附运行资源及 wheelhouse |
| skill | 内部技能 ZIP：能力 ID/SKILL.md 及脚本等，可附运行资源及 wheelhouse |
| composite | 只有能力声明，固定 ID/version 子能力引用；无内嵌制品 |
| core | 内部核心 ZIP，走相同上传、草稿、发布流程，但在独立核心索引中出现 |

示例组合声明（A/B 必须已上传并发布，版本为示例）：

```json
{
  "schemaVersion": 1,
  "item": {
    "id": "office-toolkit",
    "type": "composite",
    "name": "办公工具集",
    "version": "1.0.0",
    "description": "组合办公增强与离线识别",
    "dependencies": [
      {"id": "office-enhancement", "version": "1.0.0"},
      {"id": "offline-ocr", "version": "1.0.0"}
    ],
    "checks": [{"type": "dependencies-ready"}],
    "usage": {"steps": ["安装组合", "使用子能力"], "inputs": "本地文档", "output": "处理结果", "example": "识别文档并处理 PDF"},
    "trial": {"prompt": "介绍已安装的办公能力及用法"}
  }
}
```

独立能力还需要 artifact：path、bytes、sha256。plugin 增加 install.packageName 及 plugin-bundle 检查；skill 增加 skill-discovery 检查。所有能力都有固定 ID、SemVer、说明、使用方式和试用提示，并支持可选业务场景分类 `scenarios`（字符串数组，供普通员工视图按业务场景筛选）与 `trial.enabled`（布尔值，设为 `false` 时隐藏终端「去使用」入口）。兼容条件可声明 dsh、os、arch、python。构建工具根据真实字节填充摘要与大小。管理台亦支持通过 `capability_overrides` 覆写 `scenarios`、`trial.enabled` 与 `trial.prompt`，覆写仅作用于签发目录并即时推进 `revision`，不修改已登记制品的 SHA-256。

### 第三方与外部能力转制品

除随仓维护的官方能力外，第三方或外部来源的技能与插件统一通过 `tools/cli` 转化为符合上述上传协议 v1 的 `.upload.zip` 后再交由管理台发布：

- **支持的外部来源**：本地目录、`.zip`、`.tgz`、npm 包名（含 `@scope/name`）、GitHub 仓库 URL 及 HTTP(S) 下载链接。
- **两种转换入口**：
  - **外部能力转换工作台**：使用 `pnpm convert:ui`（本地可视化转换工作台，兼容别名 `pnpm import:ui`）或 `pnpm convert:tui <来源>`（终端交互向导，兼容别名 `pnpm import:tui`；加 `--yes` 可非交互、`--dry-run` 仅预检），自动完成解压剥离（如 `__MACOSX`）、格式规范化与打包（业务分类归属统一在生产管理台维护，不在外网转换阶段录入）；
  - **从零自研能力**：使用 `pnpm cap:init <skill|plugin|composite> <id>` 生成脚手架，编辑后通过 `pnpm cap:validate`、`pnpm cap:pack` 生成 `.upload.zip`。
- **自动校验与强制边界**：导入与打包阶段统一通过 `packages/publisher` 校验——Skill 自动规范化 `SKILL.md` frontmatter；Plugin 校验真实 `bundleDependencies` 完整传递闭包并禁止安装钩子（`preinstall`/`install`/`postinstall`）；禁止使用官方保留前缀 `dsh-cc-`；所有制品的真实 `bytes` 与 `sha256` 由工具自动计算写入，打包后可用 `pnpm cap:inspect <upload.zip>` 复核。

### 命名

能力 ID 是稳定身份，不带厂商前缀，使用小写字母、数字和连字符，例如 `offline-ocr`、`ofd-tools`。保留前缀 `dsh-cc-` 只用于制品与运行时命名，能力 ID 不得以它开头；ID 里也不重复产品名，写 `offline-ocr` 而不是 `dsh-offline-ocr`。

包名不由交付方式决定，而由安装身份决定。本系统用同源 HTTP 交付 TGZ，不经 npm registry，`@scope/name` 不带来任何解析收益，只会让同一能力出现两套名字。所有官方插件统一使用 `dsh-cc-<能力 ID>`，对应关系由发布端强制校验。

| 对象 | 规则 | 示例 |
| --- | --- | --- |
| 能力 ID | 小写短名，与上游包名解耦 | `offline-ocr` |
| 官方插件 npm 包名 | `dsh-cc-<能力 ID>` | `dsh-cc-offline-ocr` |
| 插件制品 | `<npm 包名>-<版本>.tgz` | `dsh-cc-offline-ocr-1.0.0.tgz` |
| 平台包 | 固定名，不参与能力 ID 空间 | `dsh-cc-bootstrap`、`dsh-cc-core` |
| 核心制品 | `dsh-cc-core-<版本>.zip` | `dsh-cc-core-1.0.0.zip` |
| Skill 制品 | `<能力 ID>-<版本>-skill.zip`，Skill 没有 npm 安装身份，不加前缀 | `office-enhancement-1.0.0-skill.zip` |
| 运行资源 | `<能力 ID>-<版本>-<资源名>.zip` | `office-enhancement-1.0.0-wheelhouse.zip` |
| 上传包 | `<能力 ID>-<版本>.upload.zip`，仅管理台内部交接 | `offline-ocr-1.0.0.upload.zip` |
| 同源路由 | `/dsh-cc` 与 `/dsh-cc-<能力 ID>` | `/dsh-cc/api/status`、`/dsh-cc-offline-ocr` |
| 请求头 | `x-dsh-cc` | `x-dsh-cc: 1` |
| 运行时目录 | `DSH_HOME/dsh-cc` | `DSH_HOME/dsh-cc/runtimes/office-enhancement/1.0.0` |

上游制品需要保留作者与许可信息时，来源记录写入 `provenance`（上游包名、版本、仓库、摘要与许可），交付包名仍按上表改为 `dsh-cc-<能力 ID>`；不保留上游包名，避免同一能力出现两套安装身份。宿主提供的 `@deepseek-ai/*` 依赖是 peer，不随包交付，作用域保持不变。

### npm
运行依赖使用真实 npm bundleDependencies，把完整传递闭包随 TGZ 打包，不允许 Git/URL/file 依赖或依赖安装脚本。可选平台依赖、宿主提供的 @deepseek-ai peer 仍需目标机验证；不要将宿主自身依赖重复打包。终端使用本地 TGZ，并显式指定不可用的 loopback registry；rc.2 源码表明未知 registry 不进入配置的默认 fallback 列表，但实际 DSH/pnpm 行为、作用域配置、锁文件及断公网需真实验收。构建阶段允许在受控开发环境准备依赖，终端不能联网补齐。OCR 等官方能力在各自目录仅声明运行依赖版本与哈希（如 `runtime-deps.json`、`capability.meta.json`），构建阶段通过 `.cache/deps/` 本地缓存按需拉取并校验 SHA-256（支持镜像源覆盖），同时移除 npm 捆绑依赖的安装钩子；终端侧保持完全离线并按实际识别回归验证运行文件可用。

### Python
runtime.python.requirements 是固定 name/version/hashes 数组，runtime.assets 必须包含名为 wheelhouse、format 为 zip 的资源；ZIP 根目录存放所有锁定 wheel。禁止 sdist、网络依赖及任意安装命令；终端用 DSH Python 创建独立 venv，pip --no-index --find-links --require-hashes --no-deps 安装，随后执行 pip check。所有额外依赖闭包都要放入 wheelhouse；明确声明 inheritBuiltin 时可继承宿主内置库（Office 使用）。目标平台需有匹配 OS/架构/ABI wheel；不兼容时失败而不是在线补齐。资源也可以通过其他已声明 ZIP 或 BIN 随包交付。

### 组合
发布前校验引用版本均已上架。发布新的子版本不破坏旧组合，已发布旧版本可继续被引用；无法下架仍被已发布组合引用的版本。终端复用已安装的相同版本，所有权引用用于安全卸载。不同版本冲突不静默降级；目前只支持平面组合，不支持嵌套组合。

## 管理与信任边界

上传最大 128 MiB，单个 payload 最大 96 MiB。npm TGZ 解压后的校验上限为 512 MiB，普通上传 ZIP 与技能 ZIP 仍按解压大小和文件数量限制。服务拒绝路径穿越、链接、重复文件、缺少哈希与不合法 Bundle。发布端使用 SQLite 事务、按能力 ID 和版本组织的制品和原上传包收据，同 ID/version 的规范化声明和摘要不可覆盖。管理员令牌与终端访问分离；核心索引独立；目录可 Ed25519 签名；终端验证 SHA256、大小、可信同源与 revision。下架不删除已安装能力，撤回阻止分发相应版本。生产部署应通过内网 HTTPS、可信签名及外部网络阻断保证依赖不回源，当前单管理员模式不是企业 RBAC。

## 验收

管理台及解析器可通过本地 CI 测试；实际宿主安装/激活、跨平台 wheel/native addon、MCP 生命周期、断公网、Win7/Win10、权限和备份恢复需目标机验收。
