import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  RunningAgentTracker,
  assertNoRunningAgents,
  detectRunningAgents,
} from '../apps/dsh-plugin/core/lib/agent-guard.js'
import { summarizeCapabilityPermissions } from '../apps/dsh-plugin/core/lib/permissions.js'
import {
  PROFILE_BACKUP_KIND,
  PROFILE_BACKUP_SCHEMA_VERSION,
  exportProfileBackup,
  restoreProfileBackup,
  validateProfileBackup,
} from '../apps/dsh-plugin/core/lib/profile-backup.js'
import {
  registerFindCapabilityCommand,
  runFindCapabilityCommand,
} from '../apps/dsh-plugin/core/lib/slash-command.js'

test('RunningAgentTracker and assertNoRunningAgents block mutations while agents are active unless forced', () => {
  const handlers = new Map()
  let agentsList = []
  let hasAccountTasks = false
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    get(key) {
      if (key === 'agents') return { list: () => agentsList }
      if (key === 'account') return { hasRunningAccountTasks: () => hasAccountTasks }
      return undefined
    },
  }
  const tracker = new RunningAgentTracker(ctx)

  // Idle initially
  assert.deepEqual(detectRunningAgents(ctx, tracker), [])
  assert.doesNotThrow(() => assertNoRunningAgents(ctx, tracker, { actionLabel: '更新能力' }))

  // Event-driven active agent
  handlers.get('agent/status')({ sessionId: 'sess-1', status: 'running' })
  assert.equal(detectRunningAgents(ctx, tracker).length, 1)
  assert.throws(
    () => assertNoRunningAgents(ctx, tracker, { actionLabel: '更新能力' }),
    error => error.code === 'AGENTS_RUNNING' && error.status === 409,
  )
  // force: true bypasses guard
  assert.doesNotThrow(() => assertNoRunningAgents(ctx, tracker, { force: true, actionLabel: '更新能力' }))

  // Disposed clears event-tracked agent
  handlers.get('agent/disposed')({ sessionId: 'sess-1' })
  assert.deepEqual(detectRunningAgents(ctx, tracker), [])

  // ctx.agents.list() busy agent
  agentsList = [{ id: 'agent-a', busy: true }]
  assert.throws(
    () => assertNoRunningAgents(ctx, tracker, { actionLabel: '切换能力中心核心版本' }),
    error => error.code === 'AGENTS_RUNNING' && error.status === 409,
  )
  agentsList = []

  // ctx.account.hasRunningAccountTasks()
  hasAccountTasks = true
  assert.throws(
    () => assertNoRunningAgents(ctx, tracker, { actionLabel: '卸载能力' }),
    error => error.code === 'AGENTS_RUNNING' && error.status === 409,
  )
  hasAccountTasks = false

  tracker.dispose()
  assert.equal(handlers.size, 0)
})

test('/find-capability registers via ctx.commands and supports AI search with local keyword fallback', async () => {
  const registered = []
  let disposed = false
  const ctx = {
    get(key) {
      if (key === 'commands') {
        return {
          register(cmd) {
            registered.push(cmd)
            return () => { disposed = true }
          },
        }
      }
      return undefined
    },
    effect(fn) {
      const cleanup = fn()
      return cleanup
    },
  }

  const items = [
    {
      id: 'office-enhancement',
      name: 'Office 增强',
      type: 'composite',
      version: '1.2.0',
      description: '处理 Word、Excel 与 PPT 文档的办公能力包',
    },
    {
      id: 'sql-helper',
      name: 'SQL 助手',
      type: 'skill',
      version: '1.0.0',
      description: '编写与优化数据库查询语句',
    },
  ]
  const ledgerMap = new Map([
    ['office-enhancement', { id: 'office-enhancement', version: '1.1.0', enabled: true }],
  ])

  let aiShouldFail = false
  const service = {
    catalogSync: { source: 'http://intranet.local/' },
    ledger: { get: id => ledgerMap.get(id) },
    async inspect() {
      return { catalog: { items } }
    },
    mergedCatalog() {
      return { items }
    },
    async aiSearch({ query }) {
      if (aiShouldFail) throw new Error('model offline')
      return { ids: query.includes('办公') ? ['office-enhancement'] : [] }
    },
  }

  const cleanup = registerFindCapabilityCommand(ctx, service)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'find-capability')

  // Empty input shows usage hint
  const usage = await registered[0].handler({ rawInput: '   ' })
  assert.equal(usage.kind, 'success')
  assert.match(usage.text, /\/find-capability/u)

  // AI semantic recall path
  const aiRes = await runFindCapabilityCommand(service, '办公')
  assert.equal(aiRes.kind, 'success')
  assert.match(aiRes.text, /AI 语义召回/u)
  assert.match(aiRes.text, /Office 增强/u)
  assert.match(aiRes.text, /可更新至 v1\.2\.0/u)

  // Keyword fallback when AI fails
  aiShouldFail = true
  const fallbackRes = await runFindCapabilityCommand(service, 'SQL')
  assert.equal(fallbackRes.kind, 'success')
  assert.match(fallbackRes.text, /关键词匹配/u)
  assert.match(fallbackRes.text, /SQL 助手/u)

  // No match
  const emptyRes = await runFindCapabilityCommand(service, '不存在的能力XYZ')
  assert.equal(emptyRes.kind, 'success')
  assert.match(emptyRes.text, /未在能力目录中找到/u)

  cleanup()
  assert.equal(disposed, true)
})

test('summarizeCapabilityPermissions computes static boundaries and aggregates composite dependencies', () => {
  const skill = {
    id: 'my-skill',
    name: '写作技能',
    type: 'skill',
    version: '1.0.0',
    artifact: { sha256: 'a'.repeat(64) },
  }
  const plugin = {
    id: 'my-plugin',
    name: '宿主扩展插件',
    type: 'plugin',
    version: '1.0.0',
    checks: [{ type: 'tool' }],
  }
  const mcp = {
    id: 'my-mcp',
    name: '内网知识库 MCP',
    type: 'plugin',
    category: 'mcp',
    version: '1.0.0',
  }
  const composite = {
    id: 'office-suite',
    name: '办公套件',
    type: 'composite',
    version: '1.0.0',
    dependencies: [
      { id: 'my-skill', version: '1.0.0' },
      { id: 'my-plugin', version: '1.0.0' },
    ],
  }
  const catalogById = new Map([skill, plugin, mcp, composite].map(item => [item.id, item]))

  const skillPerm = summarizeCapabilityPermissions(skill, catalogById)
  assert.equal(skillPerm.level, 'low')
  assert.ok(skillPerm.badges.some(b => b.id === 'local-skill-fs'))
  assert.ok(skillPerm.badges.some(b => b.id === 'sha256-verified'))

  const pluginPerm = summarizeCapabilityPermissions(plugin, catalogById)
  assert.equal(pluginPerm.level, 'elevated')
  assert.ok(pluginPerm.badges.some(b => b.id === 'host-plugin'))
  assert.ok(pluginPerm.badges.some(b => b.id === 'local-exec'))

  const mcpPerm = summarizeCapabilityPermissions(mcp, catalogById)
  assert.ok(mcpPerm.badges.some(b => b.id === 'mcp-bridge'))

  const compositePerm = summarizeCapabilityPermissions(composite, catalogById)
  assert.equal(compositePerm.level, 'elevated')
  assert.ok(compositePerm.badges.some(b => b.id === 'dependencies'))
  assert.ok(compositePerm.badges.some(b => b.id === 'host-plugin' && b.reason.includes('宿主扩展插件')))
})

test('exportProfileBackup and restoreProfileBackup support dryRun, state sync, and restart-required early stop', async () => {
  const entries = new Map([
    ['alpha-skill', { id: 'alpha-skill', type: 'skill', version: '1.0.0', enabled: true, rootInstalled: true, manifest: { name: 'Alpha' } }],
    ['hidden-dep', { id: 'hidden-dep', type: 'python', version: '1.0.0', enabled: true, manifest: { name: 'Hidden', hidden: true } }],
    ['pre-existing', { id: 'pre-existing', type: 'plugin', version: '1.0.0', enabled: true, preexisting: true, manifest: { name: 'Pre' } }],
  ])

  const exportSvc = {
    version: '1.0.3',
    catalogSync: { source: 'http://intranet.local/' },
    ledger: { list: () => [...entries.values()] },
  }

  const backup = exportProfileBackup(exportSvc)
  assert.equal(backup.schemaVersion, PROFILE_BACKUP_SCHEMA_VERSION)
  assert.equal(backup.kind, PROFILE_BACKUP_KIND)
  assert.equal(backup.capabilities.length, 1)
  assert.equal(backup.capabilities[0].id, 'alpha-skill')

  // Reject invalid backup schema
  assert.throws(
    () => validateProfileBackup({ schemaVersion: 99, kind: 'wrong', capabilities: [] }),
    error => error.code === 'invalid-backup' && error.status === 400,
  )

  // Restore simulation on a fresh machine
  const targetLedger = new Map([
    ['already-ok', { id: 'already-ok', type: 'skill', version: '1.0.0', enabled: true }],
    ['need-disable', { id: 'need-disable', type: 'skill', version: '1.0.0', enabled: true }],
  ])
  const executed = []
  let guardChecked = false
  const restoreSvc = {
    recoveryRequired: false,
    catalogSync: {
      source: 'http://intranet.local/',
      async snapshot() { return { catalog: undefined } },
    },
    ledger: { get: id => targetLedger.get(id) },
    assertNoRunningAgents() { guardChecked = true },
    async catalog() {
      return {
        items: [
          { id: 'pkg-restart', name: '重启插件', type: 'plugin', version: '1.0.0' },
          { id: 'pkg-after', name: '后续技能', type: 'skill', version: '1.0.0' },
          { id: 'already-ok', name: '已匹配', type: 'skill', version: '1.0.0' },
          { id: 'need-disable', name: '需停用', type: 'skill', version: '1.0.0' },
        ],
      }
    },
    startAction(_server, itemId, action) {
      executed.push({ itemId, action })
      return { id: `op-${executed.length}` }
    },
    async waitForOperation(id) {
      const idx = Number(id.split('-')[1]) - 1
      const call = executed[idx]
      if (call.itemId === 'pkg-restart') {
        targetLedger.set('pkg-restart', { id: 'pkg-restart', type: 'plugin', version: '1.0.0', enabled: true })
        return { status: 'restart-required', activation: 'restart-required' }
      }
      return { status: 'ready', activation: 'applied' }
    },
  }

  const payload = {
    schemaVersion: PROFILE_BACKUP_SCHEMA_VERSION,
    kind: PROFILE_BACKUP_KIND,
    capabilities: [
      { id: 'pkg-restart', name: '重启插件', enabled: true, rootInstalled: true },
      { id: 'pkg-after', name: '后续技能', enabled: true, rootInstalled: false },
      { id: 'already-ok', name: '已匹配', enabled: true, rootInstalled: true },
      { id: 'need-disable', name: '需停用', enabled: false, rootInstalled: true },
      { id: 'missing-from-catalog', name: '已下架', enabled: true, rootInstalled: true },
    ],
  }

  const dry = await restoreProfileBackup(restoreSvc, payload, { dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.toInstall.length, 2)
  assert.equal(dry.toToggle.length, 1)
  assert.equal(dry.alreadyMatched.length, 1)
  assert.equal(dry.unavailable.length, 1)
  assert.equal(executed.length, 0)

  const applied = await restoreProfileBackup(restoreSvc, payload, { dryRun: false })
  assert.equal(guardChecked, true)
  assert.equal(applied.restartRequired, true)
  assert.equal(applied.installed.length, 1)
  assert.equal(applied.installed[0].id, 'pkg-restart')
  // Stopped early before pkg-after and need-disable
  assert.deepEqual(executed, [{ itemId: 'pkg-restart', action: 'install' }])
})
