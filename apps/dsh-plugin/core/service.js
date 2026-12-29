import { randomUUID } from 'node:crypto'
import {
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { readJson } from './lib/atomic.js'
import { parseTarGz } from '../../../packages/protocol/archive.js'
import { planCapabilities, validateGraph } from '../../../packages/protocol/graph.js'
import {
  CapabilityError,
  compatibilityError,
  itemById,
  normalizeServerUrl,
  serializableItem,
  validateCatalog,
} from '../../../packages/protocol/manifest.js'
import { compareVersions, satisfies } from '../../../packages/protocol/semver.js'
import { LocalLedger } from './lib/ledger.js'
import { CatalogSync } from './lib/catalog-sync.js'
import { prepareRuntime, removeRuntime } from './lib/runtime.js'
import {
  downloadArtifact,
  disablePython,
  enablePython,
  installPython,
  installSkill,
  rollbackPython,
  rollbackPythonToggle,
  rollbackPythonUninstall,
  rollbackLegacyPythonUninstall,
  rollbackSkill,
  rollbackSkillUninstall,
  uninstallPython,
  removeOwnedTree,
  moveVerifiedFiles,
  verifyOwnedFiles,
} from './lib/installers.js'
import { MAX_AI_QUERY_LENGTH, executeAiSearch } from './lib/ai-search.js'
import { localDisplayItem, migrateLegacyState, MAX_PROMPT_LENGTH } from './lib/legacy-migration.js'
import {
  installedBundle as recoveryInstalledBundle,
  removePluginForRecovery as recoveryRemovePlugin,
  recoverIntent as recoveryRecoverIntent,
  rollbackJournalIntents as recoveryRollbackJournalIntents,
  recoverInterruptedJournals,
  resolveRecoveryLock,
} from './lib/recovery.js'
import {
  checkPluginBundle as checksCheckPluginBundle,
  executeTool as checksExecuteTool,
  pythonImport as checksPythonImport,
  pythonKnownSafe as checksPythonKnownSafe,
  runCapabilityChecks,
  runDisabledChecks as checksRunDisabledChecks,
  workspaceDependencies as checksWorkspaceDependencies,
} from './lib/checks.js'
import { bodyJson as routerBodyJson, routeCoreRequest, sendJson as routerSendJson } from './lib/http-router.js'
import { detectHostDshVersion } from '../../../packages/protocol/host-env.js'
import { collectGarbage, inspectStorageUsage } from './lib/storage-gc.js'
import { buildDiagnosticsReport } from './lib/diagnostics.js'
import { TelemetryManager } from './lib/telemetry.js'
import {
  deleteExternalSkill as deleteExternalSkillItem,
  importExternalSkillZip as importExternalSkillZipItem,
  listPublicExternalSkills,
  readExternalSkill as readExternalSkillItem,
  setExternalSkillEnabled as setExternalSkillEnabledItem,
} from './lib/external-skills.js'
import { RunningAgentTracker, assertNoRunningAgents } from './lib/agent-guard.js'
import { summarizeCapabilityPermissions } from './lib/permissions.js'
import {
  exportProfileBackup as exportProfileBackupData,
  restoreProfileBackup as restoreProfileBackupData,
} from './lib/profile-backup.js'

const TERMINAL = new Set(['ready', 'restart-required', 'failed'])
const REQUEST_ID = /^[A-Za-z0-9_-]{8,96}$/u
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const FEEDBACK_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u
const MAX_OPERATIONS = 200
const MAX_CORE_UPDATE_CACHE = 32

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function dshHome() {
  const configured = String(process.env.DSH_HOME ?? '').trim()
  return configured === '' ? join(homedir(), '.dsh') : configured
}

async function pathExists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function moveDirSafe(from, to) {
  await mkdir(dirname(to), { recursive: true })
  try {
    await rename(from, to)
  } catch (error) {
    if (error?.code !== 'EXDEV' && error?.code !== 'EPERM') throw error
    await cp(from, to, { recursive: true })
    await rm(from, { recursive: true, force: true })
  }
}

function skillName(raw) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (frontmatter === null) throw new CapabilityError('invalid-skill', 'SKILL.md 缺少 frontmatter。')
  return {
    name: /^name:\s*([^\r\n]+)$/mu.exec(frontmatter[1])?.[1]?.trim(),
    description: /^description:\s*([^\r\n]+)$/mu.exec(frontmatter[1])?.[1]?.trim(),
    content: raw.slice(frontmatter[0].length).trim(),
  }
}

function inspectPluginHasClient(bytes) {
  try {
    const entries = parseTarGz(bytes)
    const manifestEntry = entries.find(entry => entry.path.replace(/^\.\//u, '') === 'package/package.json')
    if (!manifestEntry) return undefined
    const pkg = JSON.parse(manifestEntry.body.toString('utf8'))
    const client = pkg?.dsh?.client
    return Boolean(client && typeof client === 'object' && client.platform === 'web')
  } catch {
    return undefined
  }
}

export class CoreService {
  constructor(ctx, runtime) {
    this.ctx = ctx
    this.runtime = runtime
    this.version = runtime.version
    this.dataRoot = runtime.dataRoot
    this.home = runtime.dshHome ?? dshHome()
    this.ledger = new LocalLedger(this.dataRoot)
    this.defaultCatalogUrl = runtime.defaultCatalogUrl
    this.hostEnv = detectHostDshVersion(ctx, runtime.hostVersion)
    this.catalogSync = new CatalogSync(this.dataRoot, runtime.http, {
      defaultCatalogUrl: this.defaultCatalogUrl,
      hostVersion: this.hostEnv.version,
    })
    this.coreUpdateCache = new Map()
    this.bootstrapUpdateCache = new Map()
    this.syncTimer = undefined
    this.operations = new Map()
    this.operationListeners = new Map()
    this.queue = Promise.resolve()
    this.disposed = false
    this.trials = new Map()
    this.skillDisposers = new Map()
    this.recoveryRequired = false
    this.recoveryMessages = []
    this.legacyManagerEnabled = false
    this.faultInjection = runtime.faultInjection
    this.devDistributionUrl = runtime.devDistributionUrl
    this.acceptingWork = true
    this.feedbackEmail = typeof runtime.feedbackEmail === 'string'
      && runtime.feedbackEmail.length <= 254
      && FEEDBACK_EMAIL.test(runtime.feedbackEmail.trim())
      ? runtime.feedbackEmail.trim()
      : undefined
    this.telemetry = new TelemetryManager(this, runtime.telemetryOptions)
    this.agentTracker = new RunningAgentTracker(ctx)
    this.initialized = false
  }

  async initialize() {
    try {
      await mkdir(this.dataRoot, { recursive: true })
      await this.ledger.open()
      await this.recoverInterrupted()
      if (this.recoveryRequired) {
        await this.telemetry.start().catch(() => undefined)
        return
      }
      await this.migrateLegacy()
      await this.reconcilePluginEnabledStates().catch(() => undefined)
      await this.syncAllSkills()
      await this.refreshRestartRequired()
      await this.catalogSync.initialize().catch(() => undefined)
      this.scheduleCatalogSync(0)
      await this.telemetry.start().catch(() => undefined)
    } finally {
      this.initialized = true
    }
  }

  verify() {
    if (this.disposed || !this.initialized || !this.acceptingWork) {
      throw new Error('核心服务尚未完成初始化或已经停止。')
    }
    return { ready: true, version: this.version }
  }

  stopAcceptingWork() {
    this.acceptingWork = false
    clearTimeout(this.syncTimer)
  }

  async drain() {
    await this.queue.catch(() => undefined)
  }

  async recoverInterrupted() {
    await recoverInterruptedJournals(this)
  }

  async fault(label, details = {}) {
    if (typeof this.faultInjection !== 'function') return
    const action = await this.faultInjection(label, details)
    if (action === 'crash') {
      throw Object.assign(new Error(`注入故障：${label}`), {
        code: 'SIMULATED_CRASH',
        simulatedCrash: true,
      })
    }
  }

  async installedBundle(packageName) {
    return await recoveryInstalledBundle(this, packageName)
  }

  async removePluginForRecovery(packageName) {
    await recoveryRemovePlugin(this, packageName)
  }

  async recoverIntent(intent) {
    await recoveryRecoverIntent(this, intent)
  }

  async rollbackJournalIntents(journal) {
    await recoveryRollbackJournalIntents(this, journal)
  }

  async latestJournal(operationId) {
    const journal = await readJson(this.ledger.journalPath(operationId))
    if (journal === undefined) {
      throw new CapabilityError('journal-missing', '安装操作日志已丢失，无法证明磁盘变更已回滚。')
    }
    return journal
  }

  async migrateLegacy() {
    const { legacyManagerEnabled } = await migrateLegacyState({
      ctx: this.ctx,
      home: this.home,
      dataRoot: this.dataRoot,
      ledger: this.ledger,
    })
    this.legacyManagerEnabled = legacyManagerEnabled
  }

  async reconcilePluginEnabledStates() {
    const manager = this.pluginManager()
    if (typeof manager?.listBundles !== 'function') return false
    const bundles = await manager.listBundles()
    if (!Array.isArray(bundles)) return false
    let changed = false
    for (const entry of this.ledger.list().filter(candidate => candidate.type === 'plugin')) {
      const packageName = entry.manifest?.install?.packageName
      if (typeof packageName !== 'string') continue
      const bundle = bundles.find(candidate => candidate?.name === packageName)
      const hasBundleCheck = Array.isArray(entry.manifest?.checks)
        && entry.manifest.checks.some(check => check?.type === 'plugin-bundle')
      if (bundle === undefined || bundle.installed !== true || bundle.availability === 'missing') {
        if (hasBundleCheck && entry.preexisting !== true && entry.legacy !== true) {
          if ((entry.dependencyOwners ?? []).length === 0) {
            delete this.ledger.value.entries[entry.id]
            this.ledger.markMigrationTombstone(entry.id, {
              type: 'plugin',
              version: entry.version,
              reason: 'external-uninstall',
            })
            changed = true
          } else if (entry.latestHealth?.status !== 'missing') {
            entry.latestHealth = {
              status: 'missing',
              detail: `插件 ${packageName} 已在 DSH 插件页被移除。`,
            }
            changed = true
          }
        }
        continue
      }
      if (typeof bundle.enabled !== 'boolean') continue
      if (entry.enabled !== bundle.enabled) {
        entry.enabled = bundle.enabled
        if (!bundle.enabled) {
          entry.latestHealth = { status: 'disabled', detail: `插件 ${packageName} 已在 DSH 中停用。` }
        } else if (entry.latestHealth?.status === 'disabled') {
          entry.latestHealth = { status: 'unknown', detail: '插件已在 DSH 中启用，等待检查。' }
        }
        changed = true
      }
    }
    if (changed) await this.ledger.write()
    return changed
  }

  async resolveRecovery() {
    return await resolveRecoveryLock(this)
  }

  skillRegistry() {
    return this.ctx.skills ?? this.ctx.get?.('skills')
  }

  pluginManager() {
    return this.ctx.pluginManager ?? this.ctx.get?.('pluginManager')
  }

  clientModules() {
    try {
      if (typeof this.ctx.get === 'function') return this.ctx.get('clientModules')
      return this.ctx.clientModules
    } catch {
      return undefined
    }
  }

  async hostSupportsClientLiveSync() {
    const manager = this.pluginManager()
    if (typeof manager?.listPlugins !== 'function') return false
    try {
      const plugins = await manager.listPlugins()
      if (!Array.isArray(plugins)) return false
      return plugins.some(entry => (
        (entry?.moduleName === '@deepseek-ai/dsh-client-hmr'
          || entry?.name === '@deepseek-ai/dsh-client-hmr'
          || entry?.patchId === 'client-hmr'
          || entry?.id === 'client-hmr')
        && entry?.enabled !== false
        && entry?.fiberPhase === 'active'
      ))
    } catch {
      return false
    }
  }

  pluginHasClientBundle(packageName, entry) {
    const modules = this.clientModules()
    if (typeof packageName === 'string' && packageName !== '' && typeof modules?.clientPath === 'function') {
      try {
        return typeof modules.clientPath(packageName) === 'string'
      } catch {
        // Fall through to manifest inspection recorded in ledger.
      }
    }
    if (typeof entry?.bundle?.hasClient === 'boolean') return entry.bundle.hasClient
    return undefined
  }

  llm() {
    return this.ctx.llm ?? this.ctx.get?.('llm')
  }

  defaultModel() {
    return this.ctx.agentDefaultModel ?? this.ctx.get?.('agentDefaultModel')
  }

  async syncAllSkills() {
    const skills = this.ledger.list().filter(entry => entry.type === 'skill')
    const activeIds = new Set(skills.map(entry => entry.id))
    for (const id of this.skillDisposers.keys()) {
      if (!activeIds.has(id)) this.unregisterSkill(id)
    }
    for (const entry of skills) {
      await this.syncSkill(entry).catch(() => undefined)
    }
  }

  async refreshRestartRequired() {
    let changed = false
    for (const entry of this.ledger.list().filter(candidate =>
      candidate.type === 'plugin'
      && (candidate.bundle?.application === 'restart-required'
        || candidate.latestHealth?.status === 'restart-required'))) {
      const item = localDisplayItem(entry)
      const hasBundleCheck = item.checks.some(check => check.type === 'plugin-bundle')
      const health = await this.runChecks(item, entry).catch(error => ({
        status: 'restart-required',
        detail: `重启后的只读检查尚未成功：${messageOf(error)}`,
      }))
      entry.latestHealth = health
      if (health.status === 'ready') {
        entry.bundle = {
          ...(entry.bundle ?? {}),
          application: 'applied',
          restartReason: null,
        }
        changed = true
      } else if (!hasBundleCheck && health.status !== 'restart-required') {
        entry.latestHealth = {
          status: 'restart-required',
          detail: health.detail,
        }
      } else if (hasBundleCheck && health.status !== 'restart-required') {
        changed = true
      }
    }
    if (changed) await this.ledger.write()
  }

  skillDirPaths(id) {
    return {
      active: join(this.home, 'skills', id),
      disabled: join(this.home, 'skills-disabled', id),
    }
  }

  async resolveSkillRoot(entry) {
    const { active, disabled } = this.skillDirPaths(entry.id)
    if (entry.enabled === false && await pathExists(disabled)) return disabled
    return entry.legacy === true ? active : (entry.runtimeRoot ?? active)
  }

  async syncSkill(entry) {
    const { active, disabled } = this.skillDirPaths(entry.id)
    const enabled = entry.enabled !== false
    if (!enabled) {
      this.unregisterSkill(entry.id)
      if (await pathExists(active) && !(await pathExists(disabled))) {
        await moveDirSafe(active, disabled)
      }
      return true
    }
    if (await pathExists(disabled) && !(await pathExists(active))) {
      await moveDirSafe(disabled, active)
    }
    const raw = await readFile(join(active, 'SKILL.md'), 'utf8')
    const parsed = skillName(raw)
    if (parsed.name !== entry.id || !parsed.description) {
      throw new CapabilityError('invalid-skill', `技能 ${entry.id} 的 SKILL.md 名称或说明无效。`)
    }
    const registry = this.skillRegistry()
    if (registry === undefined || typeof registry.register !== 'function') return false
    this.skillDisposers.get(entry.id)?.()
    this.skillDisposers.delete(entry.id)
    const disposer = registry.register({
      name: entry.id,
      description: parsed.description,
      content: parsed.content + (entry.auxRuntime?.python ? '\n\n能力专用 Python 解释器：'+JSON.stringify(entry.auxRuntime.python) : '') + (entry.auxRuntime?.assets ? '\n\n能力资源绝对路径：'+JSON.stringify(entry.auxRuntime.assets) : ''),
      path: join(active, 'SKILL.md'),
      source: 'custom',
      provider: 'dsh-cc',
      resourceBase: { kind: 'directory', path: active.split(sep).join('/') },
      invocation: { modelInvocable: true, userInvocable: true },
    })
    this.skillDisposers.set(entry.id, disposer)
    return true
  }

  unregisterSkill(id) {
    const dispose = this.skillDisposers.get(id)
    this.skillDisposers.delete(id)
    dispose?.()
  }

  async resyncSkillsAfterRollback(journal) {
    const ids = new Set((journal?.intents ?? [])
      .filter(intent => intent.kind === 'skill' || intent.kind === 'skill-uninstall')
      .map(intent => intent.itemId)
      .filter(id => typeof id === 'string'))
    for (const id of ids) this.unregisterSkill(id)
    await this.syncAllSkills()
  }

  scheduleCatalogSync(delay = 15 * 60_000 + Math.floor(Math.random() * 60_000)) {
    clearTimeout(this.syncTimer)
    if (!this.acceptingWork || !this.catalogSync.source) return
    this.syncTimer = setTimeout(async () => {
      try { await this.updateSummary(this.catalogSync.source, { force: false, configure: false }) }
      catch { /* Retain last verified snapshot. */ }
      finally { if (this.acceptingWork) this.scheduleCatalogSync() }
    }, delay)
    this.syncTimer.unref?.()
  }

  async configureCatalog(serverUrl) {
    const before = this.catalogSync.source
    await this.catalogSync.select(serverUrl)
    if (before !== this.catalogSync.source) this.scheduleCatalogSync()
  }

  async catalog(serverUrl, {force=true}={}) {
    if (serverUrl === undefined || serverUrl === null || String(serverUrl).trim() === '') return undefined
    return await this.catalogSync.refresh(serverUrl,{force})
  }

  pluginInstallOptions(enabled) {
    // Do not resolve missing dependencies against any network registry.
    return {saveExact:true,registry:'http://127.0.0.1:9/',...(enabled===undefined?{}:{enabled})}
  }

  mergedCatalog(online) {
    const byId = new Map((online?.items ?? []).map(item => [item.id, item]))
    for (const entry of this.ledger.list()) {
      if (byId.has(entry.id)) continue
      byId.set(entry.id, localDisplayItem(entry))
    }
    return {
      schemaVersion: 2,
      name: online?.name ?? '本机安装账本',
      generatedFor: online?.generatedFor ?? 'dsh-v0.2.1-rc.2',
      items: [...byId.values()],
      offline: online === undefined,
    }
  }

  async aiSearch(body, signal) {
    const query = typeof body.query === 'string' ? body.query.trim() : ''
    if (query === '' || query.length > MAX_AI_QUERY_LENGTH || query.includes('\0')) {
      throw Object.assign(new CapabilityError(
        'invalid-ai-query',
        `搜索内容必须为 1-${MAX_AI_QUERY_LENGTH} 个字符。`,
      ), { status: 400 })
    }

    const localOnly = body.localOnly === true
    const serverUrl = typeof body.serverUrl === 'string' ? body.serverUrl.trim() : ''
    let online
    if (!localOnly && serverUrl !== '') {
      try {
        online = await this.catalog(serverUrl, { force: false })
      } catch (error) {
        online = (await this.catalogSync.snapshot(serverUrl)).catalog
        if (online === undefined) {
          throw Object.assign(new CapabilityError(
            'ai-catalog-unavailable',
            `无法读取能力目录：${messageOf(error)}`,
          ), { status: 503 })
        }
      }
    }

    signal?.throwIfAborted()
    const catalog = this.mergedCatalog(online)
    return await executeAiSearch({
      query,
      catalog,
      llm: this.llm(),
      defaultModel: this.defaultModel(),
      signal,
    })
  }

  async resetCatalogCache(serverUrl) {
    const target = String(serverUrl ?? '').trim() || this.catalogSync.source
    if (!target) {
      throw Object.assign(new CapabilityError('invalid-server', '未配置目录服务器地址。'), { status: 400 })
    }
    await this.catalogSync.resetSource(target)
    return await this.inspect(target)
  }

  async inspect(serverUrl, { force = false } = {}) {
    await this.configureCatalog(serverUrl)
    let online
    let onlineError
    try {
      online = await this.catalog(serverUrl)
    } catch (error) {
      onlineError = messageOf(error)
    }
    if (!this.hasPendingActions() && !this.recoveryRequired) {
      await this.reconcilePluginEnabledStates().catch(() => undefined)
    }
    const snapshot=await this.catalogSync.snapshot(serverUrl)
    const effectiveOnline = online ?? snapshot.catalog
    const catalog = this.mergedCatalog(effectiveOnline)
    const summary=await this.updateSummary(serverUrl,{force,configure:false})
    const versionsById = new Map()
    const revokedKeys = new Set((effectiveOnline?.revocations ?? []).map(r => `${r.id}@${r.version}`))
    for (const candidate of effectiveOnline?.versions ?? []) {
      if (candidate.hidden === true || revokedKeys.has(`${candidate.id}@${candidate.version}`)) continue
      if (compatibilityError({ ...candidate, compatibility: { ...candidate.compatibility, python: undefined } }, { dsh: this.hostEnv.version }) !== undefined) continue
      const list = versionsById.get(candidate.id) ?? []
      if (!list.includes(candidate.version)) list.push(candidate.version)
      versionsById.set(candidate.id, list)
    }
    for (const list of versionsById.values()) list.sort((a, b) => compareVersions(b, a))
    const catalogById = new Map(catalog.items.map(item => [item.id, item]))
    const localStates = {}
    for (const item of catalog.items) {
      localStates[item.id] = await this.quickState(item, this.ledger.get(item.id))
    }
    const clientLiveSync = await this.hostSupportsClientLiveSync()
    const downloads = online !== undefined
      ? await this.catalogSync.downloadStats(serverUrl).catch(() => ({}))
      : {}
    return {
      serverUrl: serverUrl ? normalizeServerUrl(serverUrl) : null,
      online: online !== undefined,
      onlineError,
      updates: summary,
      downloads,
      recoveryRequired: this.recoveryRequired,
      recoveryMessages: this.recoveryMessages,
      legacyManagerEnabled: this.legacyManagerEnabled,
      refreshBridge: {
        ...(this.runtime.refreshBridge ?? {}),
        clientLiveSync,
      },
      host: this.hostEnv,
      core: {
        version: this.version,
        protocolVersion: 1,
        targetDsh: this.hostEnv.version,
      },
      catalog: {
        ...catalog,
        items: catalog.items.map(item => ({
          ...item,
          currentVersion: this.ledger.get(item.id)?.version ?? null,
          availableVersions: versionsById.get(item.id) ?? [item.version],
          permissions: summarizeCapabilityPermissions(item, catalogById),
      trialAvailable: item.trial?.enabled !== false && typeof item.trial?.prompt === 'string' && item.trial.prompt.trim() !== '',
          delisted: online !== undefined && !online.items.some(candidate => candidate.id === item.id),
          revoked: summary.revoked.some(candidate => candidate.id === item.id),
          artifact: item.artifact === undefined ? undefined : {
            path: item.artifact.path,
            sha256: item.artifact.sha256,
            bytes: item.artifact.bytes,
          },
        })),
      },
      localStates,
    }
  }

  async quickState(item, entry) {
    if (entry === undefined) return { installed: false, ready: false, detail: '未安装' }
    const enabled = entry.enabled !== false
    let filesPresent = true
    if (item.type === 'skill') {
      const { active, disabled } = this.skillDirPaths(item.id)
      if (enabled) {
        try { await readFile(join(active, 'SKILL.md')) } catch { filesPresent = false }
      } else {
        try {
          await readFile(join(disabled, 'SKILL.md'))
        } catch {
          try { await readFile(join(active, 'SKILL.md')) } catch { filesPresent = false }
        }
      }
    }
    if (item.type === 'python' && entry.runtimeRoot !== undefined) {
      try { await stat(entry.runtimeRoot) } catch { filesPresent = false }
    }
    const health = entry.latestHealth ?? { status: 'unknown', detail: '尚未检查' }
    const toggleHint = this.toggleUnavailableReason(item, entry)
    const activation = !enabled
      ? (health.status === 'restart-required' ? 'restart-required' : 'disabled')
      : health.status === 'restart-required' ? 'restart-required' : filesPresent ? health.status : 'failed'
    const detail = !filesPresent
      ? '账本记录了安装，但受管文件缺失'
      : !enabled
        ? (health.status === 'restart-required'
          ? '已停用，等待重启后旧运行态退出'
          : '已停用，安装文件保留')
        : health.detail
    const hasClient = item.type === 'plugin'
      ? this.pluginHasClientBundle(item.install?.packageName ?? entry.manifest?.install?.packageName, entry)
      : false
    return {
      installed: true,
      enabled,
      togglable: toggleHint === undefined,
      toggleHint,
      ready: enabled && filesPresent && health.status === 'ready',
      activation,
      healthStatus: health.status,
      detail,
      currentVersion: entry.version,
      source: entry.source,
      legacy: entry.legacy === true,
      preexisting: entry.preexisting === true,
      adoptable: entry.legacy === true,
      dependencyOwners: entry.dependencyOwners ?? [],
      rootInstalled: entry.rootInstalled === true,
      latestHealth: health,
      ...(typeof hasClient === 'boolean' ? { hasClient } : {}),
    }
  }

  toggleUnavailableReason(item, entry) {
    if (item.type === 'composite') {
      return '能力包由组成项管理，不支持单独启停。'
    }
    if (item.type === 'python'
      && (typeof entry.pth !== 'string' || typeof entry.runtimeRoot !== 'string')) {
      return '旧版 Python 安装缺少启停记录，请卸载后重新安装再使用开关。'
    }
    return undefined
  }

  startAction(serverUrl, itemId, action, options = {}) {
    if (this.disposed || !this.acceptingWork) {
      throw new CapabilityError('disposed', '能力中心核心正在关闭或切换。')
    }
    if (this.recoveryRequired) {
      throw new CapabilityError('recovery-required', '存在无法证明已恢复的中断操作；请先处理恢复提示再继续。')
    }
    if (!['install', 'update', 'uninstall', 'diagnose', 'enable', 'disable', 'switch-version'].includes(action)) {
      throw new CapabilityError('invalid-action', '未知操作。')
    }
    if (typeof itemId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(itemId)) {
      throw new CapabilityError('unknown-item', '条目 ID 无效。')
    }
    if (action === 'switch-version') {
      if (options?.confirm !== true) {
        throw Object.assign(new CapabilityError('confirm-required', '切换历史版本需要明确确认。'), { status: 400 })
      }
      if (typeof options?.targetVersion !== 'string' || !VERSION_PATTERN.test(options.targetVersion)) {
        throw Object.assign(new CapabilityError('invalid-version', '目标版本号格式无效。'), { status: 400 })
      }
    }
    if (['update', 'uninstall', 'switch-version', 'disable'].includes(action)) {
      const labels = {
        update: '更新能力',
        uninstall: '卸载能力',
        'switch-version': '切换能力版本',
        disable: '停用能力',
      }
      this.assertNoRunningAgents({
        force: options?.force === true,
        actionLabel: labels[action] ?? '执行变更',
      })
    }
    const operation = {
      id: randomUUID(),
      action,
      itemId,
      status: 'queued',
      phase: '排队',
      progress: 0,
      logs: [],
      activation: undefined,
      error: undefined,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    this.operations.set(operation.id, operation)
    this.pruneOperations()
    const task = this.queue.then(async () => {
      if (this.disposed) {
        this.transition(operation, 'failed', '已停止', { error: '能力中心核心正在关闭。' })
        return
      }
      this.transition(operation, 'running', '读取目录', { progress: 0.03 })
      try {
        const outcome = await this.execute(serverUrl, itemId, action, operation, options)
        this.transition(operation, outcome.status, outcome.phase, {
          progress: 1,
          activation: outcome.activation,
          output: outcome.output,
        })
        if (outcome.log) this.log(operation, outcome.log)
        if (['install', 'update', 'uninstall', 'enable', 'disable', 'switch-version'].includes(action)) {
          this.telemetry?.notifyStateChanged()
        }
      } catch (error) {
        const code = error?.code ?? 'operation-failed'
        this.transition(operation, 'failed', '失败', {
          progress: 1,
          activation: 'failed',
          error: messageOf(error),
        })
        this.log(operation, `失败 [${code}] ${messageOf(error)}`)
        this.telemetry?.recordFailure({
          id: itemId,
          version: options?.targetVersion ?? this.ledger.get(itemId)?.version ?? 'unknown',
          action,
          code,
        })
      } finally {
        this.pruneOperations()
      }
    })
    operation.done = task
    this.queue = task.catch(() => undefined)
    return this.publicOperation(operation)
  }

  pruneOperations(limit = MAX_OPERATIONS) {
    if (this.operations.size <= limit) return
    for (const [id, candidate] of this.operations) {
      if (this.operations.size <= limit) break
      if (TERMINAL.has(candidate.status)) {
        this.operations.delete(id)
      }
    }
  }

  hasPendingActions() {
    return [...this.operations.values()].some(operation => !TERMINAL.has(operation.status))
  }

  async execute(serverUrl, itemId, action, operation, options = {}) {
    let online
    let onlineError
    try {
      online = await this.catalog(serverUrl)
    } catch (error) {
      onlineError = error
    }
    const state = this.ledger.get(itemId)
    const localItem = state === undefined ? undefined : localDisplayItem(state)
    const onlineItem = online?.items.find(candidate => candidate.id === itemId)
    const item = ['uninstall', 'diagnose', 'enable', 'disable'].includes(action) ? localItem : onlineItem
    if (item === undefined) {
      if (action === 'enable' || action === 'disable') {
        throw new CapabilityError('not-installed', '该能力尚未安装，无法启停。')
      }
      throw new CapabilityError('unknown-item', '目录与本机账本中都没有该能力。')
    }
    if (item.hidden === true || localItem?.hidden === true) {
      throw new CapabilityError(
        'component-only',
        '隐藏组件不能单独安装、检查、启停或卸载。',
      )
    }
    if (action === 'uninstall') return await this.uninstall(item, operation)
    if (action === 'diagnose') return await this.diagnose(item, operation)
    if (action === 'enable') return await this.setCapabilityEnabled(item, true, operation)
    if (action === 'disable') return await this.setCapabilityEnabled(item, false, operation)
    if (onlineError !== undefined) throw onlineError
    if (online === undefined) throw new CapabilityError('catalog-unavailable', '安装或更新需要连接内网目录。')
    if (action === 'switch-version') return await this.switchVersion(online, itemId, options.targetVersion, operation)
    if (action === 'update') return await this.update(online, item, operation)
    return await this.install(online, item, operation)
  }

  async switchVersion(catalog, itemId, targetVersion, operation) {
    const entry = this.ledger.get(itemId)
    if (entry === undefined) throw new CapabilityError('not-installed', '该能力尚未安装，无法切换版本。')
    if (entry.version === targetVersion) {
      throw new CapabilityError('VERSION_UNCHANGED', `当前已是 v${targetVersion}。`)
    }
    const targetItem = (catalog.versions ?? catalog.items).find(
      candidate => candidate.id === itemId && candidate.version === targetVersion,
    )
    if (!targetItem) {
      throw new CapabilityError('version-not-found', `目录中不存在已发布的 ${itemId}@${targetVersion}。`)
    }
    if ((catalog.revocations ?? []).some(r => r.id === itemId && r.version === targetVersion)) {
      throw new CapabilityError('version-revoked', `版本 ${itemId}@${targetVersion} 已被安全撤回，禁止切换。`)
    }
    if (targetItem.type === 'composite') {
      throw new CapabilityError('unsupported-version-switch', '能力包暂不支持直接回退版本，请按组成项管理。')
    }
    const overlayCatalog = {
      ...catalog,
      items: catalog.items.map(candidate => candidate.id === itemId ? targetItem : candidate),
    }
    const plan = await this.preparePlan(overlayCatalog, itemId, operation)
    this.validatePinnedDependents(plan)
    await this.preflightOwnership(plan)
    return await this.applyPlan(plan, operation, {
      action: 'switch-version',
      rootId: itemId,
      allowVersionSwitch: true,
    })
  }

  async preparePlan(catalog, rootId, operation) {
    validateGraph(catalog)
    const plan = planCapabilities(catalog, rootId)
    const artifacts = new Map()
    const reuse = new Map()
    const needsPython = plan.order.some(item => item.type === 'python'
      || item.compatibility?.python !== undefined || item.runtime?.python !== undefined)
    this.transition(operation, 'running', '检查安装环境', { progress: 0.08 })
    const pythonRuntime = needsPython ? await this.workspaceDependencies() : undefined
    for (const [index, item] of plan.order.entries()) {
      const incompatibility = compatibilityError(item, {
        dsh: this.hostEnv.version,
        pythonVersion: pythonRuntime?.version,
      })
      if (incompatibility !== undefined) {
        throw new CapabilityError('incompatible-capability', `${item.name} 不兼容：${incompatibility}`)
      }
      if (item.type !== 'composite') {
        const existing = this.ledger.get(item.id)
        if (existing?.version === item.version) {
          if (item.type === 'skill' || item.type === 'python') {
            const verifyRoot = item.type === 'skill'
              ? await this.resolveSkillRoot(existing)
              : existing.runtimeRoot
            await verifyOwnedFiles(verifyRoot, existing.ownedFiles)
          }
          const health = await this.runChecks(item, existing)
          if (!['ready', 'restart-required', 'disabled'].includes(health.status)) {
            throw new CapabilityError(
              'reuse-check-failed',
              `${item.name} 已有同版本受管安装，但复用前检查失败：${health.detail}`,
            )
          }
          reuse.set(item.id, health)
          continue
        }
        const baseProgress = 0.12 + (index / plan.order.length) * 0.36
        const span = 0.36 / plan.order.length
        this.transition(operation, 'running', `下载并校验 ${item.name}`, {
          progress: baseProgress,
        })
        artifacts.set(item.id, await downloadArtifact(item, this.dataRoot, this.runtime.http, {
          onProgress: ({ loaded, total, ratio }) => {
            const label = total >= 1024 * 1024
              ? `下载 ${item.name} (${(loaded / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MiB)`
              : `下载 ${item.name} (${Math.round(ratio * 100)}%)`
            this.transition(operation, 'running', label, {
              progress: Math.min(0.48, baseProgress + ratio * span),
            })
          },
        }))
      }
    }
    return {
      ...plan,
      artifacts,
      reuse,
      pythonRuntime,
    }
  }

  validatePinnedDependents(plan) {
    const plannedIds = new Set(plan.order.map(item => item.id))
    for (const item of plan.order) {
      const existing = this.ledger.get(item.id)
      if (existing === undefined || existing.version === item.version) continue
      for (const owner of this.ledger.list()) {
        if (plannedIds.has(owner.id)) continue
        const conflicting = (owner.manifest.dependencies ?? []).find(dependency =>
          dependency.id === item.id && dependency.version !== item.version)
        if (conflicting !== undefined) {
          throw new CapabilityError(
            'dependency-conflict',
            `${item.name} 从 ${existing.version} 更新到 ${item.version} 会破坏仍固定 ${item.id}@${conflicting.version} 的 ${owner.manifest.name}。请先一并升级使用方。`,
          )
        }
      }
    }
  }

  async install(catalog, rootItem, operation) {
    const state = this.ledger.get(rootItem.id)
    if (state?.version === rootItem.version && this.versionAtLeast(state.version, rootItem.version)) {
      return await this.diagnose(rootItem, operation)
    }
    const plan = await this.preparePlan(catalog, rootItem.id, operation)
    this.validatePinnedDependents(plan)
    await this.preflightOwnership(plan)
    return await this.applyPlan(plan, operation, { action: 'install', rootId: rootItem.id })
  }

  async update(catalog, item, operation) {
    const entry = this.ledger.get(item.id)
    if (entry === undefined) {
      throw new CapabilityError('not-installed', '该能力尚未安装。')
    }
    const comparison = compareVersions(item.version, entry.version)
    if (comparison < 0) {
      throw new CapabilityError('DOWNGRADE_DETECTED', `目录版本 ${item.version} 低于已安装版本 ${entry.version}，不执行降级。`)
    }
    if (comparison === 0) {
      throw new CapabilityError('VERSION_UNCHANGED', `已安装 ${entry.version}，没有更高版本。`)
    }
    const plan = await this.preparePlan(catalog, item.id, operation)
    this.validatePinnedDependents(plan)
    await this.preflightOwnership(plan)
    return await this.applyPlan(plan, operation, { action: 'update', rootId: item.id })
  }

  async setCapabilityEnabled(item, enabled, operation) {
    const entry = this.ledger.get(item.id)
    if (entry === undefined) throw new CapabilityError('not-installed', '该能力尚未安装。')
    const toggleHint = this.toggleUnavailableReason(item, entry)
    if (toggleHint !== undefined) {
      throw new CapabilityError('not-toggleable', toggleHint)
    }
    const current = entry.enabled !== false
    if (current === enabled) {
      return {
        status: 'ready',
        phase: enabled ? '已启用' : '已停用',
        activation: enabled ? 'enabled' : 'disabled',
        output: { enabled },
        log: '能力启停状态未发生变化。',
      }
    }
    if (!enabled) {
      const owners = (entry.dependencyOwners ?? []).filter(id => {
        const owner = this.ledger.get(id)
        return owner !== undefined && owner.enabled !== false
      })
      if (owners.length > 0) {
        throw new CapabilityError(
          'dependency-in-use',
          `该能力仍被 ${owners.join('、')} 使用；请先停用或卸载使用方。`,
        )
      }
    }
    if (enabled) {
      for (const dependency of item.dependencies ?? []) {
        const child = this.ledger.get(dependency.id)
        if (child === undefined) {
          throw new CapabilityError('dependency-missing', `依赖 ${dependency.id} 尚未安装。`)
        }
        if (child.enabled === false) {
          throw new CapabilityError('dependency-disabled', `依赖 ${dependency.id} 已停用，请先启用依赖。`)
        }
      }
    }

    this.transition(operation, 'running', enabled ? '启用能力' : '停用能力', { progress: 0.25 })
    const before = this.ledger.snapshot()
    await this.ledger.begin({
      operationId: operation.id,
      action: enabled ? 'enable' : 'disable',
      itemId: item.id,
      beforeVersion: entry.version,
      targetVersion: entry.version,
    })
    try {
      entry.enabled = enabled
      let result
      if (item.type === 'plugin') {
        result = await this.togglePlugin(item, entry, enabled, operation, current)
      } else if (item.type === 'skill') {
        result = await this.toggleSkill(item, entry, enabled)
      } else if (item.type === 'python') {
        result = await this.togglePython(item, entry, enabled, operation)
      } else {
        throw new CapabilityError('unsupported-type', `不支持的能力类型：${item.type}`)
      }
      entry.lastOperation = `${enabled ? 'enable' : 'disable'}:${operation.id}`
      if (result.health !== undefined) entry.latestHealth = result.health
      await this.ledger.commit(operation.id)
      await this.syncAllSkills()
      const restartRequired = result.restartRequired === true || result.health?.status === 'restart-required'
      return {
        status: restartRequired ? 'restart-required' : 'ready',
        phase: restartRequired
          ? (enabled ? '已启用，等待重启' : '已停用，等待重启')
          : (enabled ? '已启用' : '已停用'),
        activation: restartRequired ? 'restart-required' : enabled ? 'enabled' : 'disabled',
        output: { enabled, ...(result.output ?? {}) },
        log: result.log ?? (enabled ? '能力已启用。' : '能力已停用，安装文件保留。'),
      }
    } catch (error) {
      try {
        await this.rollbackJournalIntents(await this.latestJournal(operation.id))
        this.ledger.restore(before)
        await this.ledger.write()
        await this.resyncSkillsAfterRollback(await this.latestJournal(operation.id))
        await this.ledger.close(operation.id)
      } catch (rollbackError) {
        this.recoveryRequired = true
        const message = `启停失败，且回滚无法完整证明：${messageOf(rollbackError)}`
        this.recoveryMessages.push(`${operation.id}: ${message}`)
        await this.ledger.updateJournal(operation.id, {
          phase: 'recovery-required',
          recoveryRequired: true,
          failure: messageOf(error),
          rollbackFailure: messageOf(rollbackError),
        }).catch(() => undefined)
        throw new CapabilityError('rollback-incomplete', `${messageOf(error)}；${message}`)
      }
      throw error
    }
  }

  async togglePlugin(item, entry, enabled, operation, beforeEnabled) {
    const manager = this.pluginManager()
    if (typeof manager?.setBundleEnabled !== 'function') {
      throw new CapabilityError('dsh-capability-missing', 'DSH 未提供 pluginManager.setBundleEnabled。')
    }
    const packageName = item.install?.packageName ?? entry.manifest?.install?.packageName
    if (typeof packageName !== 'string' || packageName === '') {
      throw new CapabilityError('invalid-plugin-entry', '插件账本缺少固定 packageName。')
    }
    if (typeof manager.listBundles === 'function') {
      const existingBundle = await this.installedBundle(packageName).catch(() => undefined)
      if (existingBundle === undefined || existingBundle.installed !== true || existingBundle.availability === 'missing') {
        throw new CapabilityError('plugin-externally-removed', `插件 ${packageName} 已在 DSH 插件页被移除，请刷新后重新安装。`)
      }
    }
    await this.ledger.appendIntent(operation.id, {
      kind: 'plugin-toggle',
      itemId: item.id,
      packageName,
      beforeEnabled,
      targetEnabled: enabled,
    })
    const result = await manager.setBundleEnabled(packageName, enabled)
    if (!['applied', 'restart-required'].includes(result?.application)) {
      throw new CapabilityError(
        'plugin-toggle-failed',
        `${enabled ? '启用' : '停用'}插件失败：${result?.error?.diagnostic ?? result?.application ?? '无结果'}`,
      )
    }
    const bundle = await this.installedBundle(packageName).catch(() => undefined)
    if (bundle?.installed === true && bundle.enabled !== enabled) {
      throw new CapabilityError(
        'plugin-toggle-unverified',
        `插件 ${packageName} 的宿主状态未变为${enabled ? '启用' : '停用'}。`,
      )
    }
    const health = enabled
      ? await this.runChecks(localDisplayItem({ ...entry, enabled: true }), {
        ...entry,
        enabled: true,
      })
      : {
        status: result.application === 'restart-required' ? 'restart-required' : 'disabled',
        detail: result.application === 'restart-required'
          ? `插件 ${packageName} 已停用，等待重启后旧运行态退出。`
          : `插件 ${packageName} 已在 DSH 中停用。`,
      }
    if (enabled && !['ready', 'restart-required', 'disabled'].includes(health.status)) {
      throw new CapabilityError('plugin-enable-check-failed', health.detail)
    }
    return {
      health,
      restartRequired: result.application === 'restart-required',
      output: { packageName, application: result.application },
      log: enabled
        ? health.status === 'disabled'
          ? '插件已启用，但仍有运行行被单独停用。'
          : '插件已启用。'
        : '插件已停用，安装文件保留。',
    }
  }

  async toggleSkill(_item, entry, enabled) {
    const next = { ...entry, enabled }
    const { active, disabled } = this.skillDirPaths(entry.id)
    if (!enabled) {
      this.unregisterSkill(entry.id)
      if (await pathExists(active)) {
        if (await pathExists(disabled)) {
          await rm(disabled, { recursive: true, force: true })
        }
        await moveDirSafe(active, disabled)
      }
      return {
        health: { status: 'disabled', detail: `技能 ${entry.id} 已停用，安装文件已移入隔离目录保留。` },
        output: { provider: 'dsh-cc' },
      }
    }
    if (await pathExists(disabled) && !(await pathExists(active))) {
      await moveDirSafe(disabled, active)
    }
    const registered = await this.syncSkill(next)
    if (registered !== true) {
      throw new CapabilityError('skill-registry-unavailable', 'DSH 技能注册表不可用，无法应用启停状态。')
    }
    const health = await this.runChecks(localDisplayItem(next), next)
    if (!['ready', 'restart-required'].includes(health.status)) {
      throw new CapabilityError('skill-enable-check-failed', health.detail)
    }
    return { health, output: { provider: 'dsh-cc' } }
  }

  async togglePython(item, entry, enabled, operation) {
    if (enabled) {
      await enablePython({
        item,
        entry,
        beforeMutation: async intent => {
          await this.ledger.appendIntent(operation.id, { ...intent, itemId: item.id })
        },
      })
      const health = await this.runChecks(localDisplayItem({ ...entry, enabled: true }), {
        ...entry,
        enabled: true,
      })
      if (health.status !== 'ready') {
        throw new CapabilityError('python-enable-check-failed', health.detail)
      }
      return { health }
    }
    await disablePython({
      item,
      entry,
      beforeMutation: async intent => {
        await this.ledger.appendIntent(operation.id, { ...intent, itemId: item.id })
      },
    })
    return {
      health: { status: 'disabled', detail: `Python 库 ${item.id} 已停用，安装文件保留。` },
    }
  }

  versionAtLeast(left, right) {
    return compareVersions(left, right) >= 0
  }

  async preflightOwnership(plan) {
    for (const item of plan.order) {
      const entry = this.ledger.get(item.id)
      if (entry !== undefined) {
        if(entry.type!==item.type)throw new CapabilityError('implementation-changed', '能力实现类型已变更，请先卸载旧版本再安装新版本。')
        if ((entry.preexisting === true || entry.legacy === true)
          && entry.version !== item.version) {
          throw new CapabilityError(
            'preexisting-version-conflict',
            `${item.name} 的现有版本为 ${entry.version}，目标固定为 ${item.version}；能力中心不会覆盖该安装。`,
          )
        }
        continue
      }
      if (plan.reuse.has(item.id)) continue
      if (item.type === 'skill') {
        try {
          const target = join(this.home, 'skills', item.id)
          await stat(target)
          throw new CapabilityError(
            'preexisting-skill-conflict',
            `技能目录 ${item.id} 已存在但没有能力中心账本；拒绝覆盖。`,
          )
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
      if (item.type === 'plugin') {
        const bundles = await this.pluginManager()?.listBundles?.().catch(() => [])
        if (bundles?.some(bundle => bundle.name === item.install.packageName && bundle.installed)) {
          throw new CapabilityError('preexisting-capability', `插件 ${item.install.packageName} 已存在但没有能力中心所有权记录，拒绝重新安装。`)
        }
      }
      if (item.type === 'python') {
        const runtime = await this.workspaceDependencies().catch(() => undefined)
        if (runtime !== undefined) {
          const probe = await this.pythonImport(runtime, item.install.module).catch(() => undefined)
          if (probe?.version !== undefined) {
            throw new CapabilityError('preexisting-capability', `Python 模块 ${item.install.module} 已由其他来源提供，拒绝覆盖。`)
          }
        }
      }
    }
  }

  async applyPlan(plan, operation, { action, rootId, allowVersionSwitch = false }) {
    const before = this.ledger.snapshot()
    const journal = await this.ledger.begin({
      operationId: operation.id,
      action,
      itemId: rootId,
      beforeVersion: this.ledger.get(rootId)?.version,
      targetVersion: plan.root.version,
    })
    try {
      for (const [index, item] of plan.order.entries()) {
        this.transition(operation, 'running', `安装 ${item.name}`, {
          progress: 0.5 + (index / Math.max(1, plan.order.length)) * 0.31,
        })
        const existing = this.ledger.get(item.id)
        if (item.type === 'composite') {
          await this.recordComposite(item, plan, rootId)
          continue
        }
        if (existing?.version === item.version) {
          await this.addOwners(item.id, plan.owners[item.id] ?? [], item.id === rootId)
          continue
        }
        if (!allowVersionSwitch && existing !== undefined && compareVersions(item.version, existing.version) < 0) {
          throw new CapabilityError('DOWNGRADE_DETECTED', `${item.name} 不允许从 ${existing.version} 降级到 ${item.version}。`)
        }
        const auxRuntime=await prepareRuntime({root:this.dataRoot,item,operationId:operation.id,http:this.runtime.http,basePython:item.runtime?.python?plan.pythonRuntime:undefined,beforeMutation:intent=>this.ledger.appendIntent(operation.id,intent)})
        if (existing !== undefined && item.type === 'plugin') {
          const manager = this.pluginManager()
          const oldPackageName = existing.manifest.install.packageName
          const currentBundles = typeof manager?.listBundles === 'function'
            ? await manager.listBundles().catch(() => undefined)
            : undefined
          const oldStillInstalled = Array.isArray(currentBundles)
            ? currentBundles.some(candidate => candidate?.name === oldPackageName && candidate?.installed === true && candidate?.availability !== 'missing')
            : true
          if (oldStillInstalled) {
            if (typeof existing.artifacts?.[0] !== 'string') {
              throw new CapabilityError('previous-artifact-missing', '旧版插件缓存缺失，拒绝在无法回滚时更新。')
            }
            await this.ledger.appendIntent(operation.id, {
              kind: 'plugin-remove',
              itemId: item.id,
              packageName: oldPackageName,
              beforeVersion: existing.version,
              beforeEnabled: existing.enabled !== false,
              targetVersion: item.version,
              beforeArchive: existing.artifacts[0],
            })
            await this.ledger.addStep(operation.id, { step: 'plugin-remove-before-update', itemId: item.id })
            const removed = await manager.removeBundle(oldPackageName)
            if (!['applied', 'restart-required'].includes(removed?.application)) {
              throw new CapabilityError('plugin-remove-failed', `插件旧版本移除失败：${removed?.error?.diagnostic ?? removed?.application}`)
            }
            await this.ledger.addStep(operation.id, { step: 'plugin-removed-old', itemId: item.id, result: removed?.application })
            await this.fault('plugin-removed', { itemId: item.id, version: item.version })
          }
        }
        const installed = await this.installOne(item, plan.artifacts.get(item.id), operation, journal)
        this.ledger.value.entries[item.id] = {...installed.entry,...(auxRuntime?{auxRuntime}: {})}
        await this.addOwners(item.id, plan.owners[item.id] ?? [], item.id === rootId)
        await this.fault('child-installed', { itemId: item.id, version: item.version })
      }
      this.transition(operation, 'running', '自动检查', { progress: 0.84 })
      const failures = []
      let restartRequired = false
      for (const item of plan.order) {
        const health = await this.runChecks(item, this.ledger.get(item.id))
        this.ledger.get(item.id).latestHealth = health
        if (health.status === 'restart-required') restartRequired = true
        const disabled = this.ledger.get(item.id)?.enabled === false && health.status === 'disabled'
        if (!disabled && !['ready', 'restart-required'].includes(health.status)) {
          failures.push(`${item.name}: ${health.detail}`)
        }
      }
      if (failures.length > 0) {
        throw new CapabilityError('postinstall-check-failed', `安装后检查失败：${failures.join('；')}`)
      }
      if (this.ledger.get(rootId)?.type === 'composite' && !restartRequired) {
        this.ledger.get(rootId).latestHealth = { status: 'ready', detail: '组合依赖已安装并通过检查' }
      }
      for (const entry of this.ledger.list()) entry.lastOperation = `${action}:${operation.id}`
      await this.ledger.commit(operation.id)
      await this.syncAllSkills()
      await rm(join(this.dataRoot, 'rollback', operation.id), { recursive: true, force: true })
      const pluginItems = plan.order.filter(item => item.type === 'plugin')
      const clientLiveSync = pluginItems.length > 0
        ? await this.hostSupportsClientLiveSync().catch(() => false)
        : false
      const clientPackages = []
      let hasClient = pluginItems.length > 0 ? false : undefined
      for (const item of pluginItems) {
        const packageName = item.install?.packageName
        let detected
        try {
          detected = this.pluginHasClientBundle(packageName, this.ledger.get(item.id))
        } catch {
          detected = undefined
        }
        if (detected === true) {
          hasClient = true
          if (typeof packageName === 'string' && packageName !== '') clientPackages.push(packageName)
        } else if (detected === undefined && hasClient === false) {
          hasClient = undefined
        }
      }
      const requiresClientRefresh = Boolean(
        !restartRequired
        && pluginItems.length > 0
        && hasClient !== false
        && !clientLiveSync,
      )
      return {
        status: restartRequired ? 'restart-required' : 'ready',
        phase: restartRequired ? '已安装，等待重启' : '安装完成',
        activation: restartRequired ? 'restart-required' : 'applied',
        output: {
          installed: plan.order.map(item => item.id),
          action,
          ...(pluginItems.length > 0 ? {
            clientLiveSync,
            requiresClientRefresh,
            clientPackages,
            ...(typeof hasClient === 'boolean' ? { hasClient } : {}),
          } : {}),
        },
        log: restartRequired
          ? '制品与账本已提交；部分插件需要重启 DSH 后才会注册运行态。'
          : (pluginItems.length > 0 && clientLiveSync && hasClient !== false)
            ? '全部制品已校验，安装账本已原子提交；DSH 已通过客户端热同步自动加载界面，无需刷新或重启。'
            : '全部制品已校验，安装账本已原子提交，自动检查通过。',
      }
    } catch (error) {
      if (error?.simulatedCrash === true) {
        this.recoveryRequired = true
        this.recoveryMessages.push(`${operation.id}: 模拟进程在变更中途退出`)
        throw error
      }
      try {
        await this.rollbackJournalIntents(await this.latestJournal(operation.id))
        this.ledger.restore(before)
        await this.ledger.write()
        await this.resyncSkillsAfterRollback(await this.latestJournal(operation.id))
        await this.ledger.updateJournal(operation.id, {
          phase: 'rolled-back',
          failure: messageOf(error),
        })
        await this.ledger.close(operation.id)
        await rm(join(this.dataRoot, 'rollback', operation.id), { recursive: true, force: true })
      } catch (rollbackError) {
        this.recoveryRequired = true
        const message = `变更失败，且回滚无法完整证明：${messageOf(rollbackError)}`
        this.recoveryMessages.push(`${operation.id}: ${message}`)
        await this.ledger.updateJournal(operation.id, {
          phase: 'recovery-required',
          recoveryRequired: true,
          failure: messageOf(error),
          rollbackFailure: messageOf(rollbackError),
        }).catch(() => undefined)
        throw new CapabilityError('rollback-incomplete', `${messageOf(error)}；${message}`)
      }
      throw error
    }
  }

  async recordComposite(item, plan, rootId) {
    const existing = this.ledger.get(item.id)
    this.ledger.value.entries[item.id] = {
      id: item.id,
      type: 'composite',
      version: item.version,
      enabled: true,
      source: 'intranet',
      manifest: serializableItem(item),
      ownedFiles: [],
      runtimeRoot: null,
      dependencyOwners: existing?.dependencyOwners ?? [],
      rootInstalled: item.id === rootId || existing?.rootInstalled === true,
      artifacts: [],
      latestHealth: { status: 'unknown', detail: '等待依赖检查' },
      lastOperation: 'installing',
      dependencies: {...plan.owners},
    }
  }

  async addOwners(itemId, ownerIds, rootInstalled) {
    const entry = this.ledger.get(itemId)
    if (entry === undefined) return
    entry.dependencyOwners = [...new Set([...(entry.dependencyOwners ?? []), ...ownerIds])].sort()
    if (rootInstalled) entry.rootInstalled = true
  }

  async installOne(item, artifact, operation, journal) {
    const bytes = await readFile(artifact)
    const current = this.ledger.get(item.id)
    const enabled = current?.enabled !== false
    if (item.type === 'skill') {
      const installed = await installSkill({
        item,
        bytes,
        dataRoot: this.dataRoot,
        dshHome: this.home,
        operationId: operation.id,
        beforeMutation: async intent => {
          await this.ledger.appendIntent(operation.id, { ...intent, itemId: item.id })
        },
      })
      await this.ledger.addStep(operation.id, { step: 'skill-installed', itemId: item.id })
      await this.syncSkill({
        id: item.id,
        enabled,
        manifest: serializableItem(item),
      }).catch(() => undefined)
      return {
        entry: {
          id: item.id,
          type: item.type,
          version: item.version,
          enabled,
          source: 'intranet',
          manifest: serializableItem(item),
          ownedFiles: installed.ownedFiles,
          runtimeRoot: installed.runtimeRoot,
          artifactRoot: dirname(artifact),
          artifacts: [artifact],
          dependencyOwners: [],
          rootInstalled: false,
          latestHealth: { status: 'unknown', detail: '等待检查' },
          lastOperation: `install:${operation.id}`,
        },
      }
    }
    if (item.type === 'python') {
      const runtime = await this.workspaceDependencies()
      const installed = await installPython({
        item,
        bytes,
        dataRoot: this.dataRoot,
        pythonPackages: runtime.pythonPackages,
        operationId: operation.id,
        beforeMutation: async intent => {
          await this.ledger.appendIntent(operation.id, { ...intent, itemId: item.id })
        },
      })
      if (!enabled) {
        await disablePython({
          item,
          entry: installed,
        })
      }
      await this.ledger.addStep(operation.id, { step: 'python-installed', itemId: item.id })
      return {
        entry: {
          id: item.id,
          type: item.type,
          version: item.version,
          enabled,
          source: 'intranet',
          manifest: serializableItem(item),
          ownedFiles: installed.ownedFiles,
          runtimeRoot: installed.runtimeRoot,
          pythonPackages: installed.pythonPackages,
          pth: installed.pth,
          artifactRoot: dirname(artifact),
          artifacts: [artifact],
          dependencyOwners: [],
          rootInstalled: false,
          latestHealth: { status: 'unknown', detail: '等待检查' },
          lastOperation: `install:${operation.id}`,
        },
      }
    }
    if (item.type === 'plugin') {
      const manager = this.pluginManager()
      if (typeof manager?.installBundle !== 'function') {
        throw new CapabilityError('dsh-capability-missing', 'DSH 未提供 pluginManager.installBundle。')
      }
      const old = this.ledger.get(item.id)
      await this.ledger.appendIntent(operation.id, {
        kind: 'plugin-install',
        itemId: item.id,
        packageName: item.install.packageName,
        targetVersion: item.version,
        beforeVersion: old?.version ?? null,
      })
      const hasClient = inspectPluginHasClient(bytes)
      const result = await manager.installBundle(artifact, this.pluginInstallOptions(enabled))
      if (!['applied', 'restart-required', 'overridden'].includes(result?.application)) {
        throw new CapabilityError('plugin-install-failed',
          `插件安装失败：${result?.error?.diagnostic ?? result?.application ?? '无结果'}`)
      }
      await this.ledger.addStep(operation.id, { step: 'plugin-installed-new', itemId: item.id, result: result.application })
      return {
        entry: {
          id: item.id,
          type: item.type,
          version: item.version,
          enabled,
          source: 'intranet',
          manifest: serializableItem(item),
          ownedFiles: [{
            path: basename(artifact),
            bytes: bytes.byteLength,
            sha256: item.artifact.sha256,
          }],
          runtimeRoot: dirname(artifact),
          artifacts: [artifact],
          dependencyOwners: [],
          rootInstalled: false,
          latestHealth: {
            status: result.application === 'restart-required' ? 'restart-required' : 'unknown',
            detail: result.application === 'restart-required' ? '插件已保存，等待重启' : '等待自动检查',
          },
          lastOperation: `install:${operation.id}`,
          bundle: {
            application: result.application,
            restartReason: result.restartReason ?? null,
            ...(typeof hasClient === 'boolean' ? { hasClient } : {}),
          },
        },
      }
    }
    throw new CapabilityError('unsupported-type', `不支持的能力类型：${item.type}`)
  }

  async runChecks(item, entry) {
    return await runCapabilityChecks(this, item, entry)
  }

  async runDisabledChecks(item, entry) {
    return await checksRunDisabledChecks(this, item, entry)
  }

  async checkPluginBundle(item, entry) {
    return await checksCheckPluginBundle(this, item, entry)
  }

  async workspaceDependencies() {
    return await checksWorkspaceDependencies(this)
  }

  async executeTool(name, args, signal, purpose) {
    return await checksExecuteTool(this, name, args, signal, purpose)
  }

  async pythonImport(runtime, module) {
    return await checksPythonImport(runtime, module)
  }

  async pythonKnownSafe(runtime, name) {
    return await checksPythonKnownSafe(runtime, name)
  }

  async diagnose(item, operation) {
    const entry = this.ledger.get(item.id)
    if (entry === undefined) throw new CapabilityError('not-installed', '该能力尚未安装。')
    this.transition(operation, 'running', '运行有界检查', { progress: 0.45 })
    const health = await this.runChecks(item, entry)
    entry.latestHealth = health
    await this.ledger.write()
    if (health.status === 'disabled') {
      return {
        status: 'ready',
        phase: '已停用',
        activation: 'disabled',
        output: health,
        log: health.detail,
      }
    }
    if (health.status === 'ready' || health.status === 'restart-required') {
      return {
        status: health.status,
        phase: health.status === 'ready' ? '检查通过' : '等待重启',
        activation: health.status,
        output: health,
        log: health.detail,
      }
    }
    if (entry.legacy === true) {
      throw new CapabilityError('legacy-repair-required', `旧版安装已检测但不盲目重装：${health.detail}`)
    }
    const artifact = entry.artifacts?.[0]
    if (artifact === undefined || item.type === 'composite') {
      throw new CapabilityError('repair-unavailable', `${health.detail}；没有可用于自动修复的本地制品。`)
    }
    const bytes = await readFile(artifact)
    const before = this.ledger.snapshot()
    const journal = await this.ledger.begin({
      operationId: operation.id,
      action: 'repair',
      itemId: item.id,
      beforeVersion: entry.version,
      targetVersion: entry.version,
    })
    try {
      if (item.type === 'skill') {
        const repaired = await installSkill({
          item,
          bytes,
          dataRoot: this.dataRoot,
          dshHome: this.home,
          operationId: operation.id,
          beforeMutation: async intent => {
            await this.ledger.appendIntent(operation.id, { ...intent, itemId: item.id })
          },
        })
        this.ledger.get(item.id).ownedFiles = repaired.ownedFiles
        this.ledger.get(item.id).runtimeRoot = repaired.runtimeRoot
      } else if (item.type === 'python') {
        const runtime = await this.workspaceDependencies()
        const repaired = await installPython({
          item,
          bytes,
          dataRoot: this.dataRoot,
          pythonPackages: runtime.pythonPackages,
          operationId: operation.id,
          beforeMutation: async intent => {
            await this.ledger.appendIntent(operation.id, { ...intent, itemId: item.id })
          },
        })
        this.ledger.get(item.id).pythonPackages = repaired.pythonPackages
        this.ledger.get(item.id).runtimeRoot = repaired.runtimeRoot
        this.ledger.get(item.id).pth = repaired.pth
      } else {
        throw new CapabilityError('restart-required', `${health.detail}；插件修复需要重启后重新检查。`)
      }
      const repairedHealth = await this.runChecks(item, this.ledger.get(item.id))
      if (!['ready', 'disabled'].includes(repairedHealth.status)) {
        throw new CapabilityError('repair-check-failed', repairedHealth.detail)
      }
      this.ledger.get(item.id).latestHealth = repairedHealth
      await this.fault('child-repaired', { itemId: item.id, version: item.version })
      await this.ledger.commit(operation.id)
      return {
        status: 'ready',
        phase: '修复完成',
        activation: 'applied',
        output: repairedHealth,
        log: '使用本地缓存制品完成修复，并再次通过自动检查。',
      }
    } catch (error) {
      if (error?.simulatedCrash === true) {
        this.recoveryRequired = true
        this.recoveryMessages.push(`${operation.id}: 模拟进程在修复中途退出`)
        throw error
      }
      try {
        await this.rollbackJournalIntents(await this.latestJournal(operation.id))
        this.ledger.restore(before)
        await this.ledger.write()
        await this.resyncSkillsAfterRollback(await this.latestJournal(operation.id))
        await this.ledger.updateJournal(operation.id, { phase: 'rolled-back', failure: messageOf(error) })
        await this.ledger.close(operation.id)
      } catch (rollbackError) {
        this.recoveryRequired = true
        const message = `修复失败，且回滚无法完整证明：${messageOf(rollbackError)}`
        this.recoveryMessages.push(`${operation.id}: ${message}`)
        await this.ledger.updateJournal(operation.id, {
          phase: 'recovery-required',
          recoveryRequired: true,
          failure: messageOf(error),
          rollbackFailure: messageOf(rollbackError),
        }).catch(() => undefined)
        throw new CapabilityError('rollback-incomplete', `${messageOf(error)}；${message}`)
      }
      throw error
    }
  }

  async uninstall(item, operation) {
    const entry = this.ledger.get(item.id)
    if (entry === undefined) {
      return { status: 'ready', phase: '未安装', activation: 'removed', output: {}, log: '本机账本没有该能力。' }
    }
    if (entry.preexisting === true) {
      throw new CapabilityError('preexisting-preserved', '该安装来自能力中心之前的环境，已保留，不由能力中心移除。')
    }
    if ((entry.dependencyOwners ?? []).length > 0) {
      if (entry.rootInstalled === true) {
        const before = entry.dependencyOwners
        entry.rootInstalled = false
        await this.ledger.write()
        return {
          status: 'ready',
          phase: '直接引用已移除',
          activation: 'retained',
          output: { retainedFor: before },
          log: '该能力仍被组合能力使用，因此保留文件和依赖记录。',
        }
      }
      throw new CapabilityError('dependency-in-use', `该能力仍被 ${entry.dependencyOwners.join('、')} 使用。`)
    }
    const plan = planCapabilitiesFromStored(this.ledger, item.id)
    const journal = await this.ledger.begin({
      operationId: operation.id,
      action: 'uninstall',
      itemId: item.id,
      beforeVersion: entry.version,
    })
    let restartRequired = false
    const retiredRuntimes=[]
    try {
      for (const current of [...plan].reverse()) {
        const owned = this.ledger.get(current.id)
        if (owned === undefined) continue
        if (current.id !== item.id) {
          owned.dependencyOwners = (owned.dependencyOwners ?? []).filter(owner => owner !== item.id)
          if (owned.dependencyOwners.length > 0 || owned.rootInstalled === true) continue
        }
        if (owned.preexisting === true) {
          if (current.type === 'skill') this.unregisterSkill(current.id)
          delete this.ledger.value.entries[current.id]
          await this.ledger.addStep(operation.id, {
            step: 'preexisting-reference-released',
            itemId: current.id,
          })
          continue
        }
        for (const dependency of current.dependencies ?? []) {
          const child = this.ledger.get(dependency.id)
          if (child === undefined) continue
          child.dependencyOwners = (child.dependencyOwners ?? []).filter(owner => owner !== current.id)
        }
        this.transition(operation, 'running', `卸载 ${current.name}`, { progress: 0.3 })
        const result = await this.uninstallOne(current, owned, operation)
        if(owned.auxRuntime&&!result.restartRequired)retiredRuntimes.push({itemId:owned.id,version:owned.version,operationId:owned.auxRuntime.operationId})
        if (result.restartRequired) restartRequired = true
        delete this.ledger.value.entries[current.id]
        this.ledger.markMigrationTombstone(current.id, {
          type: current.type,
          version: owned.version,
          operationId: operation.id,
        })
        await this.ledger.addStep(operation.id, { step: `${current.type}-uninstalled`, itemId: current.id })
      }
      await this.ledger.commit(operation.id)
      await this.syncAllSkills()
      for(const runtime of retiredRuntimes)await removeRuntime(this.dataRoot,runtime).catch(()=>undefined)
      return {
        status: restartRequired ? 'restart-required' : 'ready',
        phase: restartRequired ? '已卸载，等待重启' : '卸载完成',
        activation: restartRequired ? 'restart-required' : 'removed',
        output: { removed: plan.map(current => current.id) },
        log: restartRequired
          ? '插件配置已移除；重启前旧运行态可能仍存在。'
          : '受管文件与依赖引用已安全移除。',
      }
    } catch (error) {
      if (error?.simulatedCrash === true) {
        this.recoveryRequired = true
        this.recoveryMessages.push(`${operation.id}: 模拟进程在卸载中途退出`)
        throw error
      }
      const journal = await this.latestJournal(operation.id).catch(() => undefined)
      try {
        if (journal !== undefined) await this.rollbackJournalIntents(journal)
        this.ledger.restore(journal?.beforeLedger ?? this.ledger.snapshot())
        await this.ledger.write()
        if (journal !== undefined) await this.resyncSkillsAfterRollback(journal)
        if (journal !== undefined) await this.ledger.close(operation.id)
      } catch (rollbackError) {
        this.recoveryRequired = true
        const message = `卸载失败，且回滚无法完整证明：${messageOf(rollbackError)}`
        this.recoveryMessages.push(`${operation.id}: ${message}`)
        await this.ledger.updateJournal(operation.id, {
          phase: 'recovery-required',
          recoveryRequired: true,
          failure: messageOf(error),
          rollbackFailure: messageOf(rollbackError),
        }).catch(() => undefined)
        throw new CapabilityError('rollback-incomplete', `${messageOf(error)}；${message}`)
      }
      throw error
    }
  }

  async uninstallOne(item, entry, operation) {
    if (item.type === 'skill') {
      this.unregisterSkill(item.id)
      const target = await this.resolveSkillRoot(entry)
      const removed = join(this.dataRoot, 'removed', `${item.id}-${operation.id}`)
      await this.ledger.appendIntent(operation.id, {
        kind: 'skill-uninstall',
        itemId: item.id,
        target,
        removed,
      })
      await removeOwnedTree({
        root: target,
        records: entry.ownedFiles,
        dataRoot: this.dataRoot,
        itemId: item.id,
        operationId: operation.id,
      })
      await this.fault('capability-uninstalled', { itemId: item.id })
      return { restartRequired: false }
    }
    if (item.type === 'python') {
      if (entry.legacy === true) {
        if (typeof entry.pythonPackages !== 'string') {
          throw new CapabilityError('legacy-receipt-incomplete', '旧版 Python 回执缺少 pythonPackages，已保留现场。')
        }
        const removed = join(this.dataRoot, 'removed', `${item.id}-${operation.id}`)
        await this.ledger.appendIntent(operation.id, {
          kind: 'legacy-python-uninstall',
          itemId: item.id,
          root: entry.pythonPackages,
          removed,
          records: entry.ownedFiles.map(record => record.path),
        })
        await moveVerifiedFiles({
          root: entry.pythonPackages,
          records: entry.ownedFiles,
          dataRoot: this.dataRoot,
          itemId: item.id,
          operationId: operation.id,
        })
      } else {
        const runtime = await this.workspaceDependencies()
        const pth = join(runtime.pythonPackages, `dsh-cc-${item.id}.pth`)
        let previousPth
        try {
          previousPth = await readFile(pth, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT' || entry.enabled !== false) throw error
        }
        const removed = join(this.dataRoot, 'removed', `${item.id}-${operation.id}`)
        await this.ledger.appendIntent(operation.id, {
          kind: 'python-uninstall',
          itemId: item.id,
          pth,
          previousPth,
          runtimeRoot: entry.runtimeRoot,
          removed,
        })
        await uninstallPython({
          item,
          entry,
          dataRoot: this.dataRoot,
          pythonPackages: runtime.pythonPackages,
          operationId: operation.id,
        })
      }
      await this.fault('capability-uninstalled', { itemId: item.id })
      return { restartRequired: false }
    }
    if (item.type === 'plugin') {
      const manager = this.pluginManager()
      if (entry.legacy === true || entry.preexisting === true) {
        throw new CapabilityError('preexisting-preserved', '该插件来自旧环境，能力中心保留其安装。')
      }
      const currentBundles = typeof manager?.listBundles === 'function'
        ? await manager.listBundles().catch(() => undefined)
        : undefined
      const stillInstalled = Array.isArray(currentBundles)
        ? currentBundles.some(candidate => candidate?.name === item.install.packageName && candidate?.installed === true && candidate?.availability !== 'missing')
        : true
      if (!stillInstalled) {
        await this.fault('capability-uninstalled', { itemId: item.id })
        return { restartRequired: false }
      }
      if (typeof entry.artifacts?.[0] !== 'string') {
        throw new CapabilityError('previous-artifact-missing', '插件旧版缓存缺失，无法在失败时恢复，拒绝卸载。')
      }
      await this.ledger.appendIntent(operation.id, {
        kind: 'plugin-remove',
        itemId: item.id,
        packageName: item.install.packageName,
        beforeVersion: entry.version,
        beforeEnabled: entry.enabled !== false,
        beforeArchive: entry.artifacts[0],
      })
      const result = await manager.removeBundle(item.install.packageName)
      if (!['applied', 'restart-required'].includes(result?.application)) {
        throw new CapabilityError('plugin-uninstall-failed', `插件卸载失败：${result?.error?.diagnostic ?? result?.application}`)
      }
      await this.fault('capability-uninstalled', { itemId: item.id })
      return { restartRequired: result.application === 'restart-required' }
    }
    if (item.type === 'composite') return { restartRequired: false }
    throw new CapabilityError('unsupported-type', '不支持的能力类型。')
  }

  async prepareTrial(serverUrl, itemId, requestId, source, origin) {
    if (this.disposed || !this.acceptingWork) {
      throw new CapabilityError('disposed', '能力中心核心正在关闭或切换。')
    }
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
      throw new CapabilityError('invalid-request', '试用请求 ID 无效。')
    }
    if (typeof source !== 'string' || source.length > 200 || typeof origin !== 'string' || origin.length > 300) {
      throw new CapabilityError('invalid-request', '试用来源信息无效。')
    }
    const dedupKey = `${requestId}\0${itemId}\0${source}\0${origin}`
    if (this.trials.has(dedupKey)) return this.trials.get(dedupKey)
    if ([...this.trials.keys()].some(key => key.startsWith(`${requestId}\0`))) {
      throw new CapabilityError('duplicate-request', '该试用请求已经使用。')
    }
    let online
    try { online = await this.catalog(serverUrl) } catch { online = undefined }
    const managed = this.ledger.get(itemId)
    const onlineItem = online?.items.find(candidate => candidate.id === itemId)
    const item = managed === undefined
      ? onlineItem
      : localDisplayItem(managed)
    if (item === undefined) throw new CapabilityError('unknown-item', '没有可用的试用定义。')
    if (item.hidden === true) {
      throw new CapabilityError(
        'component-only',
        '隐藏组件不能单独试用。',
      )
    }
    const entry = this.ledger.get(itemId)
    const state = await this.quickState(item, entry)
    if (!state.ready) throw new CapabilityError('not-ready', state.detail || '能力尚未通过检查。')
    const effectiveTrial = onlineItem?.trial ?? item.trial
    if (effectiveTrial?.enabled === false) {
      throw new CapabilityError('trial-disabled', '该能力当前未开放去使用入口。')
    }
    const prompt = effectiveTrial?.prompt
    if (typeof prompt !== 'string' || prompt.trim() === '' || prompt.length > MAX_PROMPT_LENGTH
      || prompt.includes('\0')) {
      throw new CapabilityError('invalid-trial', '试用提示词未通过长度与内容检查。')
    }
    const result = {
      requestId,
      itemId,
      prompt,
      origin,
      source,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    }
    this.trials.set(dedupKey, result)
    if (this.trials.size > 100) this.trials.delete(this.trials.keys().next().value)
    return result
  }

  getOperation(id) {
    const operation = this.operations.get(id)
    if (operation === undefined) throw new CapabilityError('unknown-operation', '找不到该操作。')
    return this.publicOperation(operation)
  }

  async waitForOperation(id) {
    const operation = this.operations.get(id)
    if (operation === undefined) throw new CapabilityError('unknown-operation', '找不到该操作。')
    await operation.done
    return this.publicOperation(operation)
  }

  subscribeOperation(id, listener) {
    let listeners = this.operationListeners.get(id)
    if (!listeners) {
      listeners = new Set()
      this.operationListeners.set(id, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.operationListeners.delete(id)
    }
  }

  emitOperation(operation) {
    const listeners = this.operationListeners.get(operation.id)
    if (!listeners || listeners.size === 0) return
    const snapshot = this.publicOperation(operation)
    for (const listener of [...listeners]) {
      try { listener(snapshot) } catch { /* Ignore disconnected listener errors. */ }
    }
    if (snapshot.terminal) this.operationListeners.delete(operation.id)
  }

  transition(operation, status, phase, extra = {}) {
    if (status === 'running' && operation.phase !== phase) {
      operation.logs.push({ at: new Date().toISOString(), message: phase })
      if (operation.logs.length > 100) operation.logs.splice(0, operation.logs.length - 100)
    }
    Object.assign(operation, extra, { status, phase, updatedAt: new Date().toISOString() })
    this.emitOperation(operation)
  }

  log(operation, message) {
    operation.logs.push({ at: new Date().toISOString(), message })
    if (operation.logs.length > 100) operation.logs.splice(0, operation.logs.length - 100)
    this.emitOperation(operation)
  }

  async storageUsage() {
    return await inspectStorageUsage(this.dataRoot)
  }

  async runStorageGc() {
    const engineState = await readJson(join(this.dataRoot, 'engine-state.json'), null)
    return await collectGarbage({
      dataRoot: this.dataRoot,
      ledger: this.ledger,
      engineState,
      recoveryRequired: this.recoveryRequired,
      hasPendingActions: this.hasPendingActions(),
    })
  }

  assertNoRunningAgents(options = {}) {
    return assertNoRunningAgents(this.ctx, this.agentTracker, options)
  }

  exportProfileBackup() {
    return exportProfileBackupData(this)
  }

  async restoreProfileBackup(payload, options = {}) {
    return await restoreProfileBackupData(this, payload, options)
  }

  async diagnosticsReport() {
    return await buildDiagnosticsReport(this)
  }

  async listExternalSkills() {
    return await listPublicExternalSkills(this)
  }

  async readExternalSkill(id) {
    return await readExternalSkillItem(this, id)
  }

  async setExternalSkillEnabled(id, enabled) {
    return await setExternalSkillEnabledItem(this, id, enabled)
  }

  async deleteExternalSkill(id, confirm) {
    return await deleteExternalSkillItem(this, id, confirm)
  }

  async importExternalSkillZip(zipBytes, options) {
    return await importExternalSkillZipItem(this, zipBytes, options)
  }

  publicOperation(operation) {
    return {
      id: operation.id,
      action: operation.action,
      itemId: operation.itemId,
      status: operation.status,
      terminal: TERMINAL.has(operation.status),
      phase: operation.phase,
      progress: operation.progress,
      activation: operation.activation,
      error: operation.error,
      output: operation.output,
      logs: operation.logs.map(entry => ({ ...entry })),
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
    }
  }

  async currentBootstrapVersion() {
    if (typeof this.runtime.bootstrapVersion === 'string' && VERSION_PATTERN.test(this.runtime.bootstrapVersion)) {
      return this.runtime.bootstrapVersion
    }
    const manager = this.pluginManager()
    if (typeof manager?.listBundles === 'function') {
      try {
        const bundles = await manager.listBundles()
        const match = Array.isArray(bundles)
          ? bundles.find(candidate => candidate?.name === 'dsh-cc-bootstrap' && candidate?.installed === true)
          : undefined
        if (typeof match?.version === 'string' && VERSION_PATTERN.test(match.version)) {
          return match.version
        }
      } catch {
        // Ignore host listing errors when probing bootstrap version.
      }
    }
    return null
  }

  async checkBootstrapUpdate(serverUrl, { force = false } = {}) {
    if (typeof serverUrl !== 'string' || serverUrl.trim() === '') return null
    if (typeof this.runtime.http?.readBoundedUrl !== 'function') return null
    const currentVersion = await this.currentBootstrapVersion()
    const source = normalizeServerUrl(serverUrl)
    let cached = this.bootstrapUpdateCache.get(source)
    if (force || !cached || Date.now() - cached.at > 15 * 60_000) {
      try {
        const indexUrl = new URL('bootstrap-index.json', source)
        const response = await this.runtime.http.readBoundedUrl(indexUrl, {
          timeoutMs: 10_000,
          maxBytes: 256 * 1024,
          headers: { accept: 'application/json' },
        })
        const parsed = JSON.parse(response.body.toString('utf8'))
        const packages = Array.isArray(parsed?.packages) ? parsed.packages : []
        const latest = packages
          .filter(pkg => (
            pkg && typeof pkg === 'object'
            && typeof pkg.name === 'string'
            && /^dsh-cc-bootstrap-[0-9A-Za-z.-]+\.tgz$/u.test(pkg.name)
            && typeof pkg.version === 'string'
            && VERSION_PATTERN.test(pkg.version)
            && Number.isSafeInteger(pkg.bytes) && pkg.bytes > 0
          ))
          .sort((left, right) => compareVersions(right.version, left.version))[0] ?? null
        cached = { at: Date.now(), value: latest }
        if (this.bootstrapUpdateCache.size >= MAX_CORE_UPDATE_CACHE && !this.bootstrapUpdateCache.has(source)) {
          this.bootstrapUpdateCache.delete(this.bootstrapUpdateCache.keys().next().value)
        }
        this.bootstrapUpdateCache.set(source, cached)
      } catch {
        // Retain last confirmed bootstrap package metadata.
      }
    }
    const latest = cached?.value ?? null
    const latestVersion = latest?.version ?? null
    const updateAvailable = Boolean(
      latestVersion !== null
      && currentVersion !== null
      && compareVersions(latestVersion, currentVersion) > 0,
    )
    return {
      currentVersion,
      latestVersion,
      updateAvailable,
      packageName: latest?.name ?? null,
      bytes: latest?.bytes ?? null,
      downloadUrl: latest ? new URL(`bootstrap/${latest.name}`, source).href : null,
    }
  }

  async checkCenterUpdate(serverUrl, { force = true } = {}) {
    const localCore = typeof this.runtime.coreStatus === 'function'
      ? await this.runtime.coreStatus()
      : await this.coreStatus()
    const activeVersion = localCore.activeVersion ?? this.version
    const pendingVersion = localCore.pending?.version ?? null
    const source = typeof serverUrl === 'string' && serverUrl.trim() !== ''
      ? normalizeServerUrl(serverUrl)
      : ''
    let coreResult = null
    let coreError = null
    if (source !== '' && typeof this.runtime.coreCheck === 'function') {
      let cached = this.coreUpdateCache.get(source)
      if (force || !cached || Date.now() - cached.at > 15 * 60_000) {
        try {
          cached = { at: Date.now(), value: await this.runtime.coreCheck(source) }
          if (this.coreUpdateCache.size >= MAX_CORE_UPDATE_CACHE && !this.coreUpdateCache.has(source)) {
            this.coreUpdateCache.delete(this.coreUpdateCache.keys().next().value)
          }
          this.coreUpdateCache.set(source, cached)
        } catch (error) {
          coreError = error
        }
      }
      coreResult = cached?.value ?? null
    }
    const bootstrapResult = source !== ''
      ? await this.checkBootstrapUpdate(source, { force })
      : null
    if (coreError !== null && coreResult === null && bootstrapResult?.latestVersion === null) {
      throw coreError
    }
    const coreLatest = coreResult?.latestVersion ?? null
    const coreUpdateAvailable = coreLatest !== null && compareVersions(coreLatest, activeVersion) > 0
    const bootstrapLatest = bootstrapResult?.latestVersion ?? null
    const bootstrapUpdateAvailable = bootstrapResult?.updateAvailable === true
    let updateKind = null
    let latestVersion = coreLatest
    let updateAvailable = false
    if (bootstrapUpdateAvailable && (!coreUpdateAvailable || compareVersions(bootstrapLatest, coreLatest) >= 0)) {
      updateKind = 'bootstrap'
      latestVersion = bootstrapLatest
      updateAvailable = true
    } else if (coreUpdateAvailable) {
      updateKind = 'core'
      latestVersion = coreLatest
      updateAvailable = true
    } else if (bootstrapLatest !== null && (latestVersion === null || compareVersions(bootstrapLatest, latestVersion) > 0)) {
      latestVersion = bootstrapLatest
    }
    return {
      currentVersion: activeVersion,
      activeVersion,
      bootstrapVersion: bootstrapResult?.currentVersion ?? localCore.bootstrapVersion ?? null,
      pendingVersion,
      latestVersion,
      updateAvailable,
      updateKind,
      downloadUrl: updateKind === 'bootstrap' ? (bootstrapResult?.downloadUrl ?? null) : null,
      core: coreResult,
      bootstrap: bootstrapResult,
    }
  }

  async prepareBootstrapUpgrade(serverUrl, expectedVersion) {
    if (this.disposed || !this.acceptingWork) {
      throw Object.assign(new CapabilityError('disposed', '能力中心正在关闭或切换。'), { status: 409 })
    }
    if (this.hasPendingActions()) {
      throw Object.assign(new CapabilityError('busy', '请等待当前能力安装或更新完成后再更新能力中心。'), { status: 409 })
    }
    this.assertNoRunningAgents({ actionLabel: '更新能力中心' })
    const manager = this.pluginManager()
    if (typeof manager?.removeBundle !== 'function' || typeof manager?.installBundle !== 'function') {
      throw Object.assign(
        new CapabilityError('dsh-capability-missing', '当前 DSH 未提供插件更新接口，请在 DSH 插件页粘贴能力中心地址更新。'),
        { status: 501 },
      )
    }
    const info = await this.checkBootstrapUpdate(serverUrl, { force: true })
    if (!info?.updateAvailable || !info.downloadUrl || !info.packageName || !info.latestVersion) {
      throw Object.assign(new CapabilityError('not-newer', '当前能力中心已是最新版本。'), { status: 409 })
    }
    if (typeof expectedVersion === 'string' && expectedVersion !== '' && info.latestVersion !== expectedVersion) {
      throw Object.assign(
        new CapabilityError('version-mismatch', `服务器最新版本已变为 v${info.latestVersion}，请刷新后重试。`),
        { status: 409 },
      )
    }
    const source = normalizeServerUrl(serverUrl)
    const downloadUrl = new URL(info.downloadUrl)
    if (downloadUrl.origin !== new URL(source).origin) {
      throw Object.assign(new CapabilityError('cross-origin-artifact', '能力中心更新包必须来自同一分发服务器。'), { status: 400 })
    }
    const response = await this.runtime.http.readBoundedUrl(downloadUrl, {
      timeoutMs: 60_000,
      maxBytes: 64 * 1024 * 1024,
      headers: { accept: 'application/octet-stream' },
    })
    const bytes = response.body
    if (info.bytes !== null && bytes.byteLength !== info.bytes) {
      throw Object.assign(new CapabilityError('size-mismatch', '下载的更新包大小与索引不一致。'), { status: 502 })
    }
    let pkg
    try {
      const entries = parseTarGz(bytes)
      const manifestEntry = entries.find(entry => entry.path.replace(/^\.\//u, '') === 'package/package.json')
      if (!manifestEntry) throw new Error('missing package.json')
      pkg = JSON.parse(manifestEntry.body.toString('utf8'))
    } catch {
      throw Object.assign(new CapabilityError('invalid-archive', '能力中心更新包结构无效。'), { status: 502 })
    }
    if (pkg?.name !== 'dsh-cc-bootstrap' || pkg?.version !== info.latestVersion) {
      throw Object.assign(new CapabilityError('invalid-archive', '能力中心更新包身份或版本与索引不符。'), { status: 502 })
    }
    if (typeof pkg?.engines?.dsh === 'string' && !satisfies(this.hostEnv.version, pkg.engines.dsh)) {
      throw Object.assign(
        new CapabilityError('incompatible', `新版本 v${info.latestVersion} 不兼容当前 DSH（${this.hostEnv.version}）。`),
        { status: 409 },
      )
    }
    const stagingDir = join(this.dataRoot, 'bootstrap-staging')
    await mkdir(stagingDir, { recursive: true, mode: 0o700 })
    const stagedPath = join(stagingDir, info.packageName)
    await writeFile(stagedPath, bytes, { mode: 0o600 })
    const installOptions = this.pluginInstallOptions(true)
    const logger = this.ctx.logger
    return {
      version: info.latestVersion,
      packageUrl: downloadUrl.href,
      stagedPath,
      apply: async () => {
        try {
          const removed = await manager.removeBundle('dsh-cc-bootstrap')
          if (!['applied', 'restart-required'].includes(removed?.application)) {
            logger?.warn?.('能力中心移除旧版引导包失败', removed)
            return
          }
          const installed = await manager.installBundle(stagedPath, installOptions)
          if (!['applied', 'restart-required', 'overridden'].includes(installed?.application)) {
            logger?.warn?.('能力中心安装新版引导包失败', installed)
          }
        } catch (error) {
          logger?.warn?.('能力中心自动升级失败', error)
        }
      },
    }
  }

  async coreStatus() {
    const state = await readJson(join(this.dataRoot, 'engine-state.json'), {})
    const clientLiveSync = await this.hostSupportsClientLiveSync()
    const bootstrapVersion = await this.currentBootstrapVersion()
    return {
      ...state,
      activeVersion: this.version,
      bootstrapVersion,
      ready: true,
      protocolVersion: 1,
      targetDsh: this.hostEnv.version,
      recoveryRequired: this.recoveryRequired,
      recoveryMessages: this.recoveryMessages,
      refreshBridge: {
        ...(this.runtime.refreshBridge ?? {}),
        clientLiveSync,
      },
    }
  }

  async updateSummary(serverUrl, {force=true,configure=true}={}) {
    if(configure) await this.configureCatalog(serverUrl)
    if (!this.hasPendingActions() && !this.recoveryRequired) {
      await this.reconcilePluginEnabledStates().catch(() => undefined)
    }
    const center = await this.checkCenterUpdate(serverUrl, { force }).catch(async () => {
      const localCore = typeof this.runtime.coreStatus === 'function'
        ? await this.runtime.coreStatus()
        : await this.coreStatus()
      return {
        activeVersion: localCore.activeVersion ?? this.version,
        bootstrapVersion: localCore.bootstrapVersion ?? null,
        pendingVersion: localCore.pending?.version ?? null,
        latestVersion: null,
        updateAvailable: false,
        updateKind: null,
        downloadUrl: null,
      }
    })
    const core = {
      activeVersion: center.activeVersion,
      bootstrapVersion: center.bootstrapVersion,
      pendingVersion: center.pendingVersion,
      latestVersion: center.latestVersion,
      updateAvailable: center.updateAvailable,
      updateKind: center.updateKind,
      downloadUrl: center.downloadUrl,
    }

    const items = {}
    let snapshot={}
    if (typeof serverUrl === 'string' && serverUrl.trim() !== '') {
      try { await this.catalog(serverUrl,{force}) } catch { /* Last-good snapshot remains. */ }
      snapshot=await this.catalogSync.snapshot(serverUrl)
      const online=snapshot.catalog
      if(online){
        for (const entry of this.ledger.list()) {
          const candidate = online.items.find(item => item.id === entry.id)
          if (candidate === undefined) continue
          const local = localDisplayItem(entry)
          if (candidate.hidden === true || local.hidden === true || compatibilityError({ ...candidate, compatibility: { ...candidate.compatibility, python: undefined } }, { dsh: this.hostEnv.version })) continue
          const updateAvailable = compareVersions(candidate.version, entry.version) > 0
          if (!updateAvailable) continue
          items[entry.id] = {
            name: candidate.name,
            installedVersion: entry.version,
            latestVersion: candidate.version,
            updateAvailable: true,
          }
        }
      }
    }
    const unread=(snapshot.unread??[]).filter(id=>!this.ledger.get(id))
    const revoked=(snapshot.catalog?.revocations??[]).filter(v=>this.ledger.get(v.id)?.version===v.version)
    return {
      attention: core.pendingVersion !== null || core.updateAvailable || Object.keys(items).length > 0 || revoked.length > 0,
      offline: !(typeof serverUrl === 'string' && serverUrl.trim() !== ''),
      core, items, unread, revoked,
      lastSyncedAt:snapshot.lastSyncedAt??null,
      stale:snapshot.stale===true,
    }
  }

  async refreshState(itemId) {
    const core = typeof this.runtime.coreStatus === 'function'
      ? await this.runtime.coreStatus()
      : await this.coreStatus()
    const plugins = {}
    let changed = false
    for (const entry of this.ledger.list()) {
      if (entry.type !== 'plugin') continue
      if (typeof itemId === 'string' && itemId !== '' && entry.id !== itemId) continue
      const item = localDisplayItem(entry)
      const health = await this.checkPluginBundle(item, {
        ...entry,
        bundle: entry.bundle === undefined ? undefined : { ...entry.bundle },
      }).catch(error => ({
        status: 'failed',
        detail: messageOf(error),
      }))
      if (health.status === 'disabled' && health.disabledBy === 'bundle' && entry.enabled !== false) {
        entry.enabled = false
        entry.latestHealth = health
        changed = true
      } else if (['ready', 'restart-required'].includes(health.status) && entry.enabled === false) {
        entry.enabled = true
        entry.latestHealth = health
        changed = true
      }
      const ready = health.status === 'ready'
      plugins[entry.id] = {
        name: item.name,
        version: entry.version,
        currentVersion: entry.version,
        enabled: entry.enabled !== false,
        healthStatus: health.status,
        ready,
        activation: health.status,
      }
    }
    if (changed) await this.ledger.write()
    return {
      core: {
        ready: core.ready === true,
        activeVersion: core.activeVersion ?? null,
        pendingVersion: core.pending?.version ?? null,
      },
      plugins,
    }
  }

  async bodyJson(req) {
    return await routerBodyJson(req)
  }

  sendJson(res, status, value) {
    routerSendJson(res, status, value)
  }

  async handle(req, res, route, url) {
    return await routeCoreRequest(this, req, res, route, url)
  }

  async dispose() {
    this.stopAcceptingWork()
    this.disposed = true
    await this.drain()
    this.agentTracker?.dispose()
    await this.telemetry?.stop().catch(() => undefined)
    this.operationListeners.clear()
    for (const dispose of this.skillDisposers.values()) dispose()
    this.skillDisposers.clear()
  }
}

function planCapabilitiesFromStored(ledger, rootId) {
  const root = ledger.get(rootId)
  if (root === undefined) throw new CapabilityError('not-installed', '账本中没有该能力。')
  const visited = new Set()
  const result = []
  function visit(entry) {
    if (visited.has(entry.id)) return
    visited.add(entry.id)
    for (const dependency of entry.manifest.dependencies ?? []) visit(ledger.get(dependency.id))
    result.push(entry.manifest)
  }
  visit(root)
  return result
}
