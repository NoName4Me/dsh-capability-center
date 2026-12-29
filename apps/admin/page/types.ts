export type VersionState = "draft" | "published" | "delisted" | "revoked"
export type ChangeAction = "publish" | "delist" | "revoke"

export type PendingDelete =
  | { mode: "versions"; group: CapabilityGroup; records: VersionRecord[] }
  | { mode: "capability"; group: CapabilityGroup }

export interface VersionItem {
  id: string
  type: "plugin" | "skill" | "composite" | "core"
  name?: string
  version: string
  summary?: string
  description?: string
  scenarios?: string[]
  trial?: { prompt?: string; enabled?: boolean }
  install?: { packageName?: string }
  artifact?: { path: string; bytes: number; sha256: string }
  dependencies?: { id: string; version: string }[]
}

export interface AdminLlmSettings {
  enabled: boolean
  baseUrl: string
  model: string
  hasApiKey: boolean
  apiKeyMasked: string
}

export interface AdminSettings {
  catalogUrl: string
  envCatalogUrl: string
  effectiveCatalogUrl: string
  scenarioPresets: string[]
  scenarioCounts?: Record<string, number>
  llm: AdminLlmSettings
}

export interface CapabilityOverride {
  scenarios: string[] | null
  trialEnabled: boolean | null
  trialPrompt: string | null
  updated?: string
}

export interface VersionRecord {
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

export interface AuditRecord {
  at: string
  action: string
  id: string
  version: string
}

export interface DownloadStats {
  totalDownloads: number
  byCapability: Record<string, number>
  byVersion: { id: string; version: string; count: number; last_at: string }[]
}

export interface DailyTelemetryPoint {
  date: string
  calls: number
  errors: number
  sessions?: number
  activeTerminals: number
}

export interface TelemetryOverview {
  totalTerminals: number
  activeTerminals24h?: number
  activeTerminals7d: number
  activeTerminals30d: number
  newTerminals7d?: number
  recoveryRequiredCount: number
  callsToday?: number
  errorsToday?: number
  totalCalls7d: number
  totalErrors7d: number
  totalSessions7d?: number
  totalCallsPrev7d?: number
  totalCalls30d: number
  totalErrors30d: number
  totalSessions30d?: number
  totalFailures7d?: number
  installationSummary?: {
    totalInstalls: number
    enabledInstalls: number
    healthyInstalls: number
    disabledInstalls: number
    unhealthyInstalls: number
    avgInstallsPerTerminal: number
  }
  unhealthyByCapability?: { itemId: string; terminals: number; restartRequired: number }[]
  platforms: { key: string; count: number }[]
  dshVersions: { version: string; count: number }[]
  coreVersions: { version: string; count: number }[]
  bootstrapVersions?: { version: string; count: number }[]
  topFailures7d: { itemId: string; action: string; code: string; count: number; terminals: number }[]
  dailyCalls: DailyTelemetryPoint[]
  dailyCalls30d?: DailyTelemetryPoint[]
  generatedAt: string
}

export interface CapabilityTelemetrySummary {
  id: string
  downloads: number
  installedTerminals: number
  enabledTerminals: number
  activeTerminals7d: number
  activeTerminals30d: number
  calls7d: number
  errors7d: number
  calls30d: number
  errors30d: number
}

export interface CapabilityTelemetryDetail extends CapabilityTelemetrySummary {
  unusedInstalled30d: number
  versionDistribution: {
    version: string
    installedTerminals: number
    enabledTerminals: number
    unhealthyTerminals: number
  }[]
  dailyTrend: { date: string; calls: number; errors: number; activeTerminals: number }[]
  topFailures30d: { version: string; action: string; code: string; count: number; terminals: number }[]
  generatedAt: string
}

export interface BackupResult {
  name: string
  path: string
  revision: number
  dbSha256: string
  bytes: number
  createdAt: string
}

export interface AdminPayload {
  versions: VersionRecord[]
  audit: AuditRecord[]
  stats?: DownloadStats
  overrides?: Record<string, CapabilityOverride>
}

export interface PublicCatalog {
  revision: number
  items: VersionItem[]
}

export interface PlatformPackage {
  name: string
  version: string
  bytes: number
  modified: string
}

export interface CoreReleaseIndex {
  releases: { version: string; archive: string; bytes: number; sha256: string }[]
}

export interface AdminHealthReport {
  ok: boolean
  revision: number
  checkedFiles: number
  missingFiles: { id: string; version: string; state: string; path: string }[]
  corruptedFiles: { id: string; version: string; state: string; path: string }[]
  storage: {
    packagesBytes: number
    uploadsBytes: number
    dbBytes: number
    walBytes: number
  }
  checkedAt: string
  uptimeSeconds: number
  memoryRssBytes: number
}

export interface CapabilityGroup {
  id: string
  displayName: string
  description: string
  item: VersionItem
  versions: VersionRecord[]
  latest: VersionRecord
  published: VersionRecord | null
  firstPublished?: string | null
}

export interface UploadQueueItem {
  key: string
  file: File
  status: "pending" | "uploading" | "verifying" | "staged" | "published" | "error"
  progress: number
  resultId?: string
  resultVersion?: string
  resultState?: VersionState
  alreadyExists?: boolean
  existingId?: string
  existingVersion?: string
  existingState?: VersionState
  error?: string
}

export type AdminView = "overview" | "capabilities" | "activity" | "upload" | "settings" | "detail"

export interface AdminRoute {
  view: AdminView
  id?: string
}

export const TOKEN_KEY = "capability-center.admin-token"
export const THEME_KEY = "capability-center.admin-theme"

export const stateLabels: Record<VersionState, string> = {
  draft: "草稿",
  published: "已发布",
  delisted: "已下架",
  revoked: "已撤回",
}

export const typeLabels: Record<VersionItem["type"], string> = {
  plugin: "插件",
  skill: "技能",
  composite: "能力包",
  core: "核心",
}

export const actionLabels: Record<ChangeAction, string> = {
  publish: "发布",
  delist: "下架",
  revoke: "安全撤回",
}

export const auditActionLabels: Record<string, string> = {
  stage: "上传并校验",
  publish: "发布",
  delist: "下架",
  revoke: "安全撤回",
  "delete-draft": "删除草稿",
  "delete-version": "删除版本",
  "delete-capability": "删除能力",
  "upload-bootstrap": "上传引导包",
  backup: "一致性备份",
  "bump-revision": "提升目录修订号",
  "update-settings": "更新系统设置",
  "update-metadata": "更新能力运营配置",
  "rename-scenario": "重命名业务分类",
  "delete-scenario": "删除业务分类",
}
