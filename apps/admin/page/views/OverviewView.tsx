import { CheckCircle2, ChevronRight, Clipboard, Clock3, Download, HardDriveDownload, PackageOpen, ShieldCheck, Upload } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@ui/components/ui/badge"
import { Button } from "@ui/components/ui/button"
import { copyText } from "@ui/lib/copy"
import { formatBytes, formatDate } from "@ui/lib/format"
import { CapabilityRow } from "../components/Shared"
import { groupNeedsAttention } from "../utils"
import {
  type AdminHealthReport,
  type AdminRoute,
  type AuditRecord,
  type BackupResult,
  type CapabilityGroup,
  type CapabilityTelemetrySummary,
  type CoreReleaseIndex,
  type DownloadStats,
  type PlatformPackage,
  type PublicCatalog,
  type TelemetryOverview,
  auditActionLabels,
} from "../types"

interface OverviewViewProps {
  metrics: {
    capabilities: number
    hasCore: boolean
    total: number
    draft: number
    publishedCapabilities: number
    publishedCore: number
    attention: number
  }
  capabilities: CapabilityGroup[]
  catalog: PublicCatalog | null
  stats: DownloadStats | null
  telemetryOverview: TelemetryOverview | null
  capabilityTelemetry: Record<string, CapabilityTelemetrySummary>
  latestBootstrap: PlatformPackage | null
  latestCoreRelease: CoreReleaseIndex["releases"][number] | null
  audit: AuditRecord[]
  health: AdminHealthReport | null
  healthBusy: boolean
  backupBusy: boolean
  bumpBusy: boolean
  lastBackup: BackupResult | null
  bootstrapUploading: boolean
  onCheckHealth: () => void
  onCreateBackup: () => void
  onBumpRevision: () => void
  onUploadBootstrap: (file: File) => void
  onNavigate: (next: AdminRoute) => void
}

export function OverviewView({
  metrics,
  capabilities,
  catalog,
  stats,
  telemetryOverview,
  capabilityTelemetry,
  latestBootstrap,
  latestCoreRelease,
  audit,
  health,
  healthBusy,
  backupBusy,
  bumpBusy,
  lastBackup,
  bootstrapUploading,
  onCheckHealth,
  onCreateBackup,
  onBumpRevision,
  onUploadBootstrap,
  onNavigate,
}: OverviewViewProps) {
  return (
    <div className="space-y-5">
      <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border lg:grid-cols-4">
        {[
          ["目录能力", metrics.capabilities, metrics.hasCore ? "不含核心引擎" : "稳定能力 ID"],
          ["登记版本", metrics.total, `${metrics.draft} 个草稿待发布`],
          ["公开能力", metrics.publishedCapabilities, metrics.publishedCore ? `另有核心 ${metrics.publishedCore} 版` : "终端可见"],
          ["累计分发", stats?.totalDownloads ?? 0, metrics.attention > 0 ? `${metrics.attention} 项已下架/撤回` : "零隐私计数"],
        ].map(([label, value, note]) => (
          <div key={String(label)} className="bg-card px-4 py-4 sm:px-5">
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className="mt-1 flex items-baseline gap-2">
              <strong className="text-2xl font-semibold tracking-[-0.03em] tabular-nums">{value}</strong>
              <span className="text-[11px] text-[var(--tertiary-foreground)]">{note}</span>
            </div>
          </div>
        ))}
      </section>

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-5">
          <section className="dsh-surface overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3.5">
              <div>
                <h2 className="text-sm font-semibold">终端与能力使用总览</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">匿名终端定时回传，仅统计版本、健康状态与调用次数</p>
              </div>
              {telemetryOverview && telemetryOverview.recoveryRequiredCount > 0 && (
                <Badge variant="destructive">
                  {telemetryOverview.recoveryRequiredCount} 台终端待恢复
                </Badge>
              )}
            </div>
            {!telemetryOverview || telemetryOverview.totalTerminals === 0 ? (
              <div className="px-4 py-7 text-center text-xs text-muted-foreground">
                暂无终端回传数据。终端升级到新版核心后会自动匿名上报版本与调用统计。
              </div>
            ) : (
              <div className="space-y-4 p-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {[
                    ["7日活跃终端", telemetryOverview.activeTerminals7d, `30日 ${telemetryOverview.activeTerminals30d} 台`],
                    ["7日能力调用", telemetryOverview.totalCalls7d, telemetryOverview.totalCalls7d > 0 ? `失败 ${Math.round((telemetryOverview.totalErrors7d / telemetryOverview.totalCalls7d) * 100)}%` : "暂无失败"],
                    ["30日能力调用", telemetryOverview.totalCalls30d, `累计终端 ${telemetryOverview.totalTerminals} 台`],
                    ["异常需恢复", telemetryOverview.recoveryRequiredCount, telemetryOverview.recoveryRequiredCount > 0 ? "建议排查失败排行" : "运行正常"],
                  ].map(([label, value, note]) => (
                    <div key={String(label)} className="rounded-lg border border-border bg-[var(--muted)]/40 px-3 py-2.5">
                      <div className="text-[11px] text-muted-foreground">{label}</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
                      <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)]">{note}</div>
                    </div>
                  ))}
                </div>

                {(() => {
                  const maxCalls = Math.max(1, ...telemetryOverview.dailyCalls.map(d => d.calls))
                  return (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
                        <span>近 14 日调用趋势</span>
                        <span className="tabular-nums">
                          {telemetryOverview.dailyCalls[0]?.date.slice(5)} ~ {telemetryOverview.dailyCalls.at(-1)?.date.slice(5)}
                        </span>
                      </div>
                      <div className="flex h-16 items-end gap-1 rounded-lg border border-border bg-[var(--muted)]/30 px-2 py-2">
                        {telemetryOverview.dailyCalls.map(day => {
                          const heightPct = day.calls > 0 ? Math.max(10, Math.round((day.calls / maxCalls) * 100)) : 4
                          return (
                            <div
                              key={day.date}
                              className="flex h-full flex-1 items-end"
                              title={`${day.date}：调用 ${day.calls} 次，失败 ${day.errors} 次，活跃终端 ${day.activeTerminals} 台`}
                            >
                              <div
                                className={day.calls > 0 ? "w-full rounded-sm bg-primary/75 transition-all" : "w-full rounded-sm bg-border"}
                                style={{ height: `${heightPct}%` }}
                              />
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })()}

                <div className="grid gap-3 text-xs sm:grid-cols-3">
                  {[
                    ["平台分布（30日）", telemetryOverview.platforms.map(p => [p.key, p.count] as const)],
                    ["DSH 版本（30日）", telemetryOverview.dshVersions.map(v => [v.version, v.count] as const)],
                    ["核心版本（30日）", telemetryOverview.coreVersions.map(v => [v.version, v.count] as const)],
                  ].map(([title, rows]) => (
                    <div key={String(title)} className="rounded-lg border border-border p-3">
                      <div className="font-medium text-muted-foreground">{title}</div>
                      {(rows as readonly (readonly [string, number])[]).length === 0 ? (
                        <div className="mt-2 text-[var(--tertiary-foreground)]">暂无数据</div>
                      ) : (
                        <ul className="mt-2 space-y-1 tabular-nums">
                          {(rows as readonly (readonly [string, number])[]).slice(0, 5).map(([k, count]) => (
                            <li key={k} className="flex items-center justify-between gap-2">
                              <span className="dsh-code truncate">{k}</span>
                              <span className="font-medium">{count} 台</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>

                {telemetryOverview.topFailures7d.length > 0 && (
                  <div className="rounded-lg border border-border p-3 text-xs">
                    <div className="font-medium text-muted-foreground">近 7 日操作失败 TOP</div>
                    <ul className="mt-2 divide-y divide-border">
                      {telemetryOverview.topFailures7d.slice(0, 5).map(fail => (
                        <li key={`${fail.itemId}-${fail.action}-${fail.code}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5 tabular-nums">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              className="dsh-code font-medium hover:underline"
                              onClick={() => onNavigate({ view: "detail", id: fail.itemId })}
                            >
                              {fail.itemId}
                            </button>
                            <Badge variant="outline">{fail.action}</Badge>
                            <span className="dsh-code text-destructive">{fail.code}</span>
                          </div>
                          <span className="text-muted-foreground">{fail.count} 次（{fail.terminals} 台终端）</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="dsh-surface overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3.5">
              <div>
                <h2 className="text-sm font-semibold">最近更新的能力</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">按最近上传时间排序，点击进入版本发布与管理</p>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => onNavigate({ view: "upload" })}>
                  <Upload />
                  上传新包
                </Button>
                <Button variant="ghost" size="sm" onClick={() => onNavigate({ view: "capabilities" })}>
                  全部能力
                  <ChevronRight />
                </Button>
              </div>
            </div>
            {capabilities.length === 0 ? (
              <div className="grid min-h-56 place-items-center px-6 py-10 text-center">
                <div>
                  <PackageOpen className="mx-auto mb-3 size-7 text-[var(--tertiary-foreground)]" />
                  <div className="font-medium">尚未上传任何能力包</div>
                  <p className="mt-1 text-sm text-muted-foreground">支持一次拖入多个 .upload.zip 离线包校验并按序发布。</p>
                  <Button className="mt-4" size="sm" onClick={() => onNavigate({ view: "upload" })}>
                    <Upload />
                    前往批量上传
                  </Button>
                </div>
              </div>
            ) : (
              <div className="divide-y divide-border">
                {capabilities.filter(group => !groupNeedsAttention(group)).slice(0, 6).map(group => (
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

        <div className="space-y-5">
          <section className="dsh-surface space-y-4 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">终端接入与系统通道</h2>
              <div className="flex items-center gap-1.5">
                <Badge variant="success">
                  <CheckCircle2 />
                  修订 #{catalog?.revision ?? 0}
                </Badge>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs text-muted-foreground"
                  onClick={onBumpRevision}
                  disabled={bumpBusy}
                  title="服务器迁移或恢复历史备份后，点击提升修订号让终端无感重新同步"
                >
                  {bumpBusy ? "提升中…" : "提升修订号"}
                </Button>
              </div>
            </div>

            <div className="space-y-2.5 rounded-lg border border-border bg-[var(--muted)]/45 p-3.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">首次安装引导包 (Bootstrap)</span>
                <Badge variant={latestBootstrap ? "success" : "warning"}>
                  {latestBootstrap ? `v${latestBootstrap.version}` : "未放置"}
                </Badge>
              </div>
              {latestBootstrap ? (
                <>
                  <p className="text-xs leading-5 text-muted-foreground">
                    新终端首次接入时安装一次即可（{formatBytes(latestBootstrap.bytes)}），后续核心与能力更新均在 DSH 内完成。
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="flex-1"
                      onClick={async () => {
                        const cmd = `dsh plugin --profile web add --offline ${window.location.origin}/bootstrap/${latestBootstrap.name}`
                        if (await copyText(cmd)) toast.success("终端安装命令已复制")
                        else toast.error("当前环境无法自动复制")
                      }}
                    >
                      <Clipboard />
                      复制安装命令
                    </Button>
                    <Button size="sm" variant="ghost" asChild>
                      <a href={`/bootstrap/${latestBootstrap.name}`} download>
                        <Download />
                        下载 TGZ
                      </a>
                    </Button>
                  </div>
                </>
              ) : (
                <p className="text-xs leading-5 text-muted-foreground">
                  将构建生成的 <code className="dsh-code">dsh-cc-bootstrap-*.tgz</code> 上传到服务端即可开放终端下载。
                </p>
              )}
              <div className="pt-1">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-primary hover:underline">
                  <Upload className="size-3.5" />
                  <span>{bootstrapUploading ? "正在上传引导包…" : "上传新引导包 (.tgz)"}</span>
                  <input
                    type="file"
                    accept=".tgz,application/gzip,application/octet-stream"
                    className="sr-only"
                    disabled={bootstrapUploading}
                    onChange={event => {
                      const file = event.target.files?.[0]
                      if (file) onUploadBootstrap(file)
                      event.target.value = ""
                    }}
                  />
                </label>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <a
                href="/catalog.json"
                target="_blank"
                rel="noreferrer"
                className="rounded-lg border border-border p-3 transition-colors hover:bg-accent"
              >
                <div className="text-muted-foreground">公开能力目录</div>
                <div className="mt-1 text-base font-semibold text-foreground tabular-nums">
                  {catalog?.items.length ?? 0} 项
                </div>
                <div className="dsh-code mt-1 text-[11px] text-[var(--tertiary-foreground)]">/catalog.json</div>
              </a>
              <a
                href="/core-release-index.json"
                target="_blank"
                rel="noreferrer"
                className="rounded-lg border border-border p-3 transition-colors hover:bg-accent"
              >
                <div className="text-muted-foreground">核心更新索引</div>
                <div className="mt-1 text-base font-semibold text-foreground tabular-nums">
                  {latestCoreRelease ? `v${latestCoreRelease.version}` : "未发布"}
                </div>
                <div className="dsh-code mt-1 text-[11px] text-[var(--tertiary-foreground)]">/core-release-index.json</div>
              </a>
            </div>
          </section>

          <section className="dsh-surface space-y-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="size-4 text-[var(--tertiary-foreground)]" />
                <h2 className="text-sm font-semibold">存储与制品完整性</h2>
              </div>
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="outline" onClick={onCheckHealth} disabled={healthBusy}>
                  {healthBusy ? "巡检中…" : "巡检"}
                </Button>
                <Button size="sm" variant="outline" onClick={onCreateBackup} disabled={backupBusy}>
                  <HardDriveDownload />
                  {backupBusy ? "备份中…" : "立即备份"}
                </Button>
              </div>
            </div>
            {lastBackup && (
              <div className="rounded-lg border border-border bg-[var(--success-bg)] px-3 py-2 text-xs text-[var(--success)]">
                最近备份：<span className="dsh-code font-medium">{lastBackup.name}</span>（{formatBytes(lastBackup.bytes)}，修订 #{lastBackup.revision}）
              </div>
            )}
            {health ? (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">校验状态</span>
                  <Badge variant={health.ok ? "success" : "destructive"}>
                    {health.ok ? `正常（${health.checkedFiles} 个制品）` : `异常（缺 ${health.missingFiles.length} / 损 ${health.corruptedFiles.length}）`}
                  </Badge>
                </div>
                <div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-[var(--muted)]/40 p-2.5 tabular-nums">
                  <div><span className="text-muted-foreground">制品库：</span>{formatBytes(health.storage.packagesBytes)}</div>
                  <div><span className="text-muted-foreground">上传原件：</span>{formatBytes(health.storage.uploadsBytes)}</div>
                  <div><span className="text-muted-foreground">SQLite：</span>{formatBytes(health.storage.dbBytes)}</div>
                  <div><span className="text-muted-foreground">内存 RSS：</span>{formatBytes(health.memoryRssBytes)}</div>
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">点击“立即巡检”核对所有已登记制品的 SHA-256 与磁盘占用。</p>
            )}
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
                        {auditActionLabels[entry.action] ?? entry.action}
                      </strong>
                      <time className="text-[11px] text-[var(--tertiary-foreground)] tabular-nums">{formatDate(entry.at)}</time>
                    </div>
                    <div className="dsh-code mt-1 truncate text-xs text-muted-foreground">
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
  )
}
