import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { CoreService } from '../apps/dsh-plugin/core/service.js'
import { readZip } from '../packages/protocol/archive.js'
import { LocalLedger } from '../apps/dsh-plugin/core/lib/ledger.js'
import { validateGraph } from '../packages/protocol/graph.js'
import { readBoundedUrl } from '../apps/dsh-plugin/bootstrap/lib/http-transport.js'
import {
  catalog,
  createSkillArchive,
  createVenv,
  fakeContext,
  flatComposite,
  python,
  readCatalog,
  root,
  runtimeSkills,
  sha256,
  skillItem,
  startFileServer,
  successfulTool,
  tempRoot,
  writeJson,
} from './helpers.js'

const runFile = promisify(execFile)

async function withHome(home, callback) {
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await callback()
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  }
}

function serviceFor(home, context, options = {}) {
  const http = typeof options.http === 'function'
    ? { readBoundedUrl: options.http }
    : options.http ?? { readBoundedUrl }
  return new CoreService(context, {
    version: options.version ?? '0.2.0',
    dataRoot: join(home, 'dsh-cc'),
    http,
    dshHome: home,
    faultInjection: options.faultInjection,
    feedbackEmail: options.feedbackEmail,
    defaultCatalogUrl: options.defaultCatalogUrl,
    coreCheck: options.coreCheck,
    coreStatus: options.coreStatus,
  })
}

async function wait(service, operation) {
  return await service.waitForOperation(operation.id)
}

async function handleRequest(service, route, { method = 'GET', body } = {}) {
  const chunks = body === undefined
    ? []
    : [Buffer.from(JSON.stringify(body))]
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
  const raw = Buffer.concat(responseChunks).toString('utf8')
  return {
    status: res.statusCode,
    headers: res.headers,
    payload: raw === '' ? undefined : JSON.parse(raw),
  }
}

async function installFull(service, base, id) {
  return await wait(service, service.startAction(base, id, 'install'))
}

const tabulatePath = 'packages/tabulate-0.9.0-py3-none-any.whl'

async function tabulateFixture() {
  return await readFile(join(root, 'tests', 'fixtures', 'tabulate-0.9.0-py3-none-any.whl'))
}

async function reportSkillFixture(directory) {
  return await readFile(await createSkillArchive(
    join(directory, 'report-format-1.0.0.zip'),
    'report-format',
    '1.0.0',
    '报告格式',
  ))
}

async function reportServer(directory) {
  const path = 'packages/report-format-1.0.0.zip'
  const bytes = await reportSkillFixture(directory)
  return await startFileServer([
    ['/catalog.json', catalog([skillItem('report-format', '1.0.0', path, bytes)])],
    [`/${path}`, bytes],
  ])
}

test('ledger protects prototype IDs and recovery rolls back a write before commit marker', async () => {
  const home = await tempRoot('capability-center-commit-boundary-')
  const dataRoot = join(home, 'dsh-cc')
  try {
    const ledger = new LocalLedger(dataRoot)
    await ledger.open()
    assert.equal(ledger.get('constructor'), undefined)
    await ledger.begin({
      operationId: 'crash-before-commit-marker',
      action: 'install',
      itemId: 'prototype-entry',
      beforeVersion: null,
      targetVersion: '1.0.0',
    })
    ledger.value.entries['prototype-entry'] = {
      id: 'prototype-entry',
      type: 'skill',
      version: '1.0.0',
      manifest: {},
    }
    // This is the first half of commit: the new ledger is on disk, but the
    // journal has not been marked committed yet.
    await ledger.write()

    const context = fakeContext({ skills: runtimeSkills() })
    const recovered = serviceFor(home, context)
    await recovered.initialize()
    try {
      assert.equal(recovered.ledger.get('prototype-entry'), undefined)
      assert.deepEqual(await readdir(ledger.journalRoot), [])
    } finally {
      await recovered.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('unreadable operation journal survives restart and blocks further writes', async () => {
  const home = await tempRoot('capability-center-unreadable-journal-')
  const journalRoot = join(home, 'dsh-cc', 'operations')
  const journalPath = join(journalRoot, 'corrupt-operation.json')
  const corruptContent = '{"phase":"prepared", broken'
  try {
    await mkdir(journalRoot, { recursive: true })
    await writeFile(journalPath, corruptContent, 'utf8')

    const first = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
    try {
      await first.initialize()
      assert.equal(first.recoveryRequired, true)
      assert.match(first.recoveryMessages.join('\n'), /无法解析/u)
      assert.equal(await readFile(journalPath, 'utf8'), corruptContent)
      assert.throws(
        () => first.startAction('', 'report-format', 'diagnose'),
        error => error?.code === 'recovery-required',
      )
    } finally {
      await first.dispose()
    }

    const restarted = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
    try {
      await restarted.initialize()
      assert.equal(restarted.recoveryRequired, true)
      assert.equal(await readFile(journalPath, 'utf8'), corruptContent)
      assert.throws(
        () => restarted.startAction('', 'report-format', 'diagnose'),
        error => error?.code === 'recovery-required',
      )
    } finally {
      await restarted.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('fresh-home skill install and uninstall use real artifacts and leave no parent-path failure', async () => {
  const home = await tempRoot('capability-center-fresh-skill-')
  const server = await reportServer(home)
  const context = fakeContext({ skills: runtimeSkills() })
  const service = serviceFor(home, context, { http: (await import('../apps/dsh-plugin/bootstrap/lib/http-transport.js')).readBoundedUrl })
  try {
    await service.initialize()
    const installed = await installFull(service, server.base, 'report-format')
    assert.equal(installed.status, 'ready', installed.error)
    assert.match(await readFile(join(home, 'skills', 'report-format', 'SKILL.md'), 'utf8'), /报告格式/u)
    assert.equal(service.ledger.get('report-format').ownedFiles.length, 2)
    const removed = await wait(service, service.startAction(server.base, 'report-format', 'uninstall'))
    assert.equal(removed.status, 'ready')
    await assert.rejects(access(join(home, 'skills', 'report-format')), error => error.code === 'ENOENT')
    assert.equal(service.ledger.get('report-format'), undefined)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('runtime config exposes the packaged default and validates feedback email', async () => {
  const home = await tempRoot('capability-center-feedback-config-')
  const defaultCatalogUrl = 'https://catalog.example.test/team/'
  const configured = serviceFor(home, fakeContext(), {
    defaultCatalogUrl,
    http: async () => { throw new Error('test catalog is offline') },
    feedbackEmail: 'feedback@example.com',
  })
  const invalid = serviceFor(join(home, 'invalid'), fakeContext(), {
    feedbackEmail: 'not-an-email',
  })
  try {
    await configured.initialize()
    const response = await handleRequest(configured, '/api/config')
    assert.equal(response.status, 200)
    assert.deepEqual(response.payload, { feedbackEmail: 'feedback@example.com', catalogUrl: defaultCatalogUrl })
    assert.equal(configured.catalogSync.source, defaultCatalogUrl)

    await invalid.initialize()
    const empty = await handleRequest(invalid, '/api/config')
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.payload, {})
  } finally {
    await configured.dispose()
    await invalid.dispose()
    await rm(home, { recursive: true, force: true })
  }
})

test('AI search uses the DSH default model and discards IDs outside the current catalog', async () => {
  const home = await tempRoot('capability-center-ai-search-')
  const bytes = Buffer.from('fixture artifact')
  const pdf = skillItem('pdf-reader', '1.0.0', 'packages/pdf-reader/1.0.0/source.zip', bytes)
  pdf.name = 'PDF 文档助手'
  pdf.description = '读取和整理 PDF 文档。'
  pdf.usage.inputs = 'PDF 文件'
  const diagram = skillItem('diagram-maker', '1.0.0', 'packages/diagram-maker/1.0.0/source.zip', bytes)
  diagram.name = '流程图工具'
  diagram.description = '创建流程图和结构图。'
  const server = await startFileServer([
    ['/catalog.json', catalog([pdf, diagram])],
  ])
  let selectionReads = 0
  const llmCalls = []
  const context = fakeContext()
  context.agentDefaultModel = {
    currentSelection() {
      selectionReads += 1
      return { provider: 'default-provider', model: 'default-model', reasoningEffort: 'medium' }
    },
  }
  context.llm = {
    async *stream(options) {
      llmCalls.push(options)
      yield {
        type: 'text-delta',
        text: '```json\n{"ids":["pdf-reader","unknown-capability","pdf-reader"]}\n```',
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const service = serviceFor(home, context)
  const missingModel = serviceFor(join(home, 'missing-model'), fakeContext(), {
    http: (await import('../apps/dsh-plugin/bootstrap/lib/http-transport.js')).readBoundedUrl,
  })
  try {
    await service.initialize()
    const response = await handleRequest(service, '/api/ai-search', {
      method: 'POST',
      body: { query: '帮我处理 PDF 文件', serverUrl: server.base },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(response.payload, { ids: ['pdf-reader'] })
    assert.equal(selectionReads, 1)
    assert.equal(llmCalls.length, 1)
    const options = llmCalls[0]
    assert.equal(options.provider, 'default-provider')
    assert.equal(options.model, 'default-model')
    assert.equal(options.reasoningEffort, 'medium')
    const prompt = options.messages[0].content[0].text
    assert.match(prompt, /帮我处理 PDF 文件/u)
    assert.match(prompt, /PDF 文档助手/u)
    assert.match(prompt, /流程图工具/u)
    assert.doesNotMatch(prompt, /packages\/|sha256|fixture artifact/u)

    await missingModel.initialize()
    const unavailable = await handleRequest(missingModel, '/api/ai-search', {
      method: 'POST',
      body: { query: 'PDF', serverUrl: server.base },
    })
    assert.equal(unavailable.status, 503)
    assert.equal(unavailable.payload.code, 'ai-model-unavailable')
    assert.match(unavailable.payload.message, /默认模型不可用/u)
  } finally {
    await service.dispose()
    await missingModel.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('update summary uses installed versions and never probes the network offline', async () => {
  const home = await tempRoot('capability-center-update-summary-')
  const one = await readFile(await createSkillArchive(
    join(home, 'packages', 'summary-skill-1.0.0.zip'),
    'summary-skill',
    '1.0.0',
  ))
  const two = await readFile(await createSkillArchive(
    join(home, 'packages', 'summary-skill-1.1.0.zip'),
    'summary-skill',
    '1.1.0',
  ))
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([
      skillItem('summary-skill', '1.0.0', 'packages/summary-skill-1.0.0.zip', one),
    ])))],
    ['/packages/summary-skill-1.0.0.zip', one],
    ['/packages/summary-skill-1.1.0.zip', two],
  ]))
  let coreChecks = 0
  const service = serviceFor(home, fakeContext({ skills: runtimeSkills() }), {
    coreStatus: async () => ({
      ready: true,
      activeVersion: '0.2.0',
      pending: { version: '0.2.1' },
    }),
    coreCheck: async () => {
      coreChecks += 1
      return {
        updateAvailable: false,
        currentVersion: '0.2.0',
        latestVersion: '0.2.0',
      }
    },
  })
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'summary-skill')).status, 'ready')
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([
      skillItem('summary-skill', '1.1.0', 'packages/summary-skill-1.1.0.zip', two),
    ]))))

    const online = await service.updateSummary(server.base)
    assert.equal(online.attention, true)
    assert.equal(online.core.pendingVersion, '0.2.1')
    assert.equal(online.items['summary-skill'].installedVersion, '1.0.0')
    assert.equal(online.items['summary-skill'].latestVersion, '1.1.0')
    assert.equal(coreChecks, 1)

    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([{
      ...skillItem('summary-skill', '1.1.0', 'packages/summary-skill-1.1.0.zip', two),
      hidden: true,
    }]))))
    const hiddenOnline = await service.updateSummary(server.base)
    assert.deepEqual(hiddenOnline.items, {})

    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([
      skillItem('summary-skill', '1.1.0', 'packages/summary-skill-1.1.0.zip', two),
    ]))))
    service.ledger.get('summary-skill').manifest.hidden = true
    const hiddenLocal = await service.updateSummary(server.base)
    assert.deepEqual(hiddenLocal.items, {})

    const offline = await service.updateSummary('')
    assert.equal(offline.offline, true)
    assert.equal(offline.attention, true)
    assert.deepEqual(offline.items, {})
    assert.equal(coreChecks, 3)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('refresh verification reprobes real plugin manager runtime instead of cached health', async () => {
  const home = await tempRoot('capability-center-refresh-runtime-')
  const context = fakeContext({
    bundles: [['runtime-plugin', {
      name: 'runtime-plugin',
      version: '1.0.0',
      installed: true,
      enabled: true,
      rows: [{ entryId: 'runtime-row' }],
    }]],
    listPlugins: async () => [{
      entryId: 'runtime-row',
      enabled: true,
      fiberPhase: 'active',
    }],
  })
  const service = serviceFor(home, context, {
    coreStatus: async () => ({
      ready: true,
      activeVersion: '0.2.0',
      pending: null,
    }),
  })
  try {
    await service.initialize()
    service.ledger.value.entries['runtime-plugin'] = {
      id: 'runtime-plugin',
      type: 'plugin',
      version: '1.0.0',
      source: 'intranet',
      manifest: {
        id: 'runtime-plugin',
        type: 'plugin',
        name: '运行时插件',
        version: '1.0.0',
        install: { packageName: 'runtime-plugin' },
        checks: [{ type: 'plugin-bundle' }],
      },
      latestHealth: { status: 'failed', detail: 'stale cache' },
      dependencyOwners: [],
    }
    const state = await service.refreshState('runtime-plugin')
    assert.equal(state.plugins['runtime-plugin'].ready, true)
    assert.equal(service.ledger.get('runtime-plugin').latestHealth.status, 'failed')
    assert.equal(service.ledger.get('runtime-plugin').bundle, undefined)
  } finally {
    await service.dispose()
    await rm(home, { recursive: true, force: true })
  }
})

async function threeSkillFixture(fault) {
  const temp = await tempRoot('capability-center-journal-')
  const files = new Map()
  const items = []
  for (const id of ['skill-alpha', 'skill-beta', 'skill-gamma']) {
    const file = join(temp, 'packages', `${id}-1.0.0.zip`)
    const bytes = await readFile(await createSkillArchive(file, id, '1.0.0'))
    files.set(`/packages/${id}-1.0.0.zip`, bytes)
    items.push(skillItem(id, '1.0.0', `packages/${id}-1.0.0.zip`, bytes))
  }
  items.push(flatComposite('flat-fixture', [
    { id: 'skill-alpha', version: '1.0.0' },
    { id: 'skill-beta', version: '1.0.0' },
    { id: 'skill-gamma', version: '1.0.0' },
  ]))
  files.set('/catalog.json', Buffer.from(JSON.stringify(catalog(items))))
  return { temp, files }
}

test('ordinary exceptions after every flat child reload the latest journal and remove all partial files', async () => {
  for (const crashItem of ['skill-alpha', 'skill-beta', 'skill-gamma']) {
    const fixture = await threeSkillFixture()
    const home = join(fixture.temp, 'home')
    const server = await startFileServer(fixture.files)
    const context = fakeContext({ skills: runtimeSkills() })
    const service = serviceFor(home, context, {
      faultInjection: async (label, details) => {
        if (label === 'child-installed' && details.itemId === crashItem) {
          throw new Error(`ordinary failure after ${crashItem}`)
        }
      },
    })
    try {
      await service.initialize()
      const result = await installFull(service, server.base, 'flat-fixture')
      assert.equal(result.status, 'failed')
      assert.match(result.error, new RegExp(`ordinary failure after ${crashItem}`, 'u'))
      for (const id of ['skill-alpha', 'skill-beta', 'skill-gamma']) {
        await assert.rejects(access(join(home, 'skills', id)), error => error.code === 'ENOENT')
      }
      assert.deepEqual(service.ledger.list(), [])
      assert.equal(service.recoveryRequired, false)
      assert.deepEqual(await readdir(join(home, 'dsh-cc', 'operations')), [])
    } finally {
      await service.dispose()
      await server.close()
      await rm(fixture.temp, { recursive: true, force: true })
    }
  }
})

test('simulated process exit after every flat child recovers on restart without false success', async () => {
  for (const crashItem of ['skill-alpha', 'skill-beta', 'skill-gamma']) {
    const fixture = await threeSkillFixture()
    const home = join(fixture.temp, 'home')
    const server = await startFileServer(fixture.files)
    const first = serviceFor(home, fakeContext({ skills: runtimeSkills() }), {
      faultInjection: async (label, details) => {
        if (label === 'child-installed' && details.itemId === crashItem) return 'crash'
      },
    })
    try {
      await first.initialize()
      const crashed = await installFull(first, server.base, 'flat-fixture')
      assert.equal(crashed.status, 'failed')
      assert.equal(first.recoveryRequired, true)
    } finally {
      await first.dispose()
    }
    const recovered = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
    try {
      await recovered.initialize()
      assert.equal(recovered.recoveryRequired, false)
      assert.deepEqual(recovered.ledger.list(), [])
      for (const id of ['skill-alpha', 'skill-beta', 'skill-gamma']) {
        await assert.rejects(access(join(home, 'skills', id)), error => error.code === 'ENOENT')
      }
      assert.deepEqual(await readdir(join(home, 'dsh-cc', 'operations')), [])
    } finally {
      await recovered.dispose()
      await server.close()
      await rm(fixture.temp, { recursive: true, force: true })
    }
  }
})

test('flat composites reject nested children and cycles/missing versions are validated', () => {
  const leaf = skillItem('leaf-skill', '1.0.0', 'packages/leaf-1.0.0.zip', Buffer.from('x'))
  const nested = flatComposite('nested-composite', [{ id: 'leaf-skill', version: '1.0.0' }])
  assert.throws(
    () => validateGraph(catalog([leaf, nested, flatComposite('outer-composite', [
      { id: 'nested-composite', version: '1.0.0' },
    ])])),
    error => error.code === 'unsupported-nested-composite',
  )
  assert.throws(
    () => validateGraph(catalog([flatComposite('missing-composite', [
      { id: 'absent-skill', version: '1.0.0' },
    ])])),
    error => error.code === 'missing-dependency',
  )
  assert.throws(
    () => validateGraph(catalog([leaf, flatComposite('pin-composite', [
      { id: 'leaf-skill', version: '2.0.0' },
    ])])),
    error => error.code === 'dependency-version-mismatch',
  )
})

test('shared dependencies retain references and a conflicting pinned owner blocks direct updates', async () => {
  const temp = await tempRoot('capability-center-dependencies-')
  const home = join(temp, 'home')
  const v1 = await readFile(await createSkillArchive(
    join(temp, 'packages', 'shared-skill-1.0.0.zip'),
    'shared-skill',
    '1.0.0',
  ))
  const v11 = await readFile(await createSkillArchive(
    join(temp, 'packages', 'shared-skill-1.1.0.zip'),
    'shared-skill',
    '1.1.0',
  ))
  const routes = new Map([
    ['/packages/shared-skill-1.0.0.zip', v1],
    ['/packages/shared-skill-1.1.0.zip', v11],
  ])
  const leafV1 = skillItem('shared-skill', '1.0.0', 'packages/shared-skill-1.0.0.zip', v1)
  const comboA = flatComposite('combo-a', [{ id: 'shared-skill', version: '1.0.0' }], '组合 A')
  const comboB = flatComposite('combo-b', [{ id: 'shared-skill', version: '1.0.0' }], '组合 B')
  routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([leafV1, comboA, comboB]))))
  const server = await startFileServer(routes)
  const service = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'shared-skill')).status, 'ready')
    assert.equal((await installFull(service, server.base, 'combo-a')).status, 'ready')
    assert.equal((await installFull(service, server.base, 'combo-b')).status, 'ready')
    assert.deepEqual(service.ledger.get('shared-skill').dependencyOwners, ['combo-a', 'combo-b'])

    const comboState = await service.inspect(server.base)
    assert.equal(comboState.localStates['combo-a'].togglable, false)
    assert.match(comboState.localStates['combo-a'].toggleHint, /能力包由组成项管理/u)
    const comboDisable = await wait(service, service.startAction('', 'combo-a', 'disable'))
    assert.equal(comboDisable.status, 'failed')
    assert.match(comboDisable.error, /能力包由组成项管理/u)
    const dependencyDisable = await wait(service, service.startAction('', 'shared-skill', 'disable'))
    assert.equal(dependencyDisable.status, 'failed')
    assert.match(dependencyDisable.error, /仍被 combo-a、combo-b 使用/u)
    assert.equal(service.ledger.get('shared-skill').enabled, true)

    const leafV11 = skillItem('shared-skill', '1.1.0', 'packages/shared-skill-1.1.0.zip', v11)
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([leafV11]))))
    const conflict = await wait(service, service.startAction(server.base, 'shared-skill', 'update'))
    assert.equal(conflict.status, 'failed')
    assert.match(conflict.error, /dependency-conflict|仍固定 shared-skill@1\.0\.0/u)
    assert.equal(service.ledger.get('shared-skill').version, '1.0.0')

    assert.equal((await wait(service, service.startAction(server.base, 'combo-a', 'uninstall'))).status, 'ready')
    assert.deepEqual(service.ledger.get('shared-skill').dependencyOwners, ['combo-b'])
    const directRemoval = await wait(service, service.startAction(server.base, 'shared-skill', 'uninstall'))
    assert.equal(directRemoval.activation, 'retained')
    assert.equal(service.ledger.get('shared-skill').rootInstalled, false)
    assert.equal((await wait(service, service.startAction(server.base, 'combo-b', 'uninstall'))).status, 'ready')
    assert.equal(service.ledger.get('shared-skill'), undefined)
    await assert.rejects(access(join(home, 'skills', 'shared-skill')), error => error.code === 'ENOENT')
  } finally {
    await service.dispose()
    await server.close()
    await rm(temp, { recursive: true, force: true })
  }
})

test('ordinary installed skills update from 1.0.0 to 1.1.0 and replace their owned files', async () => {
  const home = await tempRoot('capability-center-ordinary-update-')
  const one = await readFile(await createSkillArchive(
    join(home, 'packages', 'normal-update-skill-1.0.0.zip'),
    'normal-update-skill',
    '1.0.0',
  ))
  const eleven = await readFile(await createSkillArchive(
    join(home, 'packages', 'normal-update-skill-1.1.0.zip'),
    'normal-update-skill',
    '1.1.0',
  ))
  const routes = new Map([
    ['/packages/normal-update-skill-1.0.0.zip', one],
    ['/packages/normal-update-skill-1.1.0.zip', eleven],
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([
      skillItem('normal-update-skill', '1.0.0', 'packages/normal-update-skill-1.0.0.zip', one),
    ])))],
  ])
  const server = await startFileServer(routes)
  const service = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'normal-update-skill')).status, 'ready')
    routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([
      skillItem('normal-update-skill', '1.1.0', 'packages/normal-update-skill-1.1.0.zip', eleven),
    ]))))
    const updated = await wait(service, service.startAction(server.base, 'normal-update-skill', 'update'))
    assert.equal(updated.status, 'ready', updated.error)
    assert.equal(updated.activation, 'applied')
    assert.equal(service.ledger.get('normal-update-skill').version, '1.1.0')
    assert.match(
      await readFile(join(home, 'skills', 'normal-update-skill', 'scripts', 'info.txt'), 'utf8'),
      /1\.1\.0/u,
    )
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('delisted and fully offline installed skills remain visible, diagnosable, and uninstallable', async () => {
  const home = await tempRoot('capability-center-offline-')
  const server = await reportServer(home)
  const skills = runtimeSkills()
  const service = serviceFor(home, fakeContext({ skills }))
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'report-format')).status, 'ready')
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([]))))
    const delisted = await service.inspect(server.base)
    const report = delisted.catalog.items.find(item => item.id === 'report-format')
    assert.ok(report)
    assert.equal(report.delisted, true)
    assert.equal(report.artifact, undefined)
    assert.equal((await wait(service, service.startAction(server.base, 'report-format', 'diagnose'))).status, 'ready')

    await server.close()
    const offline = await service.inspect('')
    assert.equal(offline.online, false)
    assert.equal(offline.localStates['report-format'].installed, true)
    const removed = await wait(service, service.startAction('', 'report-format', 'uninstall'))
    assert.equal(removed.status, 'ready')
    assert.equal(service.ledger.get('report-format'), undefined)
  } finally {
    await service.dispose()
    await rm(home, { recursive: true, force: true })
  }
})

test('skill disable isolates files, unregisters from DSH, survives restart, and restores on enable', async () => {
  const home = await tempRoot('capability-center-skill-toggle-')
  const server = await reportServer(home)
  const skills = runtimeSkills()
  const first = serviceFor(home, fakeContext({ skills }))
  try {
    await first.initialize()
    const installed = await installFull(first, server.base, 'report-format')
    assert.equal(installed.status, 'ready', installed.error)
    assert.equal((await skills.get('report-format')).invocation.modelInvocable, true)

    const disabled = await wait(first, first.startAction('', 'report-format', 'disable'))
    assert.equal(disabled.status, 'ready', disabled.error)
    assert.equal(first.ledger.get('report-format').enabled, false)
    assert.equal(await skills.get('report-format'), undefined)
    const offline = await first.inspect('')
    assert.equal(offline.localStates['report-format'].enabled, false)
    assert.equal(offline.localStates['report-format'].ready, false)
    assert.equal(offline.localStates['report-format'].activation, 'disabled')
    await access(join(home, 'skills-disabled', 'report-format', 'SKILL.md'))
    await assert.rejects(access(join(home, 'skills', 'report-format')), error => error.code === 'ENOENT')
    await first.dispose()

    const restartedSkills = runtimeSkills()
    const restarted = serviceFor(home, fakeContext({ skills: restartedSkills }))
    await restarted.initialize()
    try {
      assert.equal(await restartedSkills.get('report-format'), undefined)
      const summary = await restarted.inspect('')
      assert.equal(summary.localStates['report-format'].enabled, false)

      const enabled = await wait(restarted, restarted.startAction('', 'report-format', 'enable'))
      assert.equal(enabled.status, 'ready', enabled.error)
      assert.equal(restarted.ledger.get('report-format').enabled, true)
      await access(join(home, 'skills', 'report-format', 'SKILL.md'))
      await assert.rejects(access(join(home, 'skills-disabled', 'report-format')), error => error.code === 'ENOENT')
      const active = await restartedSkills.get('report-format')
      assert.equal(active.invocation.modelInvocable, true)
      assert.equal(active.invocation.userInvocable, true)
    } finally {
      await restarted.dispose()
    }
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('diagnose, trial, and uninstall use the installed manifest when the catalog publishes a newer contract', async () => {
  const home = await tempRoot('capability-center-local-manifest-')
  const oldBytes = Buffer.from('managed-plugin-v1')
  const newBytes = Buffer.from('managed-plugin-v2')
  const plugin = (version, packageName, tool, prompt) => ({
    id: 'managed-plugin',
    type: 'plugin',
    name: '本机托管插件',
    version,
    description: 'local manifest fixture',
    compatibility: { dsh: '0.2.1-rc.2', os: [process.platform], arch: [process.arch] },
    artifact: {
      path: `packages/managed-plugin-${version}.tgz`,
      sha256: sha256(version === '1.0.0' ? oldBytes : newBytes),
      bytes: (version === '1.0.0' ? oldBytes : newBytes).length,
    },
    dependencies: [],
    install: { packageName },
    checks: [{ type: 'named-tool-readonly-call', tool }],
    usage: { steps: ['安装。', '诊断。'], inputs: '无。', output: '结果。', example: '检查。' },
    trial: { prompt },
  })
  const oldItem = plugin(
    '1.0.0',
    'old-package',
    'old_tool',
    '旧版安装说明\n不要自动发送。',
  )
  const newItem = plugin(
    '2.0.0',
    'new-package',
    'new_tool',
    '新版安装说明\n不要自动发送。',
  )
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([oldItem])))],
    ['/packages/managed-plugin-1.0.0.tgz', oldBytes],
    ['/packages/managed-plugin-2.0.0.tgz', newBytes],
  ]))
  const probed = []
  const context = fakeContext({
    bundleName: 'old-package',
    toolResult: async request => {
      probed.push(request.name)
      return successfulTool(request)
    },
  })
  const service = serviceFor(home, context)
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'managed-plugin')).status, 'ready')
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([newItem]))))
    probed.length = 0
    const diagnosed = await wait(service, service.startAction(server.base, 'managed-plugin', 'diagnose'))
    assert.equal(diagnosed.status, 'ready', diagnosed.error)
    assert.deepEqual(probed, ['old_tool'])
    const trial = await service.prepareTrial(
      server.base,
      'managed-plugin',
      'request_local_manifest',
      'test',
      'https://dsh.local',
    )
    assert.match(trial.prompt, /^旧版安装说明/u)
    assert.equal(trial.prompt.includes('\n'), true)
    const removed = await wait(service, service.startAction(server.base, 'managed-plugin', 'uninstall'))
    assert.equal(removed.status, 'ready', removed.error)
    assert.ok(context.calls.some(call => call.kind === 'removeBundle' && call.name === 'old-package'))
    assert.equal(context.calls.some(call => call.kind === 'removeBundle' && call.name === 'new-package'), false)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

// Recreate the v0.1.2 on-disk format using test fixtures.
async function writeLegacyFixture(home, archive, receipt) {
  const records = []
  for (const [path, content] of readZip(archive)) {
    const destination = join(receipt.root, path)
    await mkdir(join(destination, '..'), { recursive: true })
    await writeFile(destination, content)
    records.push({ path, bytes: content.length, sha256: sha256(content) })
  }
  await writeJson(join(home, 'dsh-cc', 'installed', `${receipt.id}.json`), {
    schemaVersion: 1,
    installedAt: '2026-01-01T00:00:00.000Z',
    ...receipt,
    records,
  })
}

test('v0.1.2-format receipts migrate for offline inspect, diagnosis, and safe uninstall', async () => {
  const temp = await tempRoot('capability-center-legacy-real-')
  const skillHome = join(temp, 'skill-home')
  const pythonHome = join(temp, 'python-home')
  const skillBytes = await reportSkillFixture(temp)
  await writeLegacyFixture(skillHome, skillBytes, {
    id: 'report-format',
    type: 'skill',
    version: '1.0.0',
    root: join(skillHome, 'skills'),
    target: join(skillHome, 'skills', 'report-format'),
  })
  const legacyReceipt = JSON.parse(await readFile(
    join(skillHome, 'dsh-cc', 'installed', 'report-format.json'),
    'utf8',
  ))
  assert.equal(legacyReceipt.root, join(skillHome, 'skills'))
  assert.equal(legacyReceipt.target, join(skillHome, 'skills', 'report-format'))
  assert.ok(legacyReceipt.records.some(record => record.path.startsWith('report-format/')))

  await withHome(skillHome, async () => {
    const service = serviceFor(skillHome, fakeContext({
      skills: runtimeSkills(),
      bundles: [['capability-center-demo', {
        name: 'capability-center-demo',
        installed: true,
        enabled: true,
      }]],
    }))
    try {
      await service.initialize()
      const summary = await service.inspect('')
      const item = summary.catalog.items.find(candidate => candidate.id === 'report-format')
      assert.ok(item)
      assert.equal(item.artifact, undefined)
      assert.equal(summary.legacyManagerEnabled, true)
      assert.equal(summary.localStates['report-format'].legacy, true)
      assert.equal((await wait(service, service.startAction('', 'report-format', 'diagnose'))).status, 'ready')
      const removed = await wait(service, service.startAction('', 'report-format', 'uninstall'))
      assert.equal(removed.status, 'ready')
      assert.equal(service.ledger.get('report-format'), undefined)
      await assert.rejects(
        access(join(skillHome, 'skills', 'report-format')),
        error => error.code === 'ENOENT',
      )
    } finally {
      await service.dispose()
    }

    const recovered = serviceFor(skillHome, fakeContext({ skills: runtimeSkills() }))
    try {
      await recovered.initialize()
      const summary = await recovered.inspect('')
      assert.equal(summary.catalog.items.some(item => item.id === 'report-format'), false)
      assert.equal(summary.localStates['report-format'], undefined)
      assert.equal(recovered.ledger.get('report-format'), undefined)
      assert.ok(await readFile(
        join(skillHome, 'dsh-cc', 'installed', 'report-format.json'),
        'utf8',
      ))
    } finally {
      await recovered.dispose()
    }
  })

  const runtime = await createVenv(join(temp, 'legacy-venv'))
  const wheel = await tabulateFixture()
  await writeLegacyFixture(pythonHome, wheel, {
    id: 'python-tabulate',
    type: 'python',
    version: '0.9.0',
    root: runtime.pythonPackages,
    pythonPackages: runtime.pythonPackages,
  })
  const pythonReceipt = JSON.parse(await readFile(
    join(pythonHome, 'dsh-cc', 'installed', 'python-tabulate.json'),
    'utf8',
  ))
  assert.equal(pythonReceipt.root, runtime.pythonPackages)
  assert.equal(pythonReceipt.pythonPackages, runtime.pythonPackages)
  await withHome(pythonHome, async () => {
    const service = serviceFor(pythonHome, fakeContext({ runtime }))
    try {
      await service.initialize()
      const summary = await service.inspect('')
      assert.equal(summary.localStates['python-tabulate'].legacy, true)
      assert.equal(summary.localStates['python-tabulate'].togglable, false)
      assert.match(summary.localStates['python-tabulate'].toggleHint, /请卸载后重新安装/u)
      const blockedToggle = await wait(service, service.startAction('', 'python-tabulate', 'disable'))
      assert.equal(blockedToggle.status, 'failed')
      assert.match(blockedToggle.error, /请卸载后重新安装/u)
      assert.equal((await wait(service, service.startAction('', 'python-tabulate', 'diagnose'))).status, 'ready')
      assert.equal((await wait(service, service.startAction('', 'python-tabulate', 'uninstall'))).status, 'ready')
      await assert.rejects(
        runFile(runtime.python, ['-s', '-c', 'import tabulate']),
        error => /ModuleNotFoundError|No module named/u.test(String(error.stderr)),
      )
    } finally {
      await service.dispose()
    }

    const recovered = serviceFor(pythonHome, fakeContext({ runtime }))
    try {
      await recovered.initialize()
      const summary = await recovered.inspect('')
      assert.equal(summary.catalog.items.some(item => item.id === 'python-tabulate'), false)
      assert.equal(summary.localStates['python-tabulate'], undefined)
      assert.equal(recovered.ledger.get('python-tabulate'), undefined)
      assert.ok(await readFile(
        join(pythonHome, 'dsh-cc', 'installed', 'python-tabulate.json'),
        'utf8',
      ))
    } finally {
      await recovered.dispose()
    }
  })
  await rm(temp, { recursive: true, force: true })
})

test('a center-managed install uninstalled while an old receipt remains stays absent after restart', async () => {
  const home = await tempRoot('capability-center-new-install-stale-receipt-')
  const server = await reportServer(home)
  const service = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
  const receiptPath = join(home, 'dsh-cc', 'installed', 'report-format.json')
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'report-format')).status, 'ready')
    await mkdir(join(home, 'dsh-cc', 'installed'), { recursive: true })
    await writeFile(receiptPath, `${JSON.stringify({
      id: 'report-format',
      type: 'skill',
      version: '1.0.0',
      root: join(home, 'skills'),
      target: join(home, 'skills', 'report-format'),
      records: [],
    }, null, 2)}\n`, 'utf8')
    assert.equal((await wait(service, service.startAction(server.base, 'report-format', 'uninstall'))).status, 'ready')
    const persisted = JSON.parse(await readFile(
      join(home, 'dsh-cc', 'data', 'ledger.json'),
      'utf8',
    ))
    assert.equal(persisted.migrationTombstones['report-format'].reason, 'uninstalled')
  } finally {
    await service.dispose()
  }

  const recovered = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
  try {
    await recovered.initialize()
    const summary = await recovered.inspect('')
    assert.equal(summary.catalog.items.some(item => item.id === 'report-format'), false)
    assert.equal(summary.localStates['report-format'], undefined)
    assert.equal(recovered.ledger.get('report-format'), undefined)
    assert.ok(await readFile(receiptPath, 'utf8'))
  } finally {
    await recovered.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('plugin restart-required is reprobed after service restart and stale activation clears', async () => {
  const home = await tempRoot('capability-center-plugin-restart-')
  const pluginBytes = Buffer.from('plugin-v1')
  const item = {
    id: 'test-plugin',
    type: 'plugin',
    name: '测试插件',
    version: '1.0.0',
    description: 'fixture',
    compatibility: { dsh: '0.2.1-rc.2', os: [process.platform], arch: [process.arch] },
    artifact: { path: 'packages/test-plugin-1.0.0.tgz', sha256: sha256(pluginBytes), bytes: pluginBytes.length },
    dependencies: [],
    install: { packageName: 'test-plugin' },
    checks: [{ type: 'named-tool-readonly-call', tool: 'test_tool' }],
    usage: { steps: ['安装。', '重启。'], inputs: '无。', output: '结果。', example: '检查。' },
    trial: { prompt: '测试插件\n不要自动发送。' },
  }
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([item])))],
    ['/packages/test-plugin-1.0.0.tgz', pluginBytes],
  ]))
  try {
    const first = serviceFor(home, fakeContext({
      bundleName: 'test-plugin',
      installBundle: async () => ({
        application: 'restart-required',
        changed: true,
        stage: 'install',
        target: 'test-plugin',
        restartReason: 'no-hmr',
      }),
      toolResult: async () => undefined,
    }))
    await first.initialize()
    const installed = await installFull(first, server.base, item.id)
    assert.equal(installed.status, 'restart-required')
    assert.equal(first.ledger.get(item.id).bundle.application, 'restart-required')
    await first.dispose()

    const second = serviceFor(home, fakeContext({ toolResult: successfulTool }))
    try {
      await second.initialize()
      const entry = second.ledger.get(item.id)
      assert.equal(entry.latestHealth.status, 'ready')
      assert.equal(entry.bundle.application, 'applied')
      const summary = await second.inspect('')
      assert.equal(summary.localStates[item.id].ready, true)
    } finally {
      await second.dispose()
    }
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('plugin disable survives update and can be re-enabled without reinstalling', async () => {
  const home = await tempRoot('capability-center-plugin-toggle-')
  const oldBytes = Buffer.from('toggle-plugin-v1')
  const newBytes = Buffer.from('toggle-plugin-v2')
  const item = version => ({
    id: 'toggle-plugin',
    type: 'plugin',
    name: '可启停插件',
    version,
    description: 'fixture',
    compatibility: { dsh: '0.2.1-rc.2', os: [process.platform], arch: [process.arch] },
    artifact: {
      path: `packages/toggle-plugin-${version}.tgz`,
      sha256: sha256(version === '1.0.0' ? oldBytes : newBytes),
      bytes: (version === '1.0.0' ? oldBytes : newBytes).length,
    },
    dependencies: [],
    install: { packageName: 'toggle-plugin' },
    checks: [{ type: 'named-tool-readonly-call', tool: 'toggle_check' }],
    usage: { steps: ['安装。', '启停。'], inputs: '无。', output: '结果。', example: '检查。' },
    trial: { prompt: '测试插件启停。' },
  })
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([item('1.0.0')])))],
    ['/packages/toggle-plugin-1.0.0.tgz', oldBytes],
    ['/packages/toggle-plugin-1.1.0.tgz', newBytes],
  ]))
  const context = fakeContext({
    bundleName: 'toggle-plugin',
    toolResult: successfulTool,
  })
  const service = serviceFor(home, context)
  try {
    await service.initialize()
    const installed = await installFull(service, server.base, 'toggle-plugin')
    assert.equal(installed.status, 'ready', installed.error)

    context.bundles.set('toggle-plugin', {
      ...context.bundles.get('toggle-plugin'),
      enabled: false,
    })
    const externallyDisabled = await service.inspect('')
    assert.equal(service.ledger.get('toggle-plugin').enabled, false)
    assert.equal(externallyDisabled.localStates['toggle-plugin'].enabled, false)
    context.bundles.set('toggle-plugin', {
      ...context.bundles.get('toggle-plugin'),
      enabled: true,
    })
    const externallyEnabled = await service.inspect('')
    assert.equal(service.ledger.get('toggle-plugin').enabled, true)
    assert.equal(externallyEnabled.localStates['toggle-plugin'].enabled, true)

    const disabled = await wait(service, service.startAction('', 'toggle-plugin', 'disable'))
    assert.equal(disabled.status, 'ready', disabled.error)
    assert.equal(service.ledger.get('toggle-plugin').enabled, false)
    assert.equal(context.bundles.get('toggle-plugin').enabled, false)
    assert.ok(context.calls.some(call =>
      call.kind === 'setBundleEnabled' && call.name === 'toggle-plugin' && call.enabled === false))
    const offline = await service.inspect('')
    assert.equal(offline.localStates['toggle-plugin'].enabled, false)

    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([item('1.1.0')]))))
    const updated = await wait(service, service.startAction(server.base, 'toggle-plugin', 'update'))
    assert.equal(updated.status, 'ready', updated.error)
    assert.equal(service.ledger.get('toggle-plugin').version, '1.1.0')
    assert.equal(service.ledger.get('toggle-plugin').enabled, false)
    assert.equal(context.bundles.get('toggle-plugin').enabled, false)
    const updateCall = context.calls.find(call =>
      call.kind === 'installBundle' && call.spec.includes('1.1.0'))
    assert.equal(updateCall.installOptions.enabled, false)

    const enabled = await wait(service, service.startAction('', 'toggle-plugin', 'enable'))
    assert.equal(enabled.status, 'ready', enabled.error)
    assert.equal(service.ledger.get('toggle-plugin').enabled, true)
    assert.equal(context.bundles.get('toggle-plugin').enabled, true)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('plugin tool checks support the rc.3 batch executor contract', async () => {
  const home = await tempRoot('capability-center-batch-tool-')
  const pluginBytes = Buffer.from('batch-plugin-v1')
  const item = {
    id: 'batch-plugin',
    type: 'plugin',
    name: '批量工具插件',
    version: '1.0.0',
    description: 'fixture',
    compatibility: { dsh: '0.2.1-rc.2', os: [process.platform], arch: [process.arch] },
    artifact: {
      path: 'packages/batch-plugin-1.0.0.tgz',
      sha256: sha256(pluginBytes),
      bytes: pluginBytes.length,
    },
    dependencies: [],
    install: { packageName: 'batch-plugin' },
    checks: [{ type: 'named-tool-readonly-call', tool: 'test_tool' }],
    usage: { steps: ['安装。', '检查。'], inputs: '无。', output: '结果。', example: '检查。' },
    trial: { prompt: '测试插件\n不要自动发送。' },
  }
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([item])))],
    ['/packages/batch-plugin-1.0.0.tgz', pluginBytes],
  ]))
  const context = fakeContext({
    batchTools: true,
    bundleName: 'batch-plugin',
    toolResult: successfulTool,
  })
  const service = serviceFor(home, context)
  try {
    await service.initialize()
    const installed = await installFull(service, server.base, item.id)
    assert.equal(installed.status, 'ready', installed.error)
    const call = context.calls.find(value => value.kind === 'tool')
    assert.deepEqual(call.request.calls.map(value => ({
      type: value.type,
      name: value.name,
      arguments: JSON.parse(value.arguments),
    })), [{
      type: 'tool-call',
      name: 'test_tool',
      arguments: {},
    }])
    const diagnosed = await wait(service, service.startAction(server.base, item.id, 'diagnose'))
    assert.equal(diagnosed.status, 'ready', diagnosed.error)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('plugin checks reject missing results and failed updates restore the cached old TGZ', async () => {
  const home = await tempRoot('capability-center-plugin-rollback-')
  const oldBytes = Buffer.from('plugin-v1')
  const newBytes = Buffer.from('plugin-v2')
  const item = version => ({
    id: 'test-plugin',
    type: 'plugin',
    name: '测试插件',
    version,
    description: 'fixture',
    compatibility: { dsh: '0.2.1-rc.2', os: [process.platform], arch: [process.arch] },
    artifact: {
      path: `packages/test-plugin-${version}.tgz`,
      sha256: sha256(version === '1.0.0' ? oldBytes : newBytes),
      bytes: (version === '1.0.0' ? oldBytes : newBytes).length,
    },
    dependencies: [],
    install: { packageName: 'test-plugin' },
    checks: [{ type: 'named-tool-readonly-call', tool: 'test_tool' }],
    usage: { steps: ['安装。', '检查。'], inputs: '无。', output: '结果。', example: '检查。' },
    trial: { prompt: '测试插件\n不要自动发送。' },
  })
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([item('1.0.0')])))],
    ['/packages/test-plugin-1.0.0.tgz', oldBytes],
    ['/packages/test-plugin-1.1.0.tgz', newBytes],
  ]))

  const missingContext = fakeContext({
    bundleName: 'test-plugin',
    toolResult: async () => undefined,
  })
  const missingService = serviceFor(join(home, 'missing'), missingContext)
  await missingService.initialize()
  const missing = await installFull(missingService, server.base, item('1.0.0').id)
  assert.equal(missing.status, 'failed')
  assert.match(missing.error, /未返回可证明成功/u)
  assert.equal(missingService.ledger.get('test-plugin'), undefined)
  await missingService.dispose()

  const context = fakeContext({
    bundleName: 'test-plugin',
    toolResult: successfulTool,
    installBundle: async (spec, _options, bundles) => {
      if (spec.includes('1.1.0')) {
        return {
          application: 'failed',
          changed: false,
          stage: 'install',
          target: 'test-plugin',
          error: { code: 'fixture', diagnostic: 'new version rejected' },
        }
      }
      bundles.set('test-plugin', {
        name: 'test-plugin',
        installed: true,
        enabled: true,
        version: spec.includes('1.0.0') ? '1.0.0' : undefined,
      })
      return { application: 'applied', changed: true, stage: 'install', target: 'test-plugin' }
    },
  })
  const service = serviceFor(home, context)
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'test-plugin')).status, 'ready')
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([item('1.1.0')]))))
    const updated = await wait(service, service.startAction(server.base, 'test-plugin', 'update'))
    assert.equal(updated.status, 'failed')
    assert.match(updated.error, /new version rejected/u)
    assert.equal(service.ledger.get('test-plugin').version, '1.0.0')
    assert.equal(context.bundles.get('test-plugin').version, '1.0.0')
    assert.ok(context.calls.some(call => call.kind === 'installBundle' && call.spec.includes('1.0.0')))
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('semantic version comparison refuses implicit downgrade before any artifact mutation', async () => {
  const home = await tempRoot('capability-center-downgrade-')
  const one = await readFile(await createSkillArchive(
    join(home, 'packages', 'versioned-skill-1.0.0.zip'),
    'versioned-skill',
    '1.0.0',
  ))
  const two = await readFile(await createSkillArchive(
    join(home, 'packages', 'versioned-skill-2.0.0.zip'),
    'versioned-skill',
    '2.0.0',
  ))
  const routes = new Map([
    ['/packages/versioned-skill-1.0.0.zip', one],
    ['/packages/versioned-skill-2.0.0.zip', two],
  ])
  routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([
    skillItem('versioned-skill', '2.0.0', 'packages/versioned-skill-2.0.0.zip', two),
  ]))))
  const server = await startFileServer(routes)
  const service = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
  try {
    await service.initialize()
    assert.equal((await installFull(service, server.base, 'versioned-skill')).status, 'ready')
    const oldPath = join(home, 'skills', 'versioned-skill', 'scripts', 'info.txt')
    assert.match(await readFile(oldPath, 'utf8'), /2\.0\.0/u)
    routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([
      skillItem('versioned-skill', '1.0.0', 'packages/versioned-skill-1.0.0.zip', one),
    ]))))
    const downgrade = await wait(service, service.startAction(server.base, 'versioned-skill', 'update'))
    assert.equal(downgrade.status, 'failed')
    assert.match(downgrade.error, /DOWNGRADE_DETECTED|不执行降级/u)
    assert.match(await readFile(oldPath, 'utf8'), /2\.0\.0/u)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('actual Python 3.12 isolated venv installs, checks, imports, and uninstalls tabulate', async () => {
  const temp = await tempRoot('capability-center-python-real-')
  const home = join(temp, 'home')
  const runtime = await createVenv(join(temp, 'venv'))
  assert.match(runtime.version, /^3\.12\./u)
  const wheel = await tabulateFixture()
  const item = {
    ...skillItem('python-tabulate', '0.9.0', tabulatePath, wheel, [
      { type: 'python-import', module: 'tabulate', version: '0.9.0' },
      { type: 'python-function', name: 'tabulate-table', module: 'tabulate' },
    ]),
    type: 'python',
    install: { distribution: 'tabulate', module: 'tabulate', wheelTag: 'py3-none-any' },
  }
  const server = await startFileServer([
    ['/catalog.json', catalog([item])],
    [`/${tabulatePath}`, wheel],
  ])
  const service = serviceFor(home, fakeContext({ runtime }))
  try {
    await service.initialize()
    const installed = await installFull(service, server.base, 'python-tabulate')
    assert.equal(installed.status, 'ready', installed.error)
    const probe = await runFile(runtime.python, [
      '-s',
      '-c',
      'import importlib.metadata, tabulate; print(importlib.metadata.version("tabulate")); print(tabulate.tabulate([["能力","状态"]], headers="firstrow", tablefmt="grid"))',
    ])
    assert.match(probe.stdout, /^0\.9\.0/mu)
    assert.match(probe.stdout, /能力/u)
    assert.match(probe.stdout, /状态/u)
    const pth = join(runtime.pythonPackages, 'dsh-cc-python-tabulate.pth')
    const disabled = await wait(service, service.startAction('', 'python-tabulate', 'disable'))
    assert.equal(disabled.status, 'ready', disabled.error)
    assert.equal(service.ledger.get('python-tabulate').enabled, false)
    await assert.rejects(access(pth), error => error?.code === 'ENOENT')
    const offline = await service.inspect('')
    assert.equal(offline.localStates['python-tabulate'].enabled, false)
    await assert.rejects(
      runFile(runtime.python, ['-s', '-c', 'import tabulate']),
      error => /ModuleNotFoundError|No module named/u.test(String(error.stderr)),
    )
    const enabled = await wait(service, service.startAction('', 'python-tabulate', 'enable'))
    assert.equal(enabled.status, 'ready', enabled.error)
    assert.equal(service.ledger.get('python-tabulate').enabled, true)
    await access(pth)
    await runFile(runtime.python, ['-s', '-c', 'import tabulate'])
    const disabledAgain = await wait(service, service.startAction('', 'python-tabulate', 'disable'))
    assert.equal(disabledAgain.status, 'ready', disabledAgain.error)
    const removed = await wait(service, service.startAction(server.base, 'python-tabulate', 'uninstall'))
    assert.equal(removed.status, 'ready', removed.error)
    await assert.rejects(
      runFile(runtime.python, ['-s', '-c', 'import tabulate']),
      error => /ModuleNotFoundError|No module named/u.test(String(error.stderr)),
    )
  } finally {
    await service.dispose()
    await server.close()
    await rm(temp, { recursive: true, force: true })
  }
})

test('built catalog prompts contain real newlines and no literal backslash-n sequence', async () => {
  const built = await readCatalog()
  let multilinePromptCount = 0
  for (const item of built.items) {
    assert.equal(item.trial.prompt.includes('\\n'), false, item.id)
    if (item.trial.prompt.includes('\n')) multilinePromptCount += 1
  }
  assert.ok(multilinePromptCount >= 1)
})


test('管理台上传发布 Skill 和组合后，终端真实下载、安装、复用及卸载',async()=>{
 const {Store}=await import('../apps/admin/store.js')
 const {createAdmin}=await import('../apps/admin/server.js')
 const {makeCapabilityZip,zipFiles}=await import('../packages/publisher/pack.js')
 const home=await tempRoot('dsh-admin-e2e-'),store=new Store(join(home,'admin')),token='fixture-admin-token-0123456789'
 const server=createAdmin({store,token})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const base='http://127.0.0.1:'+server.address().port+'/'
 const service=serviceFor(home,fakeContext({skills:runtimeSkills()}))
 const headers={authorization:'Bearer '+token}
 async function publish(item,files){
  let res=await fetch(base+'api/admin/upload',{method:'POST',headers:{...headers,'content-type':'application/zip'},body:makeCapabilityZip(item,files)})
  assert.equal(res.status,201,await res.text())
  res=await fetch(base+'api/admin/change',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({id:item.id,version:item.version,action:'publish'})})
  assert.equal(res.status,200,await res.text())
 }
 try{
  const id='uploaded-skill',bytes=zipFiles(new Map([[id+'/SKILL.md',Buffer.from('---\nname: '+id+'\ndescription: fixture\n---\n测试正文')]]))
  const item=skillItem(id,'1.0.0','payload/skill.zip',bytes)
  await publish(item,new Map([[item.artifact.path,bytes]]))
  const combo={...flatComposite('uploaded-combo',[{id,version:'1.0.0'}]),checks:[{type:'dependencies-ready'}]}
  await publish(combo,new Map())
  await service.initialize()
  const installed=await installFull(service,base,id);assert.equal(installed.status,'ready',installed.error)
  const combined=await installFull(service,base,combo.id);assert.equal(combined.status,'ready',combined.error)
  assert.equal(service.ledger.get(id).rootInstalled,true)
  assert.deepEqual(service.ledger.get(id).dependencyOwners,[combo.id])
  assert.equal((await wait(service,service.startAction(base,combo.id,'uninstall'))).status,'ready')
  assert.ok(service.ledger.get(id))
  assert.equal((await wait(service,service.startAction(base,id,'uninstall'))).status,'ready')
  assert.equal(service.ledger.get(id),undefined)
 }finally{await service.dispose();await new Promise(r=>server.close(r));store.close();await rm(home,{recursive:true,force:true})}
})

test('external uninstall in DSH plugin manager reconciles to uninstalled without triggering recovery lock', async () => {
  const home = await tempRoot('capability-center-external-uninstall-')
  const v1Bytes = Buffer.from('external-plugin-v1')
  const v2Bytes = Buffer.from('external-plugin-v2')
  const makePlugin = (version, bytes) => ({
    id: 'sample-plugin',
    type: 'plugin',
    name: '示例插件',
    version,
    description: 'fixture',
    compatibility: { dsh: '0.2.1-rc.2', os: [process.platform], arch: [process.arch] },
    artifact: {
      path: `packages/dsh-cc-sample-plugin-${version}.tgz`,
      sha256: sha256(bytes),
      bytes: bytes.length,
    },
    dependencies: [],
    install: { packageName: 'dsh-cc-sample-plugin' },
    checks: [{ type: 'plugin-bundle' }],
    usage: { steps: ['安装。', '打开文档。'], inputs: '无。', output: '结果。', example: '试用。' },
    trial: { prompt: '测试插件。' },
  })
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([makePlugin('1.0.1', v1Bytes)])))],
    ['/packages/dsh-cc-sample-plugin-1.0.1.tgz', v1Bytes],
    ['/packages/dsh-cc-sample-plugin-1.0.2.tgz', v2Bytes],
  ]))
  const context = fakeContext({
    installBundle: async (spec, installOptions, bundles) => {
      const version = spec.match(/\d+\.\d+\.\d+/u)?.[0]
      bundles.set('dsh-cc-sample-plugin', {
        name: 'dsh-cc-sample-plugin',
        installed: true,
        enabled: installOptions?.enabled !== false,
        version,
        rows: [{ entryId: 'entry-sample' }],
      })
      return { application: 'applied', changed: true, stage: 'install', target: 'dsh-cc-sample-plugin' }
    },
    listPlugins: async bundles => {
      const bundle = bundles.get('dsh-cc-sample-plugin')
      return bundle
        ? [{ entryId: 'entry-sample', enabled: bundle.enabled !== false, fiberPhase: 'active' }]
        : []
    },
    removeBundle: async (name, bundles) => {
      if (!bundles.has(name)) {
        return { application: 'failed', error: { code: 'not-found', diagnostic: 'bundle already removed' } }
      }
      return { application: 'applied', changed: true, stage: 'remove', target: name }
    },
    setBundleEnabled: async (name, enabled, bundles) => {
      if (!bundles.has(name)) {
        return { application: 'failed', error: { code: 'not-found', diagnostic: 'bundle already removed' } }
      }
      return { application: 'applied', changed: true, stage: 'enable', target: name, enabled }
    },
  })
  const service = serviceFor(home, context)
  try {
    await service.initialize()
    const installed = await installFull(service, server.base, 'sample-plugin')
    assert.equal(installed.status, 'ready', installed.error)

    // Catalog moves to 1.0.2 while user manually uninstalls in DSH native Plugin Manager
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([makePlugin('1.0.2', v2Bytes)]))))
    context.bundles.delete('dsh-cc-sample-plugin')

    // Case 1: User clicks disable BEFORE status refreshes -> clean error, NO recoveryRequired lock
    const failedDisable = await wait(service, service.startAction('', 'sample-plugin', 'disable'))
    assert.equal(failedDisable.status, 'failed')
    assert.equal(service.recoveryRequired, false)

    // Case 2: User clicks update BEFORE status refreshes -> skips missing removeBundle and installs 1.0.2 cleanly
    const updated = await wait(service, service.startAction(server.base, 'sample-plugin', 'update'))
    assert.equal(updated.status, 'ready', updated.error)
    assert.equal(service.recoveryRequired, false)
    assert.equal(service.ledger.get('sample-plugin').version, '1.0.2')

    // Case 3: User externally uninstalls again and clicks uninstall BEFORE status refreshes -> succeeds cleanly
    context.bundles.delete('dsh-cc-sample-plugin')
    const uninstalled = await wait(service, service.startAction(server.base, 'sample-plugin', 'uninstall'))
    assert.equal(uninstalled.status, 'ready', uninstalled.error)
    assert.equal(service.recoveryRequired, false)
    assert.equal(service.ledger.get('sample-plugin'), undefined)

    // Case 4: Reinstall 1.0.1, then simulate external uninstall + status refresh (inspect)
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([makePlugin('1.0.1', v1Bytes)]))))
    assert.equal((await installFull(service, server.base, 'sample-plugin')).status, 'ready')
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([makePlugin('1.0.2', v2Bytes)]))))
    context.bundles.delete('dsh-cc-sample-plugin')

    const status = await service.inspect(server.base)
    assert.equal(status.recoveryRequired, false)
    assert.equal(status.localStates['sample-plugin'].installed, false)
    assert.equal(status.updates.items['sample-plugin'], undefined)
    assert.equal(service.ledger.get('sample-plugin'), undefined)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('POST /api/recovery/resolve archives stuck recovery journals and unlocks capability actions', async () => {
  const { zipFiles } = await import('../packages/publisher/pack.js')
  const home = await tempRoot('capability-center-recovery-resolve-')
  const bytes = zipFiles(new Map([['recover-skill/SKILL.md', Buffer.from('---\nname: recover-skill\ndescription: fixture\n---\n测试正文')]]))
  const item = skillItem('recover-skill', '1.0.0', 'packages/recover-skill-1.0.0.zip', bytes)
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([item])))],
    ['/packages/recover-skill-1.0.0.zip', bytes],
  ]))
  const opsRoot = join(home, 'dsh-cc', 'operations')
  await mkdir(opsRoot, { recursive: true })
  await writeJson(join(opsRoot, 'aeb0a02d-6e23-40de-8c4b-659682b35149.json'), {
    schemaVersion: 1,
    operationId: 'aeb0a02d-6e23-40de-8c4b-659682b35149',
    action: 'uninstall',
    targetId: 'sample-plugin',
    phase: 'recovery-required',
    recoveryRequired: true,
    intents: [],
  })
  const service = serviceFor(home, fakeContext({ skills: runtimeSkills() }))
  try {
    await service.initialize()
    assert.equal(service.recoveryRequired, true)
    assert.throws(
      () => service.startAction(server.base, item.id, 'install'),
      error => error.code === 'recovery-required',
    )

    const rejected = await handleRequest(service, '/api/recovery/resolve', {
      method: 'POST',
      body: { confirm: false },
    })
    assert.equal(rejected.status, 400)
    assert.equal(service.recoveryRequired, true)

    const resolved = await handleRequest(service, '/api/recovery/resolve', {
      method: 'POST',
      body: { confirm: true },
    })
    assert.equal(resolved.status, 200)
    assert.equal(resolved.payload.resolved, true)
    assert.equal(resolved.payload.recoveryRequired, false)
    assert.equal(service.recoveryRequired, false)
    assert.deepEqual(await readdir(opsRoot), [])
    const archived = await readdir(join(home, 'dsh-cc', 'operations-archived'))
    assert.equal(archived.length, 1)
    assert.match(archived[0], /aeb0a02d-6e23-40de-8c4b-659682b35149\.json$/u)

    const installed = await installFull(service, server.base, item.id)
    assert.equal(installed.status, 'ready', installed.error)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('plugin install detects pure-backend vs client bundles and host client-hmr live sync', async () => {
  const { gzipSync } = await import('node:zlib')
  function makeTgz(pkgJson) {
    const content = Buffer.from(JSON.stringify(pkgJson))
    const header = Buffer.alloc(512)
    header.write('package/package.json', 0, 'utf8')
    header.write('0000644\0', 100, 'utf8')
    header.write('0000000\0', 108, 'utf8')
    header.write('0000000\0', 116, 'utf8')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'utf8')
    header.write('00000000000\0', 136, 'utf8')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 'utf8')
    header.write('ustar\0', 257, 'utf8')
    header.write('00', 263, 'utf8')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8')
    const pad = Buffer.alloc((512 - (content.length % 512)) % 512)
    return gzipSync(Buffer.concat([header, content, pad, Buffer.alloc(1024)]))
  }

  const backendTgz = makeTgz({
    name: 'dsh-cc-backend-only',
    version: '1.0.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  const clientTgz = makeTgz({
    name: 'dsh-cc-with-client',
    version: '1.0.0',
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  })
  const makeItem = (id, packageName, path, bytes) => ({
    id,
    type: 'plugin',
    name: id,
    version: '1.0.0',
    description: 'fixture',
    compatibility: { dsh: '0.2.1-rc.2', os: [process.platform], arch: [process.arch] },
    dependencies: [],
    install: { packageName },
    artifact: { path, bytes: bytes.length, sha256: sha256(bytes) },
    checks: [{ type: 'plugin-bundle' }],
    usage: { steps: ['安装', '使用'], inputs: '无', output: '无', example: '无' },
    trial: { prompt: '试用' },
  })
  const backendItem = makeItem('backend-only', 'dsh-cc-backend-only', 'packages/dsh-cc-backend-only-1.0.0.tgz', backendTgz)
  const clientItem = makeItem('with-client', 'dsh-cc-with-client', 'packages/dsh-cc-with-client-1.0.0.tgz', clientTgz)

  const home = await tempRoot('capability-center-client-hmr-')
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([backendItem, clientItem])))],
    ['/packages/dsh-cc-backend-only-1.0.0.tgz', backendTgz],
    ['/packages/dsh-cc-with-client-1.0.0.tgz', clientTgz],
  ]))
  let hmrActive = false
  const context = fakeContext({
    skills: runtimeSkills(),
    installBundle: async (spec, installOptions, bundles) => {
      const packageName = spec.includes('dsh-cc-with-client') ? 'dsh-cc-with-client' : 'dsh-cc-backend-only'
      bundles.set(packageName, {
        name: packageName,
        installed: true,
        enabled: installOptions?.enabled !== false,
        version: '1.0.0',
        rows: [{ entryId: `entry-${packageName}` }],
      })
      return { application: 'applied', changed: true, stage: 'install', target: packageName }
    },
    listPlugins: async bundles => [
      ...[...bundles.values()].map(bundle => ({
        entryId: `entry-${bundle.name}`,
        enabled: bundle.enabled !== false,
        fiberPhase: 'active',
      })),
      ...(hmrActive ? [{
        entryId: 'entry-client-hmr',
        moduleName: '@deepseek-ai/dsh-client-hmr',
        patchId: 'client-hmr',
        enabled: true,
        fiberPhase: 'active',
      }] : []),
    ],
    removeBundle: async (name, bundles) => {
      bundles.delete(name)
      return { application: 'applied', changed: true, stage: 'remove', target: name }
    },
  })
  const strictContext = new Proxy(context, {
    get(target, prop, receiver) {
      if (prop === 'clientModules') {
        throw new Error('cannot get property "clientModules" without inject')
      }
      if (prop === 'get') {
        return key => (key === 'clientModules' ? undefined : Reflect.get(target, key, receiver))
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const service = serviceFor(home, strictContext)
  try {
    await service.initialize()

    // 1) Without client-hmr: pure backend plugin needs NO client refresh; client plugin DOES need refresh.
    const statusNoHmr = await service.inspect(server.base)
    assert.equal(statusNoHmr.refreshBridge.clientLiveSync, false)

    const backendInstalled = await installFull(service, server.base, 'backend-only')
    assert.equal(backendInstalled.status, 'ready', backendInstalled.error)
    assert.equal(backendInstalled.output.hasClient, false)
    assert.equal(backendInstalled.output.requiresClientRefresh, false)

    const clientInstalledNoHmr = await installFull(service, server.base, 'with-client')
    assert.equal(clientInstalledNoHmr.status, 'ready', clientInstalledNoHmr.error)
    assert.equal(clientInstalledNoHmr.output.hasClient, true)
    assert.equal(clientInstalledNoHmr.output.clientLiveSync, false)
    assert.equal(clientInstalledNoHmr.output.requiresClientRefresh, true)

    // Uninstall client plugin and enable host client-hmr
    assert.equal((await wait(service, service.startAction(server.base, 'with-client', 'uninstall'))).status, 'ready')
    hmrActive = true

    const statusWithHmr = await service.inspect(server.base)
    assert.equal(statusWithHmr.refreshBridge.clientLiveSync, true)

    const clientInstalledWithHmr = await installFull(service, server.base, 'with-client')
    assert.equal(clientInstalledWithHmr.status, 'ready', clientInstalledWithHmr.error)
    assert.equal(clientInstalledWithHmr.output.hasClient, true)
    assert.equal(clientInstalledWithHmr.output.clientLiveSync, true)
    assert.equal(clientInstalledWithHmr.output.requiresClientRefresh, false)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('unified center update detects newer bootstrap packages, bypasses cache on force refresh, and supports one-click bootstrap upgrade', async () => {
  const { gzipSync } = await import('node:zlib')
  function makeBootstrapTgz(version) {
    const content = Buffer.from(JSON.stringify({
      name: 'dsh-cc-bootstrap',
      version,
      engines: { dsh: '>=0.2.1-rc.2 <0.4.0' },
    }))
    const header = Buffer.alloc(512)
    header.write('package/package.json', 0, 'utf8')
    header.write('0000644\0', 100, 'utf8')
    header.write('0000000\0', 108, 'utf8')
    header.write('0000000\0', 116, 'utf8')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'utf8')
    header.write('00000000000\0', 136, 'utf8')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 'utf8')
    header.write('ustar\0', 257, 'utf8')
    header.write('00', 263, 'utf8')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8')
    const pad = Buffer.alloc((512 - (content.length % 512)) % 512)
    return gzipSync(Buffer.concat([header, content, pad, Buffer.alloc(1024)]))
  }

  const bootstrap106 = makeBootstrapTgz('1.0.6')
  const home = await tempRoot('capability-center-unified-update-')
  const server = await startFileServer(new Map([
    ['/catalog.json', Buffer.from(JSON.stringify(catalog([])))],
    ['/bootstrap-index.json', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      packages: [{ name: 'dsh-cc-bootstrap-1.0.5.tgz', version: '1.0.5', bytes: 100 }],
    }))],
    ['/bootstrap/dsh-cc-bootstrap-1.0.6.tgz', bootstrap106],
  ]))
  const calls = []
  const context = fakeContext({
    skills: runtimeSkills(),
    removeBundle: async name => {
      calls.push(['remove', name])
      return { application: 'applied', changed: true, stage: 'remove', target: name }
    },
    installBundle: async spec => {
      calls.push(['install', spec])
      return { application: 'applied', changed: true, stage: 'install', target: 'dsh-cc-bootstrap' }
    },
  })
  const service = new CoreService(context, {
    version: '1.0.5',
    bootstrapVersion: '1.0.5',
    dataRoot: join(home, 'dsh-cc'),
    http: { readBoundedUrl },
    dshHome: home,
    coreCheck: async () => ({
      currentVersion: '1.0.5',
      latestVersion: '1.0.5',
      updateAvailable: false,
    }),
  })
  try {
    await service.initialize()
    const first = await service.inspect(server.base)
    assert.equal(first.updates.core.updateAvailable, false)

    // Newly published unread catalog items should not trigger sidebar attention badge.
    const brandNewZip = await readFile(await createSkillArchive(
      join(home, 'brand-new-1.0.0.zip'),
      'brand-new',
      '---\nname: brand-new\ndescription: new skill\n---\nbody\n',
    ))
    server.routes.set('/packages/brand-new-1.0.0.zip', brandNewZip)
    server.routes.set('/catalog.json', Buffer.from(JSON.stringify(catalog([
      skillItem('brand-new', '1.0.0', 'packages/brand-new-1.0.0.zip', brandNewZip),
    ], 2))))
    const afterNew = await service.updateSummary(server.base, { force: true })
    assert.deepEqual(afterNew.unread, ['brand-new'])
    assert.equal(afterNew.attention, false)

    // Publish newer bootstrap 1.0.6 on server; cached inspect stays false, force inspect detects it immediately!
    server.routes.set('/bootstrap-index.json', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      packages: [{ name: 'dsh-cc-bootstrap-1.0.6.tgz', version: '1.0.6', bytes: bootstrap106.length }],
    })))
    const cached = await service.inspect(server.base)
    assert.equal(cached.updates.core.updateAvailable, false)

    const forced = await service.inspect(server.base, { force: true })
    assert.equal(forced.updates.attention, true)
    assert.equal(forced.updates.core.updateAvailable, true)
    assert.equal(forced.updates.core.latestVersion, '1.0.6')
    assert.equal(forced.updates.core.updateKind, 'bootstrap')

    const prepared = await service.prepareBootstrapUpgrade(server.base, '1.0.6')
    assert.equal(prepared.version, '1.0.6')
    await prepared.apply()
    assert.deepEqual(calls.map(([op]) => op), ['remove', 'install'])
    assert.equal(calls[0][1], 'dsh-cc-bootstrap')
    assert.match(calls[1][1], /dsh-cc-bootstrap-1\.0\.6\.tgz$/u)
  } finally {
    await service.dispose()
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})
