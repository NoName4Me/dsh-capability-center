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
  assert.match(app, /mailto:/u)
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
  assert.match(admin, /request<BackupResult>\("backup"/u)
  assert.match(admin, /\/api\/admin\/bootstrap/u)
  assert.match(admin, /request\("delete-draft"/u)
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

