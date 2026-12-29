import { compareVersions } from "@ui/lib/semver"
import {
  type AdminRoute,
  type AdminView,
  type CapabilityGroup,
  type ChangeAction,
  type VersionItem,
  type VersionRecord,
  type VersionState,
  stateLabels,
} from "./types"

export function displayNameOf(item: VersionItem) {
  if (item.type === "core") return item.name || "能力中心核心 (dsh-cc-core)"
  return item.name || item.id
}

export function descriptionOf(item: VersionItem) {
  if (item.description) return item.description
  if (item.type === "core") return "能力中心运行引擎与前端界面更新包，发布后写入核心更新索引。"
  return "未提供能力说明。"
}

export function groupVersions(records: VersionRecord[]) {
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
    const latest = versions[0]
    return {
      id,
      displayName: displayNameOf(latest.item),
      description: descriptionOf(latest.item),
      item: latest.item,
      versions,
      latest,
      published,
      firstPublished: versions.find(record => record.first_published)?.first_published,
    }
  }).sort((left, right) => (
    new Date(right.latest.created).getTime() - new Date(left.latest.created).getTime()
    || left.displayName.localeCompare(right.displayName, "zh-CN")
  ))
}

export function actionsFor(state: VersionState): ChangeAction[] {
  if (state === "draft") return ["publish"]
  if (state === "published") return ["delist", "revoke"]
  if (state === "delisted") return ["publish", "revoke"]
  return []
}

export function routeFromHash(): AdminRoute {
  const value = window.location.hash.replace(/^#\/?/u, "")
  if (value.startsWith("capabilities/")) {
    const id = decodeURIComponent(value.slice("capabilities/".length))
    return id ? { view: "detail", id } : { view: "capabilities" }
  }
  if (["capabilities", "activity", "upload", "settings"].includes(value)) {
    return { view: value as AdminView }
  }
  return { view: "overview" }
}

export function hashForRoute(route: AdminRoute) {
  if (route.view === "detail" && route.id) return `#/capabilities/${encodeURIComponent(route.id)}`
  if (route.view === "overview") return "#/overview"
  return `#/${route.view}`
}

export async function readJson<T>(response: Response) {
  const payload = await response.json().catch(() => null) as { error?: string } | null
  if (!response.ok) throw new Error(payload?.error ?? `请求失败（HTTP ${response.status}）`)
  return payload as T
}

export function groupNeedsAttention(group: CapabilityGroup) {
  return group.published === null && (group.latest.state === "delisted" || group.latest.state === "revoked")
}

export function capabilityStatus(group: CapabilityGroup) {
  if (group.latest.state === "draft") {
    return {
      label: group.published ? `有新草稿 v${group.latest.version}` : "草稿待发布",
      variant: "warning" as const,
    }
  }
  if (group.published) return { label: "可分发", variant: "success" as const }
  if (group.latest.state === "delisted") return { label: "已下架", variant: "secondary" as const }
  if (group.latest.state === "revoked") return { label: "已撤回", variant: "destructive" as const }
  return { label: stateLabels[group.latest.state], variant: "secondary" as const }
}

const UPLOAD_FILENAME = /^([a-z0-9][a-z0-9-]{0,63})-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.upload\.zip$/u

export function parseUploadFilename(filename: string): { id: string; version: string } | null {
  const match = UPLOAD_FILENAME.exec(filename.trim())
  if (!match) return null
  return { id: match[1], version: match[2] }
}

export function uploadWithProgress(
  file: File,
  authToken: string,
  onProgress: (percent: number, phase: "uploading" | "verifying") => void,
): Promise<{ status: number; data: { id?: string; version?: string; state?: VersionState; alreadyExists?: boolean; error?: string } | null }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open("POST", "/api/admin/upload")
    xhr.setRequestHeader("authorization", `Bearer ${authToken}`)
    xhr.setRequestHeader("content-type", "application/zip")
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) {
        const ratio = Math.min(100, Math.round((event.loaded / event.total) * 100))
        onProgress(ratio, ratio >= 100 ? "verifying" : "uploading")
      }
    }
    xhr.upload.onload = () => onProgress(100, "verifying")
    xhr.onload = () => {
      let data: { id?: string; version?: string; state?: VersionState; alreadyExists?: boolean; error?: string } | null = null
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        data = null
      }
      resolve({ status: xhr.status, data })
    }
    xhr.onerror = () => reject(new Error("网络传输中断，请检查管理台连接后重试。"))
    xhr.send(file)
  })
}

export interface DeclarationDiffEntry {
  path: string
  kind: "added" | "removed" | "changed"
  before?: unknown
  after?: unknown
}

function flattenJson(value: unknown, prefix = "", out = new Map<string, unknown>()): Map<string, unknown> {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        out.set(prefix || "(root)", [])
      } else {
        value.forEach((item, index) => flattenJson(item, `${prefix}[${index}]`, out))
      }
    } else {
      const keys = Object.keys(value).sort()
      if (keys.length === 0) {
        out.set(prefix || "(root)", {})
      } else {
        for (const key of keys) {
          const next = prefix ? `${prefix}.${key}` : key
          flattenJson((value as Record<string, unknown>)[key], next, out)
        }
      }
    }
  } else {
    out.set(prefix || "(root)", value)
  }
  return out
}

export function diffDeclarations(beforeValue: unknown, afterValue: unknown): DeclarationDiffEntry[] {
  const beforeMap = flattenJson(beforeValue)
  const afterMap = flattenJson(afterValue)
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys()])
  const diffs: DeclarationDiffEntry[] = []
  for (const path of [...keys].sort()) {
    const hasBefore = beforeMap.has(path)
    const hasAfter = afterMap.has(path)
    if (!hasBefore) {
      diffs.push({ path, kind: "added", after: afterMap.get(path) })
    } else if (!hasAfter) {
      diffs.push({ path, kind: "removed", before: beforeMap.get(path) })
    } else {
      const a = beforeMap.get(path)
      const b = afterMap.get(path)
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        diffs.push({ path, kind: "changed", before: a, after: b })
      }
    }
  }
  return diffs
}
