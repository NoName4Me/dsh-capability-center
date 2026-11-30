import { useEffect, useMemo, useState } from "react"
import {
  Activity,
  Archive,
  ArrowLeft,
  Boxes,
  CheckCircle2,
  ChevronRight,
  Clipboard,
  Clock3,
  FileArchive,
  History,
  LayoutDashboard,
  LogOut,
  Package,
  PackageOpen,
  RefreshCw,
  Search,
  Upload,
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
} from "../../web/components/ui/alert-dialog"
import { Alert, AlertDescription, AlertTitle } from "../../web/components/ui/alert"
import { Badge } from "../../web/components/ui/badge"
import { Button } from "../../web/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../web/components/ui/dialog"
import { Input } from "../../web/components/ui/input"
import { Label } from "../../web/components/ui/label"
import { Tabs, TabsList, TabsTrigger } from "../../web/components/ui/tabs"
import { cn } from "../../web/lib/utils"
import "../../web/styles.css"

const TOKEN_KEY = "capability-center.admin-token"

type VersionState = "draft" | "published" | "delisted" | "revoked"
type ChangeAction = "publish" | "delist" | "revoke"

interface VersionItem {
  id: string
  type: "plugin" | "skill" | "composite" | "core"
  name: string
  version: string
  description: string
  install?: { packageName?: string }
  artifact?: { path: string; bytes: number; sha256: string }
}

interface VersionRecord {
  id: string
  version: string
  item: VersionItem
  state: VersionState
  created: string
  first_published?: string | null
  published?: string | null
  upload_sha256?: string | null
  upload_bytes?: number | null
}

interface AuditRecord {
  at: string
  action: string
  id: string
  version: string
}

interface AdminPayload {
  versions: VersionRecord[]
  audit: AuditRecord[]
}

interface PublicCatalog {
  revision: number
  items: VersionItem[]
}

interface CapabilityGroup {
  id: string
  item: VersionItem
  versions: VersionRecord[]
  latest: VersionRecord
  published: VersionRecord | null
  firstPublished?: string | null
}

type AdminView = "overview" | "capabilities" | "activity" | "upload" | "detail"

interface AdminRoute {
  view: AdminView
  id?: string
}

const stateLabels: Record<VersionState, string> = {
  draft: "草稿",
  published: "已发布",
  delisted: "已下架",
  revoked: "已撤回",
}

const typeLabels: Record<VersionItem["type"], string> = {
  plugin: "插件",
  skill: "技能",
  composite: "能力包",
  core: "核心",
}

const actionLabels: Record<ChangeAction, string> = {
  publish: "发布",
  delist: "下架",
  revoke: "撤回",
}

function formatDate(value?: string | null) {
  if (!value) return "未记录"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date)
}

function formatBytes(value?: number | null) {
  if (!value) return "未记录"
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / 1024 / 1024).toFixed(1)} MiB`
}

function compareVersions(leftValue: string, rightValue: string) {
  const parse = (value: string) => {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u.exec(value)
    return match ? {
      numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
      prerelease: match[4]?.split(".") ?? [],
    } : null
  }
  const left = parse(leftValue)
  const right = parse(rightValue)
  if (!left || !right) return leftValue.localeCompare(rightValue)
  for (let index = 0; index < 3; index += 1) {
    if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] - right.numbers[index]
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0
  if (!left.prerelease.length) return 1
  if (!right.prerelease.length) return -1
  return left.prerelease.join(".").localeCompare(right.prerelease.join("."))
}

function groupVersions(records: VersionRecord[]) {
  const grouped = new Map<string, VersionRecord[]>()
  for (const record of records) {
    const values = grouped.get(record.id) ?? []
    values.push(record)
    grouped.set(record.id, values)
  }
  return [...grouped.entries()].map(([id, values]): CapabilityGroup => {
    const versions = [...values].sort((left, right) => (
      compareVersions(right.version, left.version)
      || new Date(right.created).getTime() - new Date(left.created).getTime()
    ))
    const published = versions.find(record => record.state === "published") ?? null
    return {
      id,
      item: versions[0].item,
      versions,
      latest: versions[0],
      published,
      firstPublished: versions.find(record => record.first_published)?.first_published,
    }
  }).sort((left, right) => (
    new Date(right.latest.created).getTime() - new Date(left.latest.created).getTime()
    || left.item.name.localeCompare(right.item.name, "zh-CN")
  ))
}

function actionsFor(state: VersionState): ChangeAction[] {
  if (state === "draft") return ["publish"]
  if (state === "published") return ["delist", "revoke"]
  if (state === "delisted") return ["publish", "revoke"]
  return []
}

function routeFromHash(): AdminRoute {
  const value = window.location.hash.replace(/^#\/?/u, "")
  if (value.startsWith("capabilities/")) {
    const id = decodeURIComponent(value.slice("capabilities/".length))
    return id ? { view: "detail", id } : { view: "capabilities" }
  }
  if (["capabilities", "activity", "upload"].includes(value)) {
    return { view: value as AdminView }
  }
  return { view: "overview" }
}

function hashForRoute(route: AdminRoute) {
  if (route.view === "detail" && route.id) return `#/capabilities/${encodeURIComponent(route.id)}`
  if (route.view === "overview") return "#/overview"
  return `#/${route.view}`
}

async function readJson<T>(response: Response) {
  const payload = await response.json().catch(() => null) as { error?: string } | null
  if (!response.ok) throw new Error(payload?.error ?? `请求失败（HTTP ${response.status}）`)
  return payload as T
}

function StateBadge({ state }: { state: VersionState }) {
  return (
    <Badge
      variant={state === "published" ? "success" : state === "draft" ? "secondary" : "destructive"}
    >
      {stateLabels[state]}
    </Badge>
  )
}

function capabilityStatus(group: CapabilityGroup) {
  if (group.latest.state === "draft") return { label: "待发布", variant: "warning" as const }
  if (group.versions.some(record => record.state === "revoked")) return { label: "已撤回", variant: "destructive" as const }
  if (group.latest.state === "delisted") return { label: "已下架", variant: "destructive" as const }
  if (group.published) return { label: "可分发", variant: "success" as const }
  return { label: stateLabels[group.latest.state], variant: "secondary" as const }
}

function CapabilityRow({ group, onOpen }: { group: CapabilityGroup; onOpen: () => void }) {
  const status = capabilityStatus(group)
  return (
    <button
      type="button"
      className="dsh-row grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-4 text-left outline-none"
      onClick={onOpen}
    >
      <span className="flex min-w-0 items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-secondary text-muted-foreground">
          <PackageOpen className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2">
            <strong className="truncate text-[14px] font-semibold tracking-[-0.01em]">{group.item.name}</strong>
            <Badge variant="outline">{typeLabels[group.item.type]}</Badge>
            <Badge variant={status.variant}>{status.label}</Badge>
          </span>
          <span className="mt-1 block truncate text-xs text-muted-foreground">{group.id}</span>
          <span className="mt-2 line-clamp-1 block text-sm text-muted-foreground">{group.item.description}</span>
          <span className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--tertiary-foreground)]">
            <span>最新 v{group.latest.version}</span>
            <span>{group.versions.length} 个版本</span>
            <span>{formatDate(group.latest.created)}</span>
          </span>
        </span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-[var(--tertiary-foreground)]" />
    </button>
  )
}

function Login({ onLogin }: { onLogin: (token: string) => Promise<void> }) {
  const [token, setToken] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const candidate = token.trim()
    if (candidate.length < 24) {
      setError("管理员令牌至少需要 24 个字符。")
      return
    }
    setBusy(true)
    setError("")
    try {
      await onLogin(candidate)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="grid min-h-screen place-items-center bg-background px-4 py-10">
      <div className="w-full max-w-[380px]">
        <div className="mb-6 flex items-center gap-3">
          <span className="grid size-10 place-items-center rounded-xl border border-border bg-card text-foreground">
            <Package className="size-5" />
          </span>
          <div>
            <div className="text-[15px] font-semibold tracking-[-0.01em]">能力中心</div>
            <div className="text-xs text-muted-foreground">版本与发布管理</div>
          </div>
        </div>
        <section className="dsh-surface p-6">
          <div className="mb-5">
            <h1 className="text-lg font-semibold">管理员登录</h1>
            <p className="mt-1 text-sm text-muted-foreground">输入环境变量中配置的管理员令牌。</p>
          </div>
          <form className="space-y-4" onSubmit={submit}>
            <div className="space-y-2">
              <Label htmlFor="admin-token">管理员令牌</Label>
              <Input
                id="admin-token"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={token}
                onChange={event => setToken(event.target.value)}
              />
            </div>
            {error && (
              <Alert variant="destructive">
                <AlertTitle>无法登录</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button className="w-full" disabled={busy}>
              {busy ? "正在验证" : "登录"}
            </Button>
            <p className="text-xs leading-5 text-muted-foreground">
              令牌只保存在当前浏览器标签页的会话存储中。
            </p>
          </form>
        </section>
      </div>
    </main>
  )
}

function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY) ?? "")
  const [versions, setVersions] = useState<VersionRecord[]>([])
  const [audit, setAudit] = useState<AuditRecord[]>([])
  const [catalog, setCatalog] = useState<PublicCatalog | null>(null)
  const [route, setRoute] = useState<AdminRoute>(routeFromHash)
  const [query, setQuery] = useState("")
  const [stateFilter, setStateFilter] = useState("all")
  const [detailTab, setDetailTab] = useState("versions")
  const [declaration, setDeclaration] = useState<VersionRecord | null>(null)
  const [pendingChange, setPendingChange] = useState<{ record: VersionRecord; action: ChangeAction } | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [dragging, setDragging] = useState(false)
  const [uploading, setUploading] = useState(false)

  async function request<T>(path: string, body?: unknown, authToken = token) {
    const response = await fetch(`/api/admin/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (response.status === 401) throw new Error("管理员令牌无效或已失效。")
    return await readJson<T>(response)
  }

  async function load(authToken = token) {
    const [admin, publicCatalog] = await Promise.all([
      request<AdminPayload>("versions", undefined, authToken),
      fetch("/catalog.json", { cache: "no-store" })
        .then(readJson<PublicCatalog>)
        .catch(() => null),
    ])
    setVersions(admin.versions)
    setAudit(admin.audit)
    setCatalog(publicCatalog)
  }

  async function login(candidate: string) {
    await load(candidate)
    setToken(candidate)
    sessionStorage.setItem(TOKEN_KEY, candidate)
  }

  function logout(message?: string) {
    setToken("")
    setVersions([])
    setAudit([])
    setCatalog(null)
    sessionStorage.removeItem(TOKEN_KEY)
    if (message) toast.error(message)
  }

  async function refresh() {
    setRefreshing(true)
    try {
      await load()
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes("令牌")) logout(cause.message)
      else toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRefreshing(false)
    }
  }

  async function change() {
    if (!pendingChange) return
    try {
      await request("change", {
        id: pendingChange.record.id,
        version: pendingChange.record.version,
        action: pendingChange.action,
      })
      toast.success(`${pendingChange.record.item.name} v${pendingChange.record.version} 已${actionLabels[pendingChange.action]}`)
      setPendingChange(null)
      await load()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function upload() {
    if (!file) return
    setUploading(true)
    try {
      const response = await fetch("/api/admin/upload", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/zip" },
        body: file,
      })
      if (response.status === 401) {
        logout("管理员令牌无效或已失效。")
        return
      }
      const result = await readJson<{ id: string; version: string }>(response)
      setFile(null)
      await load()
      toast.success(`${result.id}@${result.version} 已校验，等待发布`)
      navigate({ view: "detail", id: result.id })
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setUploading(false)
    }
  }

  const capabilities = useMemo(() => groupVersions(versions), [versions])

  const visibleCapabilities = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase("zh-CN")
    return capabilities.filter(group => {
      if (stateFilter === "attention" && !group.versions.some(record => ["delisted", "revoked"].includes(record.state))) return false
      if (!["all", "attention"].includes(stateFilter) && !group.versions.some(record => record.state === stateFilter)) return false
      if (!normalized) return true
      return `${group.item.name} ${group.id} ${group.item.description} ${group.versions.map(record => record.version).join(" ")}`
        .toLocaleLowerCase("zh-CN")
        .includes(normalized)
    })
  }, [capabilities, query, stateFilter])

  const metrics = useMemo(() => ({
    capabilities: capabilities.length,
    total: versions.length,
    draft: versions.filter(record => record.state === "draft").length,
    published: versions.filter(record => record.state === "published").length,
    attention: versions.filter(record => ["delisted", "revoked"].includes(record.state)).length,
  }), [capabilities.length, versions])

  const selectedCapability = route.view === "detail"
    ? capabilities.find(group => group.id === route.id) ?? null
    : null

  const selectedAudit = useMemo(
    () => route.view === "detail" && route.id
      ? audit.filter(entry => entry.id === route.id)
      : [],
    [audit, route],
  )

  function navigate(next: AdminRoute) {
    const hash = hashForRoute(next)
    if (window.location.hash !== hash) window.history.pushState({}, "", hash)
    setRoute(next)
  }

  useEffect(() => {
    if (token) void refresh()
    // Restore the current browser session after a page reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const syncRoute = () => setRoute(routeFromHash())
    window.addEventListener("popstate", syncRoute)
    window.addEventListener("hashchange", syncRoute)
    return () => {
      window.removeEventListener("popstate", syncRoute)
      window.removeEventListener("hashchange", syncRoute)
    }
  }, [])

  if (!token) return <Login onLogin={login} />

  const navigation: { view: AdminView; label: string; icon: typeof LayoutDashboard }[] = [
    { view: "overview", label: "概览", icon: LayoutDashboard },
    { view: "capabilities", label: "能力", icon: Boxes },
    { view: "activity", label: "操作记录", icon: History },
    { view: "upload", label: "上传版本", icon: Upload },
  ]
  const activeView = route.view === "detail" ? "capabilities" : route.view
  const pageTitle = route.view === "detail"
    ? "能力详情"
    : navigation.find(item => item.view === route.view)?.label ?? "概览"
  const detailVersions = selectedCapability?.versions ?? []
  const currentPublished = selectedCapability?.published ?? null

  return (
    <>
      <div className="min-h-screen bg-background lg:grid lg:grid-cols-[228px_minmax(0,1fr)]">
        <aside className="dsh-sidebar sticky top-0 hidden h-screen border-r border-border px-3 py-4 lg:flex lg:flex-col">
          <button
            type="button"
            className="flex items-center gap-3 rounded-xl px-2 py-1.5 text-left"
            onClick={() => navigate({ view: "overview" })}
          >
            <span className="grid size-9 place-items-center rounded-xl border border-border bg-card text-foreground">
              <Package className="size-4.5" />
            </span>
            <span>
              <strong className="block text-sm font-semibold tracking-[-0.015em]">能力中心</strong>
              <span className="block text-xs text-muted-foreground">版本与发布</span>
            </span>
          </button>

          <nav className="mt-7 space-y-1">
            {navigation.map(item => {
              const Icon = item.icon
              const active = activeView === item.view
              return (
                <button
                  key={item.view}
                  type="button"
                  className={cn(
                    "flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-sm transition-colors",
                    active
                      ? "bg-card text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                  onClick={() => navigate({ view: item.view })}
                >
                  <Icon className="size-4" />
                  {item.label}
                </button>
              )
            })}
          </nav>

          <div className="mt-auto space-y-3 border-t border-border pt-3">
            <div className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
              <span className="size-1.5 rounded-full bg-[var(--success)]" />
              服务在线
              <span className="ml-auto text-[var(--tertiary-foreground)]">#{catalog?.revision ?? 0}</span>
            </div>
            <Button variant="ghost" className="w-full justify-start" onClick={() => logout()}>
              <LogOut />
              退出登录
            </Button>
          </div>
        </aside>

        <div className="min-w-0">
          <header className="sticky top-0 z-20 border-b border-border bg-background">
            <div className="flex min-h-14 items-center justify-between gap-3 px-4 md:px-6 lg:px-8">
              <h1 className="text-lg font-semibold tracking-[-0.02em]">{pageTitle}</h1>
              <div className="flex items-center gap-2">
                <Button variant="outline" className="hidden sm:inline-flex" asChild>
                  <a href="/catalog.json" target="_blank" rel="noreferrer">
                    <Archive />
                    目录索引
                  </a>
                </Button>
                <Button variant="outline" size="icon" onClick={() => void refresh()} disabled={refreshing} aria-label="刷新">
                  <RefreshCw className={cn(refreshing && "animate-spin")} />
                </Button>
                {route.view !== "upload" && (
                  <Button onClick={() => navigate({ view: "upload" })}>
                    <Upload />
                    <span className="hidden sm:inline">上传版本</span>
                  </Button>
                )}
                <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => logout()} aria-label="退出登录">
                  <LogOut />
                </Button>
              </div>
            </div>
            <nav className="flex gap-1 overflow-x-auto border-t border-border px-4 py-2 lg:hidden">
              {navigation.map(item => {
                const Icon = item.icon
                return (
                  <button
                    key={item.view}
                    type="button"
                    className={cn(
                      "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition-colors",
                      activeView === item.view
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                    onClick={() => navigate({ view: item.view })}
                  >
                    <Icon className="size-3.5" />
                    {item.label}
                  </button>
                )
              })}
            </nav>
          </header>

          <main className="mx-auto w-full max-w-[1500px] px-4 py-5 md:px-6 lg:px-8 lg:py-7">
            {route.view === "overview" && (
              <div className="space-y-5">
                <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border lg:grid-cols-4">
                  {[
                    ["能力", metrics.capabilities, "稳定 ID"],
                    ["版本", metrics.total, "全部记录"],
                    ["已发布", metrics.published, `${metrics.draft} 个草稿`],
                    ["需处理", metrics.attention, "下架或撤回"],
                  ].map(([label, value, note]) => (
                    <div key={String(label)} className="bg-card px-4 py-4 sm:px-5">
                      <div className="text-xs text-muted-foreground">{label}</div>
                      <div className="mt-1 flex items-end gap-2">
                        <strong className="text-2xl font-semibold tracking-[-0.03em] tabular-nums">{value}</strong>
                        <span className="pb-1 text-[11px] text-[var(--tertiary-foreground)]">{note}</span>
                      </div>
                    </div>
                  ))}
                </section>

                <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
                  <section className="dsh-surface overflow-hidden">
                    <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
                      <div>
                        <h2 className="text-sm font-semibold">最近能力</h2>
                        <p className="mt-0.5 text-xs text-muted-foreground">按最近上传的版本排序</p>
                      </div>
                      <Button variant="ghost" size="sm" onClick={() => navigate({ view: "capabilities" })}>
                        查看全部
                        <ChevronRight />
                      </Button>
                    </div>
                    {capabilities.length === 0 ? (
                      <div className="grid min-h-56 place-items-center px-6 py-10 text-center">
                        <div>
                          <PackageOpen className="mx-auto mb-3 size-7 text-[var(--tertiary-foreground)]" />
                          <div className="font-medium">还没有能力版本</div>
                          <p className="mt-1 text-sm text-muted-foreground">上传 ZIP 后，校验和发布会从这里开始。</p>
                        </div>
                      </div>
                    ) : (
                      <div className="divide-y divide-border">
                        {capabilities.slice(0, 5).map(group => (
                          <CapabilityRow
                            key={group.id}
                            group={group}
                            onOpen={() => navigate({ view: "detail", id: group.id })}
                          />
                        ))}
                      </div>
                    )}
                  </section>

                  <div className="space-y-5">
                    <section className="dsh-surface p-4">
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-sm font-semibold">公开目录</h2>
                        <Badge variant="success">
                          <CheckCircle2 />
                          已连接
                        </Badge>
                      </div>
                      <dl className="mt-4 grid grid-cols-2 gap-3">
                        <div>
                          <dt className="text-xs text-muted-foreground">已发布能力</dt>
                          <dd className="mt-1 text-lg font-semibold tabular-nums">{catalog?.items.length ?? 0}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">索引修订</dt>
                          <dd className="mt-1 text-lg font-semibold tabular-nums">#{catalog?.revision ?? 0}</dd>
                        </div>
                      </dl>
                      <Button variant="outline" className="mt-4 w-full" asChild>
                        <a href="/catalog.json" target="_blank" rel="noreferrer">
                          <Archive />
                          打开目录索引
                        </a>
                      </Button>
                    </section>

                    <section className="dsh-surface overflow-hidden">
                      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
                        <h2 className="text-sm font-semibold">最近操作</h2>
                        <Clock3 className="size-4 text-[var(--tertiary-foreground)]" />
                      </div>
                      {audit.length === 0 ? (
                        <p className="px-4 py-8 text-center text-sm text-muted-foreground">暂无操作记录</p>
                      ) : (
                        <ol className="divide-y divide-border">
                          {audit.slice(0, 6).map((entry, index) => (
                            <li key={`${entry.at}-${index}`} className="px-4 py-3 text-sm">
                              <div className="flex items-center justify-between gap-2">
                                <strong className="text-[13px] font-medium">
                                  {{ stage: "上传校验", publish: "发布", delist: "下架", revoke: "撤回" }[entry.action] ?? entry.action}
                                </strong>
                                <time className="text-[11px] text-[var(--tertiary-foreground)]">{formatDate(entry.at)}</time>
                              </div>
                              <div className="mt-1 truncate text-xs text-muted-foreground">
                                {entry.id}@{entry.version}
                              </div>
                            </li>
                          ))}
                        </ol>
                      )}
                    </section>
                  </div>
                </div>
              </div>
            )}

            {route.view === "capabilities" && (
              <div className="space-y-4">
                <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3 md:flex-row md:items-center">
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      className="border-0 bg-transparent pl-9 shadow-none focus-visible:ring-0"
                      value={query}
                      onChange={event => setQuery(event.target.value)}
                      placeholder="搜索能力名称、ID 或版本"
                    />
                  </div>
                  <Tabs value={stateFilter} onValueChange={setStateFilter}>
                    <TabsList className="w-full justify-start md:w-auto">
                      <TabsTrigger value="all">全部</TabsTrigger>
                      <TabsTrigger value="draft">有草稿</TabsTrigger>
                      <TabsTrigger value="published">已发布</TabsTrigger>
                      <TabsTrigger value="attention">需处理</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>

                <section className="dsh-surface overflow-hidden">
                  <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
                    <div>
                      <h2 className="text-sm font-semibold">全部能力</h2>
                      <p className="mt-0.5 text-xs text-muted-foreground">每个能力聚合展示全部版本</p>
                    </div>
                    <span className="text-xs text-muted-foreground">{visibleCapabilities.length} 项</span>
                  </div>
                  {visibleCapabilities.length === 0 ? (
                    <div className="grid min-h-56 place-items-center px-6 py-10 text-center">
                      <div>
                        <Search className="mx-auto mb-3 size-7 text-[var(--tertiary-foreground)]" />
                        <div className="font-medium">{capabilities.length === 0 ? "还没有能力" : "没有匹配项"}</div>
                        <p className="mt-1 text-sm text-muted-foreground">
                          {capabilities.length === 0 ? "先上传一个能力 ZIP。" : "调整搜索词或状态筛选。"}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="divide-y divide-border">
                      {visibleCapabilities.map(group => (
                        <CapabilityRow
                          key={group.id}
                          group={group}
                          onOpen={() => navigate({ view: "detail", id: group.id })}
                        />
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}

            {route.view === "activity" && (
              <section className="dsh-surface overflow-hidden">
                <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
                  <div>
                    <h2 className="text-sm font-semibold">发布与版本操作</h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">最近 200 条目录变更</p>
                  </div>
                  <Activity className="size-4 text-[var(--tertiary-foreground)]" />
                </div>
                {audit.length === 0 ? (
                  <div className="grid min-h-56 place-items-center px-6 py-10 text-center">
                    <div>
                      <History className="mx-auto mb-3 size-7 text-[var(--tertiary-foreground)]" />
                      <div className="font-medium">暂无操作记录</div>
                      <p className="mt-1 text-sm text-muted-foreground">上传、发布、下架和撤回会记录在这里。</p>
                    </div>
                  </div>
                ) : (
                  <ol className="divide-y divide-border">
                    {audit.map((entry, index) => {
                      const capability = capabilities.find(group => group.id === entry.id)
                      return (
                        <li key={`${entry.at}-${index}`}>
                          <button
                            type="button"
                            className="dsh-row grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-3.5 text-left"
                            disabled={!capability}
                            onClick={() => capability && navigate({ view: "detail", id: capability.id })}
                          >
                            <span className="min-w-0">
                              <span className="flex flex-wrap items-center gap-2">
                                <strong className="font-medium">
                                  {{ stage: "上传并校验", publish: "发布", delist: "下架", revoke: "撤回" }[entry.action] ?? entry.action}
                                </strong>
                                <span className="dsh-code truncate text-xs text-muted-foreground">
                                  {entry.id}@{entry.version}
                                </span>
                              </span>
                              <time className="mt-1 block text-[11px] text-[var(--tertiary-foreground)]">{formatDate(entry.at)}</time>
                            </span>
                            {capability && <ChevronRight className="size-4 text-[var(--tertiary-foreground)]" />}
                          </button>
                        </li>
                      )
                    })}
                  </ol>
                )}
              </section>
            )}

            {route.view === "upload" && (
              <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_390px]">
                <section className="dsh-surface p-5 md:p-6">
                  <div>
                    <h2 className="text-base font-semibold">上传能力包</h2>
                    <p className="mt-1 text-sm text-muted-foreground">先校验声明和制品，再生成可管理的草稿版本。</p>
                  </div>
                  <label
                    className={cn(
                      "mt-5 grid min-h-60 cursor-pointer place-items-center rounded-xl border border-dashed bg-[var(--muted)]/45 px-5 py-8 text-center transition-colors hover:border-[var(--border-strong)] hover:bg-accent/60",
                      dragging && "border-primary bg-primary/5",
                    )}
                    onDragEnter={event => {
                      event.preventDefault()
                      setDragging(true)
                    }}
                    onDragOver={event => event.preventDefault()}
                    onDragLeave={() => setDragging(false)}
                    onDrop={event => {
                      event.preventDefault()
                      setDragging(false)
                      setFile(event.dataTransfer.files[0] ?? null)
                    }}
                  >
                    <input
                      className="sr-only"
                      type="file"
                      accept=".zip,application/zip"
                      onChange={event => setFile(event.target.files?.[0] ?? null)}
                    />
                    <div>
                      <span className="mx-auto grid size-11 place-items-center rounded-xl border border-border bg-card text-muted-foreground">
                        <FileArchive className="size-5" />
                      </span>
                      <div className="mt-4 text-sm font-medium">{file?.name ?? "选择或拖入能力 ZIP"}</div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {file ? `${formatBytes(file.size)} · 上传后自动校验` : "上传包最大 128 MiB，单个 payload 最大 96 MiB"}
                      </div>
                    </div>
                  </label>
                  <div className="mt-4 flex items-center justify-between gap-3">
                    <p className="text-xs text-muted-foreground">上传成功后会直接进入该能力的版本详情。</p>
                    <Button disabled={!file || uploading} onClick={() => void upload()}>
                      <Upload />
                      {uploading ? "正在校验" : "上传并校验"}
                    </Button>
                  </div>
                </section>

                <section className="dsh-surface p-5">
                  <h2 className="text-sm font-semibold">存储规则</h2>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    新上传的包在 <code className="dsh-code">CAPABILITY_CENTER_ADMIN_DATA</code> 下按能力 ID 和版本存放。
                  </p>
                  <dl className="mt-4 space-y-4 text-sm">
                    <div>
                      <dt className="font-medium">上传原件</dt>
                      <dd className="mt-1 break-all rounded-lg bg-[var(--muted)] px-3 py-2 text-xs text-muted-foreground">
                        uploads/&lt;能力 ID&gt;/&lt;版本&gt;/source.zip
                      </dd>
                    </div>
                    <div>
                      <dt className="font-medium">发布制品</dt>
                      <dd className="mt-1 break-all rounded-lg bg-[var(--muted)] px-3 py-2 text-xs text-muted-foreground">
                        packages/&lt;能力 ID&gt;/&lt;版本&gt;/&lt;制品文件名&gt;
                      </dd>
                    </div>
                    <div>
                      <dt className="font-medium">版本与审计</dt>
                      <dd className="mt-1 break-all rounded-lg bg-[var(--muted)] px-3 py-2 text-xs text-muted-foreground">
                        catalog.sqlite
                      </dd>
                    </div>
                  </dl>
                  <p className="mt-4 text-xs leading-5 text-muted-foreground">
                    制品按 SHA-256 校验，同一能力的同一版本不可覆盖。
                  </p>
                </section>
              </div>
            )}

            {route.view === "detail" && !selectedCapability && (
              <section className="dsh-surface grid min-h-64 place-items-center px-6 py-10 text-center">
                <div>
                  <PackageOpen className="mx-auto mb-3 size-8 text-[var(--tertiary-foreground)]" />
                  <div className="font-medium">未找到这个能力</div>
                  <p className="mt-1 text-sm text-muted-foreground">它可能已被移除，或当前目录尚未加载。</p>
                  <Button variant="outline" className="mt-4" onClick={() => navigate({ view: "capabilities" })}>
                    返回能力列表
                  </Button>
                </div>
              </section>
            )}

            {route.view === "detail" && selectedCapability && (
              <div className="space-y-4">
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => navigate({ view: "capabilities" })}
                >
                  <ArrowLeft className="size-4" />
                  返回能力
                </button>

                <section className="dsh-surface p-5 md:p-6">
                  <div className="flex flex-col justify-between gap-5 md:flex-row md:items-start">
                    <div className="flex min-w-0 items-start gap-4">
                      <span className="grid size-11 shrink-0 place-items-center rounded-xl border border-border bg-secondary text-muted-foreground">
                        <PackageOpen className="size-5" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-xl font-semibold tracking-[-0.025em]">{selectedCapability.item.name}</h2>
                          <Badge variant="outline">{typeLabels[selectedCapability.item.type]}</Badge>
                          <StateBadge state={selectedCapability.latest.state} />
                        </div>
                        <button
                          type="button"
                          className="dsh-code mt-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                          onClick={async () => {
                            await navigator.clipboard.writeText(selectedCapability.id)
                            toast.success("能力 ID 已复制")
                          }}
                        >
                          {selectedCapability.id}
                          <Clipboard className="size-3" />
                        </button>
                        <p className="mt-3 max-w-2xl text-sm leading-6 text-muted-foreground">{selectedCapability.item.description}</p>
                      </div>
                    </div>
                    <Button variant="outline" onClick={() => navigate({ view: "upload" })}>
                      <Upload />
                      上传新版本
                    </Button>
                  </div>

                  <dl className="mt-5 grid gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2 xl:grid-cols-4">
                    {[
                      ["公开版本", currentPublished ? `v${currentPublished.version}` : "无"],
                      ["最新版本", `v${selectedCapability.latest.version}`],
                      ["版本总数", String(selectedCapability.versions.length)],
                      ["首次发布", formatDate(selectedCapability.firstPublished)],
                    ].map(([label, value]) => (
                      <div key={label} className="bg-card px-4 py-3">
                        <dt className="text-xs text-muted-foreground">{label}</dt>
                        <dd className="mt-1 text-sm font-medium">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </section>

                <Tabs value={detailTab} onValueChange={setDetailTab}>
                  <TabsList>
                    <TabsTrigger value="versions">版本历史</TabsTrigger>
                    <TabsTrigger value="activity">操作记录</TabsTrigger>
                  </TabsList>
                </Tabs>

                {detailTab === "versions" && (
                  <section className="dsh-surface overflow-hidden">
                    <div className="overflow-x-auto">
                      <table className="detail-table w-full min-w-[720px] border-collapse text-sm">
                        <thead className="bg-[var(--muted)]">
                          <tr>
                            <th>版本</th>
                            <th>状态</th>
                            <th>上传时间</th>
                            <th>上传包</th>
                            <th className="hidden lg:table-cell">制品</th>
                            <th className="text-right">管理</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detailVersions.map(record => (
                            <tr key={record.version} className="transition-colors hover:bg-accent/55">
                              <td>
                                <div className="flex items-center gap-2">
                                  <strong className="font-medium tabular-nums">v{record.version}</strong>
                                  {record.state === "published" && <Badge variant="success">公开</Badge>}
                                  {record.version === selectedCapability.latest.version && <Badge variant="outline">最新</Badge>}
                                </div>
                              </td>
                              <td><StateBadge state={record.state} /></td>
                              <td className="whitespace-nowrap text-xs text-muted-foreground">{formatDate(record.created)}</td>
                              <td className="whitespace-nowrap text-xs text-muted-foreground">{formatBytes(record.upload_bytes)}</td>
                              <td className="hidden lg:table-cell">
                                <span className="dsh-code block max-w-[180px] truncate text-xs text-muted-foreground" title={record.item.artifact?.path}>
                                  {record.item.artifact?.path ?? "组合引用，无独立制品"}
                                </span>
                              </td>
                              <td>
                                <div className="flex justify-end gap-1.5">
                                  <Button variant="ghost" size="sm" onClick={() => setDeclaration(record)}>
                                    查看声明
                                  </Button>
                                  {actionsFor(record.state).map(action => (
                                    <Button
                                      key={action}
                                      size="sm"
                                      variant={action === "publish" ? "default" : action === "revoke" ? "destructive" : "outline"}
                                      onClick={() => setPendingChange({ record, action })}
                                    >
                                      {actionLabels[action]}
                                    </Button>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}

                {detailTab === "activity" && (
                  <section className="dsh-surface overflow-hidden">
                    {selectedAudit.length === 0 ? (
                      <p className="px-5 py-10 text-center text-sm text-muted-foreground">暂无该能力的操作记录</p>
                    ) : (
                      <ol className="divide-y divide-border">
                        {selectedAudit.map((entry, index) => (
                          <li key={`${entry.at}-${index}`} className="flex items-center justify-between gap-4 px-4 py-3.5">
                            <div>
                              <strong className="text-sm font-medium">
                                {{ stage: "上传并校验", publish: "发布", delist: "下架", revoke: "撤回" }[entry.action] ?? entry.action}
                                <span className="dsh-code ml-2 text-xs font-normal text-muted-foreground">v{entry.version}</span>
                              </strong>
                              <time className="mt-1 block text-[11px] text-[var(--tertiary-foreground)]">{formatDate(entry.at)}</time>
                            </div>
                            <Badge variant="outline">v{entry.version}</Badge>
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>
                )}
              </div>
            )}
          </main>
        </div>
      </div>

      <Dialog open={declaration !== null} onOpenChange={open => !open && setDeclaration(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{declaration?.item.name} · v{declaration?.version}</DialogTitle>
            <DialogDescription>版本声明、上传回执与制品信息</DialogDescription>
          </DialogHeader>
          {declaration && (
            <div className="min-h-0 space-y-4 overflow-auto">
              <dl className="grid gap-3 rounded-xl border border-border bg-[var(--muted)]/45 p-4 text-sm sm:grid-cols-[120px_minmax(0,1fr)]">
                {[
                  ["能力 ID", declaration.id],
                  ["状态", stateLabels[declaration.state]],
                  ["上传时间", formatDate(declaration.created)],
                  ["上传包大小", formatBytes(declaration.upload_bytes)],
                  ["上传包 SHA-256", declaration.upload_sha256 ?? "未记录"],
                  ["制品路径", declaration.item.artifact?.path ?? "无独立制品"],
                ].map(([label, value]) => (
                  <div key={label} className="contents">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="break-all font-mono text-xs">{value}</dd>
                  </div>
                ))}
              </dl>
              <div className="flex justify-end">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    await navigator.clipboard.writeText(JSON.stringify(declaration.item, null, 2))
                    toast.success("声明已复制")
                  }}
                >
                  <Clipboard />
                  复制 JSON
                </Button>
              </div>
              <pre className="max-h-[48vh] overflow-auto rounded-xl border border-border bg-[var(--muted)] p-4 text-xs leading-5">
                {JSON.stringify(declaration.item, null, 2)}
              </pre>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={pendingChange !== null} onOpenChange={open => !open && setPendingChange(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingChange ? `${actionLabels[pendingChange.action]} ${pendingChange.record.item.name} v${pendingChange.record.version}` : ""}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingChange?.action === "publish"
                ? "发布后，该版本会进入终端目录。"
                : pendingChange?.action === "delist"
                  ? "下架后不再向终端提供该版本，已安装终端仍可管理。"
                  : "撤回会阻止该版本继续分发，并要求已安装终端处理。"}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className={pendingChange?.action === "revoke" ? "bg-destructive text-white hover:bg-destructive/90" : undefined}
              onClick={() => void change()}
            >
              确认
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Toaster richColors position="top-right" closeButton />
    </>
  )
}

import { createRoot } from "react-dom/client"

const root = document.getElementById("root")
if (!root) throw new Error("页面缺少 #root")
createRoot(root).render(<App />)
