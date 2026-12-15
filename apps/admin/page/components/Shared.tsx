import { memo } from "react"
import { Boxes, ChevronRight, Layers, Sparkles, Terminal } from "lucide-react"
import { Badge } from "../../../web/components/ui/badge"
import { formatDate } from "../../../web/lib/format"
import {
  type CapabilityGroup,
  type CapabilityTelemetrySummary,
  type VersionItem,
  type VersionState,
  stateLabels,
  typeLabels,
} from "../types"
import { capabilityStatus } from "../utils"

export function TypeGlyph({ type, className }: { type: VersionItem["type"]; className?: string }) {
  if (type === "skill") return <Sparkles className={className} />
  if (type === "composite") return <Layers className={className} />
  if (type === "core") return <Terminal className={className} />
  return <Boxes className={className} />
}

export function StateBadge({ state }: { state: VersionState }) {
  return (
    <Badge
      variant={
        state === "published"
          ? "success"
          : state === "draft"
            ? "warning"
            : state === "delisted"
              ? "secondary"
              : "destructive"
      }
    >
      {stateLabels[state]}
    </Badge>
  )
}

export const CapabilityRow = memo(function CapabilityRow({
  group,
  telemetry,
  onOpen,
}: {
  group: CapabilityGroup
  telemetry?: CapabilityTelemetrySummary
  onOpen: () => void
}) {
  const status = capabilityStatus(group)
  const hasHistoryRevoked = group.published !== null && group.versions.some(record => record.state === "revoked")
  const failurePct = telemetry && telemetry.calls7d > 0 && telemetry.errors7d > 0
    ? Math.round((telemetry.errors7d / telemetry.calls7d) * 100)
    : 0
  return (
    <button
      type="button"
      className="dsh-row grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-4 text-left outline-none"
      onClick={onOpen}
    >
      <span className="flex min-w-0 items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-secondary text-secondary-foreground">
          <TypeGlyph type={group.item.type} className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2">
            <strong className="truncate text-[14px] font-semibold tracking-[-0.01em]">{group.displayName}</strong>
            <Badge variant="outline">{typeLabels[group.item.type]}</Badge>
            <Badge variant={status.variant}>{status.label}</Badge>
          </span>
          <span className="dsh-code mt-1 block truncate text-xs text-muted-foreground">{group.id}</span>
          <span className="mt-1.5 line-clamp-1 block text-sm text-muted-foreground">{group.description}</span>
          <span className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
            <span>{group.published ? `当前公开 v${group.published.version}` : `最新 v${group.latest.version}`}</span>
            <span>{group.versions.length} 个版本</span>
            {telemetry && (
              <>
                <span>累计下载 {telemetry.downloads}</span>
                <span>已装 {telemetry.installedTerminals} 台</span>
                <span>7日活跃 {telemetry.activeTerminals7d} 台</span>
                <span>7日调用 {telemetry.calls7d} 次{failurePct > 0 ? `（失败 ${failurePct}%）` : ""}</span>
              </>
            )}
            {hasHistoryRevoked && <span>含历史撤回记录</span>}
            <span>更新于 {formatDate(group.latest.created)}</span>
          </span>
        </span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-[var(--tertiary-foreground)]" />
    </button>
  )
})
