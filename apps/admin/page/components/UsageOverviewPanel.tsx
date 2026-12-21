import { useMemo, useState } from "react"
import { Activity, AlertTriangle, ArrowDownRight, ArrowUpRight, CheckCircle2, ChevronRight, Download, ShieldAlert, TrendingUp } from "lucide-react"
import { Badge } from "@ui/components/ui/badge"
import { compareVersions } from "@ui/lib/semver"
import { cn } from "@ui/lib/utils"
import {
  type AdminRoute,
  type CapabilityGroup,
  type CapabilityTelemetrySummary,
  type CoreReleaseIndex,
  type DailyTelemetryPoint,
  type DownloadStats,
  type PlatformPackage,
  type TelemetryOverview,
  typeLabels,
} from "../types"

interface UsageOverviewPanelProps {
  telemetryOverview: TelemetryOverview | null
  capabilityTelemetry: Record<string, CapabilityTelemetrySummary>
  capabilities: CapabilityGroup[]
  stats: DownloadStats | null
  latestCoreRelease: CoreReleaseIndex["releases"][number] | null
  latestBootstrap: PlatformPackage | null
  onNavigate: (next: AdminRoute) => void
}

type TrendMetric = "calls" | "terminals" | "sessions"
type TrendRange = "14d" | "30d"
type RankingTab = "calls7d" | "calls30d" | "installs" | "downloads"

const FAILURE_ACTION_LABELS: Record<string, string> = {
  install: "安装",
  update: "更新",
  uninstall: "卸载",
  enable: "启用",
  disable: "停用",
  "switch-version": "切换版本",
  check: "检查",
  repair: "修复",
}

function formatPlatformLabel(raw: string): string {
  const [os, arch] = raw.split("/")
  const osLabel = os === "win32"
    ? "Windows"
    : os === "darwin"
      ? "macOS"
      : os === "linux"
        ? "Linux"
        : os
  return arch ? `${osLabel} (${arch})` : osLabel
}

function formatPct(part: number, total: number): number {
  if (total <= 0) return 0
  return Math.round((part / total) * 100)
}

function isAtLeastVersion(candidate: string, target: string): boolean {
  if (!candidate || candidate === "unknown") return false
  try {
    return compareVersions(candidate, target) >= 0
  } catch {
    return candidate === target
  }
}

function DistributionCard({
  title,
  rows,
  total,
  latestVersion,
  formatLabel,
}: {
  title: string
  rows: { key: string; count: number }[]
  total: number
  latestVersion?: string | null
  formatLabel?: (key: string) => string
}) {
  const denominator = total > 0 ? total : rows.reduce((sum, item) => sum + item.count, 0)
  return (
    <div className="rounded-lg border border-border bg-card p-3.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{title}</span>
        {denominator > 0 && (
          <span className="text-[11px] text-[var(--tertiary-foreground)] tabular-nums">共 {denominator} 台</span>
        )}
      </div>
      {rows.length === 0 ? (
        <div className="mt-3 text-xs text-[var(--tertiary-foreground)]">暂无数据</div>
      ) : (
        <ul className="mt-3 space-y-2.5 text-xs tabular-nums">
          {rows.slice(0, 5).map(row => {
            const pct = formatPct(row.count, denominator)
            const isLatest = Boolean(latestVersion && isAtLeastVersion(row.key, latestVersion))
            const label = formatLabel ? formatLabel(row.key) : row.key
            return (
              <li key={row.key} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className={cn("truncate", !formatLabel && "dsh-code")} title={row.key}>
                      {label}
                    </span>
                    {isLatest && (
                      <span className="shrink-0 rounded bg-[var(--success-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--success)]">
                        最新
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-muted-foreground">
                    <strong className="font-medium text-foreground">{row.count}</strong> 台 · {pct}%
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--muted)]">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      isLatest ? "bg-[var(--success)]/75" : "bg-primary/70",
                    )}
                    style={{ width: `${Math.max(pct, row.count > 0 ? 4 : 0)}%` }}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export function UsageOverviewPanel({
  telemetryOverview,
  capabilityTelemetry,
  capabilities,
  stats,
  latestCoreRelease,
  latestBootstrap,
  onNavigate,
}: UsageOverviewPanelProps) {
  const [trendRange, setTrendRange] = useState<TrendRange>("14d")
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("calls")
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)
  const [rankingTab, setRankingTab] = useState<RankingTab>("calls7d")

  const capabilityById = useMemo(
    () => new Map(capabilities.map(group => [group.id, group])),
    [capabilities],
  )

  const nonCoreCapabilities = useMemo(
    () => capabilities.filter(group => group.item.type !== "core"),
    [capabilities],
  )

  const rankingRows = useMemo(() => {
    const items = nonCoreCapabilities.map(group => {
      const t = capabilityTelemetry[group.id]
      return {
        id: group.id,
        name: group.displayName,
        type: group.item.type,
        downloads: t?.downloads ?? stats?.byCapability?.[group.id] ?? 0,
        installed: t?.installedTerminals ?? 0,
        enabled: t?.enabledTerminals ?? 0,
        active7d: t?.activeTerminals7d ?? 0,
        active30d: t?.activeTerminals30d ?? 0,
        calls7d: t?.calls7d ?? 0,
        errors7d: t?.errors7d ?? 0,
        calls30d: t?.calls30d ?? 0,
        errors30d: t?.errors30d ?? 0,
      }
    })
    const scoreOf = (row: (typeof items)[number]) => {
      if (rankingTab === "calls7d") return row.calls7d
      if (rankingTab === "calls30d") return row.calls30d
      if (rankingTab === "installs") return row.installed
      return row.downloads
    }
    return items
      .filter(row => scoreOf(row) > 0)
      .sort((a, b) => scoreOf(b) - scoreOf(a) || b.installed - a.installed || b.downloads - a.downloads)
      .slice(0, 6)
  }, [nonCoreCapabilities, capabilityTelemetry, stats, rankingTab])

  const unusedInstalledCount = useMemo(
    () => nonCoreCapabilities.filter(group => {
      const t = capabilityTelemetry[group.id]
      return t && t.installedTerminals > 0 && t.calls30d === 0
    }).length,
    [nonCoreCapabilities, capabilityTelemetry],
  )

  const downloadFallbackRows = useMemo(() => {
    if (!stats) return []
    return nonCoreCapabilities
      .map(group => ({
        id: group.id,
        name: group.displayName,
        type: group.item.type,
        downloads: stats.byCapability[group.id] ?? 0,
      }))
      .filter(row => row.downloads > 0)
      .sort((a, b) => b.downloads - a.downloads)
      .slice(0, 5)
  }, [nonCoreCapabilities, stats])

  const hasTelemetry = Boolean(telemetryOverview && telemetryOverview.totalTerminals > 0)

  const trendSeries: DailyTelemetryPoint[] = useMemo(() => {
    if (!telemetryOverview) return []
    if (trendRange === "30d" && Array.isArray(telemetryOverview.dailyCalls30d) && telemetryOverview.dailyCalls30d.length > 0) {
      return telemetryOverview.dailyCalls30d
    }
    return telemetryOverview.dailyCalls
  }, [telemetryOverview, trendRange])

  const metricValueOf = (point: DailyTelemetryPoint) => {
    if (trendMetric === "terminals") return point.activeTerminals
    if (trendMetric === "sessions") return point.sessions ?? 0
    return point.calls
  }

  const trendSummary = useMemo(() => {
    if (trendSeries.length === 0) return { max: 1, total: 0, errors: 0, avg: 0, peak: null as DailyTelemetryPoint | null }
    let max = 0
    let total = 0
    let errors = 0
    let peak: DailyTelemetryPoint | null = null
    for (const day of trendSeries) {
      const val = metricValueOf(day)
      total += val
      errors += day.errors
      if (val > max) {
        max = val
        peak = day
      }
    }
    return {
      max: Math.max(1, max),
      total,
      errors,
      avg: Number((total / trendSeries.length).toFixed(1)),
      peak,
    }
  }, [trendSeries, trendMetric])

  const activePoint = hoveredDate ? trendSeries.find(d => d.date === hoveredDate) ?? null : null

  const coreUpgradeStats = useMemo(() => {
    if (!telemetryOverview || !latestCoreRelease || telemetryOverview.activeTerminals30d <= 0) return null
    const upgraded = telemetryOverview.coreVersions
      .filter(row => isAtLeastVersion(row.version, latestCoreRelease.version))
      .reduce((sum, row) => sum + row.count, 0)
    return {
      upgraded,
      total: telemetryOverview.activeTerminals30d,
      pct: formatPct(upgraded, telemetryOverview.activeTerminals30d),
      targetVersion: latestCoreRelease.version,
    }
  }, [telemetryOverview, latestCoreRelease])

  const callsDeltaPct = useMemo(() => {
    if (!telemetryOverview) return null
    const prev = telemetryOverview.totalCallsPrev7d ?? 0
    if (prev <= 0) return null
    return Math.round(((telemetryOverview.totalCalls7d - prev) / prev) * 100)
  }, [telemetryOverview])

  const installSummary = telemetryOverview?.installationSummary
  const unhealthyList = telemetryOverview?.unhealthyByCapability ?? []
  const bootstrapVersions = telemetryOverview?.bootstrapVersions ?? []
  const successRate7d = telemetryOverview && telemetryOverview.totalCalls7d > 0
    ? Math.max(0, Math.round(((telemetryOverview.totalCalls7d - telemetryOverview.totalErrors7d) / telemetryOverview.totalCalls7d) * 100))
    : null

  return (
    <section className="dsh-surface overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3.5">
        <div>
          <h2 className="text-sm font-semibold">终端与能力使用总览</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            匿名终端定时回传，汇总活跃度、能力调用、版本覆盖与运行健康
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {telemetryOverview && telemetryOverview.recoveryRequiredCount > 0 && (
            <Badge variant="destructive">
              <ShieldAlert className="size-3" />
              {telemetryOverview.recoveryRequiredCount} 台终端待恢复
            </Badge>
          )}
          {installSummary && installSummary.unhealthyInstalls > 0 && (
            <Badge variant="warning">
              <AlertTriangle className="size-3" />
              {installSummary.unhealthyInstalls} 项异常实例
            </Badge>
          )}
          {hasTelemetry && coreUpgradeStats && (
            <Badge variant={coreUpgradeStats.pct >= 80 ? "success" : "secondary"} className="tabular-nums">
              核心最新覆盖 {coreUpgradeStats.pct}%
            </Badge>
          )}
        </div>
      </div>

      {!hasTelemetry ? (
        <div className="space-y-4 p-5">
          <div className="rounded-lg border border-dashed border-border bg-[var(--muted)]/30 px-4 py-5 text-center">
            <Activity className="mx-auto mb-2 size-5 text-[var(--tertiary-foreground)]" />
            <div className="text-sm font-medium text-foreground">暂无终端匿名回传数据</div>
            <p className="mx-auto mt-1 max-w-lg text-xs leading-5 text-muted-foreground">
              员工在 DSH 桌面端通过右侧插件地址完成首次安装并接入当前服务后，终端会定时匿名同步运行环境、已装能力、健康状态与调用次数（不包含对话或业务内容）。
            </p>
          </div>

          {downloadFallbackRows.length > 0 && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-1.5 font-medium text-foreground">
                  <Download className="size-3.5 text-muted-foreground" />
                  当前服务端分发排行（基于下载计数）
                </span>
                <span className="text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
                  累计 {stats?.totalDownloads ?? 0} 次分发
                </span>
              </div>
              <div className="divide-y divide-border rounded-lg border border-border">
                {downloadFallbackRows.map((row, idx) => {
                  const maxDl = Math.max(1, downloadFallbackRows[0].downloads)
                  const widthPct = Math.max(6, Math.round((row.downloads / maxDl) * 100))
                  return (
                    <button
                      key={row.id}
                      type="button"
                      className="dsh-row flex w-full items-center gap-3 px-3 py-2.5 text-left text-xs"
                      onClick={() => onNavigate({ view: "detail", id: row.id })}
                    >
                      <span className="w-4 shrink-0 text-center font-medium text-[var(--tertiary-foreground)] tabular-nums">
                        {idx + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">{row.name}</span>
                          <Badge variant="outline" className="text-[10px]">{typeLabels[row.type]}</Badge>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--muted)]">
                          <div className="h-full rounded-full bg-primary/70" style={{ width: `${widthPct}%` }} />
                        </div>
                      </div>
                      <span className="shrink-0 font-medium text-foreground tabular-nums">{row.downloads} 次</span>
                      <ChevronRight className="size-3.5 shrink-0 text-[var(--tertiary-foreground)]" />
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-5 p-4">
          {/* 1. 核心运营指标带（6 格细线网格，避免嵌套卡片） */}
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-3">
            <div className="bg-card px-3.5 py-3">
              <div className="text-[11px] text-muted-foreground">7日活跃终端</div>
              <div className="mt-1 flex items-baseline gap-2">
                <strong className="text-xl font-semibold tracking-[-0.02em] tabular-nums">
                  {telemetryOverview!.activeTerminals7d}
                </strong>
                {(telemetryOverview!.newTerminals7d ?? 0) > 0 && (
                  <span className="rounded bg-[var(--success-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--success)] tabular-nums">
                    +{telemetryOverview!.newTerminals7d} 新增
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
                近24h {telemetryOverview!.activeTerminals24h ?? 0} · 30日 {telemetryOverview!.activeTerminals30d} · 累计 {telemetryOverview!.totalTerminals} 台
              </div>
            </div>

            <div className="bg-card px-3.5 py-3">
              <div className="text-[11px] text-muted-foreground">7日能力调用</div>
              <div className="mt-1 flex items-baseline gap-2">
                <strong className="text-xl font-semibold tracking-[-0.02em] tabular-nums">
                  {telemetryOverview!.totalCalls7d}
                </strong>
                {callsDeltaPct !== null && (
                  <span
                    className={cn(
                      "inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums",
                      callsDeltaPct >= 0
                        ? "bg-[var(--success-bg)] text-[var(--success)]"
                        : "bg-[var(--muted)] text-muted-foreground",
                    )}
                    title={`较前 7 日（${telemetryOverview!.totalCallsPrev7d ?? 0} 次）环比变化`}
                  >
                    {callsDeltaPct >= 0 ? <ArrowUpRight className="size-3" /> : <ArrowDownRight className="size-3" />}
                    {Math.abs(callsDeltaPct)}%
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
                今日 {telemetryOverview!.callsToday ?? 0} · 30日累计 {telemetryOverview!.totalCalls30d} 次
              </div>
            </div>

            <div className="bg-card px-3.5 py-3">
              <div className="text-[11px] text-muted-foreground">调用成功率（7日）</div>
              <div className="mt-1 flex items-baseline gap-2">
                <strong
                  className={cn(
                    "text-xl font-semibold tracking-[-0.02em] tabular-nums",
                    successRate7d !== null && successRate7d < 90 && "text-destructive",
                  )}
                >
                  {successRate7d !== null ? `${successRate7d}%` : "—"}
                </strong>
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
                失败 {telemetryOverview!.totalErrors7d} 次 · {telemetryOverview!.totalSessions7d ?? 0} 个会话
              </div>
            </div>

            <div className="bg-card px-3.5 py-3">
              <div className="text-[11px] text-muted-foreground">核心最新覆盖率</div>
              <div className="mt-1 flex items-baseline gap-2">
                <strong className="text-xl font-semibold tracking-[-0.02em] tabular-nums">
                  {coreUpgradeStats ? `${coreUpgradeStats.pct}%` : "—"}
                </strong>
                {coreUpgradeStats && (
                  <span className="dsh-code text-[11px] text-muted-foreground">v{coreUpgradeStats.targetVersion}</span>
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
                {coreUpgradeStats
                  ? `${coreUpgradeStats.upgraded} / ${coreUpgradeStats.total} 台 30日终端已更新`
                  : "尚未发布公开核心版本"}
              </div>
            </div>

            <div className="bg-card px-3.5 py-3">
              <div className="text-[11px] text-muted-foreground">人均安装能力</div>
              <div className="mt-1 flex items-baseline gap-2">
                <strong className="text-xl font-semibold tracking-[-0.02em] tabular-nums">
                  {installSummary ? installSummary.avgInstallsPerTerminal : 0}
                </strong>
                <span className="text-[11px] text-muted-foreground">项 / 台</span>
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)] tabular-nums">
                共 {installSummary?.totalInstalls ?? 0} 实例 · 启用率 {installSummary && installSummary.totalInstalls > 0 ? `${formatPct(installSummary.enabledInstalls, installSummary.totalInstalls)}%` : "—"}
              </div>
            </div>

            <div className="bg-card px-3.5 py-3">
              <div className="text-[11px] text-muted-foreground">终端运行健康</div>
              <div className="mt-1 flex items-baseline gap-2">
                {telemetryOverview!.recoveryRequiredCount === 0 && (installSummary?.unhealthyInstalls ?? 0) === 0 ? (
                  <strong className="inline-flex items-center gap-1 text-xl font-semibold tracking-[-0.02em] text-[var(--success)]">
                    <CheckCircle2 className="size-4" />
                    良好
                  </strong>
                ) : (
                  <strong className="text-xl font-semibold tracking-[-0.02em] text-destructive tabular-nums">
                    {telemetryOverview!.recoveryRequiredCount + (installSummary?.unhealthyInstalls ?? 0)} 项待关注
                  </strong>
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)] tabular-nums" title={`正常 ${installSummary?.healthyInstalls ?? 0} 个实例，停用 ${installSummary?.disabledInstalls ?? 0} 个实例，近 7 日操作失败 ${telemetryOverview!.totalFailures7d ?? 0} 次`}>
                正常 {installSummary?.healthyInstalls ?? 0} · 停用 {installSummary?.disabledInstalls ?? 0} · 7日失败 {telemetryOverview!.totalFailures7d ?? 0}
              </div>
            </div>
          </div>

          {/* 2. 交互式趋势图（支持 14/30日 与 调用/终端/会话 切换） */}
          <div className="rounded-xl border border-border bg-card p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <TrendingUp className="size-3.5 text-muted-foreground" />
                <span className="text-xs font-medium text-foreground">
                  {trendRange === "14d" ? "近 14 日" : "近 30 日"}
                  {trendMetric === "calls" ? "调用趋势" : trendMetric === "terminals" ? "活跃终端趋势" : "活跃会话趋势"}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <div className="inline-flex rounded-md border border-border bg-[var(--muted)]/50 p-0.5" role="group" aria-label="趋势指标">
                  {([
                    ["calls", "调用量"],
                    ["terminals", "活跃终端"],
                    ["sessions", "活跃会话"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setTrendMetric(key)}
                      className={cn(
                        "rounded px-2 py-0.5 transition-colors",
                        trendMetric === key
                          ? "bg-card font-medium text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="inline-flex rounded-md border border-border bg-[var(--muted)]/50 p-0.5" role="group" aria-label="趋势周期">
                  {([
                    ["14d", "14日"],
                    ["30d", "30日"],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setTrendRange(key)}
                      className={cn(
                        "rounded px-2 py-0.5 tabular-nums transition-colors",
                        trendRange === key
                          ? "bg-card font-medium text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 悬停明细 / 周期汇总条 */}
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--muted)]/45 px-3 py-1.5 text-[11px] tabular-nums">
              {activePoint ? (
                <>
                  <span className="font-medium text-foreground">{activePoint.date}</span>
                  <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                    <span>调用 <strong className="text-foreground">{activePoint.calls}</strong> 次</span>
                    {activePoint.errors > 0 && (
                      <span className="text-destructive">失败 <strong>{activePoint.errors}</strong> 次</span>
                    )}
                    <span>活跃终端 <strong className="text-foreground">{activePoint.activeTerminals}</strong> 台</span>
                    <span>会话 <strong className="text-foreground">{activePoint.sessions ?? 0}</strong> 个</span>
                  </div>
                </>
              ) : (
                <>
                  <span className="text-muted-foreground">悬停柱条查看单日明细</span>
                  <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                    <span>日均 <strong className="text-foreground">{trendSummary.avg}</strong></span>
                    {trendSummary.peak && (
                      <span>
                        峰值 <strong className="text-foreground">{metricValueOf(trendSummary.peak)}</strong>（{trendSummary.peak.date.slice(5)}）
                      </span>
                    )}
                    {trendMetric === "calls" && trendSummary.total > 0 && (
                      <span>
                        失败率 <strong className={trendSummary.errors > 0 ? "text-destructive" : "text-foreground"}>
                          {formatPct(trendSummary.errors, trendSummary.total)}%
                        </strong>
                      </span>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* 柱状图本体（独立左侧 Y 轴刻度列，避免遮挡柱条） */}
            <div className="mt-3 flex gap-2">
              <div className="flex h-28 shrink-0 flex-col justify-between pb-0.5 pt-1 text-right text-[10px] leading-none text-[var(--tertiary-foreground)] tabular-nums">
                <span>{trendSummary.max}</span>
                <span>{Math.round(trendSummary.max / 2)}</span>
                <span>0</span>
              </div>
              <div className="min-w-0 flex-1">
                <div className="relative flex h-28 items-end gap-1 pt-1">
                  {/* 水平参考线 */}
                  <div className="pointer-events-none absolute inset-x-0 top-1 border-t border-dashed border-border/70" />
                  <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-border/50" />
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-border/70" />

                  {trendSeries.map(day => {
                    const val = metricValueOf(day)
                    const heightPct = val > 0 ? Math.max(8, Math.round((val / trendSummary.max) * 100)) : 3
                    const errorRatio = trendMetric === "calls" && day.calls > 0 && day.errors > 0
                      ? Math.min(100, Math.max(12, Math.round((day.errors / day.calls) * 100)))
                      : 0
                    const isHovered = hoveredDate === day.date
                    return (
                      <button
                        key={day.date}
                        type="button"
                        className="group relative z-10 flex h-full flex-1 items-end focus:outline-none"
                        onMouseEnter={() => setHoveredDate(day.date)}
                        onMouseLeave={() => setHoveredDate(prev => (prev === day.date ? null : prev))}
                        onFocus={() => setHoveredDate(day.date)}
                        onBlur={() => setHoveredDate(prev => (prev === day.date ? null : prev))}
                        aria-label={`${day.date}：调用 ${day.calls} 次，失败 ${day.errors} 次，活跃终端 ${day.activeTerminals} 台，会话 ${day.sessions ?? 0} 个`}
                      >
                        <div
                          className={cn(
                            "flex w-full flex-col justify-end overflow-hidden rounded-t-sm transition-all",
                            val === 0
                              ? "bg-border/80"
                              : trendMetric === "terminals"
                                ? isHovered ? "bg-[var(--success)]" : "bg-[var(--success)]/75"
                                : trendMetric === "sessions"
                                  ? isHovered ? "bg-[var(--new-fg)]" : "bg-[var(--new-fg)]/75"
                                  : isHovered ? "bg-primary" : "bg-primary/75",
                          )}
                          style={{ height: `${heightPct}%` }}
                        >
                          {errorRatio > 0 && (
                            <div
                              className="w-full shrink-0 bg-destructive/90"
                              style={{ height: `${errorRatio}%` }}
                            />
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
                {trendSeries.length > 0 && (
                  <div className="mt-1.5 flex items-center justify-between text-[10px] text-[var(--tertiary-foreground)] tabular-nums">
                    <span>{trendSeries[0].date.slice(5)}</span>
                    <span>{trendSeries[Math.floor(trendSeries.length / 3)]?.date.slice(5)}</span>
                    <span>{trendSeries[Math.floor((trendSeries.length * 2) / 3)]?.date.slice(5)}</span>
                    <span>{trendSeries.at(-1)?.date.slice(5)}</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 3. 热门能力使用排行 */}
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
              <span className="text-xs font-medium text-foreground">能力使用排行</span>
              <div className="inline-flex rounded-md border border-border bg-[var(--muted)]/50 p-0.5 text-[11px]" role="group" aria-label="排行维度">
                {([
                  ["calls7d", "7日调用"],
                  ["calls30d", "30日调用"],
                  ["installs", "安装覆盖"],
                  ["downloads", "累计下载"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setRankingTab(key)}
                    className={cn(
                      "rounded px-2 py-0.5 transition-colors",
                      rankingTab === key
                        ? "bg-card font-medium text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {rankingRows.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                当前维度暂无能力使用数据
              </div>
            ) : (
              <div className="divide-y divide-border">
                {rankingRows.map((row, idx) => {
                  const metricVal = rankingTab === "calls7d"
                    ? row.calls7d
                    : rankingTab === "calls30d"
                      ? row.calls30d
                      : rankingTab === "installs"
                        ? row.installed
                        : row.downloads
                  const topVal = Math.max(
                    1,
                    rankingTab === "calls7d"
                      ? rankingRows[0].calls7d
                      : rankingTab === "calls30d"
                        ? rankingRows[0].calls30d
                        : rankingTab === "installs"
                          ? rankingRows[0].installed
                          : rankingRows[0].downloads,
                  )
                  const barPct = Math.max(5, Math.round((metricVal / topVal) * 100))
                  const errPct = rankingTab === "calls7d" && row.calls7d > 0
                    ? formatPct(row.errors7d, row.calls7d)
                    : rankingTab === "calls30d" && row.calls30d > 0
                      ? formatPct(row.errors30d, row.calls30d)
                      : 0
                  const adoptionPct = telemetryOverview!.activeTerminals30d > 0
                    ? formatPct(row.installed, telemetryOverview!.activeTerminals30d)
                    : 0
                  return (
                    <button
                      key={row.id}
                      type="button"
                      className="dsh-row flex w-full items-center gap-3 px-3.5 py-2.5 text-left text-xs"
                      onClick={() => onNavigate({ view: "detail", id: row.id })}
                    >
                      <span
                        className={cn(
                          "grid size-5 shrink-0 place-items-center rounded text-[11px] font-semibold tabular-nums",
                          idx === 0
                            ? "bg-primary/15 text-primary"
                            : "bg-[var(--muted)] text-muted-foreground",
                        )}
                      >
                        {idx + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">{row.name}</span>
                          <Badge variant="outline" className="text-[10px]">{typeLabels[row.type]}</Badge>
                          {row.installed > 0 && row.calls30d === 0 && (
                            <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] text-[var(--warning)]">
                              30日未调用
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--muted)]">
                          <div className="h-full rounded-full bg-primary/75 transition-all" style={{ width: `${barPct}%` }} />
                        </div>
                      </div>
                      <div className="shrink-0 text-right tabular-nums">
                        {rankingTab === "calls7d" && (
                          <>
                            <div className="font-semibold text-foreground">{row.calls7d} 次</div>
                            <div className="text-[11px] text-muted-foreground">
                              {row.active7d} 台活跃{errPct > 0 ? <span className="text-destructive"> · 失败 {errPct}%</span> : ""}
                            </div>
                          </>
                        )}
                        {rankingTab === "calls30d" && (
                          <>
                            <div className="font-semibold text-foreground">{row.calls30d} 次</div>
                            <div className="text-[11px] text-muted-foreground">
                              {row.active30d} 台活跃{errPct > 0 ? <span className="text-destructive"> · 失败 {errPct}%</span> : ""}
                            </div>
                          </>
                        )}
                        {rankingTab === "installs" && (
                          <>
                            <div className="font-semibold text-foreground">{row.installed} 台（{adoptionPct}%）</div>
                            <div className="text-[11px] text-muted-foreground">启用 {row.enabled} 台 · 30日调用 {row.calls30d}</div>
                          </>
                        )}
                        {rankingTab === "downloads" && (
                          <>
                            <div className="font-semibold text-foreground">{row.downloads} 次下载</div>
                            <div className="text-[11px] text-muted-foreground">已装 {row.installed} 台</div>
                          </>
                        )}
                      </div>
                      <ChevronRight className="size-3.5 shrink-0 text-[var(--tertiary-foreground)]" />
                    </button>
                  )
                })}
              </div>
            )}
            {unusedInstalledCount > 0 && (
              <div className="border-t border-border bg-[var(--muted)]/35 px-3.5 py-2 text-[11px] text-muted-foreground tabular-nums">
                提示：有 <strong className="font-medium text-foreground">{unusedInstalledCount}</strong> 项已安装能力在近 30 日内未被调用，可点击能力详情评估使用引导或下架。
              </div>
            )}
          </div>

          {/* 4. 终端环境与版本分布（2×2 比例条） */}
          <div className="grid gap-3 sm:grid-cols-2">
            <DistributionCard
              title="操作系统与架构（30日）"
              rows={telemetryOverview!.platforms}
              total={telemetryOverview!.activeTerminals30d}
              formatLabel={formatPlatformLabel}
            />
            <DistributionCard
              title="DSH 宿主版本（30日）"
              rows={telemetryOverview!.dshVersions.map(v => ({ key: v.version, count: v.count }))}
              total={telemetryOverview!.activeTerminals30d}
            />
            <DistributionCard
              title="能力中心核心版本（30日）"
              rows={telemetryOverview!.coreVersions.map(v => ({ key: v.version, count: v.count }))}
              total={telemetryOverview!.activeTerminals30d}
              latestVersion={latestCoreRelease?.version}
            />
            <DistributionCard
              title="引导包版本（30日）"
              rows={bootstrapVersions.map(v => ({ key: v.version, count: v.count }))}
              total={telemetryOverview!.activeTerminals30d}
              latestVersion={latestBootstrap?.version}
            />
          </div>

          {/* 5. 故障与异常能力排查 */}
          {(telemetryOverview!.topFailures7d.length > 0 || unhealthyList.length > 0) && (
            <div className={cn("grid gap-3", telemetryOverview!.topFailures7d.length > 0 && unhealthyList.length > 0 && "lg:grid-cols-2")}>
              {telemetryOverview!.topFailures7d.length > 0 && (
                <div className="rounded-lg border border-border bg-card p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">近 7 日操作失败 TOP</span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      共 {telemetryOverview!.totalFailures7d ?? telemetryOverview!.topFailures7d.reduce((s, f) => s + f.count, 0)} 次
                    </span>
                  </div>
                  <ul className="mt-2.5 divide-y divide-border tabular-nums">
                    {telemetryOverview!.topFailures7d.slice(0, 5).map(fail => {
                      const group = capabilityById.get(fail.itemId)
                      return (
                        <li key={`${fail.itemId}-${fail.action}-${fail.code}`} className="flex items-start justify-between gap-3 py-2.5">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                className="truncate font-medium text-foreground hover:underline"
                                onClick={() => onNavigate({ view: "detail", id: fail.itemId })}
                                title={fail.itemId}
                              >
                                {group?.displayName ?? fail.itemId}
                              </button>
                              <Badge variant="outline" className="shrink-0 text-[10px]">
                                {FAILURE_ACTION_LABELS[fail.action] ?? fail.action}
                              </Badge>
                            </div>
                            <div className="dsh-code mt-1 truncate text-[11px] text-destructive" title={fail.code}>
                              {fail.code}
                            </div>
                          </div>
                          <div className="shrink-0 text-right text-muted-foreground">
                            <div className="font-medium text-foreground">{fail.count} 次</div>
                            <div className="text-[11px]">{fail.terminals} 台终端</div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}

              {unhealthyList.length > 0 && (
                <div className="rounded-lg border border-border bg-card p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">待关注异常能力实例（30日）</span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {installSummary?.unhealthyInstalls ?? 0} 个实例
                    </span>
                  </div>
                  <ul className="mt-2.5 divide-y divide-border tabular-nums">
                    {unhealthyList.map(entry => {
                      const group = capabilityById.get(entry.itemId)
                      return (
                        <li key={entry.itemId} className="flex items-start justify-between gap-3 py-2.5">
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              className="block max-w-full truncate font-medium text-foreground hover:underline"
                              onClick={() => onNavigate({ view: "detail", id: entry.itemId })}
                              title={group?.displayName ?? entry.itemId}
                            >
                              {group?.displayName ?? entry.itemId}
                            </button>
                            <div className="dsh-code mt-0.5 truncate text-[11px] text-muted-foreground">
                              {entry.itemId}
                            </div>
                          </div>
                          <div className="shrink-0 text-right text-muted-foreground">
                            <div>
                              <strong className="font-medium text-destructive">{entry.terminals}</strong> 台异常
                            </div>
                            {entry.restartRequired > 0 && (
                              <div className="text-[11px]">含 {entry.restartRequired} 台待重启</div>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
