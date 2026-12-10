import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const devRoot = join(root, '.dev')
const lockPath = join(devRoot, 'dev.lock')
const packagesRoot = join(devRoot, 'packages')
const adminTokenPath = join(devRoot, 'admin-token')
const runtimeInfoPath = join(devRoot, 'runtime.json')
const legacyAdminDataRoot = join(devRoot, 'admin-data')
const defaultDsh = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const prefix = '/dsh-cc'

function usage() {
  return [
    'Usage: npm run dev -- [options]',
    '',
    'Options:',
    '  --no-open                 Start DSH Web without opening a browser',
    '  --host <address>          Bind address exposed to the LAN (default: 0.0.0.0)',
    '  --web-port <port>         DSH Web port (default: 4174; 0 selects one)',
    '  --distribution-port <n>   Admin/distribution port (default: 8780)',
    '  --dsh <path>              DSH CLI path override',
    '  -h, --help                Show this help',
  ].join('\n')
}

function parsePort(value, label) {
  if (!/^\d+$/u.test(String(value))) throw new Error(`${label} must be an integer from 0 to 65535.`)
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${label} must be an integer from 0 to 65535.`)
  }
  return port
}

function parseArgs(argv) {
  const options = {
    noOpen: false,
    host: process.env.CAPABILITY_CENTER_DEV_HOST || '0.0.0.0',
    webPort: 4174,
    distributionPort: 8780,
    dsh: process.env.CAPABILITY_CENTER_DSH_BIN,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--no-open') {
      options.noOpen = true
      continue
    }
    if (argument === '--help' || argument === '-h') {
      options.help = true
      continue
    }
    if (argument === '--host' || argument === '--web-port' || argument === '--distribution-port' || argument === '--dsh') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`${argument} requires a value.`)
      index += 1
      if (argument === '--host') {
        if (!value.trim() || /[\s/]/u.test(value)) throw new Error('--host must be a hostname or IP address.')
        options.host = value.trim()
      } else if (argument === '--web-port') options.webPort = parsePort(value, '--web-port')
      else if (argument === '--distribution-port') options.distributionPort = parsePort(value, '--distribution-port')
      else options.dsh = value
      continue
    }
    throw new Error(`Unknown option: ${argument}`)
  }
  return options
}

function wildcardHost(host) {
  return host === '0.0.0.0' || host === '::'
}

export function advertisedHost(host) {
  if (!wildcardHost(host)) return host
  const candidates = []
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.internal || (address.family !== 'IPv4' && address.family !== 4)) continue
      if (address.address.startsWith('169.254.')) continue
      const priority = /^(en0|eth0|wlan0|wi-fi)$/iu.test(name)
        ? 0
        : /^(en|eth|wlan|wi-fi)/iu.test(name) ? 1 : 2
      candidates.push({ address: address.address, priority })
    }
  }
  candidates.sort((left, right) => left.priority - right.priority)
  return candidates[0]?.address ?? '127.0.0.1'
}

export function httpUrl(host, port, path = '/') {
  const formatted = host.includes(':') ? `[${host}]` : host
  return `http://${formatted}:${port}${path.startsWith('/') ? path : `/${path}`}`
}

async function executable(path) {
  try {
    await access(path, constants.X_OK)
    return resolve(path)
  } catch {
    return undefined
  }
}

async function findOnPath(name) {
  for (const directory of String(process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue
    const found = await executable(join(directory, name))
    if (found !== undefined) return found
  }
  return undefined
}

async function resolveDsh(explicit) {
  const found = explicit === undefined
    ? await findOnPath('dsh')
    : explicit.includes('/')
      ? await executable(explicit)
      : await findOnPath(explicit)
  if (found !== undefined) return found
  if (explicit === undefined) {
    const bundled = await executable(defaultDsh)
    if (bundled !== undefined) return bundled
  }
  throw new Error([
    '找不到 DSH CLI。',
    '请将 dsh 加入 PATH，或使用 --dsh <path> / CAPABILITY_CENTER_DSH_BIN 指定。',
    `macOS 桌面默认路径：${defaultDsh}`,
  ].join('\n'))
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readLockOwner(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return Number.isSafeInteger(value?.pid) && value.pid > 0 ? value : undefined
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return undefined
  }
}

export function acquireLock(path = lockPath, pid = process.pid) {
  mkdirSync(dirname(path), { recursive: true })
  let recoveredPid
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let file
    try {
      file = openSync(path, 'wx')
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const owner = readLockOwner(path)
      if (owner === null) continue
      if (owner === undefined) {
        throw new Error(
          `开发锁内容无法解析：${path}\n如果确认没有 npm run dev 在运行，请删除该文件后重试。`,
        )
      }
      if (isProcessAlive(owner.pid)) {
        throw new Error(`npm run dev 已在运行（PID ${owner.pid}）：${path}`)
      }
      try { unlinkSync(path) } catch {
        continue
      }
      recoveredPid = owner.pid
      continue
    }
    try {
      writeFileSync(file, `${JSON.stringify({ pid, startedAt: new Date().toISOString() })}\n`)
      closeSync(file)
      return { recoveredPid }
    } catch (error) {
      try { closeSync(file) } catch {}
      try { unlinkSync(path) } catch {}
      throw error
    }
  }
  throw new Error(`无法取得开发锁：${path}`)
}

export function releaseLock(path = lockPath, pid = process.pid) {
  const owner = readLockOwner(path)
  if (owner?.pid !== pid) return
  try { unlinkSync(path) } catch {}
}

async function contentAddressedBootstrap(version) {
  const source = join(root, 'dist-independent', 'center', 'packages', `dsh-cc-bootstrap-${version}.tgz`)
  const bytes = await readFile(source)
  const hash = createHash('sha256').update(bytes).digest('hex')
  await mkdir(packagesRoot, { recursive: true })
  const target = join(packagesRoot, `dsh-cc-bootstrap-${version}-${hash.slice(0, 16)}.tgz`)
  await writeFile(target, bytes)
  return target
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function resolveAdminDataRoot() {
  const configured = String(process.env.CAPABILITY_CENTER_ADMIN_DATA ?? '').trim()
  const target = resolve(root, configured || '.admin-data')
  if (target !== resolve(legacyAdminDataRoot) && await exists(legacyAdminDataRoot) && !(await exists(target))) {
    await rename(legacyAdminDataRoot, target)
    console.log(`已把开发目录数据从 ${legacyAdminDataRoot} 迁移到 ${target}`)
  }
  return target
}

async function responseJson(response, action) {
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(`${action}失败（HTTP ${response.status}）：${payload?.error ?? '未知错误'}`)
  }
  return payload
}

async function seedDevelopmentCatalog({ adminUrl, token, runChild, home }) {
  const headers = { authorization: `Bearer ${token}` }
  const initial = await responseJson(await fetch(new URL('api/admin/versions', adminUrl), {
    headers,
    signal: AbortSignal.timeout(5_000),
  }), '读取开发目录')
  if (Array.isArray(initial.versions) && initial.versions.length > 0) return

  // Clearing dev client catalog cache prevents anti-rollback checks from rejecting a freshly seeded lower revision.
  if (home) await rm(join(home, 'dsh-cc', 'catalog-cache'), { recursive: true, force: true })

  console.log('开发目录为空，正在构建并导入官方能力。')
  const targets = [
    'auto-continue',
    'offline-ocr',
    'drawio',
    'genui',
    'office-enhancement',
    'ofd-tools',
    'doc-search',
  ]
  for (const target of targets) {
    await runChild(process.execPath, [join(root, 'build.mjs'), '--target', target])
    const outputRoot = join(root, 'dist-independent', target)
    const uploads = (await readdir(outputRoot)).filter(name => name.endsWith('.upload.zip'))
    if (uploads.length !== 1) {
      throw new Error(`${target} 构建后应有且仅有一个开发上传包。`)
    }
    const uploadPath = join(outputRoot, uploads[0])
    const uploadBody = await readFile(uploadPath)
    const staged = await responseJson(await fetch(new URL('api/admin/upload', adminUrl), {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/zip' },
      body: uploadBody,
      signal: AbortSignal.timeout(30_000),
    }), `上传开发能力 ${target}`)
    await responseJson(await fetch(new URL('api/admin/change', adminUrl), {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: staged.id, version: staged.version, action: 'publish' }),
      signal: AbortSignal.timeout(10_000),
    }), `发布开发能力 ${target}`)
    console.log(`已导入开发能力：${staged.id}@${staged.version}`)
  }
}

async function verifyInstalled(home, bootstrapPath) {
  const profileRoot = join(home, 'profiles', 'web')
  const profile = JSON.parse(await readFile(join(profileRoot, 'package.json'), 'utf8'))
  const spec = profile?.dependencies?.['dsh-cc-bootstrap']
  if (typeof spec !== 'string' || spec !== `file:${bootstrapPath}`) {
    throw new Error(`DSH profile 未切换到本次构建：${String(spec)}`)
  }
  const installedRoot = join(profileRoot, 'node_modules', 'dsh-cc-bootstrap')
  const comparisons = [
    ['index.js', join(root, 'apps', 'dsh-plugin', 'bootstrap', 'index.js')],
    ['engine-seed/engine/index.js', join(root, 'apps', 'dsh-plugin', 'core', 'index.js')],
    ['engine-seed/engine/service.js', join(root, 'apps', 'dsh-plugin', 'core', 'service.js')],
    ['engine-seed/page/app.js', join(root, '.build', 'core-page', 'app.js')],
  ]
  for (const [relative, expected] of comparisons) {
    const [actualBytes, expectedBytes] = await Promise.all([
      readFile(join(installedRoot, relative)),
      readFile(expected),
    ])
    if (!actualBytes.equals(expectedBytes)) {
      throw new Error(`DSH profile 中的 dsh-cc-bootstrap/${relative} 仍是旧内容。`)
    }
  }
}

async function workspaceDependenciesOverlay(dsh, home) {
  if (process.platform !== 'darwin') return undefined
  const cli = await realpath(dsh)
  const marker = `${sep}Contents${sep}Resources${sep}runtime${sep}cli${sep}bin${sep}dsh`
  if (!cli.endsWith(marker)) return undefined
  const payload = join(dirname(dirname(dirname(cli))), 'primary-runtime')
  try {
    await access(join(payload, 'runtime.json'), constants.R_OK)
  } catch {
    return undefined
  }
  const patchPath = join(devRoot, 'workspace-dependencies.patch.json')
  const overlay = [{
    insert: [{
      id: 'dsh-cc-dev-workspace-dependencies',
      name: '@deepseek-ai/dsh-tool-workspace-dependencies',
      config: {
        source: payload,
        root: join(home, 'dsh-runtimes', 'dsh-primary-runtime'),
      },
    }],
  }]
  await writeFile(patchPath, `${JSON.stringify(overlay, null, 2)}\n`, 'utf8')
  return patchPath
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
    return
  }
  if (process.platform === 'win32') {
    throw new Error('当前 npm run dev 启动器只支持 POSIX shell；Windows 请使用 npm run dev:preview 查看构建。')
  }

  const dsh = await resolveDsh(options.dsh)
  const publicHost = advertisedHost(options.host)
  const dshHost = wildcardHost(options.host) ? publicHost : options.host
  const localWebUrl = httpUrl('127.0.0.1', options.webPort, `${prefix}/`)
  const publicWebUrl = httpUrl(publicHost, options.webPort, `${prefix}/`)
  const webAccessUrl = ['127.0.0.1', 'localhost', '::1'].includes(dshHost)
    ? localWebUrl
    : publicWebUrl
  const localAdminUrl = httpUrl('127.0.0.1', options.distributionPort)
  const publicAdminUrl = httpUrl(publicHost, options.distributionPort)
  const home = resolve(process.env.CAPABILITY_CENTER_DEV_DSH_HOME || join(devRoot, 'dsh-home'))
  const adminDataRoot = await resolveAdminDataRoot()
  const baseEnv = {
    ...process.env,
    DSH_HOME: home,
    CAPABILITY_CENTER_DEV_SEED: '1',
  }
  const children = new Set()
  const exits = new Map()
  let shutdownPromise
  let shuttingDown = false
  let actualExitCode = 0

  const releaseOwnedLock = () => releaseLock(lockPath, process.pid)

  const spawnTracked = (command, args, options = {}) => {
    if (shuttingDown) throw new Error('开发启动正在关闭。')
    const child = spawn(command, args, {
      cwd: root,
      env: baseEnv,
      stdio: 'inherit',
      ...options,
    })
    children.add(child)
    const exit = new Promise((resolveExit, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        children.delete(child)
        resolveExit({ code, signal })
      })
    })
    exits.set(child, exit)
    return { child, exit }
  }

  const runChild = async (command, args, options) => {
    const { exit } = spawnTracked(command, args, options)
    const result = await exit
    if (shuttingDown) return result
    if (result.signal !== null) throw new Error(`${command} 被信号 ${result.signal} 终止。`)
    if (result.code !== 0) throw new Error(`${command} ${args.join(' ')} 退出码 ${result.code ?? 1}。`)
    return result
  }

  const stopChild = async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    const exit = exits.get(child)
    await Promise.race([
      exit,
      new Promise(resolveTimeout => {
        const timer = setTimeout(resolveTimeout, 3_000)
        timer.unref()
      }),
    ])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit?.catch(() => undefined)
  }

  const shutdown = () => {
    if (shutdownPromise !== undefined) return shutdownPromise
    shuttingDown = true
    shutdownPromise = (async () => {
      await Promise.allSettled([...children].map(stopChild))
    })()
    return shutdownPromise
  }

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      process.exitCode = signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143
      releaseOwnedLock()
      void shutdown()
    })
  }
  process.once('exit', releaseOwnedLock)

  try {
    const { recoveredPid } = acquireLock(lockPath, process.pid)
    if (recoveredPid !== undefined) {
      console.warn(`已清理上次异常退出留下的开发锁（PID ${recoveredPid}）。`)
    }
    await mkdir(home, { recursive: true })
    await runChild(process.execPath, [join(root, 'build.mjs'), '--target', 'center'])
    if (shuttingDown) return

    const bootstrapVersion = JSON.parse(
      await readFile(join(root, 'apps', 'dsh-plugin', 'bootstrap', 'package.json'), 'utf8'),
    ).version
    const bootstrapFilename = `dsh-cc-bootstrap-${bootstrapVersion}.tgz`
    const bootstrapSourcePath = join(root, 'dist-independent', 'center', 'packages', bootstrapFilename)
    const bootstrapPath = await contentAddressedBootstrap(bootstrapVersion)
    if (shuttingDown) return

    const configuredAdminToken=String(process.env.CAPABILITY_CENTER_ADMIN_TOKEN??'').trim()
    if(configuredAdminToken&&configuredAdminToken.length<24){
      throw new Error('CAPABILITY_CENTER_ADMIN_TOKEN 至少 24 个字符；建议使用 openssl rand -hex 32 生成。')
    }
    const adminToken=configuredAdminToken||randomBytes(32).toString('hex')
    delete baseEnv.CAPABILITY_CENTER_ADMIN_TOKEN
    const configured=process.env.CAPABILITY_CENTER_CATALOG_URL
    if (!configured) {
      const adminBootstrapDir = join(adminDataRoot, 'bootstrap')
      await mkdir(adminBootstrapDir, { recursive: true })
      await copyFile(bootstrapSourcePath, join(adminBootstrapDir, bootstrapFilename))
    }
    const distribution = configured ? null : spawnTracked(process.execPath, [join(root,'apps','admin','server.js')], {
      env:{...baseEnv,CAPABILITY_CENTER_ADMIN_TOKEN:adminToken,CAPABILITY_CENTER_ADMIN_HOST:options.host,CAPABILITY_CENTER_ADMIN_PORT:String(options.distributionPort),CAPABILITY_CENTER_ADMIN_DATA:adminDataRoot,CAPABILITY_CENTER_ALLOW_UNSIGNED_CATALOG:'1'},
      stdio:['ignore','pipe','pipe'],
    })
    if(distribution){
      console.log('管理台地址（仅开发）：'+publicAdminUrl)
      if(publicHost!=='127.0.0.1')console.log('本机管理台地址：'+localAdminUrl)
      await mkdir(devRoot,{recursive:true})
      if(configuredAdminToken){
        try{unlinkSync(adminTokenPath)}catch(error){
          if(error?.code!=='ENOENT')throw error
        }
        console.log('管理台令牌：读取 .env 中的 CAPABILITY_CENTER_ADMIN_TOKEN')
      }else{
        await writeFile(adminTokenPath,adminToken+'\n',{mode:0o600})
        console.log('管理台令牌文件：'+adminTokenPath)
        console.log('本次管理台登录令牌：'+adminToken)
      }
    }
    let distributionOutput = ''
    const distributionReady = configured ? Promise.resolve(new URL(configured).href) : new Promise((resolveReady, reject) => {
      let settled = false
      const fail = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
      const finish = url => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveReady(url)
      }
      const timer = setTimeout(() => {
        distribution.child.kill('SIGTERM')
        fail(new Error(`分发服务未在 10 秒内启动：\n${distributionOutput}`))
      }, 10_000)
      timer.unref()
      distribution.child.stderr.on('data', chunk => {
        distributionOutput = (distributionOutput + chunk.toString()).slice(-64 * 1024)
        process.stderr.write(chunk)
      })
      distribution.child.stdout.on('data', chunk => {
        distributionOutput = (distributionOutput + chunk.toString()).slice(-64 * 1024)
        process.stdout.write(chunk)
        const match = /Distribution URL: http:\/\/(?:\[[^\]]+\]|[^:\s]+):(\d+)\//u.exec(distributionOutput)
        if (match) finish(httpUrl(publicHost, match[1]))
      })
      void distribution.exit.then(result => {
        fail(new Error(
          `分发服务提前退出（${result.signal ?? result.code}）：\n${distributionOutput}`,
        ))
      }).catch(fail)
    })
    const distributionUrl = await distributionReady
    if (shuttingDown) return
    if (distribution) {
      await seedDevelopmentCatalog({ adminUrl: distributionUrl, token: adminToken, runChild, home })
      if (shuttingDown) return
    }
    const bootstrapDownloadUrl = distribution ? `${distributionUrl}bootstrap/${bootstrapFilename}` : null
    await writeFile(runtimeInfoPath,JSON.stringify({
      adminUrl:distributionUrl,
      catalogUrl:distributionUrl,
      bootstrapUrl:bootstrapDownloadUrl,
      bootstrapFile:bootstrapSourcePath,
      dshUrl:publicWebUrl,
      dataDir:adminDataRoot,
      tokenFile:configuredAdminToken?'.env:CAPABILITY_CENTER_ADMIN_TOKEN':(distribution?'.dev/admin-token':null),
      updatedAt:new Date().toISOString(),
    },null,2)+'\n',{mode:0o600})
    console.log('开发运行配置：'+runtimeInfoPath)
    if (!distribution) {
      console.log('能力中心插件包文件：'+bootstrapSourcePath)
    }
    const distributionFailure = distribution ? distribution.exit.then(result => {
      if (!shuttingDown) {
        return Promise.reject(new Error(
          `分发服务意外退出（${result.signal ?? result.code}）：\n${distributionOutput}`,
        ))
      }
      return new Promise(() => {})
    })
    : new Promise(()=>{})
    void distributionFailure.catch(() => undefined)
    baseEnv.CAPABILITY_CENTER_CATALOG_URL = distributionUrl
    if(distribution)baseEnv.CAPABILITY_CENTER_DEV_DISTRIBUTION_URL = httpUrl('127.0.0.1', new URL(distributionUrl).port)

    console.log(`Installing ${bootstrapPath}`)
    await Promise.race([
      runChild(dsh, [
        'plugin',
        '--profile',
        'web',
        'add',
        '--offline',
        bootstrapPath,
      ]),
      distributionFailure,
    ])
    if (shuttingDown) return
    await verifyInstalled(home, bootstrapPath)
    if (shuttingDown) return
    const workspacePatch = await workspaceDependenciesOverlay(dsh, home)
    if (shuttingDown) return

    const appArgs = [
      '--profile',
      'web',
      ...(workspacePatch === undefined ? [] : ['--patch', workspacePatch]),
      '--host',
      dshHost,
      '--port',
      String(options.webPort),
    ]
    if (options.noOpen) appArgs.push('--no-open')
    if (workspacePatch !== undefined) console.log(`Adding workspace dependencies overlay ${workspacePatch}`)
    console.log(`Starting DSH Web at ${webAccessUrl}; open the sidebar capability center.`)
    if (publicHost !== '127.0.0.1') console.log(`LAN access: ${publicWebUrl}`)
    const app = spawnTracked(dsh, appArgs)
    const appResult = await Promise.race([app.exit, distributionFailure])
    if (!shuttingDown && (appResult.signal !== null || appResult.code !== 0)) {
      throw new Error(`DSH Web 退出（${appResult.signal ?? appResult.code}）。`)
    }
    if (!shuttingDown) actualExitCode = appResult.code ?? 0
  } catch (error) {
    if (!shuttingDown) {
      console.error(error instanceof Error ? error.message : error)
      actualExitCode = 1
    }
  } finally {
    await shutdown()
    releaseOwnedLock()
  }
  if (actualExitCode !== 0) process.exitCode = actualExitCode
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
