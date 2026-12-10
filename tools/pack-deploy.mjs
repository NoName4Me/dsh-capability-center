import { builtinModules } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const builtins = new Set(builtinModules)
const args = process.argv.slice(2)

function valueOf(name) {
  const index = args.indexOf('--' + name)
  return index < 0 ? undefined : args[index + 1]
}

const platform = valueOf('platform') || process.platform
// 默认带上上传包，便于一台机器完成"分发 + 上传发布"；用 --no-uploads 可只打运行时。
const withUploads = !args.includes('--no-uploads')
const skipCheck = args.includes('--skip-check')
const launcher = { win32: 'start.cmd', linux: 'start.sh', darwin: 'start.sh' }[platform]
if (!launcher) throw new Error(`不支持的目标平台：${platform}（可用 win32、linux、darwin）`)

const entry = join(root, 'apps', 'admin', 'server.js')
const staticAssets = [
  join(root, 'apps', 'admin', 'index.html'),
  join(root, '.build', 'admin', 'app.js'),
  join(root, '.build', 'admin', 'style.css'),
]
// 部署包内的静态资源落到普通目录，避免 .build 这类点目录在拷贝/压缩过程中被忽略。
const deployedAssets = new Map([
  [join(root, '.build', 'admin', 'app.js'), 'apps/admin/assets/app.js'],
  [join(root, '.build', 'admin', 'style.css'), 'apps/admin/assets/style.css'],
])
const IMPORT = /(?:from\s*|import\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gmu
const WORKER_URL = /new\s+URL\(\s*['"](\.[^'"]+\.js)['"]\s*,\s*import\.meta\.url\s*\)/gu

function buildAdmin() {
  const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
  const result = spawnSync(process.execPath, [
    vite, 'build', '--config', join(root, 'vite.admin.config.mjs'),
  ], { cwd: root, encoding: 'utf8', stdio: 'inherit' })
  if (result.status !== 0) throw new Error('管理台前端构建失败')
}

async function resolveFile(specifier, fromFile) {
  const base = join(dirname(fromFile), specifier)
  for (const candidate of [base, base + '.js', join(base, 'index.js')]) {
    if (existsSync(candidate) && (await stat(candidate)).isFile()) return candidate
  }
  return undefined
}

// 从真实 import 图推导运行时文件，避免硬编码清单随代码漂移而静默漏文件。
async function collectClosure(fromFile, seen = new Set()) {
  if (seen.has(fromFile)) return seen
  seen.add(fromFile)
  const source = await readFile(fromFile, 'utf8')
  for (const match of source.matchAll(IMPORT)) {
    const specifier = match[1]
    if (specifier.startsWith('node:')) continue
    if (builtins.has(specifier)) continue
    if (!specifier.startsWith('.')) {
      throw new Error(
        `${relative(root, fromFile)} 依赖了外部包 ${specifier}；`
        + '部署包只支持 Node 内置模块，请改为内置实现或显式内联该依赖。',
      )
    }
    const resolved = await resolveFile(specifier, fromFile)
    if (!resolved) throw new Error(`${relative(root, fromFile)} 的依赖 ${specifier} 无法解析`)
    await collectClosure(resolved, seen)
  }
  for (const match of source.matchAll(WORKER_URL)) {
    const resolved = await resolveFile(match[1], fromFile)
    if (!resolved) throw new Error(`${relative(root, fromFile)} 的工作线程模块 ${match[1]} 无法解析`)
    await collectClosure(resolved, seen)
  }
  return seen
}

// 只用单行语句与 goto，避免 cmd.exe 解析多行括号块时出错。
const START_CMD = `@echo off
chcp 65001 >nul
setlocal
set "PATH=%USERPROFILE%\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin;%PATH%"
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto NO_NODE
node -e "const m=+process.versions.node.split('.')[0];if(m<22)process.exit(1)"
if errorlevel 1 goto OLD_NODE
if not exist "data" mkdir "data"
if not exist "data\\token.txt" node -e "require('fs').writeFileSync('data/token.txt',require('crypto').randomBytes(32).toString('hex'))"
set /p CAPABILITY_CENTER_ADMIN_TOKEN=<"data\\token.txt"
if not defined CAPABILITY_CENTER_ADMIN_TOKEN goto NO_TOKEN
if not defined CAPABILITY_CENTER_ADMIN_HOST set "CAPABILITY_CENTER_ADMIN_HOST=127.0.0.1"
if not defined CAPABILITY_CENTER_ADMIN_PORT set "CAPABILITY_CENTER_ADMIN_PORT=8780"
if not defined CAPABILITY_CENTER_ADMIN_DATA set "CAPABILITY_CENTER_ADMIN_DATA=%~dp0data"
if not defined CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG set "CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=1"
echo 管理台地址: http://%CAPABILITY_CENTER_ADMIN_HOST%:%CAPABILITY_CENTER_ADMIN_PORT%/
echo 管理员令牌: data\\token.txt
node "%~dp0apps\\admin\\server.js"
goto END

:NO_NODE
echo 未找到 node，请先安装 Node.js 24 并加入 PATH。
goto FAIL

:OLD_NODE
echo Node.js 版本过低，需要 22 或更高（建议 24）。当前版本：
node -v
goto FAIL

:NO_TOKEN
echo 无法读取 data\\token.txt。
goto FAIL

:FAIL
pause
exit /b 1

:END
endlocal
`

const START_SH = `#!/bin/sh
set -eu
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "未找到 node，请先安装 Node.js 24。" >&2; exit 1; }
node -e "const m=+process.versions.node.split('.')[0];if(m<22)process.exit(1)" \\
  || { echo "Node.js 版本过低，需要 22 或更高（建议 24）。当前 $(node -v)" >&2; exit 1; }
mkdir -p data
[ -f data/token.txt ] || node -e "require('fs').writeFileSync('data/token.txt',require('crypto').randomBytes(32).toString('hex'))"
CAPABILITY_CENTER_ADMIN_TOKEN=$(cat data/token.txt)
CAPABILITY_CENTER_ADMIN_HOST=\${CAPABILITY_CENTER_ADMIN_HOST:-127.0.0.1}
CAPABILITY_CENTER_ADMIN_PORT=\${CAPABILITY_CENTER_ADMIN_PORT:-8780}
CAPABILITY_CENTER_ADMIN_DATA=\${CAPABILITY_CENTER_ADMIN_DATA:-$(pwd)/data}
CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=\${CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG:-1}
export CAPABILITY_CENTER_ADMIN_TOKEN CAPABILITY_CENTER_ADMIN_HOST CAPABILITY_CENTER_ADMIN_PORT
export CAPABILITY_CENTER_ADMIN_DATA CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG
echo "管理台地址: http://$CAPABILITY_CENTER_ADMIN_HOST:$CAPABILITY_CENTER_ADMIN_PORT/"
echo "管理员令牌: data/token.txt"
exec node apps/admin/server.js
`

function readme({ files, uploads, bootstrap }) {
  const lines = [
    'DSH 能力中心 · 分发服务部署包',
    '',
    `平台：${platform}`,
    `文件数：${files}`,
    '',
    '一、启动',
    platform === 'win32' ? '  双击 start.cmd（或在命令行执行）' : '  sh start.sh',
    '  首次运行会在 data\\token.txt 生成管理员令牌，管理台默认 http://127.0.0.1:8780/',
    '  需要同网段其他机器访问时，先设置 CAPABILITY_CENTER_ADMIN_HOST=0.0.0.0',
    '  并放行防火墙端口（Windows：netsh advfirewall firewall add rule ...）',
    '',
    '二、发布能力与引导包',
    '  浏览器打开管理台，输入 data/token.txt 中的令牌，上传 *.upload.zip，检查草稿后发布（未发布的草稿支持安全删除）。',
    '  首次安装使用的 dsh-cc-bootstrap-*.tgz 也可直接在管理台「概览」页上传更新。',
    uploads ? '  本包已附带 uploads/ 目录，可直接上传其中的 ZIP。' : '  上传包请单独复制到本机。',
    '',
    '三、终端安装',
    '  引导插件已放在 data/bootstrap/，可直接通过 URL 安装，无需拷贝文件：',
    '    dsh plugin --profile web add --offline http://<本机IP>:8780/bootstrap/dsh-cc-bootstrap-<版本>.tgz',
    '  可访问 /bootstrap-index.json 查看当前可用的引导包版本。',
    '  若目标机无法访问该地址，再退回到本地拷贝方式：',
    '    dsh plugin --profile web add --offline <绝对路径>\\dsh-cc-bootstrap-<版本>.tgz',
    '  首次以 URL 方式安装时应断网并清空 pnpm 缓存，确认不会回源公网。',
    '  DSH 运行时不需要管理员令牌。',
    '',
    '四、本包的安全边界（内网联调用途）',
    '  - 目录未签名：启动脚本设置 CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=1。',
    '    生产环境应改为配置 CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE 并在终端配置公钥。',
    '  - 服务本身只提供 HTTP，不包含 TLS；需要 HTTPS 时在外部反向代理终止。',
    '  - 上传原件与制品的 0600 权限仅在 POSIX 生效，Windows 会忽略该位。',
    '    需要收紧时对 data 目录使用 icacls。',
    '',
    '五、备份、迁移与运维',
    '  data/ 内含 catalog.sqlite（含 -wal、-shm）、packages、uploads、bootstrap，',
    '  推荐在管理台「概览」页点击「立即备份」或运行 node tools/backup-admin.mjs 生成在线一致性快照（data/backups/）。',
    '  迁移服务器请整目录迁移 data/；若从历史备份恢复或重置服务端库后，点击管理台「提升修订号」，终端即可无感重同步。',
    '',
  ]
  return lines.join('\r\n') + '\r\n'
}

async function selfCheck(dir) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cc-deploy-check-'))
  const child = spawn(process.execPath, [join(dir, 'apps', 'admin', 'server.js')], {
    cwd: dir,
    env: {
      ...process.env,
      CAPABILITY_CENTER_ADMIN_TOKEN: 'x'.repeat(32),
      CAPABILITY_CENTER_ADMIN_DATA: dataDir,
      CAPABILITY_CENTER_ADMIN_HOST: '127.0.0.1',
      CAPABILITY_CENTER_ADMIN_PORT: '0',
      CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const fail = reason => new Error(`部署包自检失败：${reason}\n${output.slice(-2000)}`)
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(fail('30 秒内未启动')), 30_000)
      child.stdout.on('data', chunk => {
        output += chunk.toString()
        const match = /Distribution URL: (http:\/\/\S+\/)/u.exec(output)
        if (match) { clearTimeout(timer); resolve(match[1]) }
      })
      child.stderr.on('data', chunk => { output += chunk.toString() })
      child.on('exit', code => { clearTimeout(timer); reject(fail(`进程提前退出（${code}）`)) })
    })
    const catalog = await (await fetch(new URL('catalog.json', base))).json()
    if (catalog?.schemaVersion !== 2) throw fail('catalog.json 结构不符')
    const page = await fetch(base)
    if (page.status !== 200 || !String(page.headers.get('content-type')).includes('text/html')) {
      throw fail('管理台首页不可用')
    }
    const script = await fetch(new URL('app.js', base))
    if (script.status !== 200) throw fail('管理台脚本不可用')
  } finally {
    child.kill()
    await rm(dataDir, { recursive: true, force: true })
  }
}

async function main() {
  console.log(`目标平台：${platform}`)
  buildAdmin()

  const files = await collectClosure(entry)
  for (const asset of staticAssets) {
    if (!existsSync(asset)) throw new Error(`缺少静态资源：${relative(root, asset)}`)
    files.add(asset)
  }

  const outRoot = join(root, 'dist-deploy', platform)
  await rm(outRoot, { recursive: true, force: true })
  let bytes = 0
  for (const file of files) {
    const target = join(outRoot, deployedAssets.get(file) ?? relative(root, file))
    await mkdir(dirname(target), { recursive: true })
    await cp(file, target)
    bytes += (await stat(target)).size
  }

  // Windows 批处理必须 CRLF，否则 cmd.exe 解析多行语句会错乱。
  const launcherText = platform === 'win32' ? START_CMD.replace(/\r?\n/gu, '\r\n') : START_SH
  await writeFile(join(outRoot, launcher), launcherText, 'utf8')
  if (platform !== 'win32') await chmod(join(outRoot, launcher), 0o755)

  const uploads = withUploads ? await copyUploads(outRoot) : 0
  const bootstrap = await copyBootstrap(outRoot)
  await writeFile(join(outRoot, 'README.txt'), readme({ files: files.size, uploads, bootstrap }), 'utf8')

  if (!skipCheck) {
    await selfCheck(outRoot)
    console.log('自检通过：目录、管理台首页与脚本均可访问。')
  }

  console.log(`部署包：${outRoot}`)
  console.log(`运行时文件 ${files.size} 个，${(bytes / 1024).toFixed(0)} KiB，启动脚本 ${launcher}`)
  if (uploads) console.log(`附带上传包 ${uploads} 个`)
  if (bootstrap) console.log('附带引导包 data/bootstrap/')
}

async function copyUploads(outRoot) {
  const source = join(root, 'dist-independent')
  if (!existsSync(source)) return 0
  let count = 0
  for (const target of await readdir(source, { withFileTypes: true })) {
    if (!target.isDirectory()) continue
    for (const name of await readdir(join(source, target.name))) {
      if (!name.endsWith('.upload.zip')) continue
      const destination = join(outRoot, 'uploads', name)
      await mkdir(dirname(destination), { recursive: true })
      await cp(join(source, target.name, name), destination)
      count += 1
    }
  }
  return count
}

async function copyBootstrap(outRoot) {
  const source = join(root, 'dist-independent', 'center', 'packages')
  if (!existsSync(source)) return false
  const name = (await readdir(source)).find(file => /^dsh-cc-bootstrap-.*\.tgz$/u.test(file))
  if (!name) return false
  // 放到 data/bootstrap 下，服务启动后即可通过 /bootstrap/<文件名> 分发。
  await mkdir(join(outRoot, 'data', 'bootstrap'), { recursive: true })
  await cp(join(source, name), join(outRoot, 'data', 'bootstrap', name))
  return true
}

await main()
