import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  access,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { CoreService } from '../apps/dsh-plugin/core/service.js'
import { EngineSupervisor } from '../apps/dsh-plugin/bootstrap/lib/supervisor.js'
import { apply as applyBootstrap } from '../apps/dsh-plugin/bootstrap/index.js'
import { detectHostDshVersion } from '../packages/protocol/host-env.js'
import { compatibilityError } from '../packages/protocol/manifest.js'
import { collectGarbage, inspectStorageUsage } from '../apps/dsh-plugin/core/lib/storage-gc.js'
import { downloadArtifact } from '../apps/dsh-plugin/core/lib/installers.js'
import { readBoundedUrl, requestBounded } from '../apps/dsh-plugin/bootstrap/lib/http-transport.js'
import { signedCatalog, verifyCatalog } from '../packages/protocol/index.js'
import {
  catalog,
  createSkillArchive,
  fakeContext,
  root,
  runtimeSkills,
  sha256,
  skillItem,
  startFileServer,
  tempRoot,
} from './helpers.js'

const runFile = promisify(execFile)

async function withEnv(key, value, callback) {
  const prev = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
  try {
    return await callback()
  } finally {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
}

async function handleRequest(service, route, { method = 'GET', body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const headers = body === undefined ? {} : { 'content-type': 'application/json' }
  const req = {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  const responseChunks = []
  const res = {
    statusCode: 0,
    headers: new Map(),
    setHeader(name, value) { this.headers.set(name.toLowerCase(), String(value)) },
    end(value = '') { responseChunks.push(Buffer.from(value)) },
  }
  assert.equal(await service.handle(req, res, route, new URL(route, 'https://dsh.local')), true)
  const text = Buffer.concat(responseChunks).toString('utf8')
  return {
    status: res.statusCode,
    headers: res.headers,
    text,
    json: text ? JSON.parse(text) : null,
  }
}

test('DSH 宿主版本自动探测遵循 runtime > env > ctx > 默认回退', async () => {
  await withEnv('DSH_HOST_VERSION', undefined, async () => {
    const fromRuntime = detectHostDshVersion({ app: { version: '0.2.1-rc.5-win7' } }, '0.3.0')
    assert.deepEqual(fromRuntime, { version: '0.3.0', source: 'runtime', detected: true })

    const fromCtx = detectHostDshVersion({ app: { version: '0.2.1-rc.5-win7' } })
    assert.deepEqual(fromCtx, { version: '0.2.1-rc.5-win7', source: 'host-ctx', detected: true })

    const fallback = detectHostDshVersion({})
    assert.equal(fallback.version, '0.2.1-rc.2')
    assert.equal(fallback.source, 'fallback')
    assert.equal(fallback.detected, false)
  })

  await withEnv('DSH_HOST_VERSION', '0.2.1-rc.5-win7', async () => {
    const fromEnv = detectHostDshVersion({ app: { version: '0.2.1-rc.2' } })
    assert.deepEqual(fromEnv, { version: '0.2.1-rc.5-win7', source: 'env', detected: true })
  })
})

test('终端磁盘安全 GC 保护当前版本与回滚版本并清理孤儿缓存与临时目录', async () => {
  const home = await tempRoot('dsh-gc-')
  const dataRoot = join(home, 'dsh-cc')
  try {
    await mkdir(join(dataRoot, 'artifacts', 'demo', '1.0.0'), { recursive: true })
    await mkdir(join(dataRoot, 'artifacts', 'demo', '0.9.0'), { recursive: true })
    await mkdir(join(dataRoot, 'runtimes', 'demo', '1.0.0'), { recursive: true })
    await mkdir(join(dataRoot, 'runtimes', 'demo', '0.9.0'), { recursive: true })
    await mkdir(join(dataRoot, 'releases', '0.2.0'), { recursive: true })
    await mkdir(join(dataRoot, 'releases', '0.1.9'), { recursive: true })
    await mkdir(join(dataRoot, 'releases', '0.1.0'), { recursive: true })
    await mkdir(join(dataRoot, 'rollback', 'old-job'), { recursive: true })
    await mkdir(join(dataRoot, 'removed', 'old-cap'), { recursive: true })
    await mkdir(join(dataRoot, 'operations-archived'), { recursive: true })

    await writeFile(join(dataRoot, 'artifacts', 'demo', '1.0.0', 'pkg.zip'), Buffer.alloc(1024, 1))
    await writeFile(join(dataRoot, 'artifacts', 'demo', '0.9.0', 'pkg.zip'), Buffer.alloc(2048, 2))
    await writeFile(join(dataRoot, 'artifacts', 'demo', '0.9.0', 'pkg.zip.part'), Buffer.alloc(512, 3))
    await writeFile(join(dataRoot, 'runtimes', 'demo', '1.0.0', 'marker.txt'), 'keep')
    await writeFile(join(dataRoot, 'runtimes', 'demo', '0.9.0', 'marker.txt'), 'drop')
    await writeFile(join(dataRoot, 'releases', '0.2.0', 'engine.js'), 'current')
    await writeFile(join(dataRoot, 'releases', '0.1.9', 'engine.js'), 'previous')
    await writeFile(join(dataRoot, 'releases', '0.1.0', 'engine.js'), 'obsolete')
    await writeFile(join(dataRoot, 'rollback', 'old-job', 'bak'), 'tmp')
    await writeFile(join(dataRoot, 'removed', 'old-cap', 'bak'), 'tmp')
    await writeFile(join(dataRoot, 'operations-archived', 'op-1.json'), '{}')

    const usageBefore = await inspectStorageUsage(dataRoot)
    assert.ok(usageBefore.totalBytes > 3000)

    const fakeLedger = {
      list: () => [{ id: 'demo', version: '1.0.0' }],
    }
    const engineState = {
      current: { version: '0.2.0' },
      previous: { version: '0.1.9' },
    }

    await assert.rejects(
      () => collectGarbage({ dataRoot, ledger: fakeLedger, engineState, recoveryRequired: true }),
      /待恢复的异常操作/u,
    )

    const result = await collectGarbage({ dataRoot, ledger: fakeLedger, engineState, recoveryRequired: false })
    assert.ok(result.reclaimedBytes >= 2560)
    assert.ok(result.removedCount >= 6)

    // Protected files survive
    await access(join(dataRoot, 'artifacts', 'demo', '1.0.0', 'pkg.zip'))
    await access(join(dataRoot, 'runtimes', 'demo', '1.0.0', 'marker.txt'))
    await access(join(dataRoot, 'releases', '0.2.0', 'engine.js'))
    await access(join(dataRoot, 'releases', '0.1.9', 'engine.js'))

    // Stale files removed
    await assert.rejects(() => access(join(dataRoot, 'artifacts', 'demo', '0.9.0')))
    await assert.rejects(() => access(join(dataRoot, 'runtimes', 'demo', '0.9.0')))
    await assert.rejects(() => access(join(dataRoot, 'releases', '0.1.0')))
    await assert.rejects(() => access(join(dataRoot, 'rollback', 'old-job')))
    await assert.rejects(() => access(join(dataRoot, 'removed', 'old-cap')))
    await assert.rejects(() => access(join(dataRoot, 'operations-archived', 'op-1.json')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('流式落盘下载支持 Range 206 断点续传、进度回调与 200 全量回退', async () => {
  const dir = await tempRoot('dsh-stream-dl-')
  const payload = Buffer.alloc(64 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) & 0xff
  const digest = sha256(payload)
  let supportRange = true
  let sawRangeHeader = null

  const server = createServer((req, res) => {
    if (req.url !== '/artifact.bin') {
      res.statusCode = 404
      res.end()
      return
    }
    const range = req.headers.range
    if (supportRange && typeof range === 'string') {
      sawRangeHeader = range
      const match = /^bytes=(\d+)-$/u.exec(range)
      const start = match ? Number(match[1]) : 0
      const slice = payload.subarray(start)
      res.statusCode = 206
      res.setHeader('content-length', String(slice.length))
      res.setHeader('content-range', `bytes ${start}-${payload.length - 1}/${payload.length}`)
      res.end(slice)
      return
    }
    res.statusCode = 200
    res.setHeader('content-length', String(payload.length))
    res.end(payload)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/artifact.bin`
  const item = {
    id: 'demo',
    version: '1.0.0',
    artifact: { url, path: 'packages/demo/1.0.0/artifact.bin', sha256: digest, bytes: payload.length },
  }

  try {
    // 1. Pre-seed half of the file in .part to verify Range 206 resume
    const dataRoot1 = join(dir, 'data-resume')
    const artifactDir1 = join(dataRoot1, 'artifacts', 'demo', '1.0.0')
    await mkdir(artifactDir1, { recursive: true })
    const half = Math.floor(payload.length / 2)
    await writeFile(join(artifactDir1, 'artifact.bin.part'), payload.subarray(0, half))

    const events = []
    const target1 = await downloadArtifact(
      item,
      dataRoot1,
      { readBoundedUrl, requestBounded },
      { onProgress: info => events.push(info) },
    )
    assert.equal(sawRangeHeader, `bytes=${half}-`)
    assert.deepEqual(await readFile(target1), payload)
    assert.ok(events.length >= 1)
    assert.equal(events.at(-1).loaded, payload.length)
    assert.equal(events.at(-1).total, payload.length)
    assert.equal(events.at(-1).ratio, 1)
    await assert.rejects(() => access(`${target1}.part`))

    // 2. Server ignores Range and returns 200 OK -> safely truncates .part and succeeds
    supportRange = false
    const dataRoot2 = join(dir, 'data-full')
    const artifactDir2 = join(dataRoot2, 'artifacts', 'demo', '1.0.0')
    await mkdir(artifactDir2, { recursive: true })
    await writeFile(join(artifactDir2, 'artifact.bin.part'), Buffer.from('garbage-partial'))
    const target2 = await downloadArtifact(item, dataRoot2, { readBoundedUrl, requestBounded })
    assert.deepEqual(await readFile(target2), payload)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('显式版本切换/回退、SSE 实时进度流、脱敏诊断报告与存储 API', async () => {
  const home = await tempRoot('dsh-foundation-svc-')
  const skillV1Path = join(home, 'fixtures', 'alpha-1.0.0.zip')
  const skillV2Path = join(home, 'fixtures', 'alpha-1.1.0.zip')
  await createSkillArchive(skillV1Path, 'alpha-skill', '1.0.0', 'body-v1')
  await createSkillArchive(skillV2Path, 'alpha-skill', '1.1.0', 'body-v2')

  const v1Bytes = await readFile(skillV1Path)
  const v2Bytes = await readFile(skillV2Path)
  const itemV1 = skillItem('alpha-skill', '1.0.0', 'packages/alpha-skill/1.0.0/skill.zip', v1Bytes)
  const itemV2 = skillItem('alpha-skill', '1.1.0', 'packages/alpha-skill/1.1.0/skill.zip', v2Bytes)
  itemV1.compatibility.dsh = '>=0.2.1-rc.2 <1.0.0'
  itemV2.compatibility.dsh = '>=0.2.1-rc.2 <1.0.0'

  const server = await startFileServer(new Map([
    ['/catalog.json', { ...catalog([itemV2], { revision: 2 }), versions: [itemV2, itemV1] }],
    [`/${itemV1.artifact.path}`, v1Bytes],
    [`/${itemV2.artifact.path}`, v2Bytes],
  ]))

  const skills = runtimeSkills()
  const context = fakeContext({ skills })
  const service = new CoreService(context, {
    version: '0.2.0',
    hostVersion: '0.2.1-rc.5-win7',
    dataRoot: join(home, 'dsh-cc'),
    http: { readBoundedUrl, requestBounded },
    dshHome: home,
    defaultCatalogUrl: server.base,
  })

  // Wrap service.handle in a real HTTP server so we can verify SSE streaming end-to-end
  const apiServer = createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1')
    service.handle(req, res, parsed.pathname, parsed).catch(error => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve))
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`
  const postHeaders = { 'content-type': 'application/json', 'x-dsh-cc': '1' }

  try {
    await service.initialize()

    // Inspect exposes host version and availableVersions sorted newest-first
    const inspected = await service.inspect(server.base)
    assert.equal(inspected.host.version, '0.2.1-rc.5-win7')
    const alpha = inspected.catalog.items.find(entry => entry.id === 'alpha-skill')
    assert.ok(alpha)
    assert.deepEqual(alpha.availableVersions, ['1.1.0', '1.0.0'])

    // Install latest (1.1.0) and consume real-time SSE stream
    const installRes = await fetch(`${apiBase}/api/actions/install`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ serverUrl: server.base, itemId: 'alpha-skill' }),
    })
    assert.equal(installRes.status, 202)
    const { operation: installOp } = await installRes.json()
    const sseRes = await fetch(`${apiBase}/api/operations/${encodeURIComponent(installOp.id)}/stream`)
    assert.equal(sseRes.status, 200)
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/u)
    const sseBody = await sseRes.text()
    assert.match(sseBody, /data:\s*\{"operation":/u)
    assert.match(sseBody, /下载 技能 alpha-skill \(100%\)/u)
    assert.match(sseBody, /"status":"ready","terminal":true/u)

    // Verify 1.1.0 is installed
    const mdAfterInstall = await readFile(join(home, 'skills', 'alpha-skill', 'SKILL.md'), 'utf8')
    assert.match(mdAfterInstall, /body-v2/u)

    // Explicit switch-version requires confirm: true
    const unconfirmed = await fetch(`${apiBase}/api/actions/switch-version`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ serverUrl: server.base, itemId: 'alpha-skill', targetVersion: '1.0.0' }),
    })
    assert.equal(unconfirmed.status, 400)
    assert.match((await unconfirmed.json()).message ?? '', /确认/u)

    // Normal update still refuses downgrade even if catalog only offers 1.0.0
    server.routes.set('/catalog.json', catalog([itemV1], { revision: 3 }))
    const downgradeRes = await fetch(`${apiBase}/api/actions/update`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ serverUrl: server.base, itemId: 'alpha-skill' }),
    })
    assert.equal(downgradeRes.status, 202)
    const { operation: downgradeOp } = await downgradeRes.json()
    const finishedDowngrade = await service.waitForOperation(downgradeOp.id)
    assert.equal(finishedDowngrade.status, 'failed')
    assert.match(finishedDowngrade.logs.map(l => l.message).join('\n'), /DOWNGRADE_DETECTED|降级/u)

    // Restore catalog with both versions and perform explicit rollback to 1.0.0
    server.routes.set('/catalog.json', { ...catalog([itemV2], { revision: 4 }), versions: [itemV2, itemV1] })
    const switchRes = await fetch(`${apiBase}/api/actions/switch-version`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({ serverUrl: server.base, itemId: 'alpha-skill', targetVersion: '1.0.0', confirm: true }),
    })
    assert.equal(switchRes.status, 202)
    const { operation: switchOp } = await switchRes.json()
    const finishedSwitch = await service.waitForOperation(switchOp.id)
    assert.equal(finishedSwitch.status, 'ready')
    assert.equal(finishedSwitch.action, 'switch-version')
    const mdAfterRollback = await readFile(join(home, 'skills', 'alpha-skill', 'SKILL.md'), 'utf8')
    assert.match(mdAfterRollback, /body-v1/u)

    // Diagnostics & storage API endpoints
    const diagRes = await handleRequest(service, '/api/diagnostics')
    assert.equal(diagRes.status, 200)
    assert.equal(diagRes.json.schemaVersion, 1)
    assert.equal(diagRes.json.host.dshVersion, '0.2.1-rc.5-win7')
    assert.equal(diagRes.json.ledger.length, 1)
    assert.ok(Array.isArray(diagRes.json.recentOperations))
    assert.equal(diagRes.json.ledger[0].id, 'alpha-skill')
    assert.equal(diagRes.json.ledger[0].version, '1.0.0')
    assert.equal(JSON.stringify(diagRes.json).includes(home), false)

    const storageRes = await handleRequest(service, '/api/storage')
    assert.equal(storageRes.status, 200)
    assert.ok(storageRes.json.totalBytes > 0)

    const gcRes = await fetch(`${apiBase}/api/storage/gc`, {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify({}),
    })
    assert.equal(gcRes.status, 200)
    const gcJson = await gcRes.json()
    assert.ok(typeof gcJson.reclaimedBytes === 'number')
    assert.ok(gcJson.removedCount >= 1)
  } finally {
    await service.dispose()
    apiServer.closeAllConnections?.()
    await new Promise(resolve => apiServer.close(resolve))
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('SDK CLI 支持 init、keygen、validate、pack 与 inspect 全链路', async () => {
  const work = await tempRoot('dsh-sdk-cli-')
  const cli = join(root, 'tools', 'cli', 'cli.js')
  try {
    // 1. init skill -> validate -> pack -> inspect
    const skillDir = join(work, 'my-skill')
    const { stdout: initOut } = await runFile(process.execPath, [cli, 'init', 'skill', 'demo-tool', skillDir])
    const initJson = JSON.parse(initOut)
    assert.equal(initJson.kind, 'skill')
    assert.equal(initJson.id, 'demo-tool')

    const { stdout: valOut } = await runFile(process.execPath, [cli, 'validate', join(skillDir, 'capability.json')])
    assert.equal(JSON.parse(valOut).valid, true)

    const uploadZip = join(work, 'demo-tool-0.1.0.upload.zip')
    const { stdout: packOut } = await runFile(process.execPath, [cli, 'pack', join(skillDir, 'capability.json'), uploadZip])
    assert.equal(JSON.parse(packOut).id, 'demo-tool')

    const { stdout: inspectOut } = await runFile(process.execPath, [cli, 'inspect', uploadZip])
    const inspected = JSON.parse(inspectOut)
    assert.equal(inspected.id, 'demo-tool')
    assert.ok(inspected._inspection.artifactBytes > 0)

    // 2. init plugin & validate package.json
    const pluginDir = join(work, 'my-plugin')
    await runFile(process.execPath, [cli, 'init', 'plugin', 'demo-plugin', pluginDir])
    const { stdout: pluginValOut } = await runFile(process.execPath, [cli, 'validate', join(pluginDir, 'package.json')])
    const pluginVal = JSON.parse(pluginValOut)
    assert.equal(pluginVal.kind, 'plugin-package')
    assert.equal(pluginVal.id, 'demo-plugin')

    // 3. init composite & reject reserved dsh-cc- prefix
    const compDir = join(work, 'my-comp')
    await runFile(process.execPath, [cli, 'init', 'composite', 'demo-pack', compDir])
    await assert.rejects(() => runFile(process.execPath, [cli, 'init', 'skill', 'dsh-cc-illegal', join(work, 'bad')]))

    // 4. keygen generates valid Ed25519 keypair usable with signedCatalog / verifyCatalog
    const keyDir = join(work, 'keys')
    const { stdout: keyOut } = await runFile(process.execPath, [cli, 'keygen', keyDir])
    const keyInfo = JSON.parse(keyOut)
    const priv = await readFile(keyInfo.privateKeyPath, 'utf8')
    const pub = await readFile(keyInfo.publicKeyPath, 'utf8')
    const signed = signedCatalog({ schemaVersion: 2, revision: 1, items: [] }, priv)
    const verified = verifyCatalog(signed, pub)
    assert.equal(verified.revision, 1)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})


test('严格 Cordis 上下文（未声明 inject 属性直接访问抛错）下核心监督器与宿主版本探测正常工作', async () => {
  const home = await tempRoot('dsh-cordis-strict-')
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const createStrictCordisCtx = (injectedServices = {}) => {
      const effects = []
      const base = {
        ...fakeContext({ skills: runtimeSkills() }),
        effect(fn) {
          const teardown = fn()
          if (typeof teardown === 'function') effects.push(teardown)
        },
        async dispose() {
          for (const teardown of effects.splice(0)) await teardown?.()
        },
      }
      const allowed = new Set(['plugin', 'effect', 'get', 'logger', 'skills', 'tools', 'pluginManager', 'llm', 'agentDefaultModel'])
      const strict = new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === 'get') {
            return name => (Object.hasOwn(injectedServices, name) ? injectedServices[name] : target[name])
          }
          if (typeof prop === 'string' && !allowed.has(prop)) {
            throw new Error(`cannot get property "${prop}" without inject`)
          }
          return Reflect.get(target, prop, receiver)
        },
      })
      strict.plugin = (mod, cfg) => {
        const fiberCtx = createStrictCordisCtx(injectedServices)
        const pending = Promise.resolve().then(() => mod.apply(fiberCtx, cfg))
        return {
          await: () => pending,
          dispose: async () => {
            await fiberCtx.dispose?.()
          },
        }
      }
      return strict
    }

    await withEnv('DSH_HOST_VERSION', undefined, async () => {
      const strictCtxWithoutApp = createStrictCordisCtx()
      const detectedFallback = detectHostDshVersion(strictCtxWithoutApp)
      assert.deepEqual(detectedFallback, { version: '0.2.1-rc.2', source: 'fallback', detected: false })

      const strictCtxWithApp = createStrictCordisCtx({ app: { version: '0.2.2-rc.5' } })
      const detectedApp = detectHostDshVersion(strictCtxWithApp)
      assert.deepEqual(detectedApp, { version: '0.2.2-rc.5', source: 'host-ctx', detected: true })

      const coreManifest = JSON.parse(await readFile(join(root, 'apps', 'dsh-plugin', 'core', 'manifest.json'), 'utf8'))
      const pkgRoot = join(home, 'bootstrap-pkg')
      const seedRoot = join(pkgRoot, 'engine-seed')
      await mkdir(join(seedRoot, 'engine'), { recursive: true })
      await mkdir(join(seedRoot, 'page'), { recursive: true })
      await writeFile(join(seedRoot, 'manifest.json'), JSON.stringify(coreManifest))
      await writeFile(join(seedRoot, 'package.json'), JSON.stringify({ name: 'dsh-cc-core', version: coreManifest.version, type: 'module' }))
      const serviceModuleUrl = new URL('../apps/dsh-plugin/core/index.js', import.meta.url).href
      await writeFile(
        join(seedRoot, 'engine', 'index.js'),
        `export { apply, inject } from ${JSON.stringify(serviceModuleUrl)}\n`,
      )
      await writeFile(join(seedRoot, 'page', 'index.html'), '<!doctype html><title>core</title>')
      await writeFile(join(seedRoot, 'page', 'app.js'), '')
      await writeFile(join(seedRoot, 'page', 'styles.css'), '')

      const supervisor = new EngineSupervisor(strictCtxWithoutApp, {
        packageRoot: pkgRoot,
        devSeed: true,
      })
      const status = await (async () => {
        await supervisor.ready
        return await supervisor.status()
      })()
      assert.equal(status.ready, true, `unexpected failure: ${status.lastFailure?.message}`)
      assert.equal(status.activeVersion, coreManifest.version)
      await supervisor.dispose()
    })
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('服务器迁移/降修订号时自动防回滚仍生效，且经二次确认重置目录缓存后可立即恢复同步', async () => {
  const home = await tempRoot('dsh-reset-cache-')
  const skillPath = join(home, 'fixtures', 'gamma-1.0.0.zip')
  await createSkillArchive(skillPath, 'gamma-skill', '1.0.0', 'gamma-body')
  const bytes = await readFile(skillPath)
  const item = skillItem('gamma-skill', '1.0.0', 'packages/gamma-skill/1.0.0/skill.zip', bytes)
  item.compatibility.dsh = '>=0.2.1-rc.2 <1.0.0'

  const server = await startFileServer(new Map([
    ['/catalog.json', { ...catalog([item]), revision: 10 }],
    [`/${item.artifact.path}`, bytes],
  ]))
  const service = new CoreService(fakeContext({ skills: runtimeSkills() }), {
    version: '0.2.0',
    hostVersion: '0.2.2-rc.5',
    dataRoot: join(home, 'dsh-cc'),
    http: { readBoundedUrl, requestBounded },
    dshHome: home,
    defaultCatalogUrl: server.base,
  })
  try {
    await service.initialize()
    const first = await service.inspect(server.base)
    assert.equal(first.online, true)
    assert.equal((await service.catalogSync.snapshot(server.base)).catalog.revision, 10)

    // Simulate migrated/restored server with a lower revision -> automatic sync MUST still reject it
    server.routes.set('/catalog.json', { ...catalog([item]), revision: 2 })
    const stale = await service.inspect(server.base)
    assert.equal(stale.online, false)
    assert.match(stale.onlineError ?? '', /旧目录|修订号/u)

    // Unconfirmed POST /api/catalog/reset-cache returns 400
    const unconfirmed = await handleRequest(service, '/api/catalog/reset-cache', {
      method: 'POST',
      body: { serverUrl: server.base },
    })
    assert.equal(unconfirmed.status, 400)
    assert.match(unconfirmed.json.message ?? '', /确认/u)

    // Confirmed POST /api/catalog/reset-cache clears local revision floor and syncs revision 2
    const resetRes = await handleRequest(service, '/api/catalog/reset-cache', {
      method: 'POST',
      body: { serverUrl: server.base, confirm: true },
    })
    assert.equal(resetRes.status, 200)
    assert.equal(resetRes.json.online, true)
    assert.equal((await service.catalogSync.snapshot(server.base)).catalog.revision, 2)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('CoreService 在 DSH 0.3.0-rc.4 下按真实宿主版本校验兼容范围', async () => {
  const home = await tempRoot('dsh-host-030-')
  const compatPath = join(home, 'fixtures', 'compat-1.0.0.zip')
  const legacyPath = join(home, 'fixtures', 'legacy-1.0.0.zip')
  await createSkillArchive(compatPath, 'compat-skill', '1.0.0', 'compat-body')
  await createSkillArchive(legacyPath, 'legacy-skill', '1.0.0', 'legacy-body')
  const compatBytes = await readFile(compatPath)
  const legacyBytes = await readFile(legacyPath)
  const compatItem = skillItem('compat-skill', '1.0.0', 'packages/compat-skill/1.0.0/skill.zip', compatBytes)
  compatItem.compatibility.dsh = '>=0.2.1-rc.2 <0.4.0'
  const legacyItem = skillItem('legacy-skill', '1.0.0', 'packages/legacy-skill/1.0.0/skill.zip', legacyBytes)
  legacyItem.compatibility.dsh = '>=0.2.1-rc.2 <0.2.3'

  const server = await startFileServer(new Map([
    ['/catalog.json', catalog([compatItem, legacyItem])],
    [`/${compatItem.artifact.path}`, compatBytes],
    [`/${legacyItem.artifact.path}`, legacyBytes],
  ]))
  const service = new CoreService(fakeContext({ skills: runtimeSkills() }), {
    version: '1.0.4',
    hostVersion: '0.3.0-rc.4',
    dataRoot: join(home, 'dsh-cc'),
    http: { readBoundedUrl, requestBounded },
    dshHome: home,
    defaultCatalogUrl: server.base,
  })
  try {
    await service.initialize()
    const inspected = await service.inspect(server.base)
    assert.equal(inspected.host.version, '0.3.0-rc.4')
    assert.equal(inspected.core.targetDsh, '0.3.0-rc.4')

    const okRes = await handleRequest(service, '/api/actions/install', {
      method: 'POST',
      body: { serverUrl: server.base, itemId: 'compat-skill' },
    })
    assert.equal(okRes.status, 202)
    await service.operations.get(okRes.json.operation.id).done
    assert.equal(service.operations.get(okRes.json.operation.id).status, 'ready')

    const failRes = await handleRequest(service, '/api/actions/install', {
      method: 'POST',
      body: { serverUrl: server.base, itemId: 'legacy-skill' },
    })
    assert.equal(failRes.status, 202)
    await service.operations.get(failRes.json.operation.id).done
    assert.equal(service.operations.get(failRes.json.operation.id).status, 'failed')
    assert.match(service.operations.get(failRes.json.operation.id).error ?? '', /0\.3\.0-rc\.4/u)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('bootstrap HTTP 路由同时兼容 DSH 0.2.x connection.requestRejection 与 DSH 0.3.x webServer peer 鉴权', async () => {
  const home = await tempRoot('dsh-bootstrap-auth-')
  const cleanups = []
  try {
    await withEnv('DSH_HOME', home, async () => {
      // 1) DSH 0.3.x: connection 不再提供 requestRejection，webServer 以 auth: 'required' 先行鉴权并传入 peer
      let route030
      const ctx030 = {
        webServer: {
          register(route) {
            route030 = route
            return () => {}
          },
        },
        connection: {
          admit: () => ({ kind: 'deny', status: 401 }),
        },
        effect(fn) {
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
          return cleanup
        },
        get() { return undefined },
      }
      applyBootstrap(ctx030)
      assert.equal(route030.auth, 'required')

      const makeRes = () => {
        const headers = new Map()
        return {
          statusCode: 0,
          body: null,
          headers,
          setHeader(k, v) { headers.set(String(k).toLowerCase(), v) },
          end(chunk) { this.body = chunk ?? null },
        }
      }

      // Admitted peer -> 200 OK for /dsh-cc/icon.svg (must NOT throw / 400)
      const okRes = makeRes()
      await route030.handler({ method: 'GET', url: '/dsh-cc/icon.svg', headers: {} }, okRes, { principal: { kind: 'owner' } })
      assert.equal(okRes.statusCode, 200)
      assert.match(String(okRes.headers.get('content-type') ?? ''), /image\/svg\+xml/u)

      // Missing peer -> falls back to connection.admit -> 401
      const deniedRes = makeRes()
      await route030.handler({ method: 'GET', url: '/dsh-cc/icon.svg', headers: {} }, deniedRes, undefined)
      assert.equal(deniedRes.statusCode, 401)

      // 2) DSH 0.2.x: connection.requestRejection 照常生效
      let route021
      let rejectionValue = 403
      const ctx021 = {
        webServer: {
          register(route) {
            route021 = route
            return () => {}
          },
        },
        connection: {
          requestRejection: () => rejectionValue,
        },
        effect(fn) {
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
          return cleanup
        },
        get() { return undefined },
      }
      applyBootstrap(ctx021)

      const rejRes = makeRes()
      await route021.handler({ method: 'GET', url: '/dsh-cc/icon.svg', headers: {} }, rejRes)
      assert.equal(rejRes.statusCode, 403)

      rejectionValue = undefined
      const allowRes = makeRes()
      await route021.handler({ method: 'GET', url: '/dsh-cc/icon.svg', headers: {} }, allowRes)
      assert.equal(allowRes.statusCode, 200)
    })
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup?.()
    await rm(home, { recursive: true, force: true })
  }
})

test('DSH 宿主版本探测支持 profileContext.installAnchor、pluginManager.profile.installAnchor 与 desktop-host process.argv', async () => {
  const work = await tempRoot('dsh-host-detect-')
  const oldHome = process.env.DSH_HOME
  try {
    const runtimeDir = join(work, 'resources', 'dsh')
    const dshPkgDir = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh')
    const dshPkgPath = join(dshPkgDir, 'package.json')
    const projectDir = join(work, 'user-project')
    const otherPkgDir = join(work, 'other-pkg')
    const desktopHostEntry = join(work, 'apps', 'desktop-host', 'lib', 'index.js')

    await mkdir(dshPkgDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
    await mkdir(otherPkgDir, { recursive: true })
    await mkdir(join(work, 'apps', 'desktop-host', 'lib'), { recursive: true })

    await writeFile(dshPkgPath, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }))
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: 'user-app', version: '9.9.9' }))
    await writeFile(join(otherPkgDir, 'package.json'), JSON.stringify({ name: 'other-pkg', version: '9.9.9' }))
    await writeFile(desktopHostEntry, '// stub')

    await withEnv('DSH_HOST_VERSION', undefined, async () => {
      // 1a. plain ctx with profileContext.installAnchor
      assert.deepEqual(
        detectHostDshVersion({ profileContext: { installAnchor: dshPkgPath } }, undefined, { env: {}, argv: ['node'] }),
        { version: '0.3.0-rc.2', source: 'profile-install-anchor', detected: true },
      )

      // 1b. strict Cordis ctx where direct property access throws and only ctx.get() works
      const makeStrictCtx = (services = {}) => {
        const effects = []
        const base = {
          ...fakeContext({ skills: runtimeSkills() }),
          effect(fn) {
            const teardown = fn()
            if (typeof teardown === 'function') effects.push(teardown)
          },
          async dispose() {
            for (const teardown of effects.splice(0)) await teardown?.()
          },
        }
        const allowed = new Set(['plugin', 'effect', 'get', 'logger', 'skills', 'tools', 'pluginManager', 'llm', 'agentDefaultModel'])
        const strict = new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === 'get') {
              return name => (Object.hasOwn(services, name) ? services[name] : target[name])
            }
            if (typeof prop === 'string' && !allowed.has(prop)) {
              throw new Error(`cannot get property "${prop}" without inject`)
            }
            return Reflect.get(target, prop, receiver)
          },
        })
        strict.plugin = (mod, cfg) => {
          const fiberCtx = makeStrictCtx(services)
          const pending = Promise.resolve().then(() => mod.apply(fiberCtx, cfg))
          return {
            await: () => pending,
            dispose: async () => {
              await fiberCtx.dispose?.()
            },
          }
        }
        return strict
      }

      const strictWithProfile = makeStrictCtx({ profileContext: { installAnchor: dshPkgPath } })
      assert.deepEqual(
        detectHostDshVersion(strictWithProfile, undefined, { env: {}, argv: ['node'] }),
        { version: '0.3.0-rc.2', source: 'profile-install-anchor', detected: true },
      )

      // 2. pluginManager.profile.installAnchor fallback when profileContext is absent
      assert.deepEqual(
        detectHostDshVersion(
          { pluginManager: { profile: { installAnchor: dshPkgPath } } },
          undefined,
          { env: {}, argv: ['node'] },
        ),
        { version: '0.3.0-rc.2', source: 'profile-install-anchor', detected: true },
      )

      // 3. non-DSH package.json in installAnchor or argv is ignored
      assert.deepEqual(
        detectHostDshVersion(
          { profileContext: { installAnchor: join(otherPkgDir, 'package.json') } },
          undefined,
          { env: {}, argv: ['node', join(otherPkgDir, 'index.js'), projectDir] },
        ),
        { version: '0.2.1-rc.2', source: 'fallback', detected: false },
      )

      // 4. desktop-host argv layout detects runtimeDir @deepseek-ai/dsh and ignores projectDir
      assert.deepEqual(
        detectHostDshVersion(
          {},
          undefined,
          { env: {}, argv: ['node', desktopHostEntry, runtimeDir, projectDir] },
        ),
        { version: '0.3.0-rc.2', source: 'process-argv', detected: true },
      )

      // 5. EngineSupervisor + CoreService integration with strict Cordis ctx providing profileContext
      const home = join(work, 'dsh-home')
      process.env.DSH_HOME = home
      const coreManifest = JSON.parse(await readFile(join(root, 'apps', 'dsh-plugin', 'core', 'manifest.json'), 'utf8'))
      const pkgRoot = join(home, 'bootstrap-pkg')
      const seedRoot = join(pkgRoot, 'engine-seed')
      await mkdir(join(seedRoot, 'engine'), { recursive: true })
      await mkdir(join(seedRoot, 'page'), { recursive: true })
      await writeFile(join(seedRoot, 'manifest.json'), JSON.stringify(coreManifest))
      await writeFile(join(seedRoot, 'package.json'), JSON.stringify({ name: 'dsh-cc-core', version: coreManifest.version, type: 'module' }))
      const serviceModuleUrl = new URL('../apps/dsh-plugin/core/index.js', import.meta.url).href
      await writeFile(
        join(seedRoot, 'engine', 'index.js'),
        `export { apply, inject } from ${JSON.stringify(serviceModuleUrl)}\n`,
      )
      await writeFile(join(seedRoot, 'page', 'index.html'), '<!doctype html><title>core</title>')
      await writeFile(join(seedRoot, 'page', 'app.js'), '')
      await writeFile(join(seedRoot, 'page', 'styles.css'), '')

      const supervisor = new EngineSupervisor(strictWithProfile, {
        packageRoot: pkgRoot,
        devSeed: true,
      })
      try {
        await supervisor.ready
        const status = await supervisor.status()
        assert.equal(status.ready, true, `unexpected failure: ${status.lastFailure?.message}`)
        assert.equal(status.targetDsh, '0.3.0-rc.2')
        assert.equal(supervisor.engine?.hostEnv?.version, '0.3.0-rc.2')
        assert.equal(supervisor.engine?.hostEnv?.source, 'runtime')
        assert.equal(supervisor.engine?.hostEnv?.detected, true)
        assert.equal(
          compatibilityError(
            { compatibility: { dsh: '>=0.2.3-alpha.2 <0.4.0' } },
            { dsh: status.targetDsh },
          ),
          undefined,
        )
        assert.equal(
          compatibilityError(
            { compatibility: { dsh: '>=0.2.3-alpha.2 <0.4.0' } },
            { dsh: supervisor.engine.hostEnv.version },
          ),
          undefined,
        )
      } finally {
        await supervisor.dispose()
      }
    })
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(work, { recursive: true, force: true })
  }
})
