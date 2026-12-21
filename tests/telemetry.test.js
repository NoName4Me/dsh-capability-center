import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Store } from '../apps/admin/store.js'
import { createAdmin } from '../apps/admin/server.js'
import { sha256 } from '../packages/protocol/index.js'
import { TelemetryManager, pruneOldUsageFiles } from '../apps/dsh-plugin/core/lib/telemetry.js'

const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef'

function makeSkillStage(id, version, extraAssets = []) {
  const body = Buffer.from(`PK\x05\x06${'\x00'.repeat(18)}`)
  const blobs = extraAssets.map(name => {
    const content = Buffer.from(`asset-${name}-${version}`)
    return {
      name,
      path: `payload/${name}.zip`,
      body: content,
      meta: { name, format: 'zip', path: `payload/${name}.zip`, bytes: content.length, sha256: sha256(content) },
    }
  })
  return {
    item: {
      id,
      type: 'skill',
      name: `测试技能 ${id}`,
      version,
      description: '用于遥测测试的技能',
      compatibility: { dsh: '>=0.2.1-rc.2 <0.2.3' },
      artifact: { path: `payload/${id}-${version}-skill.zip`, bytes: body.length, sha256: sha256(body) },
      ...(blobs.length > 0 ? { runtime: { assets: blobs.map(b => b.meta) } } : {}),
      checks: [{ type: 'skill-discovery' }],
      usage: { steps: ['安装技能', '运行技能'], inputs: '无', output: '结果', example: '示例' },
      trial: { prompt: '试用提示' },
    },
    body,
    blobs: blobs.map(b => ({ path: b.path, body: b.body })),
  }
}

async function startServer(root, options = {}) {
  const store = new Store(root)
  const server = createAdmin({ store, token: ADMIN_TOKEN, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    store,
    server,
    baseUrl: `http://127.0.0.1:${port}/`,
    async close() {
      await new Promise(resolve => server.close(resolve))
      store.close()
    },
  }
}

test('admin telemetry: report idempotency, rate limit, download stats dedup, and overview queries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cc-telemetry-admin-'))
  const srv = await startServer(root, { telemetryRateLimitMs: 60_000 })
  try {
    srv.store.stage(makeSkillStage('alpha-skill', '1.0.0', ['wheelhouse']))
    srv.store.change('alpha-skill', '1.0.0', 'publish')
    srv.store.stage(makeSkillStage('beta-skill', '1.0.0'))
    srv.store.change('beta-skill', '1.0.0', 'publish')

    // Download primary artifact once and aux asset once -> download count should be 1, not 2
    const primaryRes = await fetch(`${srv.baseUrl}packages/alpha-skill/1.0.0/skill.zip`)
    assert.equal(primaryRes.status, 200)
    await primaryRes.arrayBuffer()
    const assetRes = await fetch(`${srv.baseUrl}packages/alpha-skill/1.0.0/assets/wheelhouse.zip`)
    assert.equal(assetRes.status, 200)
    await assetRes.arrayBuffer()

    const dlRes = await fetch(`${srv.baseUrl}download-stats.json`)
    assert.equal(dlRes.status, 200)
    const etag = dlRes.headers.get('etag')
    assert.ok(etag)
    const dlBody = await dlRes.json()
    assert.equal(dlBody.byCapability['alpha-skill'], 1)

    const notModified = await fetch(`${srv.baseUrl}download-stats.json`, {
      headers: { 'if-none-match': etag },
    })
    assert.equal(notModified.status, 304)

    // Invalid terminalId rejected
    const badRes = await fetch(`${srv.baseUrl}api/telemetry/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, terminalId: 'not-a-uuid', seq: 1 }),
    })
    assert.equal(badRes.status, 400)

    const today = new Date().toISOString().slice(0, 10)
    const t1 = randomUUID()
    const t2 = randomUUID()
    const report1 = {
      schemaVersion: 1,
      terminalId: t1,
      seq: 1,
      env: { platform: 'win32', arch: 'x64', dsh: '0.2.1-rc.2', core: '1.0.4', bootstrap: '1.0.3' },
      state: {
        recoveryRequired: false,
        items: [
          { id: 'alpha-skill', version: '1.0.0', enabled: true, health: 'ready' },
          { id: 'unknown-cap', version: '1.0.0', enabled: true, health: 'ready' },
        ],
      },
      failures: [
        { at: new Date().toISOString(), id: 'alpha-skill', version: '1.0.0', action: 'install', code: 'PIP_FAILED' },
      ],
      usage: [
        { date: today, id: 'alpha-skill', version: '1.0.0', calls: 5, errors: 1, sessions: 2 },
        { date: today, id: 'unknown-cap', version: '1.0.0', calls: 99, errors: 0, sessions: 1 },
      ],
    }
    const r1 = await fetch(`${srv.baseUrl}api/telemetry/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report1),
    })
    assert.equal(r1.status, 200)
    const r1Body = await r1.json()
    assert.equal(r1Body.acceptedItems, 1)
    assert.equal(r1Body.acceptedUsage, 1)
    assert.equal(r1Body.acceptedFailures, 1)

    // Immediate second report from same terminal is rate limited
    const r1Again = await fetch(`${srv.baseUrl}api/telemetry/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...report1, seq: 2 }),
    })
    assert.equal(r1Again.status, 429)

    // Idempotent overwrite directly via store (simulating next window)
    srv.store.recordTelemetryReport({
      ...report1,
      seq: 2,
      usage: [{ date: today, id: 'alpha-skill', version: '1.0.0', calls: 8, errors: 2, sessions: 3 }],
    })

    // Second terminal installed alpha-skill but never used it, and is recoveryRequired
    const r2 = await fetch(`${srv.baseUrl}api/telemetry/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: 1,
        terminalId: t2,
        seq: 1,
        env: { platform: 'linux', arch: 'arm64', dsh: '0.2.1-rc.2', core: '1.0.4', bootstrap: '1.0.3' },
        state: {
          recoveryRequired: true,
          items: [{ id: 'alpha-skill', version: '1.0.0', enabled: false, health: 'disabled' }],
        },
        failures: [],
        usage: [],
      }),
    })
    assert.equal(r2.status, 200)

    // Admin overview requires auth
    const unauth = await fetch(`${srv.baseUrl}api/admin/telemetry/overview`)
    assert.equal(unauth.status, 401)

    const authHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const overview = await (await fetch(`${srv.baseUrl}api/admin/telemetry/overview`, { headers: authHeaders })).json()
    assert.equal(overview.totalTerminals, 2)
    assert.equal(overview.activeTerminals24h, 2)
    assert.equal(overview.activeTerminals7d, 2)
    assert.equal(overview.newTerminals7d, 2)
    assert.equal(overview.recoveryRequiredCount, 1)
    assert.equal(overview.callsToday, 8)
    assert.equal(overview.totalCalls7d, 8)
    assert.equal(overview.totalErrors7d, 2)
    assert.equal(overview.totalSessions7d, 3)
    assert.equal(overview.totalFailures7d, 1)
    assert.equal(overview.installationSummary.totalInstalls, 2)
    assert.equal(overview.installationSummary.enabledInstalls, 1)
    assert.equal(overview.installationSummary.healthyInstalls, 1)
    assert.equal(overview.installationSummary.disabledInstalls, 1)
    assert.equal(overview.installationSummary.unhealthyInstalls, 0)
    assert.equal(overview.installationSummary.avgInstallsPerTerminal, 1)
    assert.equal(overview.bootstrapVersions.length, 1)
    assert.equal(overview.bootstrapVersions[0].version, '1.0.3')
    assert.equal(overview.dailyCalls.length, 14)
    assert.equal(overview.dailyCalls30d.length, 30)
    assert.equal(overview.dailyCalls.at(-1).sessions, 3)
    assert.equal(overview.topFailures7d.length, 1)
    assert.equal(overview.topFailures7d[0].code, 'PIP_FAILED')

    const caps = await (await fetch(`${srv.baseUrl}api/admin/telemetry/capabilities`, { headers: authHeaders })).json()
    assert.equal(caps.byCapability['alpha-skill'].downloads, 1)
    assert.equal(caps.byCapability['alpha-skill'].installedTerminals, 2)
    assert.equal(caps.byCapability['alpha-skill'].enabledTerminals, 1)
    assert.equal(caps.byCapability['alpha-skill'].activeTerminals7d, 1)
    assert.equal(caps.byCapability['alpha-skill'].calls7d, 8)

    const detail = await (await fetch(`${srv.baseUrl}api/admin/telemetry/capabilities/alpha-skill`, { headers: authHeaders })).json()
    assert.equal(detail.unusedInstalled30d, 1)
    assert.equal(detail.versionDistribution.length, 1)
    assert.equal(detail.dailyTrend.length, 30)
  } finally {
    await srv.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('terminal TelemetryManager: attributes skill/plugin events, persists anonymously, reports end-to-end, and prunes old months', async () => {
  const adminRoot = await mkdtemp(join(tmpdir(), 'dsh-cc-telemetry-e2e-admin-'))
  const dataRoot = await mkdtemp(join(tmpdir(), 'dsh-cc-telemetry-e2e-term-'))
  const srv = await startServer(adminRoot, { telemetryRateLimitMs: 0 })
  try {
    srv.store.stage(makeSkillStage('ofd-tools', '1.0.1'))
    srv.store.change('ofd-tools', '1.0.1', 'publish')
    srv.store.stage(makeSkillStage('offline-ocr', '1.0.1'))
    srv.store.change('offline-ocr', '1.0.1', 'publish')

    const emitter = new EventEmitter()
    const ctx = {
      on(event, handler) {
        emitter.on(event, handler)
        return () => emitter.off(event, handler)
      },
    }
    const ledgerItems = [
      { id: 'ofd-tools', type: 'skill', version: '1.0.1', enabled: true, latestHealth: { status: 'ready' }, manifest: {} },
      { id: 'offline-ocr', type: 'plugin', version: '1.0.1', enabled: true, latestHealth: { status: 'ready' }, manifest: { telemetry: { tools: ['offline_ocr_*'] } } },
    ]
    const fakeService = {
      ctx,
      dataRoot,
      version: '1.0.4',
      recoveryRequired: false,
      hostEnv: { version: '0.2.1-rc.2' },
      runtime: { bootstrapVersion: '1.0.3' },
      catalogSync: { source: srv.baseUrl },
      ledger: {
        list: () => ledgerItems,
        get: id => ledgerItems.find(x => x.id === id),
      },
    }

    const telemetry = new TelemetryManager(fakeService, {
      initialDelayMs: 60_000,
      reportIntervalMs: 60_000,
      flushIntervalMs: 60_000,
      stateChangeDebounceMs: 60_000,
    })
    await telemetry.start()
    assert.ok(telemetry.terminalId)

    // Simulate skill invocation (success)
    emitter.emit('session/event', { id: 'sess-a' }, {
      type: 'tool/call',
      data: { callId: 'c1', toolName: 'skill', args: { name: 'ofd-tools', secretPath: '/should/not/be/stored' } },
    })
    emitter.emit('session/event', { id: 'sess-a' }, {
      type: 'tool/result',
      data: { callId: 'c1', isError: false },
    })

    // Simulate plugin tool invocation (error)
    emitter.emit('session/event', { id: 'sess-b' }, {
      type: 'tool/call',
      data: { callId: 'c2', toolName: 'offline_ocr_recognize', args: { xml: '<secret/>' } },
    })
    emitter.emit('session/event', { id: 'sess-b' }, {
      type: 'tool/result',
      data: { callId: 'c2', isError: true },
    })

    // Record an operation failure
    telemetry.recordFailure({ id: 'ofd-tools', version: '1.0.1', action: 'update', code: 'DOWNLOAD_TIMEOUT' })

    const reportRes = await telemetry.reportNow()
    assert.equal(reportRes.ok, true)
    // Pending failures cleared after successful ack
    assert.equal(telemetry.pendingFailures.length, 0)

    const authHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` }
    const caps = await (await fetch(`${srv.baseUrl}api/admin/telemetry/capabilities`, { headers: authHeaders })).json()
    assert.equal(caps.byCapability['ofd-tools'].calls7d, 1)
    assert.equal(caps.byCapability['ofd-tools'].errors7d, 0)
    assert.equal(caps.byCapability['offline-ocr'].calls7d, 1)
    assert.equal(caps.byCapability['offline-ocr'].errors7d, 1)

    // Test pruning old usage files
    const usageDir = join(dataRoot, 'data', 'usage')
    await mkdir(usageDir, { recursive: true })
    await writeFile(join(usageDir, '2020-01.json'), '{}')
    const removed = await pruneOldUsageFiles(dataRoot, 180)
    assert.deepEqual(removed, ['data/usage/2020-01.json'])
    const remaining = await readdir(usageDir)
    assert.ok(!remaining.includes('2020-01.json'))

    await telemetry.stop()
  } finally {
    await srv.close()
    await rm(adminRoot, { recursive: true, force: true })
    await rm(dataRoot, { recursive: true, force: true })
  }
})
