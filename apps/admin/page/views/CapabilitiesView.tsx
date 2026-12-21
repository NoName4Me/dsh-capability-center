import { Search } from "lucide-react"
import { Input } from "@ui/components/ui/input"
import { Tabs, TabsList, TabsTrigger } from "@ui/components/ui/tabs"
import { CapabilityRow } from "../components/Shared"
import type { AdminRoute, CapabilityGroup, CapabilityTelemetrySummary } from "../types"
import { groupNeedsAttention } from "../utils"

interface CapabilitiesViewProps {
  query: string
  onQueryChange: (next: string) => void
  stateFilter: string
  onStateFilterChange: (next: string) => void
  capabilities: CapabilityGroup[]
  visibleCapabilities: CapabilityGroup[]
  attentionCount: number
  capabilityTelemetry: Record<string, CapabilityTelemetrySummary>
  onNavigate: (next: AdminRoute) => void
}

export function CapabilitiesView({
  query,
  onQueryChange,
  stateFilter,
  onStateFilterChange,
  capabilities,
  visibleCapabilities,
  attentionCount,
  capabilityTelemetry,
  onNavigate,
}: CapabilitiesViewProps) {
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3 md:flex-row md:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            className="border-0 bg-transparent pl-9 shadow-none focus-visible:ring-0"
            value={query}
            onChange={event => onQueryChange(event.target.value)}
            placeholder="搜索能力名称、能力 ID 或版本号（快捷键 /）"
          />
        </div>
        <Tabs value={stateFilter} onValueChange={onStateFilterChange}>
          <TabsList className="h-auto w-full flex-wrap justify-start md:w-auto">
            <TabsTrigger value="active" className="h-8">正常 ({capabilities.filter(g => !groupNeedsAttention(g)).length})</TabsTrigger>
            <TabsTrigger value="published" className="h-8">已发布 ({capabilities.filter(g => g.published !== null).length})</TabsTrigger>
            <TabsTrigger value="draft" className="h-8">有草稿 ({capabilities.filter(g => g.versions.some(r => r.state === "draft")).length})</TabsTrigger>
            <TabsTrigger value="delisted" className="h-8">已下架 ({attentionCount})</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <section className="dsh-surface overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold">能力与系统包列表</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">按稳定能力 ID 聚合展示全部历史版本</p>
          </div>
          <span className="text-xs text-muted-foreground tabular-nums">显示 {visibleCapabilities.length} 项</span>
        </div>
        {visibleCapabilities.length === 0 ? (
          <div className="grid min-h-56 place-items-center px-6 py-10 text-center">
            <div>
              <Search className="mx-auto mb-3 size-7 text-[var(--tertiary-foreground)]" />
              <div className="font-medium">{capabilities.length === 0 ? "还没有登记的能力" : "没有匹配的能力"}</div>
              <p className="mt-1 text-sm text-muted-foreground">
                {capabilities.length === 0
                  ? "前往上传页面导入能力 ZIP 包。"
                  : stateFilter === "active" && !query.trim() && attentionCount > 0
                    ? "当前没有在架或待发布的能力，可切换至「已下架」查看或恢复发布。"
                    : "请清空搜索词或切换右侧状态筛选。"}
              </p>
            </div>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {visibleCapabilities.map(group => (
              <CapabilityRow
                key={group.id}
                group={group}
                telemetry={capabilityTelemetry[group.id]}
                onOpen={() => onNavigate({ view: "detail", id: group.id })}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
