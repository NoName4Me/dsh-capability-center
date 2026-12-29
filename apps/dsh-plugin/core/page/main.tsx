import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  ArrowLeft,
  CircleAlert,
  CircleHelp,
  Download,
  MessageSquare,
  RefreshCw,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  Unplug,
  X,
} from "lucide-react"
import { Toaster, toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@ui/components/ui/alert-dialog"
import { Button } from "@ui/components/ui/button"
import { Input } from "@ui/components/ui/input"
import { Tabs, TabsList, TabsTrigger } from "@ui/components/ui/tabs"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@ui/components/ui/tooltip"
import { copyText } from "@ui/lib/copy"
import { compareVersions } from "@ui/lib/semver"
import { cn } from "@ui/lib/utils"
import "@ui/styles.css"

import { CapabilityCard } from "./components/CapabilityCard"
import { CapabilityDetailDialog } from "./components/CapabilityDetailDialog"
import { ExternalSkillsSection } from "./components/ExternalSkillsSection"
import { FeedbackDialog } from "./components/FeedbackDialog"
import { SettingsDialog } from "./components/SettingsDialog"
import { StatusBanners } from "./components/StatusBanners"
import { useHostTheme } from "./hooks/useHostTheme"
import {
  ADVANCED_MODE_KEY,
  AI_FILTER_KEY,
  CLIENT_SYNC_STATE,
  CONFIGURABLE_PLUGINS,
  DRAFT_ACK_TIMEOUT_MS,
  GET_CLIENT_SYNC_STATE,
  GET_CONFIGURABLE_PLUGINS,
  OFFLINE_STORAGE_KEY,
  OPEN_DRAFT,
  OPEN_DRAFT_ACK,
  OPEN_PLUGIN_CONFIG,
  PLUGIN_REFRESH_CLEARED,
  RELOAD_DSH,
  RETRY_CLIENT_SYNC,
  STORAGE_KEY,
  UPDATES_CHANGED,
  baseTypeFilters,
  statusFilters,
  type Action,
  type AiSearchState,
  type Capability,
  type ClientSyncState,
  type CoreCheck,
  type CoreStatus,
  type DraftAttempt,
  type ExternalSkill,
  type LocalState,
  type Operation,
  type ProfileBackup,
  type ProfileRestoreResult,
  type RequiredRefresh,
  type RequiredRefreshBridge,
  type RuntimeConfig,
  type StatusFilter,
  type StatusPayload,
  type StorageUsage,
  type TypeFilter,
  type UpdateSummary,
} from "./types"
import { formatBytes } from "@ui/lib/format"
import {
  buildFeedbackTemplate,
  devDistributionUrl,
  hasCapabilityUpdate,
  isUpdateAvailable,
  matchesScenario,
  matchesStatus as matchStatusFilter,
  matchesType,
  readRequiredRefreshes,
  requestJson,
  searchScore,
  writeRequiredRefreshes,
} from "./utils"

function App() {
  const theme = useHostTheme()
  const [ready, setReady] = useState(false)
  const [catalog, setCatalog] = useState<Capability[]>([])
  const [localStates, setLocalStates] = useState<Record<string, LocalState>>({})
  const [updates, setUpdates] = useState<UpdateSummary>({})
  const [online, setOnline] = useState(false)
  const [onlineError, setOnlineError] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [defaultServerUrl, setDefaultServerUrl] = useState(() => devDistributionUrl() || "")
  const [serverUrl, setServerUrl] = useState(() => (localStorage.getItem(STORAGE_KEY) || "").trim() || devDistributionUrl() || "")
  const [draftServerUrl, setDraftServerUrl] = useState("")
  const [advancedMode, setAdvancedMode] = useState(() => {
    try {
      return localStorage.getItem(ADVANCED_MODE_KEY) === "true"
    } catch {
      return false
    }
  })
  const [configurablePackages, setConfigurablePackages] = useState<Set<string>>(() => new Set())
  const [activeView, setActiveView] = useState<"catalog" | "external-skills">("catalog")
  const [externalSkills, setExternalSkills] = useState<ExternalSkill[]>([])
  const [externalSkillsLoading, setExternalSkillsLoading] = useState(false)
  const [externalSkillsError, setExternalSkillsError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [scenarioFilter, setScenarioFilter] = useState<string>("all")
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [aiFilter, setAiFilter] = useState(() => {
    try {
      return sessionStorage.getItem(AI_FILTER_KEY) === "true"
    } catch {
      return false
    }
  })
  const [aiHelpOpen, setAiHelpOpen] = useState(false)
  const [aiSearch, setAiSearch] = useState<AiSearchState>({ query: "", status: "idle", ids: [] })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsError, setSettingsError] = useState("")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [uninstallTarget, setUninstallTarget] = useState<Capability | null>(null)
  const [restoreConfirm, setRestoreConfirm] = useState<{
    backup: unknown
    toInstallCount: number
    toToggleCount: number
    matchedCount: number
    unavailableCount: number
  } | null>(null)
  const [operations, setOperations] = useState<Record<string, Operation>>({})
  const [batchUpdating, setBatchUpdating] = useState(false)
  const [core, setCore] = useState<CoreStatus | null>(null)
  const [coreCheck, setCoreCheck] = useState<CoreCheck | null>(null)
  const [coreBusy, setCoreBusy] = useState<"check" | "stage" | "activate" | "bootstrap" | null>(null)
  const [coreError, setCoreError] = useState<{ title: string; detail: string } | null>(null)
  const [refreshBridge, setRefreshBridge] = useState<RequiredRefreshBridge>({})
  const [clientSync, setClientSync] = useState<ClientSyncState>({
    desktopShell: false,
    liveSyncSupported: false,
    syncing: false,
    failures: [],
  })
  const [refreshRequired, setRefreshRequired] = useState(readRequiredRefreshes)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [feedbackEmail, setFeedbackEmail] = useState<string | null>(null)
  const [feedbackHint, setFeedbackHint] = useState("")
  const [legacyManagerEnabled, setLegacyManagerEnabled] = useState(false)
  const [recoveryRequired, setRecoveryRequired] = useState(false)
  const [recoveryMessages, setRecoveryMessages] = useState<string[]>([])
  const [resolvingRecovery, setResolvingRecovery] = useState(false)
  const [draftAttempts, setDraftAttempts] = useState<Record<string, DraftAttempt>>({})
  const [restartPending, setRestartPending] = useState(false)
  const [restartError, setRestartError] = useState("")
  const [storage, setStorage] = useState<StorageUsage | null>(null)
  const [downloads, setDownloads] = useState<Record<string, number>>({})
  const [sortByDownloads, setSortByDownloads] = useState(false)
  const [gcBusy, setGcBusy] = useState(false)
  const [diagBusy, setDiagBusy] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)
  const [catalogResetBusy, setCatalogResetBusy] = useState(false)
  const [catalogResetConfirmOpen, setCatalogResetConfirmOpen] = useState(false)
  const pendingDrafts = useRef(new Map<string, { itemId: string; itemName: string; timer: number }>())
  const aiSearchAbort = useRef<AbortController | null>(null)
  const operationsRef = useRef(operations)
  operationsRef.current = operations
  const refreshRequiredRef = useRef(refreshRequired)
  refreshRequiredRef.current = refreshRequired
  const clientLiveSyncActive = refreshBridge.clientLiveSync === true || clientSync.liveSyncSupported
  const clientLiveSyncRef = useRef(clientLiveSyncActive)
  clientLiveSyncRef.current = clientLiveSyncActive

  const activeServerUrl = serverUrl

  function applyStatus(payload: StatusPayload) {
    setCatalog(Array.isArray(payload.catalog?.items) ? payload.catalog.items : [])
    setLocalStates(payload.localStates ?? {})
    setUpdates(payload.updates ?? {})
    if (payload.downloads) setDownloads(payload.downloads)
    setOnline(payload.online === true)
    setOnlineError(payload.onlineError ?? null)
    setPreview(payload.preview === true)
    setLegacyManagerEnabled(payload.legacyManagerEnabled === true)
    setRecoveryRequired(payload.recoveryRequired === true)
    setRecoveryMessages(payload.recoveryMessages ?? [])
    if (payload.refreshBridge) {
      setRefreshBridge({
        reload: payload.refreshBridge.reload === true,
        coreActivation: payload.refreshBridge.coreActivation === true,
        nativeRestart: payload.refreshBridge.nativeRestart === true,
        clientLiveSync: payload.refreshBridge.clientLiveSync === true,
      })
    }
    if (payload.core) setCore(previous => ({ ...previous, ...payload.core }))
    if (payload.updates?.core) {
      if (payload.updates.core.updateAvailable && payload.updates.core.latestVersion) {
        setCoreCheck({
          updateAvailable: true,
          currentVersion: payload.updates.core.activeVersion,
          latestVersion: payload.updates.core.latestVersion,
          updateKind: payload.updates.core.updateKind ?? "core",
          downloadUrl: payload.updates.core.downloadUrl ?? null,
        })
      } else {
        setCoreCheck(previous => (previous?.updateAvailable ? null : previous))
      }
    }
    setError(null)
  }

  async function loadStatus(url = activeServerUrl, background = false, force = false) {
    if (!background) setLoading(true)
    try {
      const params = new URLSearchParams()
      if (url) params.set("server", url)
      if (force) params.set("force", "1")
      const suffix = params.toString() ? `?${params.toString()}` : ""
      applyStatus(await requestJson<StatusPayload>(`/dsh-cc/api/status${suffix}`, {
        headers: { accept: "application/json" },
      }))
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (!background || catalog.length === 0) {
        setError(message)
        setCatalog([])
        setLocalStates({})
      } else {
        toast.error(`同步状态失败：${message}`)
      }
    } finally {
      if (!background) setLoading(false)
    }
  }

  async function loadCoreStatus() {
    try {
      const payload = await requestJson<CoreStatus>("/dsh-cc/api/core/status", {
        headers: { accept: "application/json" },
      })
      setCore(payload)
      if (payload.refreshBridge) {
        setRefreshBridge({
          reload: payload.refreshBridge.reload === true,
          coreActivation: payload.refreshBridge.coreActivation === true,
          nativeRestart: payload.refreshBridge.nativeRestart === true,
          clientLiveSync: payload.refreshBridge.clientLiveSync === true,
        })
      }
    } catch (cause) {
      setCore({ version: null, error: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  useEffect(() => {
    try {
      localStorage.removeItem(OFFLINE_STORAGE_KEY)
    } catch {
      // Ignore storage restriction.
    }
    let cancelled = false
    async function bootstrap() {
      try {
        const config = await requestJson<RuntimeConfig>("/dsh-cc/api/config", {
          headers: { accept: "application/json" },
        })
        if (cancelled) return
        if (config.catalogUrl) {
          setDefaultServerUrl(config.catalogUrl)
          setServerUrl(previous => previous || config.catalogUrl || "")
        }
        setFeedbackEmail(typeof config.feedbackEmail === "string" && config.feedbackEmail.trim()
          ? config.feedbackEmail.trim()
          : null)
      } catch {
        if (!cancelled) setFeedbackEmail(null)
      } finally {
        if (!cancelled) setReady(true)
      }
    }
    void bootstrap()
    return () => {
      cancelled = true
    }
  }, [])

  async function loadExternalSkills(background = false) {
    if (!background) setExternalSkillsLoading(true)
    try {
      const payload = await requestJson<{ skills?: ExternalSkill[] }>("/dsh-cc/api/external-skills", {
        headers: { accept: "application/json" },
      })
      setExternalSkills(Array.isArray(payload.skills) ? payload.skills : [])
      setExternalSkillsError(null)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (!background) setExternalSkillsError(message)
    } finally {
      if (!background) setExternalSkillsLoading(false)
    }
  }

  useEffect(() => {
    if (!ready) return
    void Promise.all([loadCoreStatus(), loadStatus(), loadExternalSkills()])
    const timer = window.setInterval(() => {
      if (![...Object.values(operationsRef.current)].some(operation => !operation.terminal)) {
        void loadStatus(activeServerUrl, true)
      }
    }, 15 * 60_000)
    return () => window.clearInterval(timer)
  }, [ready, serverUrl])

  useEffect(() => {
    aiSearchAbort.current?.abort()
    aiSearchAbort.current = null
    setAiSearch({ query: "", status: "idle", ids: [] })
  }, [activeServerUrl])

  useEffect(() => () => {
    aiSearchAbort.current?.abort()
  }, [])

  useEffect(() => {
    if (!refreshBridge.reload || clientLiveSyncActive) {
      if (refreshRequiredRef.current.size > 0) {
        setRefreshRequired(new Map())
        writeRequiredRefreshes(new Map())
      }
    }
  }, [refreshBridge.reload, clientLiveSyncActive])

  useEffect(() => {
    function handleHostMessage(event: MessageEvent<unknown>) {
      if (event.origin !== window.location.origin || event.source !== window.parent) return
      const message = event.data
      if (!message || typeof message !== "object" || !("type" in message)) return
      if (message.type === CONFIGURABLE_PLUGINS) {
        const names = "packageNames" in message && Array.isArray(message.packageNames)
          ? message.packageNames.filter((name): name is string => typeof name === "string" && name.length > 0)
          : []
        setConfigurablePackages(new Set(names))
        return
      }
      if (message.type === CLIENT_SYNC_STATE) {
        const record = message as {
          desktopShell?: unknown
          liveSyncSupported?: unknown
          syncing?: unknown
          failures?: unknown
        }
        const failures = Array.isArray(record.failures)
          ? record.failures
              .filter((entry): entry is { id: string; message: string } => (
                Boolean(entry) && typeof entry === "object"
                && typeof (entry as { id?: unknown }).id === "string"
                && typeof (entry as { message?: unknown }).message === "string"
              ))
          : []
        setClientSync({
          desktopShell: record.desktopShell === true,
          liveSyncSupported: record.liveSyncSupported === true,
          syncing: record.syncing === true,
          failures,
        })
        return
      }
      if (message.type === PLUGIN_REFRESH_CLEARED) {
        const itemId = "itemId" in message && typeof message.itemId === "string" ? message.itemId : ""
        if (itemId && refreshRequiredRef.current.has(itemId)) {
          const next = new Map(refreshRequiredRef.current)
          next.delete(itemId)
          setRefreshRequired(next)
          writeRequiredRefreshes(next)
        }
        return
      }
      if (message.type !== OPEN_DRAFT_ACK) return
      if (!("requestId" in message) || typeof message.requestId !== "string" || !("ok" in message) || typeof message.ok !== "boolean") return
      const pending = pendingDrafts.current.get(message.requestId)
      if (!pending) return
      window.clearTimeout(pending.timer)
      pendingDrafts.current.delete(message.requestId)
      if (message.ok) {
        setDraftAttempts(previous => ({
          ...previous,
          [pending.itemId]: {
            status: "success",
            message: "提示词已填入新会话，草稿尚未发送。",
          },
        }))
        setSelectedId(current => (current === pending.itemId ? null : current))
        toast.success(`已为「${pending.itemName}」打开新会话并填入引导语，确认后发送即可`)
      } else {
        const detail = "error" in message && typeof message.error === "string" ? message.error.slice(0, 240) : "宿主未创建会话。"
        setDraftAttempts(previous => ({
          ...previous,
          [pending.itemId]: { status: "error", message: detail },
        }))
        toast.error(detail)
      }
    }
    window.addEventListener("message", handleHostMessage)
    if (window.parent !== window) {
      window.parent.postMessage({ type: GET_CONFIGURABLE_PLUGINS, origin: window.location.origin }, window.location.origin)
      window.parent.postMessage({ type: GET_CLIENT_SYNC_STATE, origin: window.location.origin }, window.location.origin)
    }
    return () => window.removeEventListener("message", handleHostMessage)
  }, [])

  const publicCatalog = useMemo(
    () => catalog.filter(item => {
      if (item.hidden) return false
      return true
    }),
    [catalog],
  )

  const catalogById = useMemo(
    () => new Map(catalog.map(item => [item.id, item])),
    [catalog],
  )

  const selected = useMemo(
    () => selectedId ? publicCatalog.find(item => item.id === selectedId) ?? null : null,
    [publicCatalog, selectedId],
  )

  const availableTypeFilters = useMemo(() => {
    const hasMcp = publicCatalog.some(item => item.category === "mcp")
    const hasPython = publicCatalog.some(item => item.type === "python")
    return baseTypeFilters.filter(entry => {
      if (entry.value === "mcp" && !hasMcp && typeFilter !== "mcp") return false
      if (entry.value === "python" && !hasPython && typeFilter !== "python") return false
      return true
    })
  }, [publicCatalog, typeFilter])

  const availableScenarioFilters = useMemo(() => {
    const preferredOrder = ["文档办公", "信息检索", "图像识字", "数据处理", "效率工具"]
    const seen = new Set<string>()
    let hasUncategorized = false
    for (const item of publicCatalog) {
      if (item.scenarios && item.scenarios.length > 0) {
        for (const tag of item.scenarios) seen.add(tag)
      } else {
        hasUncategorized = true
      }
    }
    if (seen.size === 0) return [] as { value: string; label: string }[]
    const ordered = [
      ...preferredOrder.filter(tag => seen.has(tag)),
      ...[...seen].filter(tag => !preferredOrder.includes(tag)).sort((a, b) => a.localeCompare(b, "zh-CN")),
    ]
    return [
      { value: "all", label: "全部" },
      ...ordered.map(tag => ({ value: tag, label: tag })),
      ...(hasUncategorized ? [{ value: "__other__", label: "其他" }] : []),
    ]
  }, [publicCatalog])

  const statusCounts = useMemo(() => ({
    installed: publicCatalog.filter(item => Boolean(localStates[item.id]?.installed)).length,
    new: publicCatalog.filter(item => Boolean(updates.unread?.includes(item.id))).length,
    updates: publicCatalog.filter(item => hasCapabilityUpdate(item, localStates[item.id] ?? {}, online, updates)).length,
  }), [publicCatalog, localStates, updates, online])

  const updatableItems = useMemo(
    () => publicCatalog.filter(item => isUpdateAvailable(item, localStates[item.id] ?? {}, online)),
    [publicCatalog, localStates, online],
  )

  function changeQuery(next: string) {
    if (aiFilter && aiSearch.query !== "" && next.trim() !== aiSearch.query) {
      aiSearchAbort.current?.abort()
      aiSearchAbort.current = null
      setAiSearch({ query: "", status: "idle", ids: [] })
    }
    setQuery(next)
  }

  function stopAiSearch() {
    aiSearchAbort.current?.abort()
    aiSearchAbort.current = null
    setAiSearch(previous => previous.status === "loading"
      ? { query: previous.query, status: "stopped", ids: [] }
      : previous)
  }

  function clearAiSearch() {
    aiSearchAbort.current?.abort()
    aiSearchAbort.current = null
    setQuery("")
    setAiSearch({ query: "", status: "idle", ids: [] })
  }

  async function runAiSearch(event: React.FormEvent) {
    event.preventDefault()
    const submitted = query.trim()
    if (!aiFilter || submitted === "" || aiSearch.status === "loading") return

    aiSearchAbort.current?.abort()
    const controller = new AbortController()
    aiSearchAbort.current = controller
    setAiSearch({ query: submitted, status: "loading", ids: [] })
    try {
      const payload = await requestJson<{ ids?: unknown }>("/dsh-cc/api/ai-search", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-dsh-cc": "1",
        },
        body: JSON.stringify({
          query: submitted,
          serverUrl: activeServerUrl,
          localOnly: false,
        }),
        signal: controller.signal,
      })
      if (!Array.isArray(payload.ids) || !payload.ids.every(id => typeof id === "string")) {
        throw new Error("AI 筛选结果格式无效。")
      }
      if (!controller.signal.aborted) {
        setAiSearch({ query: submitted, status: "ready", ids: payload.ids })
      }
    } catch (cause) {
      if (controller.signal.aborted) return
      setAiSearch({
        query: submitted,
        status: "error",
        ids: [],
        error: cause instanceof Error ? cause.message : String(cause),
      })
    } finally {
      if (aiSearchAbort.current === controller) aiSearchAbort.current = null
    }
  }

  function changeAdvancedMode(enabled: boolean) {
    setAdvancedMode(enabled)
    if (!enabled) setTypeFilter("all")
    else setScenarioFilter("all")
    try {
      localStorage.setItem(ADVANCED_MODE_KEY, String(enabled))
    } catch {
      // Ignore storage restriction.
    }
  }

  function changeAiFilter(enabled: boolean) {
    aiSearchAbort.current?.abort()
    aiSearchAbort.current = null
    setAiFilter(enabled)
    setAiSearch({ query: "", status: "idle", ids: [] })
    try {
      sessionStorage.setItem(AI_FILTER_KEY, String(enabled))
    } catch {
      // Ignore storage restriction.
    }
  }

  function matchesStatus(item: Capability, currentStatus: StatusFilter) {
    return matchStatusFilter(item, currentStatus, localStates[item.id] ?? {}, online, updates)
  }

  const visibleItems = useMemo(() => {
    const searchQuery = query.trim()
    const normalized = searchQuery.toLocaleLowerCase("zh-CN")
    const filtered = publicCatalog.filter(item => (
      matchesScenario(item, scenarioFilter) && matchesType(item, typeFilter) && matchesStatus(item, statusFilter)
    ))
    if (!normalized) {
      if (sortByDownloads) {
        return [...filtered].sort((left, right) => (
          ((downloads[right.id] ?? 0) - (downloads[left.id] ?? 0))
          || left.name.localeCompare(right.name, "zh-CN")
        ))
      }
      if (statusFilter === "installed") {
        return [...filtered].sort((left, right) => (
          Number(hasCapabilityUpdate(right, localStates[right.id] ?? {}, online, updates))
          - Number(hasCapabilityUpdate(left, localStates[left.id] ?? {}, online, updates))
        ))
      }
      return filtered
    }
    if (aiFilter && aiSearch.query === searchQuery && aiSearch.status === "ready") {
      const rank = new Map(aiSearch.ids.map((id, index) => [id, index]))
      return filtered
        .filter(item => rank.has(item.id))
        .sort((left, right) => rank.get(left.id)! - rank.get(right.id)!)
    }
    return filtered.filter(item => searchScore(item, normalized) > 0)
      .sort((left, right) => {
        if (sortByDownloads) {
          const dlDelta = (downloads[right.id] ?? 0) - (downloads[left.id] ?? 0)
          if (dlDelta !== 0) return dlDelta
        }
        const delta = searchScore(right, normalized) - searchScore(left, normalized)
        return delta || left.name.localeCompare(right.name, "zh-CN")
      })
  }, [aiFilter, aiSearch, publicCatalog, scenarioFilter, typeFilter, statusFilter, localStates, query, updates, refreshRequired, online, sortByDownloads, downloads])

  function notifyHost() {
    if (window.parent !== window) {
      window.parent.postMessage({ type: UPDATES_CHANGED, origin: window.location.origin }, window.location.origin)
    }
  }

  const markNewRead = useCallback(async (ids?: string[], silent = false) => {
    const targetIds = ids ?? (updates.unread ?? [])
    if (!activeServerUrl || targetIds.length === 0) return
    try {
      const next = await requestJson<UpdateSummary>("/dsh-cc/api/updates/read", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl, ids: targetIds }),
      })
      setUpdates(next)
      if (statusFilter === "new" && (next.unread?.length ?? 0) === 0) setStatusFilter("all")
      notifyHost()
    } catch (cause) {
      if (!silent) toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }, [activeServerUrl, statusFilter, updates.unread])

  const openCapabilityDetail = useCallback((id: string) => {
    setSelectedId(id)
    if (!preview && updates.unread?.includes(id)) {
      void markNewRead([id], true)
    }
  }, [markNewRead, preview, updates.unread])

  async function saveServer(event: React.FormEvent) {
    event.preventDefault()
    let normalized: string
    try {
      const url = new URL(draftServerUrl.trim())
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error()
      url.pathname = `${url.pathname.replace(/\/+$/u, "")}/`
      normalized = url.href
    } catch {
      setSettingsError("请输入完整的 HTTP 或 HTTPS 地址，且不要包含账号、查询参数或锚点。")
      return
    }
    setSettingsError("")
    localStorage.setItem(STORAGE_KEY, normalized)
    setSettingsOpen(false)
    if (normalized !== serverUrl) {
      setServerUrl(normalized)
    } else {
      await loadStatus(normalized)
    }
  }

  async function restoreDefaultServer() {
    if (!defaultServerUrl) return
    try {
      localStorage.removeItem(STORAGE_KEY)
    } catch {
      // Ignore storage restriction.
    }
    setSettingsError("")
    setDraftServerUrl(defaultServerUrl)
    setSettingsOpen(false)
    toast.success("已恢复默认分发服务器地址")
    if (defaultServerUrl !== serverUrl) {
      setServerUrl(defaultServerUrl)
    } else {
      await loadStatus(defaultServerUrl)
    }
  }

  useEffect(() => {
    if (!settingsOpen) return
    setDraftServerUrl(serverUrl)
    setSettingsError("")
    if (preview) return
    requestJson<StorageUsage>("/dsh-cc/api/storage", { headers: { accept: "application/json" } })
      .then(setStorage)
      .catch(() => undefined)
  }, [settingsOpen, preview, serverUrl])

  function watchOperation(operationId: string, initial: Operation, onUpdate: (next: Operation) => void): Promise<Operation> {
    if (initial.terminal) return Promise.resolve(initial)
    return new Promise((resolveOp, rejectOp) => {
      let current = initial
      let settled = false
      const finish = (err: unknown, op?: Operation) => {
        if (settled) return
        settled = true
        if (err) rejectOp(err)
        else resolveOp(op ?? current)
      }
      const fallbackPoll = async () => {
        try {
          let op = current
          while (!op.terminal) {
            await new Promise(resolve => window.setTimeout(resolve, 500))
            const next = await requestJson<{ operation: Operation }>(`/dsh-cc/api/operations/${encodeURIComponent(operationId)}`, {
              headers: { accept: "application/json" },
            })
            op = { ...next.operation, id: operationId }
            current = op
            onUpdate(op)
          }
          finish(null, op)
        } catch (cause) {
          finish(cause)
        }
      }
      if (typeof window.EventSource !== "function") {
        void fallbackPoll()
        return
      }
      const source = new EventSource(`/dsh-cc/api/operations/${encodeURIComponent(operationId)}/stream`)
      source.onmessage = event => {
        try {
          const payload = JSON.parse(event.data) as { operation?: Operation }
          if (!payload.operation) return
          current = { ...payload.operation, id: operationId }
          onUpdate(current)
          if (current.terminal) {
            source.close()
            finish(null, current)
          }
        } catch {
          // Ignore malformed frame and fall back if needed.
        }
      }
      source.onerror = () => {
        source.close()
        if (!settled) void fallbackPoll()
      }
    })
  }

  const runAction = useCallback(async (item: Capability, action: Action, extraBody?: Record<string, unknown>): Promise<Operation | undefined> => {
    const current = operationsRef.current[item.id]
    if (current && !current.terminal) return undefined
    setOperations(previous => ({
      ...previous,
      [item.id]: { action, status: "queued", phase: "正在提交", progress: 0, terminal: false },
    }))
    try {
      const payload = await requestJson<{ operation: Operation }>(`/dsh-cc/api/actions/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl, itemId: item.id, ...(extraBody ?? {}) }),
      })
      const started = { ...payload.operation, id: payload.operation.id }
      setOperations(previous => ({ ...previous, [item.id]: started }))
      const operation = await watchOperation(started.id!, started, next => {
        setOperations(previous => ({ ...previous, [item.id]: next }))
      })
      await loadStatus(activeServerUrl, true)
      if (
        operation.status === "ready"
        && operation.activation === "applied"
        && ["install", "update", "switch-version"].includes(operation.action)
        && item.type === "plugin"
      ) {
        const output = operation.output as {
          hasClient?: boolean
          clientLiveSync?: boolean
          requiresClientRefresh?: boolean
        } | undefined
        const verb = operation.action === "install" ? "安装" : "更新"
        const liveSynced = clientLiveSyncRef.current || output?.clientLiveSync === true
        const needsClientRefresh = output?.requiresClientRefresh !== undefined
          ? output.requiresClientRefresh
          : (output?.hasClient !== false && !liveSynced)
        if (needsClientRefresh && refreshBridge.reload) {
          const next = new Map(refreshRequiredRef.current)
          next.set(item.id, {
            action: operation.action === "install" ? "install" : "update",
            version: typeof extraBody?.targetVersion === "string" ? extraBody.targetVersion : item.version,
            at: Date.now(),
          })
          setRefreshRequired(next)
          writeRequiredRefreshes(next)
        } else {
          if (refreshRequiredRef.current.has(item.id)) {
            const next = new Map(refreshRequiredRef.current)
            next.delete(item.id)
            setRefreshRequired(next)
            writeRequiredRefreshes(next)
          }
          if (output?.hasClient === false) {
            toast.success(`${item.name} 已${verb}并立即生效`)
          } else if (liveSynced) {
            toast.success(`${item.name} 已${verb}，界面已自动热加载生效`)
          }
        }
      }
      notifyHost()
      return operation
    } catch (cause) {
      if (action === "enable" || action === "disable") {
        await loadStatus(activeServerUrl, true)
      }
      const failedOp: Operation = {
        ...(operationsRef.current[item.id] ?? { action }),
        action,
        status: "failed",
        terminal: true,
        phase: "失败",
        progress: 1,
        error: cause instanceof Error ? cause.message : String(cause),
      }
      setOperations(previous => ({
        ...previous,
        [item.id]: failedOp,
      }))
      return failedOp
    }
  }, [activeServerUrl, refreshBridge.reload])

  const switchVersion = useCallback(async (item: Capability, targetVersion: string) => {
    await runAction(item, "switch-version", { targetVersion, confirm: true })
  }, [runAction])

  async function runStorageGc() {
    if (gcBusy || preview) return
    setGcBusy(true)
    try {
      const result = await requestJson<{ reclaimedBytes: number; removedCount: number; storage: StorageUsage }>("/dsh-cc/api/storage/gc", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({}),
      })
      setStorage(result.storage)
      toast.success(
        result.removedCount > 0
          ? `已清理 ${result.removedCount} 项过期缓存，释放 ${formatBytes(result.reclaimedBytes)}`
          : "当前没有可清理的过期缓存",
      )
    } catch (cause) {
      toast.error(`清理失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setGcBusy(false)
    }
  }

  function resetCatalogCache() {
    if (catalogResetBusy || preview || !activeServerUrl) return
    setCatalogResetConfirmOpen(true)
  }

  async function confirmResetCatalogCache() {
    if (catalogResetBusy || preview || !activeServerUrl) return
    setCatalogResetConfirmOpen(false)
    setCatalogResetBusy(true)
    try {
      const payload = await requestJson<StatusPayload>("/dsh-cc/api/catalog/reset-cache", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl, confirm: true }),
      })
      applyStatus(payload)
      if (payload.online) toast.success("目录缓存已重置并完成同步")
      else toast.error(payload.onlineError || "目录缓存已重置，但暂无法连接目录服务器")
    } catch (cause) {
      toast.error(`重置失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setCatalogResetBusy(false)
    }
  }

  async function copyDiagnostics() {
    if (diagBusy || preview) return
    setDiagBusy(true)
    try {
      const report = await requestJson<unknown>("/dsh-cc/api/diagnostics", { headers: { accept: "application/json" } })
      if (await copyText(JSON.stringify(report, null, 2))) toast.success("脱敏诊断报告已复制到剪贴板")
      else toast.error("当前环境限制自动复制，请使用导出 JSON")
    } catch (cause) {
      toast.error(`生成诊断报告失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setDiagBusy(false)
    }
  }

  async function downloadDiagnostics() {
    if (diagBusy || preview) return
    setDiagBusy(true)
    try {
      const report = await requestJson<unknown>("/dsh-cc/api/diagnostics", { headers: { accept: "application/json" } })
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = `dsh-cc-diagnostics-${new Date().toISOString().slice(0, 10)}.json`
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      toast.success("诊断报告已导出")
    } catch (cause) {
      toast.error(`导出诊断报告失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setDiagBusy(false)
    }
  }

  async function exportProfileBackup() {
    if (backupBusy || preview) return
    setBackupBusy(true)
    try {
      const backup = await requestJson<ProfileBackup>("/dsh-cc/api/profile/export", {
        headers: { accept: "application/json" },
      })
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = `dsh-cc-profile-backup-${new Date().toISOString().slice(0, 10)}.json`
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      toast.success(`已导出 ${backup.capabilities.length} 项已安装能力清单`)
    } catch (cause) {
      toast.error(`导出能力清单失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBackupBusy(false)
    }
  }

  async function importProfileBackup(file: File) {
    if (backupBusy || preview) return
    setBackupBusy(true)
    try {
      const raw = await file.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error("清单文件不是有效的 JSON 格式。")
      }
      const plan = await requestJson<ProfileRestoreResult & {
        toInstall?: { id: string; name: string }[]
        toToggle?: { id: string; name: string; targetEnabled: boolean }[]
      }>("/dsh-cc/api/profile/restore", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ backup: parsed, serverUrl: activeServerUrl, dryRun: true }),
      })
      const toInstallCount = plan.toInstall?.length ?? 0
      const toToggleCount = plan.toToggle?.length ?? 0
      const matchedCount = plan.alreadyMatched?.length ?? 0
      const unavailableCount = plan.unavailable?.length ?? 0
      if (toInstallCount === 0 && toToggleCount === 0) {
        toast.success(
          unavailableCount > 0
            ? `本机已匹配 ${matchedCount} 项，另有 ${unavailableCount} 项不在当前目录中`
            : `本机已安装能力与清单完全一致（${matchedCount} 项）`,
        )
        return
      }
      setRestoreConfirm({
        backup: parsed,
        toInstallCount,
        toToggleCount,
        matchedCount,
        unavailableCount,
      })
    } catch (cause) {
      toast.error(`导入恢复失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBackupBusy(false)
    }
  }

  async function confirmProfileRestore() {
    if (!restoreConfirm || backupBusy || preview) return
    const pending = restoreConfirm
    setRestoreConfirm(null)
    setBackupBusy(true)
    try {
      const result = await requestJson<ProfileRestoreResult>("/dsh-cc/api/profile/restore", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ backup: pending.backup, serverUrl: activeServerUrl, dryRun: false }),
      })
      await loadStatus(activeServerUrl, true)
      notifyHost()
      const installedCount = result.installed?.length ?? 0
      const toggledCount = result.toggled?.length ?? 0
      const failedCount = result.failed?.length ?? 0
      if (result.restartRequired) {
        toast.warning(`已恢复 ${installedCount} 项安装、${toggledCount} 项状态；因部分插件需要重启 DSH 生效，已暂停剩余项。`)
      } else if (failedCount > 0) {
        toast.error(`已恢复 ${installedCount} 项安装、${toggledCount} 项状态，另有 ${failedCount} 项失败。`)
      } else {
        toast.success(`能力清单恢复完成：新安装 ${installedCount} 项，同步启停 ${toggledCount} 项`)
      }
    } catch (cause) {
      toast.error(`导入恢复失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBackupBusy(false)
    }
  }

  async function updateAllCapabilities() {
    if (batchUpdating || recoveryRequired || updatableItems.length === 0) return
    setBatchUpdating(true)
    const queue = [...updatableItems]
    let succeeded = 0
    let failed = 0
    try {
      for (let index = 0; index < queue.length; index += 1) {
        const item = queue[index]
        const op = await runAction(item, "update")
        const remaining = queue.length - index - 1
        if (op?.status === "restart-required" || op?.activation === "restart-required") {
          succeeded += 1
          toast.warning(
            remaining > 0
              ? `${item.name} 更新需要重启 DSH 生效，已暂停剩余 ${remaining} 项更新；请重启后再继续。`
              : `${item.name} 更新完成，需要重启 DSH 生效。`,
          )
          return
        }
        if (op?.status === "failed") {
          failed += 1
          const errText = op.error ?? ""
          if (/AGENTS_RUNNING|运行中|bundle-in-use|占用/u.test(errText)) {
            toast.error(
              remaining > 0
                ? `因「${item.name}」受阻（${errText}），已暂停剩余 ${remaining} 项批量更新。`
                : `${item.name} 更新受阻：${errText}`,
            )
            return
          }
        } else if (op?.status === "ready") {
          succeeded += 1
        }
      }
      if (failed > 0) {
        toast.warning(`批量更新完成：成功 ${succeeded} 项，失败 ${failed} 项`)
      } else {
        toast.success(`已完成 ${succeeded} 项能力更新`)
      }
    } finally {
      setBatchUpdating(false)
    }
  }

  const toggleCapability = useCallback(async (item: Capability, enabled: boolean) => {
    const current = operationsRef.current[item.id]
    if (current && !current.terminal) return
    setLocalStates(previous => ({
      ...previous,
      [item.id]: { ...(previous[item.id] ?? { installed: true }), enabled },
    }))
    await runAction(item, enabled ? "enable" : "disable")
  }, [runAction])

  const retryClientSync = useCallback(() => {
    if (window.parent === window) return
    window.parent.postMessage({ type: RETRY_CLIENT_SYNC, origin: window.location.origin }, window.location.origin)
  }, [])

  const requestReload = useCallback((item: Capability, refresh: RequiredRefresh) => {
    if (window.parent === window) {
      toast.error("请从 DSH 侧栏打开能力中心后再刷新。")
      return
    }
    window.parent.postMessage({
      type: RELOAD_DSH,
      target: "plugin",
      itemId: item.id,
      version: refresh.version.slice(0, 80),
      action: refresh.action,
      origin: window.location.origin,
    }, window.location.origin)
  }, [])

  async function resolveRecoveryLock() {
    if (resolvingRecovery || preview) return
    setResolvingRecovery(true)
    try {
      await requestJson("/dsh-cc/api/recovery/resolve", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ confirm: true }),
      })
      await loadStatus()
      toast.success("已归档异常记录并与本机环境重新对齐")
    } catch (cause) {
      toast.error(`解除恢复锁定失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setResolvingRecovery(false)
    }
  }

  const restartHost = useCallback(async () => {
    if (restartPending) return
    setRestartPending(true)
    setRestartError("")
    try {
      await requestJson("/dsh-cc/api/host/restart", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ confirm: true }),
      })
      await new Promise(resolve => window.setTimeout(resolve, 12_000))
      setRestartError("若 DSH 尚未重开，请退出并重新打开。")
    } catch (cause) {
      setRestartError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRestartPending(false)
    }
  }, [restartPending])

  const openTrial = useCallback(async (item: Capability) => {
    if (window.parent === window) {
      const message = "请从 DSH 侧栏打开能力中心后再使用。"
      setDraftAttempts(previous => ({
        ...previous,
        [item.id]: { status: "error", message },
      }))
      toast.error(message)
      return
    }
    const requestId = crypto.randomUUID?.().replaceAll("-", "_") ?? `req_${Date.now().toString(36)}`
    const timer = window.setTimeout(() => {
      if (!pendingDrafts.current.has(requestId)) return
      pendingDrafts.current.delete(requestId)
      const message = "等待宿主确认超时，请稍后重试。"
      setDraftAttempts(previous => ({
        ...previous,
        [item.id]: { status: "error", message },
      }))
      toast.error(message)
    }, DRAFT_ACK_TIMEOUT_MS)
    pendingDrafts.current.set(requestId, { itemId: item.id, itemName: item.name, timer })
    setDraftAttempts(previous => ({
      ...previous,
      [item.id]: { status: "pending", message: "正在创建会话草稿…" },
    }))
    try {
      const payload = await requestJson<{ prompt: string }>("/dsh-cc/api/trials/prepare", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl, itemId: item.id, requestId, source: "dsh-cc-frame" }),
      })
      window.parent.postMessage({
        type: OPEN_DRAFT,
        requestId,
        itemId: item.id,
        prompt: payload.prompt,
        origin: window.location.origin,
      }, window.location.origin)
    } catch (cause) {
      window.clearTimeout(timer)
      pendingDrafts.current.delete(requestId)
      const message = cause instanceof Error ? cause.message : String(cause)
      setDraftAttempts(previous => ({
        ...previous,
        [item.id]: { status: "error", message },
      }))
      toast.error(message)
    }
  }, [activeServerUrl])

  const openPluginConfig = useCallback((item: Capability) => {
    const packageName = item.install?.packageName
    if (!packageName) return
    if (window.parent === window) {
      toast.error("请从 DSH 侧栏打开能力中心后再配置插件。")
      return
    }
    window.parent.postMessage({
      type: OPEN_PLUGIN_CONFIG,
      packageName,
      title: item.name.slice(0, 120),
      origin: window.location.origin,
    }, window.location.origin)
  }, [])

  async function checkCore() {
    if (!activeServerUrl || coreBusy) return
    setCoreBusy("check")
    setCoreError(null)
    try {
      const result = await requestJson<CoreCheck>(`/dsh-cc/api/center/check?server=${encodeURIComponent(activeServerUrl)}`, {
        headers: { accept: "application/json" },
      })
      setCoreCheck(result)
      if (result.updateAvailable && result.latestVersion) {
        toast.info(`发现能力中心新版本 v${result.latestVersion}`)
      } else {
        toast.success(`当前能力中心 v${result.currentVersion} 已是最新版本`)
      }
    } catch (cause) {
      setCoreError({ title: "检查更新失败", detail: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setCoreBusy(null)
    }
  }

  async function upgradeCenter() {
    if (coreBusy) return
    setCoreError(null)
    if (coreCheck?.updateAvailable && coreCheck.updateKind === "bootstrap" && coreCheck.latestVersion) {
      if (!activeServerUrl) return
      const targetVersion = coreCheck.latestVersion
      setCoreBusy("bootstrap")
      try {
        const res = await requestJson<{ upgrading: boolean; version: string; packageUrl?: string }>("/dsh-cc/api/center/upgrade-bootstrap", {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-cc": "1" },
          body: JSON.stringify({ serverUrl: activeServerUrl, version: targetVersion }),
        })
        toast.info(`正在更新能力中心至 v${res.version}，请稍候…`)
        const deadline = Date.now() + 25_000
        while (Date.now() < deadline) {
          await new Promise(resolve => window.setTimeout(resolve, 1_000))
          try {
            const status = await requestJson<CoreStatus>("/dsh-cc/api/core/status", {
              headers: { accept: "application/json" },
            })
            if (status.activeVersion === res.version || status.bootstrapVersion === res.version) {
              setCore(status)
              setCoreCheck(null)
              if (window.parent !== window) {
                window.parent.postMessage({
                  type: RELOAD_DSH,
                  target: "core",
                  itemId: "dsh-cc-core",
                  version: res.version.slice(0, 80),
                  action: "activate",
                  origin: window.location.origin,
                }, window.location.origin)
              } else {
                window.location.reload()
              }
              return
            }
          } catch {
            // Host reloads the plugin briefly during in-place upgrade; keep polling.
          }
        }
        setCoreError({
          title: "更新等待超时",
          detail: "能力中心正在后台更新或当前宿主需手动安装更新包；请稍后刷新，或点击“复制更新地址”在 DSH 插件页安装。",
        })
      } catch (cause) {
        setCoreError({ title: "更新失败", detail: cause instanceof Error ? cause.message : String(cause) })
      } finally {
        setCoreBusy(null)
      }
      return
    }

    let targetVersion = core?.pending?.version ?? null
    const needsStage = !targetVersion || Boolean(
      coreCheck?.updateAvailable && coreCheck.latestVersion && coreCheck.latestVersion !== targetVersion,
    )
    try {
      let canActivate = refreshBridge.coreActivation === true
      if (needsStage) {
        if (!activeServerUrl) return
        setCoreBusy("stage")
        const staged = await requestJson<{ version: string; refreshRequired?: boolean }>("/dsh-cc/api/core/stage", {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-cc": "1" },
          body: JSON.stringify({ serverUrl: activeServerUrl }),
        })
        targetVersion = staged.version
        setCore(previous => ({ ...previous, pending: { version: staged.version } }))
        if (staged.refreshRequired) {
          canActivate = true
          setRefreshBridge(previous => ({ ...previous, coreActivation: true }))
        }
      }
      if (!targetVersion) return
      if (!canActivate) {
        setCoreCheck(null)
        toast.success(`能力中心 v${targetVersion} 已下载，将在下次启动 DSH 时生效`)
        return
      }
      setCoreBusy("activate")
      const payload = await requestJson<{ activated: boolean; activeVersion: string; version: string }>("/dsh-cc/api/core/activate", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ version: targetVersion }),
      })
      if (!payload.activated || payload.activeVersion !== payload.version) {
        throw new Error("能力中心新版本未能完成切换。")
      }
      setCore(previous => ({ ...previous, activeVersion: payload.activeVersion, version: payload.activeVersion, pending: null }))
      setCoreCheck(null)
      if (window.parent !== window) {
        window.parent.postMessage({
          type: RELOAD_DSH,
          target: "core",
          itemId: "dsh-cc-core",
          version: payload.activeVersion.slice(0, 80),
          action: "activate",
          origin: window.location.origin,
        }, window.location.origin)
      }
    } catch (cause) {
      setCoreError({ title: "更新失败", detail: cause instanceof Error ? cause.message : String(cause) })
      await loadCoreStatus()
    } finally {
      setCoreBusy(null)
    }
  }

  function openFeedback() {
    if (!feedbackEmail) return
    const body = buildFeedbackTemplate(core?.activeVersion)
    const anchor = document.createElement("a")
    anchor.href = `cmmailto:${feedbackEmail}?subject=${encodeURIComponent("[能力中心反馈] 问题或需求")}&body=${encodeURIComponent(body)}`
    anchor.style.display = "none"
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    setFeedbackHint("已尝试拉起邮件客户端；若未弹出写信窗口，可点击“复制模板”手动发送。")
  }

  async function copyFeedbackTemplate() {
    const content = [
      feedbackEmail ? `收件邮箱：${feedbackEmail}` : "",
      "邮件主题：[能力中心反馈] 问题或需求",
      "",
      buildFeedbackTemplate(core?.activeVersion),
    ].filter(Boolean).join("\r\n")
    if (await copyText(content)) {
      setFeedbackHint("反馈模板已复制到剪贴板。")
      toast.success("反馈模板已复制")
    } else {
      setFeedbackHint("当前环境限制自动复制，请手动记录上方邮箱地址。")
    }
  }

  const unread = updates.unread?.length ?? 0
  const revokedCount = updates.revoked?.length ?? 0
  const activeCoreVersion = core?.activeVersion ?? core?.version
  const corePending = core?.pending?.version
  const canRestart = refreshBridge.nativeRestart === true
  const normalizedQuery = query.trim()
  const aiSearchCurrent = aiFilter
    && normalizedQuery !== ""
    && aiSearch.query === normalizedQuery
  const aiSearchLoading = aiSearchCurrent && aiSearch.status === "loading"
  const aiSearchReady = aiSearchCurrent && aiSearch.status === "ready"
  const aiSearchFailed = aiSearchCurrent && aiSearch.status === "error"
  const aiSearchStopped = aiSearchCurrent && aiSearch.status === "stopped"
  const aiCanClear = normalizedQuery !== "" && !aiSearchLoading && (aiSearchReady || aiSearchFailed || aiSearchStopped)
  const aiCanSend = aiFilter && normalizedQuery !== "" && !aiSearchLoading && !aiCanClear
  const aiStatusText = aiSearchLoading
    ? "AI 正在读取能力清单并筛选…"
    : aiSearchReady
      ? `已为你筛选出 ${visibleItems.length} 个能力`
      : aiSearchFailed
        ? `AI 筛选失败：${aiSearch.error || "请重试。"}`
        : aiSearchStopped
          ? "已停止 AI 筛选，可重新发送或清空"
          : normalizedQuery
            ? "按回车或点击右侧发送按钮，让 DSH 默认模型筛选"
            : "输入任务后按回车或点击发送"

  const coreCheckSummary = coreCheck
    ? coreCheck.updateAvailable && coreCheck.latestVersion
      ? `发现能力中心新版本 v${coreCheck.latestVersion}`
      : coreCheck.latestVersion === null
        ? "目录没有兼容当前环境的版本"
        : compareVersions(coreCheck.currentVersion, coreCheck.latestVersion) > 0
          ? `当前版本 v${coreCheck.currentVersion} 高于目录版本`
          : `当前版本 v${coreCheck.currentVersion} 已是最新版本`
    : ""

  const restartRequiredItems = useMemo(
    () => publicCatalog.filter(item => localStates[item.id]?.activation === "restart-required"),
    [publicCatalog, localStates],
  )
  const clientSyncFailureByPackage = useMemo(
    () => new Map(clientSync.failures.map(entry => [entry.id, entry])),
    [clientSync.failures],
  )
  const hasCenterUpdate = Boolean(coreCheck?.updateAvailable || corePending)
  const centerNeedsRestartOnly = Boolean(corePending && !coreCheck?.updateAvailable && !refreshBridge.coreActivation && canRestart)
  const showCoreErrorBanner = !preview && Boolean(coreError)

  return (
    <>
      <main className="mx-auto min-h-screen w-full max-w-6xl px-4 py-5 md:px-6 md:py-7">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl border border-border bg-card text-foreground">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-5"
                aria-hidden="true"
              >
                <path
                  transform="translate(2.2 -2)"
                  d="M9.6 11C7.3 8.9 4.8 8 2.2 8.4c.8 3.9 3 6 6.4 6.1.8 2.2.8 4.4-.1 6.7l3.5-.7c.8-2.1.7-4.3-.4-6.7 3.5-.8 5.5-3.3 5.8-6.9-3.5.2-6 1.5-7.8 4.1Z"
                />
              </svg>
            </span>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-semibold tracking-[-0.025em]">能力中心</h1>
                {advancedMode && (
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    className="rounded-md border border-[var(--info-border)] bg-[var(--info-bg)] px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-[var(--info-bg)]/80"
                    title="当前处于高级视图，点击打开设置可切换回普通视图"
                  >
                    高级视图
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className={cn("size-1.5 rounded-full", online ? "bg-[var(--success)]" : "bg-muted-foreground")} />
                {preview ? "本地预览" : loading ? "正在同步" : online ? "目录已连接" : "目录不可用"}
                {activeCoreVersion && <span>· v{activeCoreVersion}</span>}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!preview && hasCenterUpdate && (
              <Button
                variant="outline"
                size="sm"
                className="h-9 gap-1.5 border-[var(--info-border)] bg-[var(--info-bg)] px-3 text-xs font-medium text-primary hover:bg-[var(--info-bg)]/80"
                disabled={coreBusy !== null || restartPending}
                onClick={() => {
                  if (centerNeedsRestartOnly) void restartHost()
                  else void upgradeCenter()
                }}
                title={coreCheck?.latestVersion
                  ? `能力中心有新版本 v${coreCheck.latestVersion}，点击更新`
                  : corePending
                    ? `能力中心新版本 v${corePending} 已就绪，点击更新`
                    : "能力中心有新版本，点击更新"}
              >
                <span className="size-1.5 rounded-full bg-[#d92d20]" aria-hidden="true" />
                <Download className="size-3.5" />
                <span>
                  {coreBusy === "stage"
                    ? "正在下载…"
                    : coreBusy === "activate"
                      ? "正在应用…"
                      : coreBusy === "bootstrap"
                        ? "正在更新…"
                        : restartPending
                          ? "正在重启…"
                          : centerNeedsRestartOnly
                            ? "有新版本，重启生效"
                            : "有新版本，点击更新"}
                </span>
              </Button>
            )}
            <Button
              variant="outline"
              size="icon"
              onClick={() => {
                void loadStatus(activeServerUrl, false, true)
                void loadExternalSkills()
              }}
              disabled={loading || externalSkillsLoading}
              aria-label="刷新能力列表"
              title="刷新能力列表"
            >
              <RefreshCw className={cn("size-4", (loading || externalSkillsLoading) && "animate-spin")} />
            </Button>
            <Button
              variant="outline"
              size="icon"
              onClick={() => {
                setFeedbackHint("")
                setFeedbackOpen(true)
              }}
              aria-label="反馈问题或需求"
              title="反馈问题或需求"
            >
              <MessageSquare className="size-4" />
            </Button>
            <Button
              variant="outline"
              size="icon"
              onClick={() => setSettingsOpen(true)}
              aria-label="打开设置"
              title="打开设置"
            >
              <Settings className="size-4" />
            </Button>
          </div>
        </header>

        <StatusBanners
          preview={preview}
          legacyManagerEnabled={legacyManagerEnabled}
          recoveryRequired={recoveryRequired}
          recoveryMessages={recoveryMessages}
          resolvingRecovery={resolvingRecovery}
          revokedCount={revokedCount}
          showCoreErrorBanner={showCoreErrorBanner}
          coreError={coreError}
          coreCheck={coreCheck}
          clientSync={clientSync}
          restartRequiredItems={restartRequiredItems}
          canRestart={canRestart}
          restartPending={restartPending}
          restartError={restartError}
          onlineError={onlineError}
          catalogResetBusy={catalogResetBusy}
          onResolveRecovery={() => void resolveRecoveryLock()}
          onSetStatusFilter={setStatusFilter}
          onRestartHost={() => void restartHost()}
          onRetryClientSync={retryClientSync}
          onRetryStatus={() => void loadStatus()}
          onResetCatalogCache={() => void resetCatalogCache()}
          onOpenSettings={() => setSettingsOpen(true)}
        />

        <section className="mt-6">
          {activeView === "external-skills" ? (
            <>
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setActiveView("catalog")}
                  >
                    <ArrowLeft className="size-3.5" />
                    返回能力中心
                  </Button>
                  <h2 className="text-sm font-semibold">本机外部技能</h2>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums">
                    {externalSkills.length}
                  </span>
                </div>
              </div>
              <ExternalSkillsSection
                skills={externalSkills}
                loading={externalSkillsLoading}
                error={externalSkillsError}
                preview={preview}
                onRefresh={() => void loadExternalSkills()}
                onSkillsChange={setExternalSkills}
              />
            </>
          ) : (<>

          <div className="grid gap-x-3 gap-y-2 md:grid-cols-[minmax(0,1fr)_auto] md:items-start">
            <div>
              <form
                className={cn(
                  "capability-search",
                  aiFilter && "capability-search--ai",
                  aiSearchLoading && "capability-search--ai-loading",
                )}
                onSubmit={event => void runAiSearch(event)}
              >
                <label htmlFor="capability-search" className="sr-only">搜索能力</label>
                <Search className="pointer-events-none absolute left-3 top-1/2 z-[2] size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="capability-search"
                  className={cn("capability-search__input h-10 pl-9", (aiFilter || normalizedQuery !== "") && "pr-12")}
                  type="search"
                  value={query}
                  onChange={event => changeQuery(event.target.value)}
                  maxLength={1000}
                  onKeyDown={event => {
                    if (event.key === "Escape") clearAiSearch()
                  }}
                  aria-describedby={aiFilter ? "ai-search-status" : undefined}
                  placeholder={aiFilter ? "描述任务，按回车让 AI 筛选" : "搜索能力或描述用途（如“合并 PDF”“识别发票”）"}
                />
                {aiFilter ? (
                  <Button
                    type={aiSearchLoading || aiCanClear ? "button" : "submit"}
                    variant={aiCanSend ? "default" : "ghost"}
                    size="icon"
                    className="absolute right-1 top-1/2 z-[3] size-8 -translate-y-1/2 rounded-md"
                    onClick={aiSearchLoading
                      ? stopAiSearch
                      : aiCanClear
                        ? clearAiSearch
                        : undefined}
                    disabled={!aiSearchLoading && !aiCanClear && normalizedQuery === ""}
                    aria-label={aiSearchLoading
                      ? "停止 AI 筛选"
                      : aiCanClear
                        ? "清空 AI 筛选"
                        : "发送 AI 筛选"}
                    title={aiSearchLoading
                      ? "停止 AI 筛选"
                      : aiCanClear
                        ? "清空"
                        : "按回车或点击发送"}
                  >
                    {aiSearchLoading ? <Square className="fill-current" /> : aiCanClear ? <X /> : <Send />}
                  </Button>
                ) : normalizedQuery !== "" ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-1 top-1/2 z-[3] size-8 -translate-y-1/2 rounded-md"
                    onClick={() => changeQuery("")}
                    aria-label="清空搜索"
                    title="清空搜索"
                  >
                    <X />
                  </Button>
                ) : null}
              </form>
              {aiFilter && (
                <p
                  id="ai-search-status"
                  className={cn(
                    "mt-1.5 text-xs leading-5",
                    aiSearchReady
                      ? "text-[var(--success)]"
                      : aiSearchFailed
                        ? "text-destructive"
                        : aiCanSend
                          ? "font-medium text-primary"
                          : "text-muted-foreground",
                  )}
                  aria-live="polite"
                  title={aiSearchFailed ? aiSearch.error : undefined}
                >
                  {aiStatusText}
                </p>
              )}
            </div>
            <div className="flex min-h-10 items-center gap-1.5">
              <button
                id="ai-filter"
                type="button"
                aria-pressed={aiFilter}
                onClick={() => changeAiFilter(!aiFilter)}
                className={cn(
                  "inline-flex h-10 items-center gap-1.5 rounded-lg border px-3.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  aiFilter
                    ? "border-[var(--info-border)] bg-[var(--info-bg)] font-semibold text-primary"
                    : "border-border bg-card font-medium text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <Sparkles className={cn(
                  "size-4",
                  aiFilter ? "text-primary" : "text-muted-foreground",
                  aiSearchLoading && "animate-pulse",
                )} />
                <span>AI 筛选</span>
              </button>
              <Tooltip open={aiHelpOpen} onOpenChange={setAiHelpOpen}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="AI 筛选说明"
                    onClick={() => setAiHelpOpen(previous => !previous)}
                    className="grid size-8 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <CircleHelp className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom" align="end">
                  选中后，按回车或点击发送会将能力清单和搜索内容发送给 DSH 默认模型筛选。
                </TooltipContent>
              </Tooltip>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {advancedMode ? (
                <Tabs value={typeFilter} onValueChange={value => setTypeFilter(value as TypeFilter)}>
                  <TabsList className="h-auto flex-wrap justify-start">
                    {availableTypeFilters.map(entry => (
                      <TabsTrigger key={entry.value} value={entry.value} className="h-8 px-3">
                        {entry.label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              ) : availableScenarioFilters.length > 0 ? (
                <Tabs value={scenarioFilter} onValueChange={setScenarioFilter}>
                  <TabsList className="h-auto flex-wrap justify-start">
                    {availableScenarioFilters.map(entry => (
                      <TabsTrigger key={entry.value} value={entry.value} className="h-8 px-3">
                        {entry.label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              ) : null}
              <span className="text-xs text-muted-foreground tabular-nums">
                {loading
                  ? "正在读取…"
                  : error
                    ? "读取失败"
                    : `共 ${visibleItems.length} / ${publicCatalog.length} 项`}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按本机状态筛选">
              {(statusFilter === "installed" || statusFilter === "updates") && updatableItems.length > 1 && !recoveryRequired && (
                <Button
                  size="sm"
                  className="h-8 px-2.5 text-xs"
                  disabled={batchUpdating}
                  onClick={() => void updateAllCapabilities()}
                >
                  {batchUpdating ? "正在批量更新…" : `全部更新 (${updatableItems.length})`}
                </Button>
              )}
              {statusFilter === "new" && unread > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2 text-xs text-muted-foreground"
                  onClick={() => void markNewRead()}
                >
                  全部已读
                </Button>
              )}
              {(scenarioFilter !== "all" || typeFilter !== "all" || statusFilter !== "all" || normalizedQuery !== "") && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2 text-xs text-muted-foreground"
                  onClick={() => {
                    setScenarioFilter("all")
                    setTypeFilter("all")
                    setStatusFilter("all")
                    clearAiSearch()
                  }}
                >
                  重置筛选
                </Button>
              )}
              {statusFilters.map(entry => {
                const count = statusCounts[entry.value]
                const active = statusFilter === entry.value
                if (entry.value !== "installed" && count === 0 && !active) return null
                const showInstalledDot = entry.value === "installed" && statusCounts.updates > 0
                return (
                  <button
                    key={entry.value}
                    type="button"
                    aria-pressed={active}
                    title={showInstalledDot ? `有 ${statusCounts.updates} 项已安装能力有新版本` : undefined}
                    onClick={() => setStatusFilter(current => current === entry.value ? "all" : entry.value)}
                    className={cn(
                      "relative inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "border-[var(--info-border)] bg-[var(--info-bg)] font-semibold text-primary"
                        : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    <span>{entry.label}</span>
                    <span className={cn(
                      "rounded px-1.5 py-0.5 text-[11px] leading-none tabular-nums",
                      active ? "bg-primary/15 text-primary" : "bg-muted text-foreground",
                    )}>
                      {count}
                    </span>
                    {showInstalledDot && (
                      <span
                        className="absolute -right-1 -top-1 size-2 rounded-full bg-[#d92d20] ring-2 ring-background"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                )
              })}
              <button
                type="button"
                aria-pressed={sortByDownloads}
                onClick={() => setSortByDownloads(current => !current)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  sortByDownloads
                    ? "border-[var(--info-border)] bg-[var(--info-bg)] font-semibold text-primary"
                    : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <span>按下载量</span>
              </button>
            </div>
          </div>

          {error ? (
            <div className="mt-3 rounded-xl border border-[var(--destructive-border)] bg-card p-8 text-center">
              <CircleAlert className="mx-auto mb-3 size-7 text-destructive" />
              <div className="font-medium">读取失败</div>
              <p className="mt-1 text-sm text-muted-foreground">{error}</p>
              <div className="mt-4 flex justify-center gap-2">
                <Button variant="outline" onClick={() => void loadStatus()}>重试</Button>
                <Button variant="ghost" onClick={() => setSettingsOpen(true)}>检查设置</Button>
              </div>
            </div>
          ) : loading && publicCatalog.length === 0 ? (
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {[0, 1, 2, 3].map(value => <div key={value} className="h-44 animate-pulse rounded-xl border bg-card" />)}
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="mt-3 rounded-xl border bg-card p-10 text-center">
              <Unplug className="mx-auto mb-3 size-8 text-muted-foreground/60" />
              <div className="font-medium">
                {publicCatalog.length === 0
                  ? (onlineError ? "当前无法连接能力目录" : "当前没有可用能力")
                  : "没有匹配的能力"}
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {publicCatalog.length === 0
                  ? (onlineError ? "请检查内网连接，或打开右上角设置核对分发服务器地址。" : "目录发布能力后会显示在这里。")
                  : "可清空搜索词或切换上方类型与状态筛选。"}
              </p>
              {publicCatalog.length === 0 && onlineError && (
                <div className="mt-4 flex justify-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => void loadStatus()}>重试</Button>
                  <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(true)}>打开设置</Button>
                </div>
              )}
            </div>
          ) : (
            <ol className="mt-3 grid gap-3 md:grid-cols-2">
              {visibleItems.map(item => (
                <CapabilityCard
                  key={item.id}
                  item={item}
                  local={localStates[item.id] ?? {}}
                  online={online}
                  isUnread={Boolean(updates.unread?.includes(item.id))}
                  operation={operations[item.id]}
                  draft={draftAttempts[item.id]}
                  refresh={refreshRequired.get(item.id)}
                  refreshBridge={refreshBridge}
                  desktopShell={clientSync.desktopShell}
                  clientSyncFailure={item.type === "plugin" && item.install?.packageName ? clientSyncFailureByPackage.get(item.install.packageName) : undefined}
                  clientSyncing={clientSync.syncing}
                  recoveryRequired={recoveryRequired}
                  canRestart={canRestart}
                  restartPending={restartPending}
                  catalogById={catalogById}
                  refreshRequired={refreshRequired}
                  hasConfig={Boolean(item.type === "plugin" && item.install?.packageName && configurablePackages.has(item.install.packageName))}
                  downloadCount={downloads[item.id] ?? 0}
                  advancedMode={advancedMode}
                  onSelect={openCapabilityDetail}
                  onToggle={(item, enabled) => void toggleCapability(item, enabled)}
                  onRunAction={(target, action) => void runAction(target, action)}
                  onUninstall={setUninstallTarget}
                  onRequestReload={requestReload}
                  onRestartHost={() => void restartHost()}
                  onRetryClientSync={retryClientSync}
                  onOpenTrial={target => void openTrial(target)}
                  onOpenConfig={openPluginConfig}
                />
              ))}
            </ol>
          )}
          </>) }
        </section>
      </main>

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        serverUrl={draftServerUrl}
        defaultServerUrl={defaultServerUrl}
        onServerUrlChange={setDraftServerUrl}
        onRestoreDefaultServer={() => void restoreDefaultServer()}
        preview={preview}
        settingsError={settingsError}
        advancedMode={advancedMode}
        onAdvancedModeChange={changeAdvancedMode}
        externalSkillsCount={externalSkills.length}
        onOpenExternalSkills={() => {
          setSettingsOpen(false)
          setActiveView("external-skills")
          if (!preview) void loadExternalSkills(externalSkills.length > 0)
        }}
        activeCoreVersion={activeCoreVersion}
        coreError={coreError}
        coreCheckSummary={coreCheckSummary}
        hasCenterUpdate={hasCenterUpdate}
        activeServerUrl={activeServerUrl}
        coreBusy={coreBusy}
        storage={storage}
        gcBusy={gcBusy}
        diagBusy={diagBusy}
        backupBusy={backupBusy}
        catalogResetBusy={catalogResetBusy}
        onCheckCore={() => void checkCore()}
        onUpgradeCenter={() => void upgradeCenter()}
        onRunGc={() => void runStorageGc()}
        onResetCatalogCache={() => void resetCatalogCache()}
        onCopyDiagnostics={() => void copyDiagnostics()}
        onDownloadDiagnostics={() => void downloadDiagnostics()}
        onExportProfileBackup={() => void exportProfileBackup()}
        onImportProfileBackup={file => void importProfileBackup(file)}
        onSaveServer={event => void saveServer(event)}
      />

      <CapabilityDetailDialog
        selected={selected}
        localStates={localStates}
        online={online}
        updates={updates}
        operations={operations}
        draftAttempts={draftAttempts}
        refreshRequired={refreshRequired}
        refreshBridge={refreshBridge}
        clientSync={clientSync}
        recoveryRequired={recoveryRequired}
        canRestart={canRestart}
        restartPending={restartPending}
        catalogById={catalogById}
        configurablePackages={configurablePackages}
        downloads={downloads}
        advancedMode={advancedMode}
        onClose={() => setSelectedId(null)}
        onToggle={(item, enabled) => void toggleCapability(item, enabled)}
        onRunAction={(target, action) => void runAction(target, action)}
        onSwitchVersion={(target, ver) => void switchVersion(target, ver)}
        onUninstall={setUninstallTarget}
        onRequestReload={requestReload}
        onRestartHost={() => void restartHost()}
        onRetryClientSync={retryClientSync}
        onOpenTrial={target => void openTrial(target)}
        onOpenConfig={openPluginConfig}
      />

      <AlertDialog open={uninstallTarget !== null} onOpenChange={open => !open && setUninstallTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>卸载 {uninstallTarget?.name}</AlertDialogTitle>
            <AlertDialogDescription>本机安装文件与能力中心记录会被移除。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                const item = uninstallTarget
                setUninstallTarget(null)
                if (item) void runAction(item, "uninstall")
              }}
            >
              确认卸载
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={restoreConfirm !== null} onOpenChange={open => !open && setRestoreConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>按清单恢复能力</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>将按所选清单同步本机能力与启停状态：</p>
                <ul className="list-disc space-y-1 pl-5 text-foreground">
                  {restoreConfirm && restoreConfirm.toInstallCount > 0 && (
                    <li>待安装：{restoreConfirm.toInstallCount} 项</li>
                  )}
                  {restoreConfirm && restoreConfirm.toToggleCount > 0 && (
                    <li>待同步启停状态：{restoreConfirm.toToggleCount} 项</li>
                  )}
                  {restoreConfirm && restoreConfirm.matchedCount > 0 && (
                    <li className="text-muted-foreground">本机已匹配：{restoreConfirm.matchedCount} 项</li>
                  )}
                  {restoreConfirm && restoreConfirm.unavailableCount > 0 && (
                    <li className="text-muted-foreground">当前目录不可用（将跳过）：{restoreConfirm.unavailableCount} 项</li>
                  )}
                </ul>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmProfileRestore()}>
              确认恢复
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={catalogResetConfirmOpen} onOpenChange={setCatalogResetConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重置目录缓存</AlertDialogTitle>
            <AlertDialogDescription>
              会清除本机记录的目录修订号基准并立即重新拉取目录，不会影响已安装能力。仅在确认内网服务器已迁移或重建时执行。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmResetCatalogCache()}>
              确认重置
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <FeedbackDialog
        open={feedbackOpen}
        onOpenChange={setFeedbackOpen}
        feedbackEmail={feedbackEmail}
        feedbackHint={feedbackHint}
        onCopyTemplate={() => void copyFeedbackTemplate()}
        onOpenMail={openFeedback}
      />

      <Toaster theme={theme} richColors position="top-center" closeButton />
    </>
  )
}

window.addEventListener("keydown", event => {
  const isSearchShortcut = (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey)
    || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")
  if (!isSearchShortcut) return
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')
  if (input) {
    event.preventDefault()
    input.focus()
  }
})

const root = document.getElementById("root")
if (!root) throw new Error("页面缺少 #root")
createRoot(root).render(
  <TooltipProvider>
    <App />
  </TooltipProvider>
)
