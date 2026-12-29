import { useEffect, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  Archive,
  Boxes,
  History,
  LayoutDashboard,
  LogOut,
  Moon,
  Package,
  RefreshCw,
  Settings,
  Sun,
  Upload,
} from "lucide-react"
import { Toaster, toast } from "sonner"

import { Button } from "@ui/components/ui/button"
import { cn } from "@ui/lib/utils"
import "@ui/styles.css"

import { type CapabilityMetadataSavePayload } from "./components/CapabilityMetadataEditor"
import { ChangeConfirmDialog } from "./components/ChangeConfirmDialog"
import { DeclarationDialog } from "./components/DeclarationDialog"
import { DeleteConfirmDialog } from "./components/DeleteConfirmDialog"
import { Login } from "./components/Login"
import { useAdminTheme } from "./hooks/useAdminTheme"
import {
  TOKEN_KEY,
  actionLabels,
  stateLabels,
  type AdminHealthReport,
  type AdminPayload,
  type AdminRoute,
  type AdminSettings,
  type AdminView,
  type AuditRecord,
  type BackupResult,
  type CapabilityGroup,
  type CapabilityOverride,
  type CapabilityTelemetryDetail,
  type CapabilityTelemetrySummary,
  type ChangeAction,
  type CoreReleaseIndex,
  type DownloadStats,
  type PendingDelete,
  type PlatformPackage,
  type PublicCatalog,
  type TelemetryOverview,
  type UploadQueueItem,
  type VersionItem,
  type VersionRecord,
} from "./types"
import {
  displayNameOf,
  groupNeedsAttention,
  groupVersions,
  hashForRoute,
  parseUploadFilename,
  readJson,
  routeFromHash,
  uploadWithProgress,
} from "./utils"
import { ActivityView } from "./views/ActivityView"
import { CapabilitiesView } from "./views/CapabilitiesView"
import { DetailView } from "./views/DetailView"
import { OverviewView } from "./views/OverviewView"
import { SettingsView, type SaveSettingsPayload } from "./views/SettingsView"
import { UploadView } from "./views/UploadView"

function App() {
  const { theme, toggleTheme } = useAdminTheme()
  const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY) ?? "")
  const [initialLoading, setInitialLoading] = useState(() => Boolean(sessionStorage.getItem(TOKEN_KEY)))
  const [versions, setVersions] = useState<VersionRecord[]>([])
  const [audit, setAudit] = useState<AuditRecord[]>([])
  const [overrides, setOverrides] = useState<Record<string, CapabilityOverride>>({})
  const [settings, setSettings] = useState<AdminSettings | null>(null)
  const [catalog, setCatalog] = useState<PublicCatalog | null>(null)
  const [bootstrapPackages, setBootstrapPackages] = useState<PlatformPackage[]>([])
  const [bootstrapCatalogUrl, setBootstrapCatalogUrl] = useState<string | null>(null)
  const [bootstrapSuggestedUrl, setBootstrapSuggestedUrl] = useState<string | null>(null)
  const [coreReleases, setCoreReleases] = useState<CoreReleaseIndex["releases"]>([])
  const [health, setHealth] = useState<AdminHealthReport | null>(null)
  const [healthBusy, setHealthBusy] = useState(false)
  const [stats, setStats] = useState<DownloadStats | null>(null)
  const [telemetryOverview, setTelemetryOverview] = useState<TelemetryOverview | null>(null)
  const [capabilityTelemetry, setCapabilityTelemetry] = useState<Record<string, CapabilityTelemetrySummary>>({})
  const [detailTelemetry, setDetailTelemetry] = useState<CapabilityTelemetryDetail | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [bumpBusy, setBumpBusy] = useState(false)
  const [lastBackup, setLastBackup] = useState<BackupResult | null>(null)
  const [bootstrapUploading, setBootstrapUploading] = useState(false)
  const [route, setRoute] = useState<AdminRoute>(routeFromHash)
  const [query, setQuery] = useState("")
  const [stateFilter, setStateFilter] = useState("active")
  const [detailTab, setDetailTab] = useState("versions")
  const [declaration, setDeclaration] = useState<VersionRecord | null>(null)
  const [pendingChange, setPendingChange] = useState<{ record: VersionRecord; action: ChangeAction } | null>(null)
  const [revokeConfirmText, setRevokeConfirmText] = useState("")
  const [changeBusy, setChangeBusy] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  const [deleteConfirmText, setDeleteConfirmText] = useState("")
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [telemetryRefreshKey, setTelemetryRefreshKey] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [queue, setQueue] = useState<UploadQueueItem[]>([])
  const [uploading, setUploading] = useState(false)
  const [batchPublishing, setBatchPublishing] = useState(false)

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
    const [admin, adminSettings, publicCatalog, bootstrapInfo, coreInfo, overviewData, capTelemetryData] = await Promise.all([
      request<AdminPayload>("versions", undefined, authToken),
      request<AdminSettings>("settings", undefined, authToken).catch(() => null),
      fetch("/catalog.json", { cache: "no-store" })
        .then(readJson<PublicCatalog>)
        .catch(() => null),
      fetch("/bootstrap-index.json", { cache: "no-store" })
        .then(readJson<{ packages?: PlatformPackage[]; catalogUrl?: string; suggestedUrl?: string }>)
        .catch(() => null),
      fetch("/core-release-index.json", { cache: "no-store" })
        .then(readJson<CoreReleaseIndex>)
        .catch(() => null),
      request<TelemetryOverview>("telemetry/overview", undefined, authToken).catch(() => null),
      request<{ byCapability?: Record<string, CapabilityTelemetrySummary> }>("telemetry/capabilities", undefined, authToken).catch(() => null),
    ])
    setVersions(admin.versions)
    setAudit(admin.audit)
    setOverrides(admin.overrides ?? {})
    setSettings(adminSettings)
    setStats(admin.stats ?? null)
    setCatalog(publicCatalog)
    setBootstrapPackages(Array.isArray(bootstrapInfo?.packages) ? bootstrapInfo.packages : [])
    setBootstrapCatalogUrl(typeof bootstrapInfo?.catalogUrl === "string" && bootstrapInfo.catalogUrl.trim() !== "" ? bootstrapInfo.catalogUrl : null)
    setBootstrapSuggestedUrl(typeof bootstrapInfo?.suggestedUrl === "string" && bootstrapInfo.suggestedUrl.trim() !== "" ? bootstrapInfo.suggestedUrl : null)
    setCoreReleases(Array.isArray(coreInfo?.releases) ? coreInfo.releases : [])
    setTelemetryOverview(overviewData)
    setCapabilityTelemetry(capTelemetryData?.byCapability ?? {})
  }

  useEffect(() => {
    if (!token || route.view !== "detail" || !route.id) {
      setDetailTelemetry(null)
      return
    }
    let cancelled = false
    setDetailTelemetry(null)
    void request<CapabilityTelemetryDetail>(`telemetry/capabilities/${encodeURIComponent(route.id)}`, undefined, token)
      .then(data => { if (!cancelled) setDetailTelemetry(data) })
      .catch(() => { if (!cancelled) setDetailTelemetry(null) })
    return () => { cancelled = true }
  }, [token, route.view, route.id, telemetryRefreshKey])

  async function checkHealth() {
    if (healthBusy) return
    setHealthBusy(true)
    try {
      const report = await request<AdminHealthReport>("health")
      setHealth(report)
      if (report.ok) toast.success(`巡检通过：已核对 ${report.checkedFiles} 个制品`)
      else toast.error("检测到制品缺失或摘要异常")
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setHealthBusy(false)
    }
  }

  async function createBackup() {
    if (backupBusy) return
    setBackupBusy(true)
    try {
      const result = await request<BackupResult>("backup", {})
      setLastBackup(result)
      await load()
      toast.success(`一致性备份已生成：${result.name}`)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBackupBusy(false)
    }
  }

  async function bumpRevision() {
    if (bumpBusy) return
    if (!window.confirm("仅在服务器迁移或从历史备份恢复后需要提升修订号，以让已接入终端无感重新同步目录。确认继续？")) return
    setBumpBusy(true)
    try {
      const result = await request<{ previousRevision: number; revision: number }>("bump-revision", {})
      await load()
      toast.success(`目录修订号已从 #${result.previousRevision} 提升至 #${result.revision}`)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBumpBusy(false)
    }
  }

  async function uploadBootstrap(file: File) {
    if (bootstrapUploading) return
    setBootstrapUploading(true)
    try {
      const response = await fetch(`/api/admin/bootstrap?filename=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/gzip",
          "x-filename": file.name,
        },
        body: file,
      })
      if (response.status === 401) {
        logout("管理员令牌无效或已失效。")
        return
      }
      const data = await readJson<{ name: string; version: string; alreadyExists?: boolean }>(response)
      await load()
      if (data.alreadyExists) {
        toast.info(`引导包 ${data.name}（v${data.version}）与已登记版本内容一致，未重复覆盖`)
      } else {
        toast.success(`引导包 ${data.name}（v${data.version}）已上传`)
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBootstrapUploading(false)
    }
  }

  async function deleteDraft(record: VersionRecord) {
    if (!window.confirm(`确认删除从未发布过的草稿 ${record.id}@${record.version}？`)) return
    try {
      await request("delete-draft", { id: record.id, version: record.version })
      toast.success(`草稿 ${record.id}@${record.version} 已删除`)
      await load()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  function openDeleteModal(target: PendingDelete) {
    setDeleteConfirmText("")
    setPendingDelete(target)
  }

  async function confirmDelete() {
    if (!pendingDelete || deleteBusy) return
    setDeleteBusy(true)
    try {
      type DeleteResult = {
        id: string
        deletedVersions: string[]
        remainingVersions: number
        deletedCapability: boolean
      }
      let result: DeleteResult
      if (pendingDelete.mode === "capability") {
        result = await request<DeleteResult>("delete-capability", { id: pendingDelete.group.id })
        toast.success(`已删除能力 ${pendingDelete.group.displayName}（共清理 ${result.deletedVersions.length} 个版本）`)
      } else if (pendingDelete.records.length === 1) {
        const target = pendingDelete.records[0]
        result = await request<DeleteResult>("delete-version", { id: pendingDelete.group.id, version: target.version })
        toast.success(
          result.deletedCapability
            ? `已删除最后一个版本 v${target.version}，能力 ${pendingDelete.group.displayName} 已移除`
            : `已永久删除 ${pendingDelete.group.displayName} v${target.version}`,
        )
      } else {
        const versionsToDelete = pendingDelete.records.map(record => record.version)
        result = await request<DeleteResult>("delete-versions", { id: pendingDelete.group.id, versions: versionsToDelete })
        toast.success(
          result.deletedCapability
            ? `已删除全部 ${result.deletedVersions.length} 个版本，能力 ${pendingDelete.group.displayName} 已移除`
            : `已批量删除 ${result.deletedVersions.length} 个版本`,
        )
      }
      const shouldLeaveDetail = pendingDelete.mode === "capability" || result.deletedCapability
      setPendingDelete(null)
      setDeleteConfirmText("")
      if (shouldLeaveDetail) {
        navigate({ view: "capabilities" })
      } else {
        setTelemetryRefreshKey(value => value + 1)
      }
      await load()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setDeleteBusy(false)
    }
  }

  async function delistCapability(group: CapabilityGroup) {
    try {
      const result = await request<{ id: string; delistedVersions: string[] }>("delist-capability", { id: group.id })
      toast.success(`${group.displayName} 已下架（共 ${result.delistedVersions.length} 个已发布版本）`)
      await load()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function login(candidate: string) {
    await load(candidate)
    setToken(candidate)
    setInitialLoading(false)
    sessionStorage.setItem(TOKEN_KEY, candidate)
  }

  async function saveSettings(payload: SaveSettingsPayload) {
    try {
      const updated = await request<AdminSettings>("settings", payload)
      setSettings(updated)
      await load()
      toast.success("系统设置已保存")
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function testLlm(payload: { baseUrl: string; model: string; apiKey?: string; clearApiKey?: boolean }) {
    return await request<{ ok: boolean; model: string; reply: string; latencyMs: number }>("test-llm", payload)
  }

  async function saveCapabilityMetadata(id: string, payload: CapabilityMetadataSavePayload) {
    try {
      const result = await request<{ id: string; override: CapabilityOverride | null; revision: number; liveUpdated: boolean }>(
        "capability-metadata",
        { id, ...payload },
      )
      await load()
      if (payload.reset) {
        toast.success(result.liveUpdated ? `已恢复能力包默认配置并刷新目录（#${result.revision}）` : "已恢复能力包默认配置")
      } else {
        toast.success(result.liveUpdated ? `运营配置已保存，目录已更新至 #${result.revision}，终端刷新即可生效` : "运营配置已保存，将在发布时随目录生效")
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function suggestTags(id: string, item: VersionItem) {
    const result = await request<{ tags: string[] }>("suggest-tags", {
      id,
      name: item.name,
      summary: item.summary,
      description: item.description,
    })
    return Array.isArray(result.tags) ? result.tags : []
  }

  async function suggestTrial(id: string, item: VersionItem) {
    const result = await request<{ prompt: string }>("suggest-trial", {
      id,
      name: item.name,
      summary: item.summary,
      description: item.description,
    })
    return typeof result.prompt === "string" ? result.prompt : ""
  }

  async function renameScenario(oldTag: string, newTag: string) {
    try {
      const result = await request<{ settings: AdminSettings; affectedIds: string[]; liveUpdated: boolean; revision: number }>(
        "scenario-tag",
        { action: "rename", oldTag, newTag },
      )
      setSettings(result.settings)
      await load()
      const affected = result.affectedIds.length
      toast.success(
        affected > 0
          ? `已将「${oldTag}」重命名为「${newTag}」，同步更新 ${affected} 个能力${result.liveUpdated ? `（目录 #${result.revision}）` : ""}`
          : `已将分类「${oldTag}」重命名为「${newTag}」`,
      )
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function deleteScenario(tag: string, removeFromCapabilities: boolean) {
    try {
      const result = await request<{ settings: AdminSettings; affectedIds: string[]; liveUpdated: boolean; revision: number }>(
        "scenario-tag",
        { action: "delete", tag, removeFromCapabilities },
      )
      setSettings(result.settings)
      await load()
      const affected = result.affectedIds.length
      toast.success(
        removeFromCapabilities && affected > 0
          ? `已删除分类「${tag}」，并从 ${affected} 个能力中级联移除${result.liveUpdated ? `（目录 #${result.revision}）` : ""}`
          : `已从标准预设中移除分类「${tag}」`,
      )
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  function logout(message?: string) {
    setToken("")
    setInitialLoading(false)
    setVersions([])
    setAudit([])
    setOverrides({})
    setSettings(null)
    setCatalog(null)
    setBootstrapPackages([])
    setCoreReleases([])
    setHealth(null)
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
      setInitialLoading(false)
    }
  }

  function openChangeModal(record: VersionRecord, action: ChangeAction) {
    setRevokeConfirmText("")
    setPendingChange({ record, action })
  }

  async function change() {
    if (!pendingChange || changeBusy) return
    if (pendingChange.action === "revoke" && revokeConfirmText.trim() !== pendingChange.record.version) return
    setChangeBusy(true)
    try {
      await request("change", {
        id: pendingChange.record.id,
        version: pendingChange.record.version,
        action: pendingChange.action,
      })
      toast.success(`${displayNameOf(pendingChange.record.item)} v${pendingChange.record.version} 已${actionLabels[pendingChange.action]}`)
      setPendingChange(null)
      setRevokeConfirmText("")
      await load()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setChangeBusy(false)
    }
  }

  function enqueueFiles(incoming: FileList | File[] | null) {
    if (!incoming) return
    const files = Array.from(incoming).filter(candidate => candidate.name.toLowerCase().endsWith(".zip") || candidate.type === "application/zip")
    if (files.length === 0) {
      toast.error("请选择 .zip 格式的离线能力上传包。")
      return
    }
    const existingKeys = new Set(queue.map(item => `${item.file.name}:${item.file.size}:${item.file.lastModified}`))
    const additions: UploadQueueItem[] = []
    const skippedNames: string[] = []
    const registeredWarnings: string[] = []

    for (const file of files) {
      const dedupe = `${file.name}:${file.size}:${file.lastModified}`
      if (existingKeys.has(dedupe)) {
        skippedNames.push(file.name)
        continue
      }
      existingKeys.add(dedupe)
      const parsed = parseUploadFilename(file.name)
      const existing = parsed ? versionMap.get(`${parsed.id}@${parsed.version}`) : undefined
      if (existing) {
        registeredWarnings.push(`${existing.id}@${existing.version}（${stateLabels[existing.state]}）`)
      }
      additions.push({
        key: `${dedupe}:${Math.random().toString(36).slice(2, 7)}`,
        file,
        status: "pending",
        progress: 0,
        ...(existing
          ? {
            existingId: existing.id,
            existingVersion: existing.version,
            existingState: existing.state,
          }
          : {}),
      })
    }

    if (additions.length > 0) {
      setQueue(previous => [...previous, ...additions])
    }
    if (skippedNames.length > 0) {
      toast.info(
        skippedNames.length === 1
          ? `「${skippedNames[0]}」已在上传队列中，未重复添加`
          : `${skippedNames.length} 个文件已在上传队列中，未重复添加`,
      )
    }
    if (registeredWarnings.length > 0) {
      toast.warning(
        registeredWarnings.length === 1
          ? `版本 ${registeredWarnings[0]} 已登记，同版本不可覆盖；若代码已修改请递增版本号重新打包`
          : `${registeredWarnings.length} 个包的版本已登记（${registeredWarnings.slice(0, 2).join("、")}${registeredWarnings.length > 2 ? "等" : ""}），同版本不可覆盖`,
      )
    }
  }

  async function startUploadQueue() {
    if (uploading) return
    const targets = queue.filter(item => item.status === "pending" || item.status === "error")
    if (targets.length === 0) return
    setUploading(true)
    let succeededCount = 0
    let duplicateCount = 0
    let failedCount = 0
    try {
      for (const target of targets) {
        setQueue(previous => previous.map(item => (
          item.key === target.key ? { ...item, status: "uploading", progress: 0, error: undefined, alreadyExists: undefined } : item
        )))
        try {
          const { status, data } = await uploadWithProgress(target.file, token, (progress, phase) => {
            setQueue(previous => previous.map(item => (
              item.key === target.key ? { ...item, status: phase, progress } : item
            )))
          })
          if (status === 401) {
            logout("管理员令牌无效或已失效。")
            return
          }
          if (status < 200 || status >= 300 || !data?.id || !data?.version) {
            throw new Error(data?.error ?? `上传失败（HTTP ${status}）`)
          }
          const alreadyExists = Boolean(data.alreadyExists)
          if (alreadyExists) duplicateCount += 1
          else succeededCount += 1
          setQueue(previous => previous.map(item => (
            item.key === target.key
              ? {
                ...item,
                status: data.state === "published" ? "published" : "staged",
                progress: 100,
                resultId: data.id,
                resultVersion: data.version,
                resultState: data.state ?? "draft",
                alreadyExists,
              }
              : item
          )))
        } catch (cause) {
          failedCount += 1
          const message = cause instanceof Error ? cause.message : String(cause)
          setQueue(previous => previous.map(item => (
            item.key === target.key ? { ...item, status: "error", error: message } : item
          )))
        }
      }
      await load()
      if (succeededCount > 0) {
        toast.success(`已完成 ${succeededCount} 个新版本能力包上传与校验`)
      }
      if (duplicateCount > 0) {
        toast.info(`${duplicateCount} 个能力包与已登记版本内容一致，未重复覆盖`)
      }
      if (failedCount > 0) {
        toast.error(`${failedCount} 个能力包校验失败，请查看队列中的具体原因`)
      }
    } finally {
      setUploading(false)
    }
  }

  async function publishQueueItem(entry: UploadQueueItem) {
    if (!entry.resultId || !entry.resultVersion) return
    try {
      await request("change", { id: entry.resultId, version: entry.resultVersion, action: "publish" })
      setQueue(previous => previous.map(item => (
        item.key === entry.key ? { ...item, status: "published", resultState: "published" } : item
      )))
      await load()
      toast.success(`${entry.resultId}@${entry.resultVersion} 已发布`)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function publishAllStagedInQueue() {
    if (batchPublishing) return
    const stagedEntries = queue.filter(item => item.status === "staged" && item.resultId && item.resultVersion)
    if (stagedEntries.length === 0) return
    setBatchPublishing(true)
    try {
      const versionLookup = new Map(versions.map(record => [`${record.id}@${record.version}`, record]))
      const ordered = [...stagedEntries].sort((left, right) => {
        const leftType = versionLookup.get(`${left.resultId}@${left.resultVersion}`)?.item.type
        const rightType = versionLookup.get(`${right.resultId}@${right.resultVersion}`)?.item.type
        const leftOrder = leftType === "composite" ? 1 : 0
        const rightOrder = rightType === "composite" ? 1 : 0
        return leftOrder - rightOrder
      })
      let count = 0
      for (const entry of ordered) {
        await request("change", { id: entry.resultId, version: entry.resultVersion, action: "publish" })
        count += 1
        setQueue(previous => previous.map(item => (
          item.key === entry.key ? { ...item, status: "published", resultState: "published" } : item
        )))
      }
      await load()
      toast.success(`已按依赖顺序发布 ${count} 个版本`)
    } catch (cause) {
      await load()
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBatchPublishing(false)
    }
  }

  const capabilities = useMemo(() => groupVersions(versions), [versions])

  const versionMap = useMemo(
    () => new Map(versions.map(record => [`${record.id}@${record.version}`, record])),
    [versions],
  )

  const capabilityNameById = useMemo(
    () => new Map(capabilities.map(group => [group.id, group.displayName])),
    [capabilities],
  )

  const downloadsByVersion = useMemo(
    () => new Map((stats?.byVersion ?? []).map(row => [`${row.id}@${row.version}`, row.count])),
    [stats],
  )

  const visibleCapabilities = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase("zh-CN")
    return capabilities.filter(group => {
      if (stateFilter === "active" && groupNeedsAttention(group)) return false
      if (stateFilter === "delisted" && !groupNeedsAttention(group)) return false
      if (stateFilter === "draft" && !group.versions.some(record => record.state === "draft")) return false
      if (stateFilter === "published" && group.published === null) return false
      if (!normalized) return true
      return `${group.displayName} ${group.id} ${group.description} ${group.versions.map(record => record.version).join(" ")}`
        .toLocaleLowerCase("zh-CN")
        .includes(normalized)
    })
  }, [capabilities, query, stateFilter])

  const metrics = useMemo(() => {
    const publishedCapabilities = capabilities.filter(group => group.item.type !== "core" && group.published !== null).length
    const publishedCore = versions.filter(record => record.item.type === "core" && record.state === "published").length
    return {
      capabilities: capabilities.filter(group => group.item.type !== "core").length,
      hasCore: capabilities.some(group => group.item.type === "core"),
      total: versions.length,
      draft: versions.filter(record => record.state === "draft").length,
      publishedCapabilities,
      publishedCore,
      attention: capabilities.filter(groupNeedsAttention).length,
    }
  }, [capabilities, versions])

  const selectedCapability = route.view === "detail"
    ? capabilities.find(group => group.id === route.id) ?? null
    : null

  const selectedAudit = useMemo(
    () => route.view === "detail" && route.id
      ? audit.filter(entry => entry.id === route.id)
      : [],
    [audit, route],
  )

  const declarationSiblings = useMemo(
    () => declaration
      ? capabilities.find(group => group.id === declaration.id)?.versions ?? []
      : [],
    [capabilities, declaration],
  )

  const pendingDeleteInstalledTerminals = useMemo(() => {
    if (!pendingDelete || !detailTelemetry || detailTelemetry.id !== pendingDelete.group.id) return 0
    if (pendingDelete.mode === "capability") return detailTelemetry.installedTerminals
    const targetVersions = new Set(pendingDelete.records.map(record => record.version))
    return detailTelemetry.versionDistribution
      .filter(row => targetVersions.has(row.version))
      .reduce((sum, row) => sum + row.installedTerminals, 0)
  }, [pendingDelete, detailTelemetry])

  function navigate(next: AdminRoute) {
    const hash = hashForRoute(next)
    if (window.location.hash !== hash) window.history.pushState({}, "", hash)
    setRoute(next)
  }

  useEffect(() => {
    if (token) void refresh()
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

  if (!token) return <Login onLogin={login} theme={theme} onToggleTheme={toggleTheme} />

  const navigation: { view: AdminView; label: string; icon: typeof LayoutDashboard; badge?: number }[] = [
    { view: "overview", label: "概览", icon: LayoutDashboard },
    { view: "capabilities", label: "能力", icon: Boxes, badge: metrics.draft > 0 ? metrics.draft : undefined },
    { view: "activity", label: "操作记录", icon: History },
    { view: "upload", label: "上传版本", icon: Upload },
    { view: "settings", label: "系统设置", icon: Settings },
  ]
  const scenarioPresets = settings?.scenarioPresets ?? ["文档办公", "信息检索", "图像识字", "数据处理", "效率工具"]
  const llmEnabled = settings?.llm.enabled === true
  const activeView = route.view === "detail" ? "capabilities" : route.view
  const pageTitle = route.view === "detail"
    ? (selectedCapability?.displayName ?? "能力详情")
    : navigation.find(item => item.view === route.view)?.label ?? "概览"
  const latestBootstrap = bootstrapPackages[0] ?? null
  const latestCoreRelease = coreReleases[0] ?? null
  const pendingUploadCount = queue.filter(item => item.status === "pending" || item.status === "error").length
  const stagedQueueCount = queue.filter(item => item.status === "staged").length

  const pendingPublishMissingDeps = pendingChange?.action === "publish" && pendingChange.record.item.type === "composite"
    ? (pendingChange.record.item.dependencies ?? []).filter(dep => {
      const target = versionMap.get(`${dep.id}@${dep.version}`)
      return target?.state !== "published"
    })
    : []

  return (
    <>
      <div className="min-h-screen bg-background lg:grid lg:grid-cols-[232px_minmax(0,1fr)]">
        <aside className="dsh-sidebar sticky top-0 hidden h-screen border-r border-border px-3 py-4 lg:flex lg:flex-col">
          <button
            type="button"
            className="flex items-center gap-3 rounded-xl px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => navigate({ view: "overview" })}
          >
            <span className="grid size-9 place-items-center rounded-xl border border-border bg-card text-foreground">
              <Package className="size-4.5" />
            </span>
            <span>
              <strong className="block text-sm font-semibold tracking-[-0.015em]">能力中心管理</strong>
              <span className="block text-xs text-muted-foreground">离线制品与发布目录</span>
            </span>
          </button>

          <nav className="mt-7 space-y-1" aria-label="主导航">
            {navigation.map(item => {
              const Icon = item.icon
              const active = activeView === item.view
              return (
                <button
                  key={item.view}
                  type="button"
                  className={cn(
                    "flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-card font-medium text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                  onClick={() => navigate({ view: item.view })}
                >
                  <Icon className="size-4" />
                  <span>{item.label}</span>
                  {item.badge !== undefined && (
                    <span className="ml-auto rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--warning)] tabular-nums">
                      {item.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>

          <div className="mt-auto space-y-2.5 border-t border-border pt-3">
            <div className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
              <span className="size-1.5 rounded-full bg-[var(--success)]" />
              服务在线
              <span className="dsh-code ml-auto text-[var(--tertiary-foreground)]">#{catalog?.revision ?? 0}</span>
            </div>
            <Button variant="ghost" className="w-full justify-start" onClick={() => logout()}>
              <LogOut />
              退出登录
            </Button>
          </div>
        </aside>

        <div className="min-w-0">
          <header className="sticky top-0 z-20 border-b border-border bg-background/95">
            <div className="flex min-h-14 items-center justify-between gap-3 px-4 md:px-6 lg:px-8">
              <h1 className="truncate text-lg font-semibold tracking-[-0.02em]">{pageTitle}</h1>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" className="hidden sm:inline-flex" asChild>
                  <a href="/catalog.json" target="_blank" rel="noreferrer">
                    <Archive />
                    目录索引
                  </a>
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={toggleTheme}
                  aria-label={theme === "dark" ? "切换为浅色模式" : "切换为深色模式"}
                  title={theme === "dark" ? "切换为浅色模式" : "切换为深色模式"}
                >
                  {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => void refresh()}
                  disabled={refreshing}
                  aria-label="刷新数据"
                  title="刷新数据"
                >
                  <RefreshCw className={cn("size-4", refreshing && "animate-spin")} />
                </Button>
                <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => logout()} aria-label="退出登录" title="退出登录">
                  <LogOut className="size-4" />
                </Button>
              </div>
            </div>
            <nav className="flex gap-1 overflow-x-auto border-t border-border px-4 py-2 lg:hidden" aria-label="移动端导航">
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

          <main className="mx-auto w-full max-w-[1440px] px-4 py-5 md:px-6 lg:px-8 lg:py-7">
            {initialLoading ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  {[0, 1, 2, 3].map(index => <div key={index} className="h-24 animate-pulse rounded-xl border bg-card" />)}
                </div>
                <div className="h-72 animate-pulse rounded-xl border bg-card" />
              </div>
            ) : (
              <>
                {route.view === "overview" && (
                  <OverviewView
                    metrics={metrics}
                    capabilities={capabilities}
                    catalog={catalog}
                    stats={stats}
                    telemetryOverview={telemetryOverview}
                    capabilityTelemetry={capabilityTelemetry}
                    latestBootstrap={latestBootstrap}
                    bootstrapCatalogUrl={bootstrapCatalogUrl}
                    bootstrapSuggestedUrl={bootstrapSuggestedUrl}
                    latestCoreRelease={latestCoreRelease}
                    audit={audit}
                    health={health}
                    healthBusy={healthBusy}
                    backupBusy={backupBusy}
                    bumpBusy={bumpBusy}
                    lastBackup={lastBackup}
                    bootstrapUploading={bootstrapUploading}
                    onCheckHealth={() => void checkHealth()}
                    onCreateBackup={() => void createBackup()}
                    onBumpRevision={() => void bumpRevision()}
                    onUploadBootstrap={file => void uploadBootstrap(file)}
                    onNavigate={navigate}
                  />
                )}

                {route.view === "capabilities" && (
                  <CapabilitiesView
                    query={query}
                    onQueryChange={setQuery}
                    stateFilter={stateFilter}
                    onStateFilterChange={setStateFilter}
                    capabilities={capabilities}
                    visibleCapabilities={visibleCapabilities}
                    attentionCount={metrics.attention}
                    capabilityTelemetry={capabilityTelemetry}
                    onNavigate={navigate}
                  />
                )}

                {route.view === "activity" && (
                  <ActivityView
                    audit={audit}
                    capabilities={capabilities}
                    onNavigate={navigate}
                  />
                )}

                {route.view === "upload" && (
                  <UploadView
                    queue={queue}
                    uploading={uploading}
                    batchPublishing={batchPublishing}
                    pendingUploadCount={pendingUploadCount}
                    stagedQueueCount={stagedQueueCount}
                    versionMap={versionMap}
                    overrides={overrides}
                    scenarioPresets={scenarioPresets}
                    llmEnabled={llmEnabled}
                    onSaveMetadata={saveCapabilityMetadata}
                    onSuggestTags={suggestTags}
                    onSuggestTrial={suggestTrial}
                    onEnqueueFiles={enqueueFiles}
                    onStartUploadQueue={() => void startUploadQueue()}
                    onPublishQueueItem={entry => void publishQueueItem(entry)}
                    onPublishAllStaged={() => void publishAllStagedInQueue()}
                    onRemoveQueueItem={key => setQueue(previous => previous.filter(item => item.key !== key))}
                    onClearQueue={() => setQueue([])}
                    onNavigate={navigate}
                  />
                )}

                {route.view === "settings" && (
                  <SettingsView
                    settings={settings}
                    suggestedUrl={bootstrapSuggestedUrl}
                    onSaveSettings={saveSettings}
                    onTestLlm={testLlm}
                    onRenameScenario={renameScenario}
                    onDeleteScenario={deleteScenario}
                  />
                )}

                {route.view === "detail" && (
                  <DetailView
                    selectedCapability={selectedCapability}
                    detailTab={detailTab}
                    onDetailTabChange={setDetailTab}
                    selectedAudit={selectedAudit}
                    versionMap={versionMap}
                    capabilityNameById={capabilityNameById}
                    downloadsByVersion={downloadsByVersion}
                    detailTelemetry={detailTelemetry}
                    override={selectedCapability ? overrides[selectedCapability.id] : undefined}
                    scenarioPresets={scenarioPresets}
                    llmEnabled={llmEnabled}
                    onSaveMetadata={saveCapabilityMetadata}
                    onSuggestTags={suggestTags}
                    onSuggestTrial={suggestTrial}
                    onNavigate={navigate}
                    onSelectDeclaration={setDeclaration}
                    onOpenChangeModal={openChangeModal}
                    onDeleteDraft={record => void deleteDraft(record)}
                    onOpenDeleteModal={openDeleteModal}
                    onDelistCapability={delistCapability}
                  />
                )}
              </>
            )}
          </main>
        </div>
      </div>

      <DeclarationDialog
        declaration={declaration}
        siblingVersions={declarationSiblings}
        onClose={() => setDeclaration(null)}
      />

      <ChangeConfirmDialog
        pendingChange={pendingChange}
        changeBusy={changeBusy}
        revokeConfirmText={revokeConfirmText}
        missingDeps={pendingPublishMissingDeps}
        onRevokeTextChange={setRevokeConfirmText}
        onCancel={() => setPendingChange(null)}
        onConfirm={() => void change()}
      />

      <DeleteConfirmDialog
        pendingDelete={pendingDelete}
        deleteBusy={deleteBusy}
        confirmText={deleteConfirmText}
        installedTerminals={pendingDeleteInstalledTerminals}
        onConfirmTextChange={setDeleteConfirmText}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void confirmDelete()}
      />

      <Toaster theme={theme} richColors position="top-right" closeButton />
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
createRoot(root).render(<App />)
