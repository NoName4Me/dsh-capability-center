import { compareVersions } from "../../../web/lib/semver"
import {
  DEV_DISTRIBUTION_META,
  PLUGIN_REFRESH_KEY,
  type Capability,
  type LocalState,
  type RequiredRefresh,
  type StatusFilter,
  type TypeFilter,
  type UpdateSummary,
  typeLabels,
} from "./types"

export function readRequiredRefreshes(): Map<string, RequiredRefresh> {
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

export function writeRequiredRefreshes(values: Map<string, RequiredRefresh>) {
  try {
    sessionStorage.setItem(PLUGIN_REFRESH_KEY, JSON.stringify(Object.fromEntries(values)))
  } catch {
    // Keep the in-memory state when persistence is unavailable.
  }
}

export function devDistributionUrl() {
  return document.querySelector<HTMLMetaElement>(`meta[name="${DEV_DISTRIBUTION_META}"]`)?.content.trim() ?? ""
}

export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    throw new Error(typeof payload?.message === "string" ? payload.message : `HTTP ${response.status}`)
  }
  return await response.json() as T
}

export function isUpdateAvailable(item: Capability, local: LocalState, online: boolean): boolean {
  if (!local.installed) return false
  const current = local.currentVersion ?? item.version
  return online && !item.delisted && compareVersions(item.version, current) > 0
}

export function itemNeedsAttention(
  item: Capability,
  local: LocalState,
  online: boolean,
  updates: UpdateSummary,
  refreshRequired: Map<string, RequiredRefresh>,
): boolean {
  if (isUpdateAvailable(item, local, online) || Boolean(updates.items?.[item.id])) return true
  if (item.revoked && local.installed) return true
  if (refreshRequired.has(item.id)) return true
  if (local.activation === "restart-required") return true
  if (local.installed && local.enabled !== false && local.ready === false && local.healthStatus && local.healthStatus !== "unknown") {
    return true
  }
  return false
}

export function statusForCapability(
  item: Capability,
  local: LocalState,
  online: boolean,
  refreshRequired: Map<string, RequiredRefresh>,
) {
  if (item.revoked) return { tone: "destructive" as const, label: "已撤回", detail: "请更新到安全版本或卸载。" }
  if (!local.installed) return { tone: "secondary" as const, label: item.delisted ? "已下架" : "未安装", detail: local.detail ?? "本机未记录安装。" }
  if (local.enabled === false) {
    return local.activation === "restart-required"
      ? { tone: "destructive" as const, label: "等待重启", detail: local.detail ?? "已停用，等待重启后旧运行态退出。" }
      : { tone: "secondary" as const, label: "已停用", detail: local.detail ?? "安装文件保留，当前不可调用。" }
  }
  if (local.activation === "restart-required") return { tone: "destructive" as const, label: "等待重启", detail: "安装已保存，运行态尚未生效。" }
  if (refreshRequired.has(item.id) && local.ready) {
    return { tone: "warning" as const, label: "待刷新", detail: "插件已安装，刷新页面后即可在界面生效。" }
  }
  const current = local.currentVersion ?? item.version
  if (isUpdateAvailable(item, local, online)) {
    return { tone: "info" as const, label: "可更新", detail: `本机 v${current} → 最新 v${item.version}` }
  }
  if (local.healthStatus === "disabled") return { tone: "warning" as const, label: "部分停用", detail: local.detail ?? "部分运行项已在 DSH 中停用。" }
  if (local.ready) return { tone: "success" as const, label: "已启用", detail: local.detail ?? "自动检查通过。" }
  if (local.enabled && (!local.healthStatus || local.healthStatus === "unknown")) {
    return { tone: "success" as const, label: "已启用", detail: local.detail ?? "等待自动检查。" }
  }
  if (local.legacy) return { tone: "destructive" as const, label: "旧版", detail: local.detail ?? "保留原安装。" }
  return { tone: "destructive" as const, label: "异常", detail: local.detail ?? "建议检查与修复。" }
}

export function matchesType(item: Capability, currentType: TypeFilter) {
  if (currentType === "all") return true
  if (currentType === "mcp") return item.category === "mcp"
  if (currentType === "plugin") return item.type === "plugin" && item.category !== "mcp"
  return item.type === currentType
}

export function matchesStatus(
  item: Capability,
  currentStatus: StatusFilter,
  local: LocalState,
  online: boolean,
  updates: UpdateSummary,
  refreshRequired: Map<string, RequiredRefresh>,
) {
  if (currentStatus === "installed") return Boolean(local.installed)
  if (currentStatus === "new") return Boolean(updates.unread?.includes(item.id))
  if (currentStatus === "updates") return itemNeedsAttention(item, local, online, updates, refreshRequired)
  return true
}

export function searchScore(item: Capability, query: string) {
  const nameLower = item.name.toLocaleLowerCase("zh-CN")
  const idLower = item.id.toLocaleLowerCase("zh-CN")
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
  if (nameLower === query || idLower === query) return 200
  if (nameLower.includes(query) || idLower.includes(query)) return 140
  if (corpus.includes(query)) return 100
  const terms = new Set((query.match(/[\p{L}\p{N}-]{2,}/gu) ?? []).map(term => term.toLowerCase()))
  let score = 0
  for (const term of terms) {
    if (!corpus.includes(term)) continue
    score += term.length + (nameLower.includes(term) ? 6 : 0)
  }
  return score
}

export function buildFeedbackTemplate(coreVersion?: string | null) {
  return [
    "反馈类型（问题 / 需求）",
    "",
    "",
    "相关能力及版本",
    "",
    "",
    "系统与终端环境",
    "Windows 7 / Windows 10 / macOS / Linux：",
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
    coreVersion ? `v${coreVersion}` : "未知",
  ].join("\r\n").slice(0, 8_000)
}
