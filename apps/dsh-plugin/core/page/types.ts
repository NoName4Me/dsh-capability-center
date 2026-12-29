export type CapabilityType = "skill" | "plugin" | "python" | "composite"
export type TypeFilter = "all" | CapabilityType | "mcp"
export type StatusFilter = "all" | "installed" | "new" | "updates"
export type Action = "install" | "update" | "diagnose" | "uninstall" | "enable" | "disable" | "switch-version"
export type OperationState = "queued" | "running" | "ready" | "failed" | "restart-required"

export interface CapabilityPermissionBadge {
  id: string
  label: string
  tone: "safe" | "low" | "medium" | "elevated"
  reason: string
}

export interface CapabilityPermissions {
  level: "low" | "medium" | "elevated"
  summary: string
  badges: CapabilityPermissionBadge[]
}

export interface Capability {
  id: string
  name: string
  version: string
  type: CapabilityType
  category?: "mcp"
  scenarios?: string[]
  description: string
  changelog?: string
  hidden?: boolean
  trialAvailable?: boolean
  trial?: { prompt?: string }
  delisted?: boolean
  revoked?: boolean
  availableVersions?: string[]
  permissions?: CapabilityPermissions
  install?: { packageName?: string }
  artifact?: { path: string; sha256: string; bytes?: number }
  dependencies?: { id: string; version: string }[]
  usage?: { steps?: string[]; inputs?: string; output?: string; example?: string }
}

export interface LocalState {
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
  dependencyOwners?: string[]
  hasClient?: boolean
}

export interface Operation {
  id?: string
  action: Action
  status: OperationState
  phase: string
  progress: number
  logs?: { message: string }[]
  terminal: boolean
  activation?: string
  output?: Record<string, unknown>
  error?: string | null
}

export interface UpdateSummary {
  unread?: string[]
  revoked?: { id: string; version: string }[]
  items?: Record<string, { latestVersion: string }>
  core?: {
    updateAvailable: boolean
    latestVersion: string | null
    activeVersion: string
    bootstrapVersion?: string | null
    pendingVersion: string | null
    updateKind?: "core" | "bootstrap" | null
    downloadUrl?: string | null
  }
  stale?: boolean
}

export interface CoreStatus {
  activeVersion?: string | null
  bootstrapVersion?: string | null
  version?: string | null
  pending?: { version: string } | null
  refreshBridge?: RefreshBridge
  error?: string
}

export interface CoreCheck {
  updateAvailable: boolean
  currentVersion: string
  latestVersion: string | null
  updateKind?: "core" | "bootstrap" | null
  downloadUrl?: string | null
}

export interface RefreshBridge {
  reload?: boolean
  overlay?: boolean
  coreActivation?: boolean
  nativeRestart?: boolean
  clientLiveSync?: boolean
}

export type RequiredRefreshBridge = Pick<RefreshBridge, "reload" | "coreActivation" | "nativeRestart" | "clientLiveSync">

export interface ClientSyncFailure {
  id: string
  message: string
}

export interface ClientSyncState {
  desktopShell: boolean
  liveSyncSupported: boolean
  syncing: boolean
  failures: ClientSyncFailure[]
}

export interface StatusPayload {
  updates?: UpdateSummary
  downloads?: Record<string, number>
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

export interface RuntimeConfig {
  feedbackEmail?: string | null
  catalogUrl?: string
}

export interface RequiredRefresh {
  action: "install" | "update"
  version: string
  at: number
}

export interface DraftAttempt {
  status: "pending" | "success" | "error"
  message: string
}

export interface AiSearchState {
  query: string
  status: "idle" | "loading" | "ready" | "error" | "stopped"
  ids: string[]
  error?: string
}

export interface StorageUsage {
  totalBytes: number
  totalFiles: number
  breakdown: Record<string, { bytes: number; files: number }>
  measuredAt: string
}

export interface ProfileBackup {
  schemaVersion: number
  kind: string
  exportedAt: string
  coreVersion?: string
  serverUrl?: string | null
  capabilities: {
    id: string
    name?: string
    type?: string
    version?: string
    enabled: boolean
    rootInstalled?: boolean
  }[]
}

export interface ProfileRestoreResult {
  dryRun: boolean
  installed?: { id: string; name: string; status: string }[]
  toggled?: { id: string; name: string; enabled: boolean }[]
  alreadyMatched?: { id: string; name: string; version?: string }[]
  unavailable?: { id: string; name: string; reason: string }[]
  failed?: { id: string; name: string; action: string; error: string }[]
  restartRequired?: boolean
}

export type ExternalSkillSource = "manual" | "plugin" | "workspace" | "builtin"

export interface ExternalSkill {
  id: string
  dirName: string
  name: string
  description: string
  source: ExternalSkillSource
  sourceLabel: string
  provider: string
  enabled: boolean
  manageable: boolean
  readonlyReason?: string
  isSymlink: boolean
  path: string
  skillMdPath: string
  bytes: number
  fileCount: number
  updatedAt: string | null
}

export interface ExternalSkillDetail extends ExternalSkill {
  content: string
}

export const STORAGE_KEY = "dsh-cc.serverUrl"
export const OFFLINE_STORAGE_KEY = "dsh-cc.offline"
export const AI_FILTER_KEY = "capability-center.ai-filter"
export const ADVANCED_MODE_KEY = "dsh-cc.advancedMode"
export const PLUGIN_REFRESH_KEY = "dsh-cc.plugin-refresh-required"
export const DEV_DISTRIBUTION_META = "dsh-cc-dev-distribution-url"
export const OPEN_DRAFT = "dsh-cc/open-draft"
export const OPEN_DRAFT_ACK = "dsh-cc/open-draft-ack"
export const RELOAD_DSH = "dsh-cc/reload-dsh"
export const UPDATES_CHANGED = "dsh-cc/updates-changed"
export const CONFIGURABLE_PLUGINS = "dsh-cc/configurable-plugins"
export const GET_CONFIGURABLE_PLUGINS = "dsh-cc/get-configurable-plugins"
export const OPEN_PLUGIN_CONFIG = "dsh-cc/open-plugin-config"
export const CLIENT_SYNC_STATE = "dsh-cc/client-sync-state"
export const GET_CLIENT_SYNC_STATE = "dsh-cc/get-client-sync-state"
export const RETRY_CLIENT_SYNC = "dsh-cc/retry-client-sync"
export const PLUGIN_REFRESH_CLEARED = "dsh-cc/plugin-refresh-cleared"
export const DRAFT_ACK_TIMEOUT_MS = 16_000

export const typeLabels: Record<CapabilityType, string> = {
  skill: "技能",
  plugin: "插件",
  python: "Python 库",
  composite: "能力包",
}

export const baseTypeFilters: { value: TypeFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "skill", label: "技能" },
  { value: "plugin", label: "插件" },
  { value: "mcp", label: "MCP" },
  { value: "python", label: typeLabels.python },
  { value: "composite", label: "能力包" },
]

export const statusFilters: { value: Exclude<StatusFilter, "all">; label: string }[] = [
  { value: "installed", label: "已安装" },
  { value: "new", label: "上新" },
  { value: "updates", label: "新版本" },
]
