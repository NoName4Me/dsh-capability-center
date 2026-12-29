import { useMemo, useState } from "react"
import { Activity, ChevronRight, Download, History, Search } from "lucide-react"
import { Button } from "@ui/components/ui/button"
import { Input } from "@ui/components/ui/input"
import { Tabs, TabsList, TabsTrigger } from "@ui/components/ui/tabs"
import { formatDate } from "@ui/lib/format"
import { type AdminRoute, type AuditRecord, type CapabilityGroup, auditActionLabels } from "../types"

interface ActivityViewProps {
  audit: AuditRecord[]
  capabilities: CapabilityGroup[]
  onNavigate: (next: AdminRoute) => void
}

export function ActivityView({ audit, capabilities, onNavigate }: ActivityViewProps) {
  const [query, setQuery] = useState("")
  const [actionFilter, setActionFilter] = useState("all")

  const capabilityIds = useMemo(() => new Set(capabilities.map(group => group.id)), [capabilities])

  const filteredAudit = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase("zh-CN")
    return audit.filter(entry => {
      if (actionFilter === "delete") {
        if (!["delete-draft", "delete-version", "delete-capability"].includes(entry.action)) return false
      } else if (actionFilter !== "all" && entry.action !== actionFilter) {
        return false
      }
      if (!normalized) return true
      return `${entry.id}@${entry.version} ${auditActionLabels[entry.action] ?? entry.action}`
        .toLocaleLowerCase("zh-CN")
        .includes(normalized)
    })
  }, [audit, query, actionFilter])

  function exportAuditJson() {
    const blob = new Blob([JSON.stringify(filteredAudit, null, 2)], { type: "application/json;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = `capability-center-audit-${new Date().toISOString().slice(0, 10)}.json`
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3 md:flex-row md:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            className="border-0 bg-transparent pl-9 shadow-none focus-visible:ring-0"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="按能力 ID、版本号筛选操作记录"
          />
        </div>
        <Tabs value={actionFilter} onValueChange={setActionFilter}>
          <TabsList className="h-auto w-full flex-wrap justify-start md:w-auto">
            <TabsTrigger value="all" className="h-8">全部</TabsTrigger>
            <TabsTrigger value="stage" className="h-8">上传并校验</TabsTrigger>
            <TabsTrigger value="publish" className="h-8">发布</TabsTrigger>
            <TabsTrigger value="delist" className="h-8">下架</TabsTrigger>
            <TabsTrigger value="revoke" className="h-8">安全撤回</TabsTrigger>
            <TabsTrigger value="delete" className="h-8">删除</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <section className="dsh-surface overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold">发布与版本操作记录</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">保留最近 200 条状态变更审计（当前匹配 {filteredAudit.length} 条）</p>
          </div>
          <div className="flex items-center gap-2">
            {filteredAudit.length > 0 && (
              <Button size="sm" variant="outline" onClick={exportAuditJson}>
                <Download />
                导出 JSON
              </Button>
            )}
            <Activity className="size-4 text-[var(--tertiary-foreground)]" />
          </div>
        </div>
        {filteredAudit.length === 0 ? (
          <div className="grid min-h-56 place-items-center px-6 py-10 text-center">
            <div>
              <History className="mx-auto mb-3 size-7 text-[var(--tertiary-foreground)]" />
              <div className="font-medium">{audit.length === 0 ? "暂无操作记录" : "没有匹配的审计记录"}</div>
              <p className="mt-1 text-sm text-muted-foreground">
                {audit.length === 0
                  ? "上传并校验、发布、下架和安全撤回均会在此留存审计日志。"
                  : "请清空关键词或切换操作类型筛选。"}
              </p>
            </div>
          </div>
        ) : (
          <ol className="divide-y divide-border">
            {filteredAudit.map((entry, index) => {
              const hasTarget = capabilityIds.has(entry.id)
              return (
                <li key={`${entry.at}-${index}`}>
                  <button
                    type="button"
                    className="dsh-row grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-3.5 text-left"
                    disabled={!hasTarget}
                    onClick={() => hasTarget && onNavigate({ view: "detail", id: entry.id })}
                  >
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2">
                        <strong className="font-medium">
                          {auditActionLabels[entry.action] ?? entry.action}
                        </strong>
                        <span className="text-muted-foreground" aria-hidden="true">·</span>
                        <span className="dsh-code truncate text-xs text-muted-foreground">
                          {entry.id}@{entry.version}
                        </span>
                      </span>
                      <time className="mt-1 block text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
                        {formatDate(entry.at)}
                      </time>
                    </span>
                    {hasTarget && <ChevronRight className="size-4 text-[var(--tertiary-foreground)]" />}
                  </button>
                </li>
              )
            })}
          </ol>
        )}
      </section>
    </div>
  )
}
