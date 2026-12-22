import { builtinModules } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const builtins = new Set(builtinModules)
const args = process.argv.slice(2)

// 默认先执行全量构建并附带上传包与引导包，一键产出最新部署包；
// 用 --no-uploads 仅打管理台服务端运行时，用 --skip-build 复用已有 dist/capabilities/ 产物。
const withUploads = !args.includes('--no-uploads')
const skipBuild = args.includes('--skip-build')
const skipCheck = args.includes('--skip-check')
const launcher = 'start.sh'

const staticAssets = [
  [join(root, 'apps', 'admin', 'index.html'), 'app/index.html'],
  [join(root, '.cache', 'vite', 'admin', 'app.js'), 'app/assets/app.js'],
  [join(root, '.cache', 'vite', 'admin', 'style.css'), 'app/assets/style.css'],
]

const zeroExternalDepsPlugin = {
  name: 'zero-external-deps',
  setup(build) {
    build.onResolve({ filter: /.*/ }, resolveArgs => {
      if (resolveArgs.kind === 'entry-point') return undefined
      if (resolveArgs.path.startsWith('node:') || builtins.has(resolveArgs.path)) {
        return { path: resolveArgs.path, external: true }
      }
      if (!resolveArgs.path.startsWith('.') && !resolveArgs.path.startsWith('/')) {
        return {
          errors: [{
            text: `${relative(root, resolveArgs.importer)} 依赖了外部包 ${resolveArgs.path}；部署包只支持 Node 内置模块。`,
          }],
        }
      }
      return undefined
    })
  },
}

function buildAdmin() {
  const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
  const result = spawnSync(process.execPath, [
    vite, 'build', '--config', join(root, 'vite.config.mjs'),
  ], { cwd: root, env: { ...process.env, VITE_TARGET: 'admin' }, encoding: 'utf8', stdio: 'inherit' })
  if (result.status !== 0) throw new Error('管理台前端构建失败')
}

function buildAllCapabilities() {
  const result = spawnSync(process.execPath, [
    join(root, 'tools', 'build.mjs'), 'all',
  ], { cwd: root, env: process.env, encoding: 'utf8', stdio: 'inherit' })
  if (result.status !== 0) throw new Error('能力与引导包全量构建失败')
}

async function bundleEntry(entryPoint, outfile) {
  await esbuild({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    plugins: [zeroExternalDepsPlugin],
  })
}

const START_SH = `#!/bin/sh
set -eu
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "未找到 node，请先安装 Node.js 24。" >&2; exit 1; }
node -e "const m=+process.versions.node.split('.')[0];if(m<22)process.exit(1)" \\
  || { echo "Node.js 版本过低，需要 22 或更高（建议 24）。当前 $(node -v)" >&2; exit 1; }
mkdir -p data
[ -f data/token.txt ] || node -e "require('fs').writeFileSync('data/token.txt',require('crypto').randomBytes(32).toString('hex'))"
CAPABILITY_CENTER_ADMIN_TOKEN=\${CAPABILITY_CENTER_ADMIN_TOKEN:-$(cat data/token.txt)}
CAPABILITY_CENTER_ADMIN_HOST=\${CAPABILITY_CENTER_ADMIN_HOST:-127.0.0.1}
CAPABILITY_CENTER_ADMIN_PORT=\${CAPABILITY_CENTER_ADMIN_PORT:-8780}
CAPABILITY_CENTER_ADMIN_DATA=\${CAPABILITY_CENTER_ADMIN_DATA:-$(pwd)/data}
CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=\${CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG:-1}
CAPABILITY_CENTER_CATALOG_URL=\${CAPABILITY_CENTER_CATALOG_URL:-}
export CAPABILITY_CENTER_ADMIN_TOKEN CAPABILITY_CENTER_ADMIN_HOST CAPABILITY_CENTER_ADMIN_PORT
export CAPABILITY_CENTER_ADMIN_DATA CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG CAPABILITY_CENTER_CATALOG_URL
echo "管理台地址: http://$CAPABILITY_CENTER_ADMIN_HOST:$CAPABILITY_CENTER_ADMIN_PORT/"
if [ -n "$CAPABILITY_CENTER_CATALOG_URL" ]; then
  echo "终端能力中心地址: $CAPABILITY_CENTER_CATALOG_URL"
fi
echo "管理员令牌: data/token.txt"
exec node app/server.js
`

function readme({ files, uploads }) {
  const lines = [
    'DSH 能力中心 · Linux 分发服务部署包',
    '',
    `app/ 文件数：${files}`,
    '',
    '一、启动',
    '  sh start.sh',
    '  首次运行会在 data/token.txt 生成管理员令牌，管理台默认 http://127.0.0.1:8780/',
    '  需要同网段其他机器访问时，先设置 CAPABILITY_CENTER_ADMIN_HOST=0.0.0.0 并放行防火墙端口',
    '  如需在启动时直接指定终端默认连接的能力中心地址（无需重新构建引导包），可传入：',
    '    CAPABILITY_CENTER_ADMIN_HOST=0.0.0.0 CAPABILITY_CENTER_CATALOG_URL=http://<服务器IP>:8780/ sh start.sh',
    '  服务端下发引导包时会自动将该地址注入引导包的默认配置。',
    '',
    '二、增量升级服务端',
    '  先备份并停服，保留 data/ 与定制的 start.sh/私钥，仅整目录替换 app/ 后重启即可。',
    '',
    '三、发布能力与引导包',
    '  浏览器打开管理台，输入 data/token.txt 中的令牌，上传 *.upload.zip，检查草稿后发布（未发布的草稿支持安全删除）。',
    '  首次安装使用的 dsh-cc-bootstrap-*.tgz 也可直接在管理台「概览」页上传更新。',
    uploads ? '  本包已附带 uploads/ 目录，可直接上传其中的 ZIP。' : '  上传包请单独复制到本机。',
    '',
    '四、终端安装',
    '  引导插件已放在 data/bootstrap/，启动后可直接在 DSH 桌面端插件管理中填入以下固定 URL 安装最新版：',
    '    http://<本机IP>:8780/bootstrap/dsh-cc-bootstrap.tgz',
    '  （带版本号的历史地址仍受支持，若请求的版本不存在将自动回退到最新已上传版本。）',
    '  也可在管理台「概览」页一键复制插件地址或下载 .tgz 本地导入。',
    '  可访问 /bootstrap-index.json 查看当前可用的引导包版本。',
    '  DSH 运行时不需要管理员令牌。',
    '',
    '五、本包的安全边界（内网联调用途）',
    '  - 目录未签名：启动脚本设置 CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG=1。',
    '    生产环境应改为配置 CAPABILITY_CENTER_CATALOG_SIGNING_KEY_FILE 并在终端配置公钥。',
    '  - 服务本身只提供 HTTP，不包含 TLS；需要 HTTPS 时在外部反向代理终止。',
    '  - 上传原件与制品文件默认权限为 0600。',
    '',
    '六、备份、迁移与运维',
    '  data/ 内含 catalog.sqlite（含 -wal、-shm）、packages、uploads、bootstrap，',
    '  推荐在管理台「概览」页点击「立即备份」或运行 node app/backup.js 生成在线一致性快照（data/backups/）。',
    '  迁移服务器请整目录迁移 data/；若从历史备份恢复或重置服务端库后，点击管理台「提升修订号」，终端即可无感重同步。',
    '',
  ]
  return lines.join('\n') + '\n'
}

async function selfCheck(dir) {
  for (const required of ['app/server.js', 'app/upload-worker.js', 'app/backup.js', 'app/package.json']) {
    if (!existsSync(join(dir, required))) {
      throw new Error(`部署包缺少关键文件：${required}`)
    }
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'cc-deploy-check-'))
  const child = spawn(process.execPath, [join(dir, 'app', 'server.js')], {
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
  console.log('目标平台：linux')
  if (withUploads && !skipBuild) {
    console.log('正在全量构建能力、核心与引导包...')
    buildAllCapabilities()
  } else {
    buildAdmin()
  }

  const outRoot = join(root, 'dist', 'deploy')
  const appRoot = join(outRoot, 'app')
  await rm(outRoot, { recursive: true, force: true })
  await mkdir(appRoot, { recursive: true })
  await writeFile(join(appRoot, 'package.json'), '{\n  "type": "module"\n}\n', 'utf8')

  await Promise.all([
    bundleEntry(join(root, 'apps', 'admin', 'server.js'), join(appRoot, 'server.js')),
    bundleEntry(join(root, 'apps', 'admin', 'upload-worker.js'), join(appRoot, 'upload-worker.js')),
    bundleEntry(join(root, 'tools', 'backup-admin.mjs'), join(appRoot, 'backup.js')),
  ])

  for (const [src, relDest] of staticAssets) {
    if (!existsSync(src)) throw new Error(`缺少静态资源：${relative(root, src)}`)
    const target = join(outRoot, relDest)
    await mkdir(dirname(target), { recursive: true })
    await cp(src, target)
  }

  let appFiles = 0
  let bytes = 0
  async function measure(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await measure(full)
      else if (entry.isFile()) {
        appFiles += 1
        bytes += (await stat(full)).size
      }
    }
  }
  await measure(appRoot)

  await writeFile(join(outRoot, launcher), START_SH, 'utf8')
  await chmod(join(outRoot, launcher), 0o755)

  const uploads = withUploads ? await copyUploads(outRoot) : 0
  const bootstrap = await copyBootstrap(outRoot)
  await writeFile(join(outRoot, 'README.txt'), readme({ files: appFiles, uploads }), 'utf8')

  if (!skipCheck) {
    await selfCheck(outRoot)
    console.log('自检通过：目录、管理台首页与脚本均可访问。')
  }

  console.log(`部署包：${outRoot}`)
  console.log(`app/ 文件 ${appFiles} 个，${(bytes / 1024).toFixed(0)} KiB，启动脚本 ${launcher}`)
  if (uploads) console.log(`附带上传包 ${uploads} 个`)
  if (bootstrap) console.log('附带引导包 data/bootstrap/')
}

async function copyUploads(outRoot) {
  const source = join(root, 'dist', 'capabilities')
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
  const source = join(root, 'dist', 'capabilities', 'center')
  if (!existsSync(source)) return false
  const name = (await readdir(source)).find(file => /^dsh-cc-bootstrap-.*\.tgz$/u.test(file))
  if (!name) return false
  // 放到 data/bootstrap 下，服务启动后即可通过 /bootstrap/<文件名> 分发。
  await mkdir(join(outRoot, 'data', 'bootstrap'), { recursive: true })
  await cp(join(source, name), join(outRoot, 'data', 'bootstrap', name))
  return true
}

await main()
