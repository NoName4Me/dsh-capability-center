import { useEffect, useMemo, useRef, useState } from "react"
import {
  Blocks,
  Check,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Download,
  ExternalLink,
  FileCode2,
  Mail,
  MessageSquare,
  PackageCheck,
  RefreshCw,
  Search,
  Send,
  Server,
  Settings,
  Sparkles,
  Square,
  Unplug,
  Wrench,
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
} from "../../../web/components/ui/alert-dialog"
import { Alert, AlertDescription, AlertTitle } from "../../../web/components/ui/alert"
import { Badge } from "../../../web/components/ui/badge"
import { Button } from "../../../web/components/ui/button"
import { Card, CardContent } from "../../../web/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../web/components/ui/dialog"
import { Input } from "../../../web/components/ui/input"
import { Label } from "../../../web/components/ui/label"
import { Progress } from "../../../web/components/ui/progress"
import { Separator } from "../../../web/components/ui/separator"
import { Switch } from "../../../web/components/ui/switch"
import { Tabs, TabsList, TabsTrigger } from "../../../web/components/ui/tabs"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../../../web/components/ui/tooltip"
import { cn } from "../../../web/lib/utils"
import "../../../web/styles.css"

const STORAGE_KEY = "capability-center.serverUrl"
const OFFLINE_STORAGE_KEY = "capability-center.offline"
const AI_FILTER_KEY = "capability-center.ai-filter"
const PLUGIN_REFRESH_KEY = "capability-center.plugin-refresh-required"
const DEV_DISTRIBUTION_META = "capability-center-dev-distribution-url"
const OPEN_DRAFT = "capability-center/open-draft"
const OPEN_DRAFT_ACK = "capability-center/open-draft-ack"
const RELOAD_DSH = "capability-center/reload-dsh"
const UPDATES_CHANGED = "capability-center/updates-changed"
const DRAFT_ACK_TIMEOUT_MS = 16_000

type CapabilityType = "skill" | "plugin" | "python" | "composite"
type Filter = "all" | CapabilityType | "installed" | "new" | "updates" | "mcp"
type Action = "install" | "update" | "diagnose" | "uninstall" | "enable" | "disable"
type OperationState = "queued" | "running" | "ready" | "failed" | "restart-required"

interface Capability {
  id: string
  name: string
  version: string
  type: CapabilityType
  category?: "mcp"
  description: string
  hidden?: boolean
  trialAvailable?: boolean
  trial?: { prompt?: string }
  delisted?: boolean
  revoked?: boolean
  artifact?: { path: string; sha256: string }
  dependencies?: { id: string; version: string }[]
  usage?: { steps?: string[]; inputs?: string; output?: string; example?: string }
}

interface LocalState {
  installed?: boolean
  enabled?: boolean
  togglable?: boolean
  toggleHint?: string
  ready?: boolean
  healthStatus?: string
  currentVersion?: string | null
  detail?: string
  source?: string
  activation?: string
  legacy?: boolean
  preexisting?: boolean
}

interface Operation {
  id?: string
  action: Action
  status: OperationState
  phase: string
  progress: number
  logs?: { message: string }[]
  terminal: boolean
  activation?: string
  error?: string | null
}

interface UpdateSummary {
  unread?: string[]
  revoked?: { id: string; version: string }[]
  items?: Record<string, { latestVersion: string }>
  core?: { updateAvailable: boolean; latestVersion: string | null; activeVersion: string; pendingVersion: string | null }
  stale?: boolean
}

interface CoreStatus {
  activeVersion?: string | null
  version?: string | null
  pending?: { version: string } | null
  refreshBridge?: RefreshBridge
  error?: string
}

interface CoreCheck {
  updateAvailable: boolean
  currentVersion: string
  latestVersion: string | null
}

interface RefreshBridge {
  reload?: boolean
  overlay?: boolean
  coreActivation?: boolean
  nativeRestart?: boolean
}

interface StatusPayload {
  updates?: UpdateSummary
  catalog?: { name: string; items: Capability[] }
  localStates?: Record<string, LocalState>
  online?: boolean
  onlineError?: string
  legacyManagerEnabled?: boolean
  recoveryRequired?: boolean
  recoveryMessages?: string[]
  refreshBridge?: RefreshBridge
  core?: CoreStatus
  preview?: boolean
}

interface RuntimeConfig {
  feedbackEmail?: string | null
  catalogUrl?: string
  catalogUrlLocked?: boolean
}

interface RequiredRefresh {
  action: "install" | "update"
  version: string
  at: number
}

interface DraftAttempt {
  status: "pending" | "success" | "error"
  message: string
}

interface AiSearchState {
  query: string
  status: "idle" | "loading" | "ready" | "error" | "stopped"
  ids: string[]
  error?: string
}

const typeLabels: Record<CapabilityType, string> = {
  skill: "技能",
  plugin: "插件",
  python: "Python 库",
  composite: "能力包",
}

const filterItems: { value: Filter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "skill", label: "技能" },
  { value: "plugin", label: "插件" },
  { value: "mcp", label: "MCP" },
  { value: "composite", label: "能力包" },
  { value: "installed", label: "已安装" },
  { value: "new", label: "上新" },
  { value: "updates", label: "待处理" },
]

function readRequiredRefreshes() {
  const result = new Map<string, RequiredRefresh>()
  try {
    const stored = JSON.parse(sessionStorage.getItem(PLUGIN_REFRESH_KEY) ?? "{}")
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return result
    for (const [id, value] of Object.entries(stored)) {
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id) || !value || typeof value !== "object") continue
      if (!("action" in value) || !["install", "update"].includes(String(value.action))) continue
      if (!("version" in value) || typeof value.version !== "string" || !value.version) continue
      result.set(id, {
        action: value.action as RequiredRefresh["action"],
        version: value.version,
        at: "at" in value && typeof value.at === "number" ? value.at : 0,
      })
    }
  } catch {
    // Storage can be unavailable in a hardened host frame.
  }
  return result
}

function writeRequiredRefreshes(values: Map<string, RequiredRefresh>) {
  try {
    sessionStorage.setItem(PLUGIN_REFRESH_KEY, JSON.stringify(Object.fromEntries(values)))
  } catch {
    // Keep the in-memory state when persistence is unavailable.
  }
}

function devDistributionUrl() {
  return document.querySelector<HTMLMetaElement>(`meta[name="${DEV_DISTRIBUTION_META}"]`)?.content.trim() ?? ""
}

function parseVersion(value: string) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u.exec(value)
  return match ? {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split(".") ?? [],
  } : null
}

function compareVersions(leftValue: string, rightValue: string) {
  const left = parseVersion(leftValue)
  const right = parseVersion(rightValue)
  if (!left || !right) return 0
  for (let index = 0; index < 3; index += 1) {
    if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] - right.numbers[index]
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0
  if (!left.prerelease.length) return 1
  if (!right.prerelease.length) return -1
  return left.prerelease.join(".").localeCompare(right.prerelease.join("."))
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new Error(typeof payload?.message === "string" ? payload.message : `HTTP ${response.status}`)
  }
  return await response.json() as T
}

function useHostTheme() {
  useEffect(() => {
    const hostTokens = [
      "--dsw-alias-bg-base",
      "--dsw-alias-bg-layer-1",
      "--dsw-alias-bg-layer-2",
      "--dsw-alias-interactive-bg-hover",
      "--dsw-alias-label-primary",
      "--dsw-alias-label-secondary",
      "--dsw-alias-label-tertiary",
      "--dsw-alias-border-l1",
      "--dsw-alias-border-l2",
    ]
    const media = window.matchMedia?.("(prefers-color-scheme: dark)")
    let observer: MutationObserver | undefined

    function sync() {
      let scheme = media?.matches ? "dark" : "light"
      let source: HTMLElement | null = null
      let hostDocument: Document | null = null
      try {
        if (window.parent !== window) {
          hostDocument = window.parent.document
          const root = hostDocument.documentElement
          source = hostDocument.body ?? root
          const sourceScheme = root.dataset.dsThemeSource
          if (hostDocument.body?.hasAttribute("data-ds-dark-theme")) scheme = "dark"
          else if (hostDocument.body) scheme = "light"
          else if (sourceScheme === "dark" || sourceScheme === "light") scheme = sourceScheme
          else if (window.parent.getComputedStyle(root).colorScheme.includes("dark")) scheme = "dark"
        }
      } catch {
        source = null
      }
      document.documentElement.dataset.theme = scheme
      document.documentElement.style.colorScheme = scheme
      if (source && hostDocument) {
        const styles = window.parent.getComputedStyle(source)
        for (const token of hostTokens) {
          const value = styles.getPropertyValue(token).trim()
          if (value) document.documentElement.style.setProperty(token, value)
          else document.documentElement.style.removeProperty(token)
        }
      }
    }

    sync()
    media?.addEventListener?.("change", sync)
    if (window.parent !== window) {
      try {
        observer = new MutationObserver(sync)
        observer.observe(window.parent.document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "style", "data-ds-theme-source", "data-theme"],
        })
        if (window.parent.document.body) {
          observer.observe(window.parent.document.body, {
            attributes: true,
            attributeFilter: ["class", "style", "data-ds-dark-theme"],
          })
        }
      } catch {
        observer = undefined
      }
    }
    return () => {
      media?.removeEventListener?.("change", sync)
      observer?.disconnect()
    }
  }, [])
}

function searchScore(item: Capability, query: string) {
  const corpus = [
    item.name,
    item.description,
    item.id,
    item.version,
    typeLabels[item.type],
    item.category === "mcp" ? "MCP" : "",
    item.usage?.inputs,
    item.usage?.output,
    item.usage?.example,
    ...(item.usage?.steps ?? []),
    ...(item.dependencies ?? []).map(dependency => dependency.id),
  ].join(" ").toLocaleLowerCase("zh-CN")
  if (corpus.includes(query)) return 100
  const terms = new Set((query.match(/[\p{L}\p{N}-]{2,}/gu) ?? []).map(term => term.toLowerCase()))
  let score = 0
  for (const term of terms) {
    if (!corpus.includes(term)) continue
    score += term.length + (item.name.toLocaleLowerCase("zh-CN").includes(term) ? 6 : 0)
  }
  return score
}

function App() {
  useHostTheme()
  const [ready, setReady] = useState(false)
  const [catalog, setCatalog] = useState<Capability[]>([])
  const [localStates, setLocalStates] = useState<Record<string, LocalState>>({})
  const [updates, setUpdates] = useState<UpdateSummary>({})
  const [online, setOnline] = useState(false)
  const [onlineError, setOnlineError] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [serverUrl, setServerUrl] = useState(devDistributionUrl() || localStorage.getItem(STORAGE_KEY) || "")
  const [catalogUrlLocked, setCatalogUrlLocked] = useState(false)
  const [localOnly, setLocalOnly] = useState(localStorage.getItem(OFFLINE_STORAGE_KEY) === "true")
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const [aiFilter, setAiFilter] = useState(localStorage.getItem(AI_FILTER_KEY) === "true")
  const [aiSearch, setAiSearch] = useState<AiSearchState>({ query: "", status: "idle", ids: [] })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsError, setSettingsError] = useState("")
  const [selected, setSelected] = useState<Capability | null>(null)
  const [uninstallTarget, setUninstallTarget] = useState<Capability | null>(null)
  const [operations, setOperations] = useState<Record<string, Operation>>({})
  const [core, setCore] = useState<CoreStatus | null>(null)
  const [coreCheck, setCoreCheck] = useState<CoreCheck | null>(null)
  const [coreBusy, setCoreBusy] = useState<"check" | "stage" | "activate" | null>(null)
  const [coreError, setCoreError] = useState<{ title: string; detail: string } | null>(null)
  const [refreshBridge, setRefreshBridge] = useState<RequiredRefreshBridge>({})
  const [refreshRequired, setRefreshRequired] = useState(readRequiredRefreshes)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [feedbackEmail, setFeedbackEmail] = useState<string | null>(null)
  const [legacyManagerEnabled, setLegacyManagerEnabled] = useState(false)
  const [recoveryRequired, setRecoveryRequired] = useState(false)
  const [recoveryMessages, setRecoveryMessages] = useState<string[]>([])
  const [draftAttempts, setDraftAttempts] = useState<Record<string, DraftAttempt>>({})
  const [restartPending, setRestartPending] = useState(false)
  const [restartError, setRestartError] = useState("")
  const pendingDrafts = useRef(new Map<string, { itemId: string; timer: number }>())
  const aiSearchAbort = useRef<AbortController | null>(null)

  const activeServerUrl = localOnly ? "" : serverUrl

  function applyStatus(payload: StatusPayload) {
    setCatalog(Array.isArray(payload.catalog?.items) ? payload.catalog.items : [])
    setLocalStates(payload.localStates ?? {})
    setUpdates(payload.updates ?? {})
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
      })
    }
    if (payload.core) setCore(previous => ({ ...previous, ...payload.core }))
    if (payload.updates?.core?.updateAvailable && payload.updates.core.latestVersion) {
      setCoreCheck({
        updateAvailable: true,
        currentVersion: payload.updates.core.activeVersion,
        latestVersion: payload.updates.core.latestVersion,
      })
    }
    setError(null)
  }

  async function loadStatus(url = activeServerUrl, background = false) {
    if (!background) setLoading(true)
    try {
      const suffix = localOnly ? "?offline=1" : url ? `?server=${encodeURIComponent(url)}` : ""
      applyStatus(await requestJson<StatusPayload>(`/capability-center/api/status${suffix}`, {
        headers: { accept: "application/json" },
      }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setCatalog([])
      setLocalStates({})
    } finally {
      if (!background) setLoading(false)
    }
  }

  async function loadCoreStatus() {
    try {
      const payload = await requestJson<CoreStatus>("/capability-center/api/core/status", {
        headers: { accept: "application/json" },
      })
      setCore(payload)
      if (payload.refreshBridge) {
        setRefreshBridge({
          reload: payload.refreshBridge.reload === true,
          coreActivation: payload.refreshBridge.coreActivation === true,
          nativeRestart: payload.refreshBridge.nativeRestart === true,
        })
      }
    } catch (cause) {
      setCore({ version: null, error: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  useEffect(() => {
    let cancelled = false
    async function bootstrap() {
      try {
        const config = await requestJson<RuntimeConfig>("/capability-center/api/config", {
          headers: { accept: "application/json" },
        })
        if (cancelled) return
        setCatalogUrlLocked(config.catalogUrlLocked === true)
        if (config.catalogUrl && (config.catalogUrlLocked || !serverUrl)) setServerUrl(config.catalogUrl)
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

  useEffect(() => {
    if (!ready) return
    void Promise.all([loadCoreStatus(), loadStatus()])
    const timer = window.setInterval(() => {
      if (![...Object.values(operations)].some(operation => !operation.terminal)) void loadStatus(activeServerUrl, true)
    }, 15 * 60_000)
    return () => window.clearInterval(timer)
  }, [ready, serverUrl, localOnly])

  useEffect(() => {
    aiSearchAbort.current?.abort()
    aiSearchAbort.current = null
    setAiSearch({ query: "", status: "idle", ids: [] })
  }, [activeServerUrl, localOnly])

  useEffect(() => () => {
    aiSearchAbort.current?.abort()
  }, [])

  useEffect(() => {
    if (!refreshBridge.reload) {
      setRefreshRequired(new Map())
      writeRequiredRefreshes(new Map())
    }
  }, [refreshBridge.reload])

  useEffect(() => {
    function handleDraftAck(event: MessageEvent<unknown>) {
      if (event.origin !== window.location.origin || event.source !== window.parent) return
      const message = event.data
      if (!message || typeof message !== "object" || !("type" in message) || message.type !== OPEN_DRAFT_ACK) return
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
      } else {
        const detail = "error" in message && typeof message.error === "string" ? message.error.slice(0, 240) : "宿主未创建会话。"
        setDraftAttempts(previous => ({
          ...previous,
          [pending.itemId]: { status: "error", message: detail },
        }))
      }
    }
    window.addEventListener("message", handleDraftAck)
    return () => window.removeEventListener("message", handleDraftAck)
  }, [])

  function localState(item: Capability) {
    return localStates[item.id] ?? {}
  }

  function updateAvailable(item: Capability) {
    const local = localState(item)
    const current = local.currentVersion ?? item.version
    return online && !item.delisted && compareVersions(item.version, current) > 0
  }

  function statusFor(item: Capability) {
    const local = localState(item)
    if (item.revoked) return { tone: "destructive" as const, label: "已撤回", detail: "请更新到安全版本或卸载。" }
    if (!local.installed) return { tone: "secondary" as const, label: item.delisted ? "已下架" : "未安装", detail: local.detail ?? "本机未记录安装。" }
    if (local.enabled === false) {
      return local.activation === "restart-required"
        ? { tone: "destructive" as const, label: "等待重启", detail: local.detail ?? "已停用，等待重启后旧运行态退出。" }
        : { tone: "secondary" as const, label: "已停用", detail: local.detail ?? "安装文件保留，当前不可调用。" }
    }
    if (local.activation === "restart-required") return { tone: "destructive" as const, label: "等待重启", detail: "安装已保存，运行态尚未生效。" }
    const current = local.currentVersion ?? item.version
    if (updateAvailable(item)) {
      return { tone: "default" as const, label: "可更新", detail: `本机 ${current}，目录 ${item.version}` }
    }
    if (local.healthStatus === "disabled") return { tone: "default" as const, label: "部分停用", detail: local.detail ?? "部分运行项已在 DSH 中停用。" }
    if (local.ready) return { tone: "success" as const, label: "已启用", detail: local.detail ?? "自动检查通过。" }
    if (local.enabled && (!local.healthStatus || local.healthStatus === "unknown")) {
      return { tone: "success" as const, label: "已启用", detail: local.detail ?? "等待自动检查。" }
    }
    if (local.legacy) return { tone: "destructive" as const, label: "旧版", detail: local.detail ?? "保留原安装。" }
    return { tone: "destructive" as const, label: "异常", detail: local.detail ?? "建议检查与修复。" }
  }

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
      const payload = await requestJson<{ ids?: unknown }>("/capability-center/api/ai-search", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-capability-center": "1",
        },
        body: JSON.stringify({
          query: submitted,
          serverUrl: activeServerUrl,
          localOnly,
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

  function changeAiFilter(enabled: boolean) {
    aiSearchAbort.current?.abort()
    aiSearchAbort.current = null
    setAiFilter(enabled)
    setAiSearch({ query: "", status: "idle", ids: [] })
    localStorage.setItem(AI_FILTER_KEY, String(enabled))
  }

  const visibleItems = useMemo(() => {
    const searchQuery = query.trim()
    const normalized = searchQuery.toLocaleLowerCase("zh-CN")
    const filtered = catalog.filter(item => {
      if (item.hidden) return false
      const local = localStates[item.id] ?? {}
      if (filter === "installed" && !local.installed) return false
      if (filter === "new" && !updates.unread?.includes(item.id)) return false
      if (filter === "updates" && !updates.items?.[item.id] && !item.revoked) return false
      if (filter === "mcp" && item.category !== "mcp") return false
      if (!["all", "installed", "new", "updates", "mcp"].includes(filter) && item.type !== filter) return false
      return true
    })
    if (!normalized) return filtered
    if (aiFilter) {
      if (aiSearch.query === searchQuery && aiSearch.status === "ready") {
        const rank = new Map(aiSearch.ids.map((id, index) => [id, index]))
        return filtered
          .filter(item => rank.has(item.id))
          .sort((left, right) => rank.get(left.id)! - rank.get(right.id)!)
      }
      return filtered
    }
    return filtered.filter(item => searchScore(item, normalized) > 0)
      .sort((left, right) => {
        const delta = searchScore(right, normalized) - searchScore(left, normalized)
        return delta || left.name.localeCompare(right.name, "zh-CN")
      })
  }, [aiFilter, aiSearch, catalog, filter, localStates, query, updates])

  function notifyHost() {
    if (window.parent !== window) {
      window.parent.postMessage({ type: UPDATES_CHANGED, origin: window.location.origin }, window.location.origin)
    }
  }

  async function markNewRead() {
    if (!activeServerUrl) return
    try {
      const next = await requestJson<UpdateSummary>("/capability-center/api/updates/read", {
        method: "POST",
        headers: { "content-type": "application/json", "x-capability-center": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl, ids: updates.unread ?? [] }),
      })
      setUpdates(next)
      if (filter === "new") setFilter("all")
      notifyHost()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function saveServer(event: React.FormEvent) {
    event.preventDefault()
    let normalized: string
    try {
      const url = new URL(serverUrl)
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error()
      url.pathname = `${url.pathname.replace(/\/+$/u, "")}/`
      normalized = url.href
    } catch {
      setSettingsError("请输入完整的 HTTP 或 HTTPS 地址，且不要包含账号、查询参数或锚点。")
      return
    }
    setSettingsError("")
    setServerUrl(normalized)
    if (!catalogUrlLocked) localStorage.setItem(STORAGE_KEY, normalized)
    localStorage.setItem(OFFLINE_STORAGE_KEY, "false")
    setLocalOnly(false)
    setSettingsOpen(false)
    await loadStatus(normalized)
  }

  function toggleOffline() {
    const next = !localOnly
    setLocalOnly(next)
    localStorage.setItem(OFFLINE_STORAGE_KEY, String(next))
    setSettingsOpen(false)
  }

  async function runAction(item: Capability, action: Action) {
    const current = operations[item.id]
    if (current && !current.terminal) return
    setOperations(previous => ({
      ...previous,
      [item.id]: { action, status: "queued", phase: "正在提交", progress: 0, terminal: false },
    }))
    try {
      const payload = await requestJson<{ operation: Operation }>(`/capability-center/api/actions/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-capability-center": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl, itemId: item.id }),
      })
      let operation = { ...payload.operation, id: payload.operation.id }
      setOperations(previous => ({ ...previous, [item.id]: operation }))
      while (!operation.terminal) {
        await new Promise(resolve => window.setTimeout(resolve, 500))
        const next = await requestJson<{ operation: Operation }>(`/capability-center/api/operations/${encodeURIComponent(operation.id!)}`, {
          headers: { accept: "application/json" },
        })
        operation = { ...next.operation, id: operation.id }
        setOperations(previous => ({ ...previous, [item.id]: operation }))
      }
      await loadStatus(activeServerUrl, true)
      if (
        refreshBridge.reload
        && operation.status === "ready"
        && operation.activation === "applied"
        && ["install", "update"].includes(operation.action)
        && item.type === "plugin"
      ) {
        const next = new Map(refreshRequired)
        next.set(item.id, {
          action: operation.action as "install" | "update",
          version: item.version,
          at: Date.now(),
        })
        setRefreshRequired(next)
        writeRequiredRefreshes(next)
      }
      notifyHost()
    } catch (cause) {
      if (action === "enable" || action === "disable") {
        await loadStatus(activeServerUrl, true)
      }
      setOperations(previous => ({
        ...previous,
        [item.id]: {
          ...(previous[item.id] ?? { action }),
          status: "failed",
          terminal: true,
          phase: "失败",
          progress: 1,
          error: cause instanceof Error ? cause.message : String(cause),
        },
      }))
    }
  }

  async function toggleCapability(item: Capability, enabled: boolean) {
    const current = operations[item.id]
    if (current && !current.terminal) return
    setLocalStates(previous => ({
      ...previous,
      [item.id]: { ...(previous[item.id] ?? { installed: true }), enabled },
    }))
    await runAction(item, enabled ? "enable" : "disable")
  }

  function requestReload(item: Capability, refresh: RequiredRefresh) {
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
  }

  async function restartHost() {
    if (restartPending) return
    setRestartPending(true)
    setRestartError("")
    try {
      await requestJson("/capability-center/api/host/restart", {
        method: "POST",
        headers: { "content-type": "application/json", "x-capability-center": "1" },
        body: JSON.stringify({ confirm: true }),
      })
      await new Promise(resolve => window.setTimeout(resolve, 12_000))
      setRestartError("若 DSH 尚未重开，请退出并重新打开。")
    } catch (cause) {
      setRestartError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRestartPending(false)
    }
  }

  async function openTrial(item: Capability) {
    if (draftAttempts[item.id]?.status === "pending") return
    if (window.parent === window) {
      setDraftAttempts(previous => ({
        ...previous,
        [item.id]: { status: "error", message: "请从 DSH 侧栏打开能力中心后再试用。" },
      }))
      return
    }
    const requestId = crypto.randomUUID?.().replaceAll("-", "_") ?? `req_${Date.now().toString(36)}`
    const timer = window.setTimeout(() => {
      if (!pendingDrafts.current.has(requestId)) return
      pendingDrafts.current.delete(requestId)
      setDraftAttempts(previous => ({
        ...previous,
        [item.id]: { status: "error", message: "等待宿主确认超时。" },
      }))
    }, DRAFT_ACK_TIMEOUT_MS)
    pendingDrafts.current.set(requestId, { itemId: item.id, timer })
    setDraftAttempts(previous => ({
      ...previous,
      [item.id]: { status: "pending", message: "正在创建会话草稿。" },
    }))
    try {
      const payload = await requestJson<{ prompt: string }>("/capability-center/api/trials/prepare", {
        method: "POST",
        headers: { "content-type": "application/json", "x-capability-center": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl, itemId: item.id, requestId, source: "capability-center-frame" }),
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
      setDraftAttempts(previous => ({
        ...previous,
        [item.id]: { status: "error", message: cause instanceof Error ? cause.message : String(cause) },
      }))
    }
  }

  async function checkCore() {
    if (!activeServerUrl || coreBusy) return
    setCoreBusy("check")
    setCoreError(null)
    try {
      setCoreCheck(await requestJson<CoreCheck>(`/capability-center/api/core/check?server=${encodeURIComponent(activeServerUrl)}`, {
        headers: { accept: "application/json" },
      }))
    } catch (cause) {
      setCoreError({ title: "检查失败", detail: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setCoreBusy(null)
    }
  }

  async function stageCore() {
    if (!activeServerUrl || coreBusy) return
    setCoreBusy("stage")
    setCoreError(null)
    try {
      const payload = await requestJson<{ version: string; refreshRequired?: boolean }>("/capability-center/api/core/stage", {
        method: "POST",
        headers: { "content-type": "application/json", "x-capability-center": "1" },
        body: JSON.stringify({ serverUrl: activeServerUrl }),
      })
      setCore(previous => ({ ...previous, pending: { version: payload.version } }))
      if (payload.refreshRequired) setRefreshBridge(previous => ({ ...previous, coreActivation: true }))
      setCoreCheck(null)
    } catch (cause) {
      setCoreError({ title: "下载失败", detail: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setCoreBusy(null)
    }
  }

  async function activateCore() {
    const pending = core?.pending
    if (!pending?.version || coreBusy) return
    setCoreBusy("activate")
    setCoreError(null)
    try {
      const payload = await requestJson<{ activated: boolean; activeVersion: string; version: string }>("/capability-center/api/core/activate", {
        method: "POST",
        headers: { "content-type": "application/json", "x-capability-center": "1" },
        body: JSON.stringify({ version: pending.version }),
      })
      if (!payload.activated || payload.activeVersion !== payload.version) throw new Error("宿主未确认候选核心已接管。")
      setCore(previous => ({ ...previous, activeVersion: payload.activeVersion, version: payload.activeVersion, pending: null }))
      if (window.parent !== window) {
        window.parent.postMessage({
          type: RELOAD_DSH,
          target: "core",
          itemId: "capability-center-core",
          version: payload.activeVersion.slice(0, 80),
          action: "activate",
          origin: window.location.origin,
        }, window.location.origin)
      }
    } catch (cause) {
      setCoreError({ title: "切换失败", detail: cause instanceof Error ? cause.message : String(cause) })
      await loadCoreStatus()
    } finally {
      setCoreBusy(null)
    }
  }

  function openFeedback() {
    if (!feedbackEmail) return
    const body = [
      "反馈类型（问题 / 需求）",
      "",
      "",
      "相关能力及版本",
      "",
      "",
      "Windows 版本",
      "Windows 7 / Windows 10：",
      "",
      "DSH 版本",
      "",
      "",
      "复现步骤",
      "",
      "",
      "实际结果",
      "",
      "",
      "期望结果",
      "",
      "",
      "截图",
      "请在此说明并作为附件添加。",
      "",
      "能力中心核心",
      core?.activeVersion ? `v${core.activeVersion}` : "未知",
    ].join("\r\n").slice(0, 8_000)
    const anchor = document.createElement("a")
    anchor.href = `mailto:${feedbackEmail}?subject=${encodeURIComponent("[能力中心反馈] 问题或需求")}&body=${encodeURIComponent(body)}`
    anchor.style.display = "none"
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    setFeedbackOpen(false)
  }

  const unread = updates.unread?.length ?? 0
  const updateCount = Object.keys(updates.items ?? {}).length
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
  const aiCanClear = aiSearchReady
  const aiStatusText = aiSearchLoading
    ? "AI 正在读取能力清单并筛选…"
    : aiSearchReady
      ? `已为你筛选出 ${visibleItems.length} 个能力`
      : aiSearchFailed
        ? `AI 筛选失败：${aiSearch.error || "请重试。"}`
        : aiSearchStopped
          ? "已停止 AI 筛选，可重新发送"
          : normalizedQuery
            ? "按回车或点击发送，让 DSH 默认模型筛选"
            : "输入任务后按回车或点击发送"

  const noticeTitle = corePending
    ? `核心 ${corePending} 已暂存`
    : coreError?.title
      ?? (coreCheck?.updateAvailable
        ? `发现核心 ${coreCheck.latestVersion}`
        : coreCheck
          ? coreCheck.latestVersion === null
            ? "目录没有兼容的核心版本"
            : compareVersions(coreCheck.currentVersion, coreCheck.latestVersion) > 0
              ? `当前核心 ${coreCheck.currentVersion} 高于目录版本`
              : `核心 ${coreCheck.currentVersion} 已是最新版本`
          : "")

  return (
    <>
      <main className="mx-auto min-h-screen w-full max-w-6xl px-4 py-5 md:px-6 md:py-7">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl border border-border bg-card text-foreground">
              <Blocks className="size-5" />
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-[-0.025em]">能力中心</h1>
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className={cn("size-1.5 rounded-full", online ? "bg-emerald-500" : "bg-muted-foreground")} />
                {preview ? "本地预览" : loading ? "正在同步" : localOnly ? "仅本机" : online ? "目录已连接" : "目录不可用"}
                {activeCoreVersion && <span>· 核心 v{activeCoreVersion}</span>}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void checkCore()} disabled={!activeServerUrl || coreBusy !== null}>
              <RefreshCw className={cn(coreBusy === "check" && "animate-spin")} />
              检查核心
            </Button>
            {coreCheck?.updateAvailable && !corePending && (
              <Button size="sm" onClick={() => void stageCore()} disabled={coreBusy !== null}>
                <Download />
                下载
              </Button>
            )}
            <Button
              variant="outline"
              size="icon"
              onClick={() => setFeedbackOpen(true)}
              aria-label="反馈问题或需求"
            >
              <MessageSquare />
            </Button>
            <Button variant="outline" size="icon" onClick={() => setSettingsOpen(true)} aria-label="打开设置">
              <Settings />
            </Button>
          </div>
        </header>

        <div className="mt-4 space-y-3">
          {preview && (
            <Alert variant="info">
              <AlertTitle>本地预览</AlertTitle>
              <AlertDescription>可以查看界面；安装、更新和宿主刷新需要在 DSH 中执行。</AlertDescription>
            </Alert>
          )}
          {legacyManagerEnabled && (
            <Alert variant="warning">
              <AlertTitle>检测到旧版管理器</AlertTitle>
              <AlertDescription>请在 DSH 插件页停用并移除 capability-center-demo 一次。</AlertDescription>
            </Alert>
          )}
          {recoveryRequired && (
            <Alert variant="destructive">
              <AlertTitle>需要恢复确认</AlertTitle>
              <AlertDescription>{recoveryMessages.join("；") || "检测到未完成操作，已停止自动修改。"}</AlertDescription>
            </Alert>
          )}
          {(unread > 0 || updateCount > 0 || revokedCount > 0 || updates.stale) && (
            <Alert>
              <AlertTitle>目录动态</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center gap-2">
                <span>
                  {[
                    unread ? `${unread} 项新能力` : "",
                    updateCount ? `${updateCount} 项可更新` : "",
                    revokedCount ? `${revokedCount} 项被撤回` : "",
                    updates.stale ? "正在使用上次确认的数据" : "",
                  ].filter(Boolean).join(" · ")}
                </span>
                {unread > 0 && (
                  <>
                    <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setFilter("new")}>查看上新</Button>
                    <Button variant="link" size="sm" className="h-auto p-0" onClick={() => void markNewRead()}>全部已读</Button>
                  </>
                )}
              </AlertDescription>
            </Alert>
          )}
          {noticeTitle && !preview && (
            <Alert variant={coreError ? "destructive" : corePending ? "info" : "default"}>
              <AlertTitle>{noticeTitle}</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center gap-2">
                <span>{coreError?.detail ?? (corePending ? "下载已完成，需要激活后生效。" : "")}</span>
                {corePending && refreshBridge.coreActivation && (
                  <Button size="sm" onClick={() => void activateCore()} disabled={coreBusy !== null}>
                    {coreBusy === "activate" ? "正在切换" : "刷新生效"}
                  </Button>
                )}
                {corePending && !refreshBridge.coreActivation && canRestart && (
                  <Button size="sm" onClick={() => void restartHost()} disabled={restartPending}>
                    {restartPending ? "正在重启" : "重启 DSH"}
                  </Button>
                )}
                {restartError && <span className="text-xs">{restartError}</span>}
              </AlertDescription>
            </Alert>
          )}
          {onlineError && (
            <Alert>
              <AlertTitle>目录暂时不可用</AlertTitle>
              <AlertDescription>{onlineError}。已安装能力仍可在本机管理。</AlertDescription>
            </Alert>
          )}
        </div>

        <section className="mt-6">
          <div className="mb-3 flex items-end justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold">能力</h2>
              <p className="text-sm text-muted-foreground">
                {loading
                  ? "正在读取"
                  : error
                    ? "读取失败"
                    : `${visibleItems.length} 项`}
              </p>
            </div>
          </div>

          <div className="grid gap-x-3 gap-y-2 md:grid-cols-[minmax(0,1fr)_auto] md:items-start">
            <div>
              <form
                className={cn("capability-search", aiFilter && "capability-search--ai")}
                onSubmit={event => void runAiSearch(event)}
              >
                <label htmlFor="capability-search" className="sr-only">搜索能力</label>
                <Search className="pointer-events-none absolute left-3 top-1/2 z-[2] size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="capability-search"
                  className={cn("capability-search__input h-10 pl-9", aiFilter && "pr-12")}
                  type="search"
                  value={query}
                  onChange={event => changeQuery(event.target.value)}
                  maxLength={1000}
                  onKeyDown={event => {
                    if (event.key === "Escape") changeQuery("")
                  }}
                  aria-describedby={aiFilter ? "ai-search-status" : undefined}
                  placeholder={aiFilter ? "描述任务，按回车让 AI 筛选" : "搜索能力"}
                />
                {aiFilter && (
                  <Button
                    type={aiSearchLoading || aiCanClear ? "button" : "submit"}
                    variant="ghost"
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
                        : "发送"}
                  >
                    {aiSearchLoading ? <Square className="fill-current" /> : aiCanClear ? <X /> : <Send />}
                  </Button>
                )}
              </form>
              {aiFilter && (
                <p
                  id="ai-search-status"
                  className={cn(
                    "mt-1.5 text-xs leading-5",
                    aiSearchReady ? "text-emerald-600" : aiSearchFailed ? "text-destructive" : "text-muted-foreground",
                  )}
                  aria-live="polite"
                  title={aiSearchFailed ? aiSearch.error : undefined}
                >
                  {aiStatusText}
                </p>
              )}
            </div>
            <div className="flex min-h-10 items-center justify-between gap-3 px-1 md:justify-start">
              <div className="flex items-center gap-1.5">
                <Sparkles className={cn(
                  "size-4",
                  aiFilter ? "text-primary" : "text-muted-foreground",
                  aiSearchLoading && "animate-pulse",
                )} />
                <Label htmlFor="ai-filter">AI 筛选</Label>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="AI 筛选说明"
                      className="grid size-5 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <CircleHelp className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" align="end">
                    提交后，将能力清单和搜索内容发送给 DSH 默认模型筛选。
                  </TooltipContent>
                </Tooltip>
              </div>
              <Switch
                id="ai-filter"
                checked={aiFilter}
                onCheckedChange={changeAiFilter}
              />
            </div>
          </div>

          <div className="mt-3 overflow-x-auto pb-1">
            <Tabs value={filter} onValueChange={value => setFilter(value as Filter)}>
              <TabsList className="h-auto flex-wrap justify-start">
                {filterItems.map(item => (
                  <TabsTrigger key={item.value} value={item.value}>{item.label}</TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>

          {error ? (
            <div className="mt-3 rounded-xl border border-destructive/25 bg-card p-8 text-center">
              <CircleAlert className="mx-auto mb-3 size-7 text-destructive" />
              <div className="font-medium">读取失败</div>
              <p className="mt-1 text-sm text-muted-foreground">{error}</p>
              <Button className="mt-4" variant="outline" onClick={() => void loadStatus()}>重试</Button>
            </div>
          ) : loading && catalog.length === 0 ? (
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {[0, 1, 2, 3].map(value => <div key={value} className="h-44 animate-pulse rounded-xl border bg-card" />)}
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="mt-3 rounded-xl border bg-card p-10 text-center">
              <Unplug className="mx-auto mb-3 size-8 text-muted-foreground/60" />
              <div className="font-medium">{catalog.length === 0 ? "当前没有可用能力" : "没有匹配的能力"}</div>
              <p className="mt-1 text-sm text-muted-foreground">
                {catalog.length === 0 ? "目录发布能力后会显示在这里。" : "清除搜索或切换筛选条件。"}
              </p>
            </div>
          ) : (
            <ol className="mt-3 grid gap-3 md:grid-cols-2">
              {visibleItems.map(item => {
                const local = localState(item)
                const status = statusFor(item)
                const operation = operations[item.id]
                const draft = draftAttempts[item.id]
                const refresh = refreshRequired.get(item.id)
                const updating = operation && !operation.terminal
                const switchable = local.installed && local.togglable !== false && !item.revoked
                return (
                  <li key={item.id}>
                    <Card className="h-full border-border bg-card transition-colors duration-150 hover:border-border-strong">
                      <CardContent className="flex h-full flex-col p-5">
                        <button
                          className="text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => setSelected(item)}
                          aria-label={`查看 ${item.name} 详情`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="flex min-w-0 gap-3">
                              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
                                <FileCode2 className="size-4" />
                              </span>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="truncate font-semibold">{item.name}</span>
                                  {updates.unread?.includes(item.id) && <Badge>上新</Badge>}
                                </div>
                                <div className="mt-1 text-xs text-muted-foreground">
                                  {item.category === "mcp" ? "MCP" : typeLabels[item.type]} · v{local.currentVersion ?? item.version}
                                </div>
                              </div>
                            </div>
                            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                          </div>
                          <p className="mt-3 line-clamp-3 text-sm leading-6 text-muted-foreground">{item.description}</p>
                        </button>

                        <div className="mt-4 flex items-center justify-between gap-3">
                          <Badge variant={status.tone} title={status.detail}>{status.label}</Badge>
                          {switchable && (
                            <div className="flex items-center gap-2 text-xs text-muted-foreground">
                              <span>{local.enabled === false ? "已停用" : "已启用"}</span>
                              <Switch
                                checked={local.enabled !== false}
                                disabled={Boolean(updating)}
                                aria-label={`${local.enabled === false ? "启用" : "停用"} ${item.name}`}
                                onCheckedChange={enabled => void toggleCapability(item, enabled)}
                              />
                            </div>
                          )}
                        </div>

                        {updating && (
                          <div className="mt-4 space-y-2">
                            <div className="flex justify-between gap-2 text-xs">
                              <span>{operation.phase}</span>
                              <span>{Math.round(operation.progress * 100)}%</span>
                            </div>
                            <Progress value={operation.progress * 100} />
                          </div>
                        )}
                        {operation?.status === "failed" && (
                          <p className="mt-3 text-xs text-destructive">{operation.error ?? operation.phase}</p>
                        )}
                        {draft && <p className={cn("mt-3 text-xs", draft.status === "error" ? "text-destructive" : "text-muted-foreground")}>{draft.message}</p>}

                        <div className="mt-auto flex flex-wrap justify-end gap-2 pt-4">
                          {refresh && local.ready && (
                            refreshBridge.reload
                              ? <Button size="sm" onClick={() => requestReload(item, refresh)}>刷新页面生效</Button>
                              : <span className="text-xs text-muted-foreground">已生效，请手动刷新页面</span>
                          )}
                          {!refresh && !local.installed && (
                            <Button size="sm" disabled={!online || Boolean(updating)} onClick={() => void runAction(item, "install")}>
                              {operation?.action === "install" && updating ? "安装中" : "安装"}
                            </Button>
                          )}
                          {!refresh && local.installed && updateAvailable(item) && (
                            <Button size="sm" disabled={Boolean(updating)} onClick={() => void runAction(item, "update")}>
                              {operation?.action === "update" && updating ? "更新中" : "更新"}
                            </Button>
                          )}
                          {!refresh && local.installed && local.ready && !item.revoked && item.trialAvailable !== false && (
                            <Button size="sm" variant="outline" onClick={() => void openTrial(item)} disabled={draft?.status === "pending"}>
                              <ExternalLink />
                              去使用
                            </Button>
                          )}
                        </div>
                      </CardContent>
                    </Card>
                  </li>
                )
              })}
            </ol>
          )}
        </section>

      </main>

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>设置</DialogTitle>
            <DialogDescription>目录连接和离线管理</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={saveServer}>
            <div className="space-y-2">
              <Label htmlFor="server-url">分发服务器地址</Label>
              <Input
                id="server-url"
                type="url"
                value={serverUrl}
                disabled={catalogUrlLocked || preview}
                onChange={event => setServerUrl(event.target.value)}
                spellCheck={false}
              />
              <p className={cn("text-xs leading-5", settingsError ? "text-destructive" : "text-muted-foreground")}>
                {settingsError || (catalogUrlLocked
                  ? "该地址由部署配置。"
                  : "通常使用包内默认地址，无需修改。")}
              </p>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={preview || !serverUrl} onClick={toggleOffline}>
                {localOnly ? "返回目录" : "离线管理"}
              </Button>
              <Button disabled={catalogUrlLocked || preview}>
                <Server />
                保存并刷新
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={selected !== null} onOpenChange={open => !open && setSelected(null)}>
        <DialogContent className="max-w-2xl">
          {selected && (() => {
            const local = localState(selected)
            const status = statusFor(selected)
            const operation = operations[selected.id]
            return (
              <>
                <DialogHeader>
                  <div className="flex flex-wrap items-center gap-2">
                    <DialogTitle>{selected.name}</DialogTitle>
                    <Badge variant={status.tone}>{status.label}</Badge>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <DialogDescription>
                      {selected.category === "mcp" ? "MCP" : typeLabels[selected.type]} · v{local.currentVersion ?? selected.version}
                    </DialogDescription>
                    {local.installed && local.togglable !== false && !selected.revoked && (
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Label htmlFor={`capability-enabled-${selected.id}`}>
                          {local.enabled === false ? "已停用" : "已启用"}
                        </Label>
                        <Switch
                          id={`capability-enabled-${selected.id}`}
                          checked={local.enabled !== false}
                          disabled={Boolean(operation && !operation.terminal)}
                          onCheckedChange={enabled => void toggleCapability(selected, enabled)}
                        />
                      </div>
                    )}
                    {local.installed && local.togglable === false && (
                      <span className="text-xs text-muted-foreground">
                        {local.toggleHint ?? "该能力不可单独启停"}
                      </span>
                    )}
                  </div>
                </DialogHeader>
                <div className="min-h-0 space-y-5 overflow-auto">
                  <p className="text-sm leading-6 text-muted-foreground">{selected.description}</p>
                  {operation && (
                    <div className="rounded-lg border p-4">
                      <div className="mb-2 flex justify-between gap-2 text-sm">
                        <span>{operation.status === "failed" ? "操作失败" : operation.phase}</span>
                        <span>{Math.round(operation.progress * 100)}%</span>
                      </div>
                      <Progress value={operation.progress * 100} />
                      {operation.error && <p className="mt-2 text-xs text-destructive">{operation.error}</p>}
                      {operation.logs?.length ? (
                        <details className="mt-3 text-xs text-muted-foreground">
                          <summary className="cursor-pointer">日志</summary>
                          <ol className="mt-2 space-y-1">
                            {operation.logs.map((entry, index) => <li key={index}>{entry.message}</li>)}
                          </ol>
                        </details>
                      ) : null}
                    </div>
                  )}
                  {selected.usage && (
                    <section>
                      <h3 className="mb-2 text-sm font-semibold">使用说明</h3>
                      {selected.usage.steps?.length ? (
                        <ol className="list-decimal space-y-1 pl-5 text-sm leading-6 text-muted-foreground">
                          {selected.usage.steps.map(step => <li key={step}>{step}</li>)}
                        </ol>
                      ) : null}
                      <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-[90px_minmax(0,1fr)]">
                        {selected.usage.inputs && <><dt className="text-muted-foreground">输入</dt><dd>{selected.usage.inputs}</dd></>}
                        {selected.usage.output && <><dt className="text-muted-foreground">输出</dt><dd>{selected.usage.output}</dd></>}
                        {selected.usage.example && <><dt className="text-muted-foreground">示例</dt><dd>{selected.usage.example}</dd></>}
                      </dl>
                    </section>
                  )}
                  <details className="rounded-lg border p-4 text-sm">
                    <summary className="cursor-pointer font-medium">制品与依赖</summary>
                    <dl className="mt-3 grid gap-3 sm:grid-cols-[90px_minmax(0,1fr)]">
                      <dt className="text-muted-foreground">能力 ID</dt><dd className="break-all font-mono text-xs">{selected.id}</dd>
                      <dt className="text-muted-foreground">来源</dt><dd>{local.source || (selected.delisted ? "本机缓存" : "目录")}</dd>
                      <dt className="text-muted-foreground">制品</dt><dd className="break-all font-mono text-xs">{selected.artifact?.path ?? "无独立制品"}</dd>
                      <dt className="text-muted-foreground">依赖</dt><dd>{selected.dependencies?.map(value => `${value.id}@${value.version}`).join("、") || "无"}</dd>
                    </dl>
                  </details>
                </div>
                <DialogFooter className="flex-wrap">
                  {local.activation === "restart-required" && canRestart && (
                    <Button variant="outline" onClick={() => void restartHost()} disabled={restartPending}>
                      {restartPending ? "正在重启" : "重启 DSH"}
                    </Button>
                  )}
                  {local.activation === "restart-required" && !canRestart && (
                    <span className="mr-auto self-center text-xs text-muted-foreground">请退出并重新打开 DSH</span>
                  )}
                  {local.installed && (
                    <Button variant="outline" disabled={Boolean(operation && !operation.terminal)} onClick={() => void runAction(selected, "diagnose")}>
                      <Wrench />
                      检查与修复
                    </Button>
                  )}
                  {local.installed && !local.preexisting && (
                    <Button variant="destructive" onClick={() => setUninstallTarget(selected)}>
                      卸载
                    </Button>
                  )}
                  {local.preexisting && <span className="self-center text-xs text-muted-foreground">卸载需到 DSH 插件页管理</span>}
                </DialogFooter>
              </>
            )
          })()}
        </DialogContent>
      </Dialog>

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

      <Dialog open={feedbackOpen} onOpenChange={setFeedbackOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>反馈问题或需求</DialogTitle>
            <DialogDescription>将打开系统默认邮件应用，并附上预填正文。</DialogDescription>
          </DialogHeader>
          <p className="text-sm leading-6 text-muted-foreground">
            请补充问题及需求、能力版本、Windows/DSH 版本、步骤与结果，并附能说明问题的截图。
          </p>
          {!feedbackEmail && <Alert><AlertDescription>反馈邮箱尚未配置。</AlertDescription></Alert>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setFeedbackOpen(false)}>取消</Button>
            <Button disabled={!feedbackEmail} onClick={openFeedback}>
              <Mail />
              打开邮件
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Toaster richColors position="top-center" closeButton />
    </>
  )
}

type RequiredRefreshBridge = Pick<RefreshBridge, "reload" | "coreActivation" | "nativeRestart">

import { createRoot } from "react-dom/client"

window.addEventListener("keydown", event => {
  if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return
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
