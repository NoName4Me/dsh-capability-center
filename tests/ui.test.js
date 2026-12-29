import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { root } from './helpers.js'

async function readTreeSources(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const parts = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      parts.push(await readTreeSources(full))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      parts.push(await readFile(full, 'utf8'))
    }
  }
  return parts.join('\n')
}

test('client bridge creates a fresh DSH chat with a prefilled prompt and never sends it', async () => {
  const code = await readFile(join(root, 'apps', 'dsh-plugin', 'bootstrap', 'client.js'), 'utf8')
  assert.doesNotMatch(code, /\.submit\s*\(/u)
  let registration
  const listeners = new Map()
  const documentListeners = new Map()
  const cleanups = []
  const source = {
    posted: [],
    postMessage(message, origin) {
      this.posted.push({ message, origin })
    },
  }
  const created = []
  const retained = []
  const drafts = []
  const opened = []
  const readyValue = { binding: { sessionId: 'new-session' } }
  let readyResolve
  const ready = new Promise(resolveReady => { readyResolve = resolveReady })
  const services = {
    sessions: {
      list: {
        getSnapshot: () => ({
          phase: 'ready',
          byId: {
            old: { updatedAt: 10 },
            recent: { updatedAt: 20 },
          },
        }),
      },
      async create(options) {
        created.push(options)
        return 'new-session'
      },
      retain(sessionId, options) {
        const reference = {
          binding: readyValue.binding,
          ready,
          released: false,
          release() { this.released = true },
          options,
        }
        retained.push(reference)
        return reference
      },
    },
    workspaces: {
      list: {
        getSnapshot: () => ({
          phase: 'ready',
          items: [
            { workspaceId: 'older-workspace', sessionIds: ['old'], createdAt: '2026-01-01T00:00:00Z' },
            { workspaceId: 'current-workspace', sessionIds: ['recent'], createdAt: '2026-01-02T00:00:00Z' },
          ],
        }),
      },
    },
    conversation: {
      input: {
        requestDraftInitialization(binding, options) {
          drafts.push({ binding, options })
          return 'applied'
        },
      },
    },
    uiWorkspace: {
      openSession(sessionId) {
        opened.push(sessionId)
      },
    },
  }
  const browserWindow = {
    location: { origin: 'https://dsh.local', reload() { this.reloads = (this.reloads ?? 0) + 1 } },
    localStorage: {
      getItem() { return null },
    },
    sessionStorage: new Map(),
    addEventListener(type, listener) {
      listeners.set(type, listener)
    },
    removeEventListener(type) {
      listeners.delete(type)
    },
  }
  browserWindow.sessionStorage = {
    getItem(key) { return this.values?.get(key) ?? null },
    setItem(key, value) { this.values ??= new Map(); this.values.set(key, String(value)) },
    removeItem(key) { this.values?.delete(key) },
  }
  const requests = []
  const sandbox = {
    AbortController,
    clearTimeout,
    setTimeout,
    setInterval,
    clearInterval,
    document: {
      visibilityState: 'visible',
      addEventListener(type, listener) { documentListeners.set(type, listener) },
      removeEventListener(type) { documentListeners.delete(type) },
    },
    window: {
      __ModuleLoader__: {
        load(value) {
          registration = value
        },
      },
      ...browserWindow,
      fetch: async url => {
        requests.push(String(url))
        return {
          ok: true,
          async json() { return { attention: true } },
        }
      },
    },
  }
  vm.runInNewContext(code, sandbox)
  assert.equal(registration.id, 'dsh-cc-bootstrap')
  assert.equal(typeof registration.factory, 'function')
  const react = {
    createElement(tag, props, ...children) {
      return { tag, props, children }
    },
    useEffect() {},
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
  }
  const loaded = registration.factory(name => {
    if (name === 'react') return react
    throw new Error(`unexpected dependency ${name}`)
  })
  assert.deepEqual(
    Array.from(loaded.inject),
    ['slots', 'sessions', 'workspaces', 'conversation', 'uiWorkspace'],
  )
  const registered = []
  const ctx = new Proxy({
    get(name) {
      return services[name]
    },
    effect(callback) {
      const cleanup = callback()
      cleanups.push(cleanup)
      return cleanup
    },
    slots: {
      inject(_name, callback) {
        const value = callback()
        if (value && typeof value[Symbol.iterator] === 'function') Array.from(value)
      },
      register(options, component) {
        registered.push({ options, component })
        return () => undefined
      },
    },
  }, {
    get(target, prop, receiver) {
      if (prop === 'modules') {
        throw new Error('cannot get property "modules" without inject')
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  loaded.apply(ctx)
  const main = registered.find(value => value.options.name === 'main')
  const sidebar = registered.find(value => value.options.name === 'sidebar.panellist')
  const overlay = registered.find(value => value.options.name === 'shell.overlay')
  assert.equal(main.options.key, 'dsh-cc')
  assert.equal(sidebar.options.id, 'dsh-cc')
  assert.equal(overlay.options.id, 'dsh-cc.refresh-toast')
  const rendered = main.component()
  assert.equal(rendered.children[0].props.src, '/dsh-cc/')
  rendered.children[0].props.ref({ contentWindow: source })

  const prompt = '这是真实换行提示词\n第二行只进入草稿。'
  const message = {
    type: 'dsh-cc/open-draft',
    requestId: 'request_12345678',
    itemId: 'office-enhancement',
    prompt,
    origin: 'https://dsh.local',
  }
  await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: message,
  })
  readyResolve(readyValue.binding)
  await new Promise(resolveWait => setImmediate(resolveWait))
  assert.deepEqual(created.map(value => ({ ...value })), [{ workspaceId: 'current-workspace' }])
  assert.equal(retained[0].options.source, 'workspaceOperation')
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].options.prompt, prompt)
  assert.equal(drafts[0].options.clearPreviousDraft, false)
  assert.deepEqual(opened, ['new-session'])
  assert.equal(retained[0].released, true)
  assert.equal(source.posted.at(-1).message.ok, true)

  await new Promise(resolveWait => setTimeout(resolveWait, 30))
  const icon = sidebar.component({ size: 16, active: false })
  assert.equal(icon.children[0].props.style.width, 16)
  assert.match(icon.children[0].props.style.mask, /\/dsh-cc\/icon\.svg/u)
  assert.equal(icon.children.length, 2)
  assert.ok(requests.some(url => url.includes('/api/updates')))

  const wrong = await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: { ...message, extra: 'not allowed', requestId: 'request_wrong_keys' },
  })
  assert.equal(wrong, undefined)
  await Promise.resolve()
  assert.equal(created.length, 1)
  assert.equal(drafts.length, 1)

  const reloadsBefore = browserWindow.location.reloads ?? 0
  await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: {
      type: 'dsh-cc/reload-dsh',
      target: 'plugin',
      itemId: 'offline-ocr',
      version: '1.1.0',
      action: 'update',
      origin: 'https://dsh.local',
      extra: 'not allowed',
    },
  })
  await new Promise(resolveWait => setTimeout(resolveWait, 60))
  assert.equal(browserWindow.location.reloads ?? 0, reloadsBefore)

  await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: {
      type: 'dsh-cc/reload-dsh',
      target: 'core',
      itemId: 'dsh-cc-core',
      version: '1.0.3',
      action: 'activate',
      origin: 'https://dsh.local',
    },
  })
  await new Promise(resolveWait => setTimeout(resolveWait, 60))
  assert.equal(browserWindow.location.reloads ?? 0, reloadsBefore)
  const reloadedFrame = main.component()
  assert.match(reloadedFrame.children[0].props.src, /^\/dsh-cc\/\?v=1\.0\.3&_r=\d+$/u)

  await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: {
      type: 'dsh-cc/reload-dsh',
      target: 'plugin',
      itemId: 'offline-ocr',
      version: '1.1.0',
      action: 'install',
      origin: 'https://dsh.local',
    },
  })
  await new Promise(resolveWait => setTimeout(resolveWait, 60))
  assert.equal(browserWindow.location.reloads, 1)
  assert.equal(
    JSON.parse(browserWindow.sessionStorage.getItem('dsh-cc.refresh-pending')).action,
    'install',
  )

  browserWindow.location.protocol = 'dsh-app:'
  await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: {
      type: 'dsh-cc/reload-dsh',
      target: 'plugin',
      itemId: 'offline-ocr',
      version: '1.1.0',
      action: 'update',
      origin: 'https://dsh.local',
    },
  })
  await new Promise(resolveWait => setTimeout(resolveWait, 60))
  assert.equal(browserWindow.location.reloads, 1)
  const desktopToast = overlay.component()
  assert.match(desktopToast.children[0].children[0], /请退出并重新打开 DSH 后生效/u)
  assert.ok(source.posted.some(entry => entry.message?.type === 'dsh-cc/plugin-refresh-cleared' && entry.message.itemId === 'offline-ocr'))

  let syncSnapshot = { syncing: false, failures: [{ id: 'dsh-cc-drawio', message: 'bundle load failed' }] }
  let retryCount = 0
  const syncSubscribers = new Set()
  services.modules = {
    entries: {
      state: {
        getSnapshot: () => syncSnapshot,
        subscribe(listener) {
          syncSubscribers.add(listener)
          return () => syncSubscribers.delete(listener)
        },
      },
      async retry() {
        retryCount += 1
        syncSnapshot = { syncing: false, failures: [] }
      },
    },
  }
  await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: { type: 'dsh-cc/get-client-sync-state', origin: 'https://dsh.local' },
  })
  const syncBefore = source.posted.at(-1).message
  assert.equal(syncBefore.type, 'dsh-cc/client-sync-state')
  assert.equal(syncBefore.desktopShell, true)
  assert.equal(syncBefore.liveSyncSupported, true)
  assert.equal(syncBefore.failures.length, 1)
  assert.equal(syncBefore.failures[0].id, 'dsh-cc-drawio')

  await listeners.get('message')({
    origin: 'https://dsh.local',
    source,
    data: { type: 'dsh-cc/retry-client-sync', origin: 'https://dsh.local' },
  })
  await new Promise(resolveWait => setTimeout(resolveWait, 20))
  assert.equal(retryCount, 1)
  const syncAfter = source.posted.at(-1).message
  assert.equal(syncAfter.type, 'dsh-cc/client-sync-state')
  assert.deepEqual(syncAfter.failures, [])

  for (const cleanup of cleanups.reverse()) await cleanup?.()
})

test('UI uses shared shadcn components and exposes catalog management flows', async () => {
  const [html, app, admin, css, button, dialog, tooltip, client] = await Promise.all([
    readFile(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'index.html'), 'utf8'),
    readTreeSources(join(root, 'apps', 'dsh-plugin', 'core', 'page')),
    readTreeSources(join(root, 'apps', 'admin', 'page')),
    readFile(join(root, 'packages', 'ui', 'styles.css'), 'utf8'),
    readFile(join(root, 'packages', 'ui', 'components', 'ui', 'button.tsx'), 'utf8'),
    readFile(join(root, 'packages', 'ui', 'components', 'ui', 'dialog.tsx'), 'utf8'),
    readFile(join(root, 'packages', 'ui', 'components', 'ui', 'tooltip.tsx'), 'utf8'),
    readFile(join(root, 'apps', 'dsh-plugin', 'bootstrap', 'client.js'), 'utf8'),
  ])
  for (const label of ['全部', '技能', '插件', 'MCP', '能力包', '已安装']) {
    assert.match(app, new RegExp(`label: "${label}"|>${label}<`, 'u'))
  }
  assert.doesNotMatch(app, />Python 库</u)
  assert.match(html, /<div id="root"><\/div>/u)
  assert.match(html, /href="\/dsh-cc\/styles\.css"/u)
  assert.match(html, /src="\/dsh-cc\/app\.js"/u)
  assert.match(button, /class-variance-authority/u)
  assert.match(button, /@radix-ui\/react-slot/u)
  assert.match(dialog, /@radix-ui\/react-dialog/u)
  assert.match(app, /components\/ui\/switch/u)
  assert.match(app, /components\/ui\/dialog/u)
  assert.match(app, /components\/ui\/alert-dialog/u)
  assert.match(app, /components\/ui\/tooltip/u)
  assert.match(app, /AI 筛选/u)
  assert.match(app, /AI 筛选说明/u)
  assert.match(app, /\/api\/ai-search/u)
  assert.match(app, /onSubmit=\{event => void runAiSearch\(event\)\}/u)
  assert.match(app, /AI 正在读取能力清单并筛选/u)
  assert.match(app, /已为你筛选出 \$\{visibleItems\.length\} 个能力/u)
  assert.match(app, /AI 筛选失败/u)
  assert.match(app, /停止 AI 筛选/u)
  assert.match(app, /清空 AI 筛选/u)
  assert.match(app, /<Send \/>/u)
  assert.match(app, /<Square className="fill-current" \/>/u)
  assert.match(app, /<X \/>/u)
  assert.doesNotMatch(app, /\},\s*400\)/u)
  assert.match(app, /将能力清单和搜索内容发送给 DSH 默认模型/u)
  assert.match(app, /描述任务/u)
  assert.match(app, /capability-search--ai/u)
  assert.match(tooltip, /@radix-ui\/react-tooltip/u)
  assert.match(tooltip, /TooltipPrimitive\.Portal/u)
  assert.match(app, /检查与修复/u)
  assert.match(app, /卸载/u)
  assert.match(app, /发现能力中心新版本 v\$\{coreCheck\.latestVersion\}/u)
  assert.match(app, /立即更新/u)
  assert.match(app, /\/api\/core\/activate/u)
  assert.match(app, /\/api\/center\/check/u)
  assert.match(app, /\/api\/center\/upgrade-bootstrap/u)
  assert.match(app, /refreshBridge\.coreActivation/u)
  assert.match(app, /refreshBridge\.reload/u)
  assert.match(app, /已生效，请手动刷新页面/u)
  assert.match(app, /\/api\/config/u)
  assert.match(app, /category !== "mcp"/u)
  assert.match(app, /已是最新版本/u)
  assert.match(app, /目录没有兼容当前环境的版本/u)
  assert.match(app, /trialAvailable !== false/u)
  assert.match(app, /label: "已启用"/u)
  assert.match(app, /label: "已停用"/u)
  assert.match(app, /local\.enabled === false/u)
  assert.match(app, /local\.togglable !== false/u)
  assert.match(app, /local\.toggleHint/u)
  assert.match(app, /toggleCapability\(item, enabled\)/u)
  assert.match(app, /\/api\/actions\/\$\{action\}/u)
  assert.match(app, /devDistributionUrl\(\)/u)
  assert.match(app, /dsh-cc-dev-distribution-url/u)
  assert.match(app, /md:grid-cols-2/u)
  assert.match(app, /草稿尚未发送/u)
  assert.match(app, /legacyManagerEnabled/u)
  assert.match(app, /local\.preexisting/u)
  assert.match(app, /卸载需到 DSH 插件页管理/u)
  assert.match(app, /if \(item\.hidden\) return false/u)
  assert.match(app, /document\.documentElement\.dataset\.theme = scheme/u)
  assert.match(app, /data-ds-dark-theme/u)
  assert.match(app, /getComputedStyle\(source\)/u)
  assert.match(app, /data-ds-theme-source/u)
  assert.match(app, /new MutationObserver\(sync\)/u)
  assert.doesNotMatch(html, /安装与检查在本机完成/u)
  assert.doesNotMatch(html, /隐私/u)
  assert.doesNotMatch(app, /['"](验证|自检)['"]/u)
  assert.match(app, /反馈问题或需求/u)
  assert.match(app, /MessageSquare/u)
  assert.doesNotMatch(app, /<footer[^>]*>[\s\S]*?反馈[\s\S]*?<\/footer>/u)
  assert.match(app, /并附能说明问题的截图/u)
  assert.doesNotMatch(html, /<textarea/u)
  assert.doesNotMatch(html, /type="file"/u)
  assert.doesNotMatch(html, /feedback-cancel/u)
  assert.match(app, /\.join\("\\r\\n"\)/u)
  assert.match(app, /cmmailto:/u)
  assert.match(app, />复制模板</u)
  assert.match(app, />去发邮件</u)
  assert.doesNotMatch(app, /window\.open/u)
  assert.doesNotMatch(app, /_blank|_top/u)
  assert.match(client, /shell\.overlay/u)
  assert.match(client, /RELOAD_MESSAGE_KEYS/u)
  assert.match(client, /value\.action === 'activate'/u)
  assert.match(client, /已安装并生效/u)
  assert.match(client, /已更新并生效/u)
  assert.match(client, /UPDATE_CHECK_INTERVAL_MS/u)
  assert.match(app, /PLUGIN_REFRESH_KEY/u)
  assert.match(app, /刷新页面生效/u)
  assert.match(app, /needsClientRefresh && refreshBridge\.reload/u)
  assert.match(app, /JSON\.stringify\(\{ version: targetVersion \}\)/u)
  assert.match(client, /refresh-state\?itemId=/u)
  assert.match(client, /background:\s*'#d92d20'/u)
  assert.match(css, /--primary:/u)
  assert.match(css, /--background:/u)
  assert.match(css, /:root\[data-theme="dark"\]/u)
  assert.match(css, /@import "tailwindcss"/u)
  assert.match(css, /@keyframes neon-border-flow/u)
  assert.match(css, /capability-search--ai-loading/u)
  assert.match(css, /Microsoft YaHei/u)
  assert.match(css, /prefers-reduced-motion/u)
  assert.match(app, /matchesType\(item, typeFilter\) && matchesStatus\(item, statusFilter\)/u)
  assert.match(app, /copyText/u)
  assert.match(app, /核对环境并解除锁定/u)
  assert.match(app, /\/dsh-cc\/api\/recovery\/resolve/u)
  assert.match(app, /<Badge variant="new">上新<\/Badge>/u)
  assert.match(app, /复制执行日志/u)
  assert.match(css, /--new-bg:/u)
  assert.match(admin, /#\/capabilities/u)
  assert.match(admin, /版本历史/u)
  assert.match(admin, /操作记录/u)
  assert.match(admin, /安全撤回/u)
  assert.match(admin, /版本差异对比/u)
  assert.match(admin, /存储与制品完整性/u)
  assert.match(admin, /导出 JSON/u)
  assert.match(admin, /\/bootstrap-index\.json/u)
  assert.match(admin, /\/core-release-index\.json/u)
  assert.match(admin, /multiple/u)
  assert.match(admin, /CAPABILITY_CENTER_ADMIN_DATA/u)
  assert.match(admin, /uploads\/&lt;能力 ID&gt;\/&lt;版本&gt;\/source\.zip/u)
  assert.match(admin, /packages\/&lt;能力 ID&gt;\/&lt;版本&gt;\/&lt;制品文件名&gt;/u)
  assert.match(admin, /catalog\.sqlite/u)
  assert.match(admin, /立即备份/u)
  assert.match(admin, /上传新引导包/u)
  assert.match(admin, /复制插件地址/u)
  assert.doesNotMatch(admin, /dsh plugin --profile web add --offline/u)
  assert.match(admin, /能力使用排行/u)
  assert.match(admin, /核心最新覆盖率/u)
  assert.match(admin, /引导包版本（30日）/u)
  assert.match(admin, /删除草稿/u)
  assert.match(admin, /删除该能力/u)
  assert.match(admin, /批量删除/u)
  assert.match(admin, /request<BackupResult>\("backup"/u)
  assert.match(admin, /\/api\/admin\/bootstrap/u)
  assert.match(admin, /request\("delete-draft"/u)
  assert.match(admin, /"delete-version"/u)
  assert.match(admin, /"delete-versions"/u)
  assert.match(admin, /"delete-capability"/u)
  assert.match(admin, /"bump-revision"/u)
  assert.match(admin, /提升修订号/u)
  assert.match(app, /清理过期缓存/u)
  assert.match(app, /重置目录缓存/u)
  assert.match(app, /\/dsh-cc\/api\/catalog\/reset-cache/u)
  assert.match(app, /脱敏诊断报告/u)
  assert.match(app, /切换或回退已发布版本/u)
  assert.match(app, /"switch-version"/u)
  assert.match(app, /\/dsh-cc\/api\/storage\/gc/u)
  assert.match(app, /\/dsh-cc\/api\/diagnostics/u)
  assert.match(app, /EventSource/u)
  assert.match(app, /权限与运行边界/u)
  assert.match(app, /selected\.permissions/u)
  assert.match(app, /已装能力清单备份与恢复/u)
  assert.match(app, /导出清单/u)
  assert.match(app, /导入恢复/u)
  assert.match(app, /\/dsh-cc\/api\/profile\/export/u)
  assert.match(app, /\/dsh-cc\/api\/profile\/restore/u)
  assert.match(app, /已暂停剩余 \$\{remaining\} 项更新/u)
  assert.match(app, /AGENTS_RUNNING/u)
  assert.match(app, /dsh-cc\/client-sync-state/u)
  assert.match(app, /重试热加载/u)
  assert.match(app, /立即重启 DSH/u)
  assert.match(app, /min-h-0 flex-1 space-y-4 overflow-y-auto/u)
  assert.doesNotMatch(app, /能力中心核心/u)
  assert.doesNotMatch(app, /待处理/u)
  assert.doesNotMatch(app, /目录动态/u)
  assert.match(app, /label: "新版本"/u)
  assert.match(app, /有新版本，点击更新/u)
  assert.match(app, /showInstalledDot/u)
  assert.match(app, /selected\.changelog/u)
  assert.match(app, /维护与诊断/u)
  assert.match(app, /按清单恢复能力/u)
  assert.doesNotMatch(app, /window\.confirm/u)
  assert.match(css, /::-webkit-search-cancel-button/u)
  assert.match(client, /dsh-cc\/client-sync-state/u)
  assert.match(client, /dsh-cc\/retry-client-sync/u)

  const fallbackHtml = await readFile(join(root, 'apps', 'dsh-plugin', 'bootstrap', 'page', 'fallback.html'), 'utf8')
  assert.doesNotMatch(fallbackHtml, /<style/iu)
  assert.match(fallbackHtml, /href="\/dsh-cc\/fallback\.css"/u)
  assert.match(fallbackHtml, /src="\/dsh-cc\/fallback\.js"/u)
})

test('official capabilities expose business-oriented usage and trial prompts without developer smoke commands', async () => {
  const { pluginDescriptor } = await import('../packages/protocol/index.js')
  const skillMetas = await Promise.all([
    readFile(join(root, 'capabilities', 'office-enhancement', 'capability.meta.json'), 'utf8'),
    readFile(join(root, 'capabilities', 'ofd-tools', 'capability.meta.json'), 'utf8'),
  ])
  const ocrPkg = JSON.parse(await readFile(join(root, 'capabilities', 'offline-ocr', 'package.json'), 'utf8'))
  const ocrDesc = pluginDescriptor(ocrPkg)

  const items = [
    ...skillMetas.map(raw => JSON.parse(raw)),
    ocrDesc,
  ]

  for (const item of items) {
    assert.equal(typeof item.trial?.prompt, 'string', `${item.id} 应包含 trial.prompt`)
    assert.ok(item.trial.prompt.trim().length > 20, `${item.id} trial.prompt 不应过短`)
    assert.equal(item.trial.prompt.includes('\\n'), false, `${item.id} trial.prompt 不应包含字面量 \\n`)
    assert.doesNotMatch(item.trial.prompt, /smoke\.py|DSH_PYTHON|临时夹具/u, `${item.id} trial.prompt 不应包含研发冒烟指令`)

    assert.ok(Array.isArray(item.usage?.steps) && item.usage.steps.length >= 2 && item.usage.steps.length <= 3, `${item.id} usage.steps 应控制在 2~3 步`)
    const stepsText = item.usage.steps.join('\n')
    assert.doesNotMatch(stepsText, /pypdf|sqlite3|FTS5|openpyxl|inventory/u, `${item.id} usage.steps 不应暴露底层实现术语`)
  }
})

test('openTrial waits for host OPEN_DRAFT_ACK before closing detail dialog and renders failure retry in dialog', async () => {
  const [mainTsx, detailTsx] = await Promise.all([
    readFile(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'main.tsx'), 'utf8'),
    readFile(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'components', 'CapabilityDetailDialog.tsx'), 'utf8'),
  ])

  const openTrialMatch = mainTsx.match(/const openTrial = useCallback\(async \(item: Capability\) => \{[\s\S]*?\}, \[activeServerUrl\]\)/u)
  assert.ok(openTrialMatch, '应找到 openTrial 实现')
  assert.doesNotMatch(openTrialMatch[0], /setSelectedId\(null\)/u, 'openTrial 发送 OPEN_DRAFT 后不应立即关闭详情弹窗')

  const ackMatch = mainTsx.match(/if \(message\.type !== OPEN_DRAFT_ACK\) return[\s\S]*?toast\.error\(detail\)\s*\}/u)
  assert.ok(ackMatch, '应找到 OPEN_DRAFT_ACK 处理逻辑')
  assert.match(ackMatch[0], /setSelectedId\(current => \(current === pending\.itemId \? null : current\)\)/u, 'ACK 成功时才关闭对应详情弹窗')
  assert.match(ackMatch[0], /toast\.success\(/u, 'ACK 成功时应有明确提示')
  assert.match(ackMatch[0], /toast\.error\(detail\)/u, 'ACK 失败时应提示错误并保持详情弹窗打开')

  assert.match(detailTsx, /\{draft && \(/u, '详情弹窗应渲染草稿状态提示')
  assert.match(detailTsx, /draft\.status === "error" && \(/u, '详情弹窗失败时应提供重试按钮')
  assert.match(detailTsx, /draft\?\.status === "pending" \? "正在打开…" : "去使用"/u, '去使用按钮等待 ACK 时应显示正在打开')
})

test('admin main page keeps all React hooks before early Login return to prevent React error #310', async () => {
  const adminMain = await readFile(join(root, 'apps', 'admin', 'page', 'main.tsx'), 'utf8')
  const earlyReturnIndex = adminMain.indexOf('if (!token) return <Login')
  assert.ok(earlyReturnIndex > 0, '应找到未登录提前返回 Login 的分支')
  const afterLoginReturn = adminMain.slice(earlyReturnIndex)
  assert.doesNotMatch(
    afterLoginReturn,
    /\buse(?:State|Effect|Memo|Callback|Ref|Reducer|Context|SyncExternalStore)\s*\(/u,
    '提前 return <Login /> 之后不得再调用任何 React Hook',
  )
})

test('Phase 2 ordinary vs advanced view, business scenarios, demoted external skills, and Python 3.14 compatibility', async () => {
  const [app, settingsTsx, detailTsx, mainTsx] = await Promise.all([
    readTreeSources(join(root, 'apps', 'dsh-plugin', 'core', 'page')),
    readFile(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'components', 'SettingsDialog.tsx'), 'utf8'),
    readFile(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'components', 'CapabilityDetailDialog.tsx'), 'utf8'),
    readFile(join(root, 'apps', 'dsh-plugin', 'core', 'page', 'main.tsx'), 'utf8'),
  ])

  assert.match(app, /ADVANCED_MODE_KEY/u)
  assert.match(app, /matchesScenario/u)
  assert.match(app, /availableScenarioFilters/u)
  assert.match(settingsTsx, /高级视图/u)
  assert.match(settingsTsx, /恢复默认地址/u)
  assert.match(settingsTsx, /管理外部技能/u)
  assert.match(mainTsx, /返回能力中心/u)
  assert.match(detailTsx, /发布来源/u)
  assert.match(detailTsx, /权限与运行边界/u)

  const { pluginDescriptor } = await import('../packages/protocol/index.js')
  const { satisfies } = await import('../packages/protocol/semver.js')
  const skillPaths = [
    join(root, 'capabilities', 'office-enhancement', 'capability.meta.json'),
    join(root, 'capabilities', 'ofd-tools', 'capability.meta.json'),
  ]
  for (const file of skillPaths) {
    const meta = JSON.parse(await readFile(file, 'utf8'))
    assert.ok(Array.isArray(meta.scenarios) && meta.scenarios.length > 0, `${meta.id} 应声明业务场景 scenarios`)
    assert.equal(satisfies('3.14.7', meta.compatibility.python), true, `${meta.id} 应兼容 Python 3.14.7`)
    assert.equal(satisfies('3.11.0', meta.compatibility.python), true, `${meta.id} 应兼容 Python 3.11.0`)
  }
  const ocrPkg = JSON.parse(await readFile(join(root, 'capabilities', 'offline-ocr', 'package.json'), 'utf8'))
  const ocrDesc = pluginDescriptor(ocrPkg)
  assert.ok(Array.isArray(ocrDesc.scenarios) && ocrDesc.scenarios.length > 0, 'offline-ocr 应声明业务场景 scenarios')
})

test('admin settings, capability metadata overrides, AI trial prompt, category governance, and converter rename are wired cleanly', async () => {
  const [admin, storeCode, serverCode, serviceCode, pkgJson, importUiCode] = await Promise.all([
    readTreeSources(join(root, 'apps', 'admin', 'page')),
    readFile(join(root, 'apps', 'admin', 'store.js'), 'utf8'),
    readFile(join(root, 'apps', 'admin', 'server.js'), 'utf8'),
    readFile(join(root, 'apps', 'dsh-plugin', 'core', 'service.js'), 'utf8'),
    readFile(join(root, 'package.json'), 'utf8'),
    readFile(join(root, 'tools', 'cli', 'import-ui.js'), 'utf8'),
  ])

  assert.match(admin, /系统设置/u)
  assert.match(admin, /终端默认分发服务器地址/u)
  assert.match(admin, /标准业务分类字典/u)
  assert.match(admin, /大模型运营辅助/u)
  assert.match(admin, /业务标签与「去使用」配置/u)
  assert.match(admin, /AI 建议标签/u)
  assert.match(admin, /AI 建议提示词/u)
  assert.match(admin, /采纳此建议/u)
  assert.match(admin, /删除并从能力中级联移除/u)
  assert.match(admin, /允许终端点击「去使用」/u)
  assert.match(admin, /恢复包默认/u)

  assert.match(storeCode, /CREATE TABLE IF NOT EXISTS admin_settings/u)
  assert.match(storeCode, /CREATE TABLE IF NOT EXISTS capability_overrides/u)
  assert.match(storeCode, /updateCapabilityMetadata\(/u)
  assert.match(storeCode, /renameScenarioTag\(/u)
  assert.match(storeCode, /deleteScenarioTag\(/u)
  assert.match(storeCode, /getScenarioUsageCounts\(/u)
  assert.match(storeCode, /this\._bootstrapCache\.clear\(\)/u)

  assert.match(serverCode, /\/api\/admin\/settings/u)
  assert.match(serverCode, /\/api\/admin\/capability-metadata/u)
  assert.match(serverCode, /\/api\/admin\/scenario-tag/u)
  assert.match(serverCode, /\/api\/admin\/suggest-tags/u)
  assert.match(serverCode, /\/api\/admin\/suggest-trial/u)
  assert.match(serverCode, /\/api\/admin\/test-llm/u)
  assert.match(serverCode, /!presetSet\.has\(tag\)/u)

  assert.match(serviceCode, /trialAvailable: item\.trial\?\.enabled !== false/u)
  assert.match(serviceCode, /const effectiveTrial = onlineItem\?\.trial \?\? item\.trial/u)
  assert.match(serviceCode, /'trial-disabled'/u)

  assert.match(pkgJson, /"convert:ui"/u)
  assert.match(pkgJson, /"convert:tui"/u)
  assert.match(importUiCode, /外部能力转换工作台/u)
})


