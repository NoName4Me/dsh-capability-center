import { useEffect, useState } from "react"
import { ArrowLeft, Clipboard, EyeOff, PackageOpen, Trash2, Upload } from "lucide-react"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@ui/components/ui/alert-dialog"
import { Badge } from "@ui/components/ui/badge"
import { Button } from "@ui/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@ui/components/ui/tabs"
import { copyText } from "@ui/lib/copy"
import { formatBytes, formatDate } from "@ui/lib/format"
import { CapabilityMetadataEditor, type CapabilityMetadataSavePayload } from "../components/CapabilityMetadataEditor"
import { StateBadge, TypeGlyph } from "../components/Shared"
import {
  type AdminRoute,
  type AuditRecord,
  type CapabilityGroup,
  type CapabilityOverride,
  type CapabilityTelemetryDetail,
  type ChangeAction,
  type PendingDelete,
  type VersionItem,
  type VersionRecord,
  actionLabels,
  auditActionLabels,
  stateLabels,
} from "../types"
import { actionsFor, capabilityStatus } from "../utils"

interface DetailViewProps {
  selectedCapability: CapabilityGroup | null
  detailTab: string
  onDetailTabChange: (next: string) => void
  selectedAudit: AuditRecord[]
  versionMap: Map<string, VersionRecord>
  capabilityNameById: Map<string, string>
  downloadsByVersion: Map<string, number>
  detailTelemetry: CapabilityTelemetryDetail | null
  override?: CapabilityOverride | null
  scenarioPresets: string[]
  llmEnabled: boolean
  onSaveMetadata: (id: string, payload: CapabilityMetadataSavePayload) => Promise<void>
  onSuggestTags: (id: string, item: VersionItem) => Promise<string[]>
  onSuggestTrial: (id: string, item: VersionItem) => Promise<string>
  onNavigate: (next: AdminRoute) => void
  onSelectDeclaration: (record: VersionRecord) => void
  onOpenChangeModal: (record: VersionRecord, action: ChangeAction) => void
  onDeleteDraft: (record: VersionRecord) => void
  onOpenDeleteModal: (target: PendingDelete) => void
  onDelistCapability: (group: CapabilityGroup) => Promise<void>
}

export function DetailView({
  selectedCapability,
  detailTab,
  onDetailTabChange,
  selectedAudit,
  versionMap,
  capabilityNameById,
  downloadsByVersion,
  detailTelemetry,
  override,
  scenarioPresets,
  llmEnabled,
  onSaveMetadata,
  onSuggestTags,
  onSuggestTrial,
  onNavigate,
  onSelectDeclaration,
  onOpenChangeModal,
  onDeleteDraft,
  onOpenDeleteModal,
  onDelistCapability,
}: DetailViewProps) {
  const [delistBusy, setDelistBusy] = useState(false)
  const [selectedVersions, setSelectedVersions] = useState<string[]>([])
  const capabilityId = selectedCapability?.id ?? null
  const detailVersionsKey = selectedCapability
    ? selectedCapability.versions.map(record => record.version).join("\n")
    : ""

  useEffect(() => {
    setSelectedVersions([])
  }, [capabilityId])

  useEffect(() => {
    const valid = new Set(detailVersionsKey ? detailVersionsKey.split("\n") : [])
    setSelectedVersions(prev => {
      const next = prev.filter(version => valid.has(version))
      return next.length === prev.length ? prev : next
    })
  }, [detailVersionsKey])
  if (!selectedCapability) {
    return (
      <section className="dsh-surface grid min-h-64 place-items-center px-6 py-10 text-center">
        <div>
          <PackageOpen className="mx-auto mb-3 size-8 text-[var(--tertiary-foreground)]" />
          <div className="font-medium">未找到该能力记录</div>
          <p className="mt-1 text-sm text-muted-foreground">请检查地址是否正确，或返回列表查看当前已登记的能力。</p>
          <Button variant="outline" className="mt-4" onClick={() => onNavigate({ view: "capabilities" })}>
            返回能力列表
          </Button>
        </div>
      </section>
    )
  }

  const groupStatus = capabilityStatus(selectedCapability)
  const latestDeps = selectedCapability.latest.item.dependencies ?? []
  const detailVersions = selectedCapability.versions
  const currentPublished = selectedCapability.published
  const publishedVersions = detailVersions.filter(record => record.state === "published")
  const nonPublishedVersions = detailVersions.filter(record => record.state !== "published")
  const selectedVersionSet = new Set(selectedVersions)
  const selectedRecords = detailVersions.filter(record => selectedVersionSet.has(record.version))
  const allVersionsSelected = detailVersions.length > 0 && selectedRecords.length === detailVersions.length

  function toggleVersionSelection(version: string) {
    setSelectedVersions(prev => (
      prev.includes(version)
        ? prev.filter(item => item !== version)
        : [...prev, version]
    ))
  }

  return (
    <div className="space-y-4">
      <div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 h-8 px-2.5 text-muted-foreground hover:text-foreground"
          onClick={() => onNavigate({ view: "capabilities" })}
        >
          <ArrowLeft className="size-4" />
          返回能力列表
        </Button>
      </div>

      <section className="dsh-surface p-5 md:p-6">
        <div className="flex flex-col justify-between gap-5 md:flex-row md:items-start">
          <div className="flex min-w-0 items-start gap-4">
            <span className="grid size-11 shrink-0 place-items-center rounded-xl border border-border bg-secondary text-secondary-foreground">
              <TypeGlyph type={selectedCapability.item.type} className="size-5" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-semibold tracking-[-0.025em]">{selectedCapability.displayName}</h2>
                <Badge variant="outline">{selectedCapability.item.type === "core" ? "核心" : selectedCapability.item.type === "skill" ? "技能" : selectedCapability.item.type === "composite" ? "能力包" : "插件"}</Badge>
                <Badge variant={groupStatus.variant}>{groupStatus.label}</Badge>
              </div>
              <div className="mt-1.5 flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="dsh-code -ml-2 h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={async () => {
                    if (await copyText(selectedCapability.id)) toast.success("能力 ID 已复制")
                    else toast.error("当前环境无法自动复制")
                  }}
                >
                  {selectedCapability.id}
                  <Clipboard className="size-3.5" />
                </Button>
              </div>
              <p className="mt-2.5 max-w-2xl text-sm leading-6 text-muted-foreground">
                {selectedCapability.description}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {publishedVersions.length > 0 && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="outline" disabled={delistBusy}>
                    <EyeOff />
                    下架该能力
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>下架 {selectedCapability.displayName}</AlertDialogTitle>
                    <AlertDialogDescription>
                      将把当前全部已发布版本（{publishedVersions.map(record => `v${record.version}`).join("、")}）设为已下架并从目录移除。未安装该能力的终端将不再展示；已安装的终端仍可正常使用或卸载，后续也可随时重新发布恢复。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={delistBusy}>取消</AlertDialogCancel>
                    <AlertDialogAction
                      disabled={delistBusy}
                      onClick={() => {
                        setDelistBusy(true)
                        void onDelistCapability(selectedCapability).finally(() => setDelistBusy(false))
                      }}
                    >
                      {delistBusy ? "正在下架…" : "确认下架"}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            <Button variant="outline" onClick={() => onNavigate({ view: "upload" })}>
              <Upload />
              上传新版本
            </Button>
            <Button
              variant="outline"
              className="text-destructive hover:bg-[var(--destructive-bg)] hover:text-destructive"
              onClick={() => onOpenDeleteModal({ mode: "capability", group: selectedCapability })}
              title="永久删除该能力及全部版本记录和磁盘制品"
            >
              <Trash2 />
              删除该能力
            </Button>
          </div>
        </div>

        <dl className="mt-5 grid gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2 xl:grid-cols-4">
          {[
            ["当前公开版本", currentPublished ? `v${currentPublished.version}` : "未公开"],
            ["最新登记版本", `v${selectedCapability.latest.version}（${stateLabels[selectedCapability.latest.state]}）`],
            ["历史版本总数", String(selectedCapability.versions.length)],
            ["首次发布时间", formatDate(selectedCapability.firstPublished)],
          ].map(([label, value]) => (
            <div key={label} className="bg-card px-4 py-3">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-sm font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>

        {latestDeps.length > 0 && (
          <div className="mt-5 rounded-xl border border-border p-4">
            <h3 className="text-xs font-semibold text-muted-foreground">
              最新版本（v{selectedCapability.latest.version}）引用的依赖检查
            </h3>
            <ul className="mt-2.5 divide-y divide-border">
              {latestDeps.map(dep => {
                const target = versionMap.get(`${dep.id}@${dep.version}`)
                const targetName = capabilityNameById.get(dep.id) ?? dep.id
                return (
                  <li key={`${dep.id}@${dep.version}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <div>
                      <button
                        type="button"
                        className="font-medium hover:underline"
                        disabled={!capabilityNameById.has(dep.id)}
                        onClick={() => onNavigate({ view: "detail", id: dep.id })}
                      >
                        {targetName}
                      </button>
                      <span className="dsh-code ml-2 text-xs text-muted-foreground">
                        {dep.id}@{dep.version}
                      </span>
                    </div>
                    {target?.state === "published" ? (
                      <Badge variant="success">已发布就绪</Badge>
                    ) : target ? (
                      <Badge variant="warning">当前为{stateLabels[target.state]}（需先发布）</Badge>
                    ) : (
                      <Badge variant="destructive">尚未上传此版本</Badge>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </section>

      {selectedCapability.item.type !== "core" && (
        <CapabilityMetadataEditor
          capabilityId={selectedCapability.id}
          item={selectedCapability.published?.item ?? selectedCapability.latest.item}
          override={override}
          scenarioPresets={scenarioPresets}
          llmEnabled={llmEnabled}
          isPublished={publishedVersions.length > 0}
          onSave={onSaveMetadata}
          onSuggestTags={onSuggestTags}
          onSuggestTrial={onSuggestTrial}
          onGoSettings={() => onNavigate({ view: "settings" })}
        />
      )}

      <Tabs value={detailTab} onValueChange={onDetailTabChange}>
        <TabsList>
          <TabsTrigger value="versions" className="h-8">版本历史</TabsTrigger>
          <TabsTrigger value="usage" className="h-8">使用统计</TabsTrigger>
          <TabsTrigger value="activity" className="h-8">操作记录</TabsTrigger>
        </TabsList>
      </Tabs>

      {detailTab === "versions" && (
        <section className="dsh-surface overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5 text-xs">
            <span className="text-muted-foreground tabular-nums">
              {selectedRecords.length > 0
                ? `已选 ${selectedRecords.length} / ${detailVersions.length} 个版本`
                : `共 ${detailVersions.length} 个版本`}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {nonPublishedVersions.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  onClick={() => setSelectedVersions(nonPublishedVersions.map(record => record.version))}
                >
                  选中非发布版本 ({nonPublishedVersions.length})
                </Button>
              )}
              {selectedRecords.length > 0 && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs"
                    onClick={() => setSelectedVersions([])}
                  >
                    取消选择
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => onOpenDeleteModal({ mode: "versions", group: selectedCapability, records: selectedRecords })}
                  >
                    <Trash2 className="size-3.5" />
                    批量删除 ({selectedRecords.length})
                  </Button>
                </>
              )}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="detail-table w-full min-w-[780px] border-collapse text-sm">
              <thead className="bg-[var(--muted)]">
                <tr>
                  <th className="w-10">
                    <input
                      type="checkbox"
                      aria-label="全选版本"
                      className="size-3.5 cursor-pointer accent-primary align-middle"
                      checked={allVersionsSelected}
                      onChange={event => setSelectedVersions(
                        event.target.checked ? detailVersions.map(record => record.version) : [],
                      )}
                    />
                  </th>
                  <th>版本</th>
                  <th>状态</th>
                  <th>上传时间</th>
                  <th>发布时间</th>
                  <th>包大小</th>
                  <th>下载次数</th>
                  <th className="hidden xl:table-cell">制品路径</th>
                  <th className="detail-table__right">管理</th>
                </tr>
              </thead>
              <tbody>
                {detailVersions.map(record => {
                  const isDefaultPublic = currentPublished?.version === record.version
                  const actions = actionsFor(record.state)
                  const downloads = downloadsByVersion.get(`${record.id}@${record.version}`) ?? 0
                  const canDeleteDraft = record.state === "draft" && !record.first_published
                  const isSelected = selectedVersionSet.has(record.version)
                  return (
                    <tr key={record.version} className="transition-colors hover:bg-[var(--row-hover)]">
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`选择版本 v${record.version}`}
                          className="size-3.5 cursor-pointer accent-primary align-middle"
                          checked={isSelected}
                          onChange={() => toggleVersionSelection(record.version)}
                        />
                      </td>
                      <td>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <strong className="font-medium tabular-nums">v{record.version}</strong>
                          {isDefaultPublic && <Badge variant="outline">当前下发</Badge>}
                        </div>
                      </td>
                      <td><StateBadge state={record.state} /></td>
                      <td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{formatDate(record.created)}</td>
                      <td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{formatDate(record.published)}</td>
                      <td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{formatBytes(record.upload_bytes)}</td>
                      <td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{downloads}</td>
                      <td className="hidden xl:table-cell">
                        <span className="dsh-code block max-w-[240px] truncate text-xs text-muted-foreground" title={record.item.artifact?.path}>
                          {record.item.artifact?.path ?? "组合引用，无独立制品"}
                        </span>
                      </td>
                      <td>
                        <div className="flex flex-wrap justify-end gap-1.5">
                          <Button variant="ghost" size="sm" onClick={() => onSelectDeclaration(record)}>
                            查看声明
                          </Button>
                          {actions.filter(a => a !== "revoke").map(action => (
                            <Button
                              key={action}
                              size="sm"
                              variant={action === "publish" ? "default" : "outline"}
                              onClick={() => onOpenChangeModal(record, action)}
                            >
                              {actionLabels[action]}
                            </Button>
                          ))}
                          {canDeleteDraft && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive hover:bg-[var(--destructive-bg)] hover:text-destructive"
                              onClick={() => onDeleteDraft(record)}
                              title="删除从未发布过的废草稿"
                            >
                              <Trash2 className="size-3.5" />
                              删除草稿
                            </Button>
                          )}
                          {actions.includes("revoke") && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive hover:bg-[var(--destructive-bg)] hover:text-destructive"
                              onClick={() => onOpenChangeModal(record, "revoke")}
                              title="高危不可逆操作：永久禁用该版本并通知已安装终端撤回"
                            >
                              安全撤回
                            </Button>
                          )}
                          {!canDeleteDraft && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive hover:bg-[var(--destructive-bg)] hover:text-destructive"
                              onClick={() => onOpenDeleteModal({ mode: "versions", group: selectedCapability, records: [record] })}
                              title="永久删除该版本的记录与磁盘制品"
                            >
                              <Trash2 className="size-3.5" />
                              删除
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {detailTab === "usage" && (
        <section className="dsh-surface space-y-5 p-5">
          {!detailTelemetry ? (
            <p className="py-8 text-center text-sm text-muted-foreground">正在加载使用统计…</p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                {[
                  ["累计下载", detailTelemetry.downloads, "主制品下载次数"],
                  ["已装终端", detailTelemetry.installedTerminals, `启用 ${detailTelemetry.enabledTerminals} 台`],
                  ["7日活跃终端", detailTelemetry.activeTerminals7d, `30日 ${detailTelemetry.activeTerminals30d} 台`],
                  ["7日调用次数", detailTelemetry.calls7d, detailTelemetry.calls7d > 0 ? `失败 ${Math.round((detailTelemetry.errors7d / detailTelemetry.calls7d) * 100)}%` : "暂无调用"],
                  [
                    "30日未调用",
                    detailTelemetry.installedTerminals > 0
                      ? `${Math.round((detailTelemetry.unusedInstalled30d / detailTelemetry.installedTerminals) * 100)}%`
                      : "—",
                    `${detailTelemetry.unusedInstalled30d} / ${detailTelemetry.installedTerminals} 台`,
                  ],
                ].map(([label, value, note]) => (
                  <div key={String(label)} className="rounded-lg border border-border bg-[var(--muted)]/40 px-3 py-2.5">
                    <div className="text-[11px] text-muted-foreground">{label}</div>
                    <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
                    <div className="mt-0.5 text-[11px] text-[var(--tertiary-foreground)]">{note}</div>
                  </div>
                ))}
              </div>

              {(() => {
                const maxCalls = Math.max(1, ...detailTelemetry.dailyTrend.map(d => d.calls))
                return (
                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
                      <span>近 30 日调用趋势</span>
                      <span className="tabular-nums">
                        {detailTelemetry.dailyTrend[0]?.date.slice(5)} ~ {detailTelemetry.dailyTrend.at(-1)?.date.slice(5)}
                      </span>
                    </div>
                    <div className="flex h-20 items-end gap-0.5 rounded-lg border border-border bg-[var(--muted)]/30 px-2 py-2">
                      {detailTelemetry.dailyTrend.map(day => {
                        const heightPct = day.calls > 0 ? Math.max(10, Math.round((day.calls / maxCalls) * 100)) : 4
                        return (
                          <div
                            key={day.date}
                            className="flex h-full flex-1 items-end"
                            title={`${day.date}：调用 ${day.calls} 次，失败 ${day.errors} 次，活跃终端 ${day.activeTerminals} 台`}
                          >
                            <div
                              className={day.calls > 0 ? "w-full rounded-sm bg-primary/75" : "w-full rounded-sm bg-border"}
                              style={{ height: `${heightPct}%` }}
                            />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })()}

              <div className="grid gap-4 lg:grid-cols-2">
                <div className="rounded-lg border border-border p-3.5 text-xs">
                  <div className="font-medium text-muted-foreground">各版本终端安装分布（近 30 日活跃终端）</div>
                  {detailTelemetry.versionDistribution.length === 0 ? (
                    <p className="mt-3 text-[var(--tertiary-foreground)]">暂无终端安装上报</p>
                  ) : (
                    <ul className="mt-2.5 divide-y divide-border tabular-nums">
                      {detailTelemetry.versionDistribution.map(row => (
                        <li key={row.version} className="flex items-center justify-between gap-2 py-2">
                          <span className="dsh-code font-medium">v{row.version}</span>
                          <span className="text-muted-foreground">
                            已装 {row.installedTerminals} 台 · 启用 {row.enabledTerminals} 台
                            {row.unhealthyTerminals > 0 ? ` · 异常 ${row.unhealthyTerminals} 台` : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="rounded-lg border border-border p-3.5 text-xs">
                  <div className="font-medium text-muted-foreground">近 30 日操作失败分布</div>
                  {detailTelemetry.topFailures30d.length === 0 ? (
                    <p className="mt-3 text-[var(--tertiary-foreground)]">近 30 日无失败记录</p>
                  ) : (
                    <ul className="mt-2.5 divide-y divide-border tabular-nums">
                      {detailTelemetry.topFailures30d.map(fail => (
                        <li key={`${fail.version}-${fail.action}-${fail.code}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
                          <div className="flex items-center gap-1.5">
                            <span className="dsh-code">v{fail.version}</span>
                            <Badge variant="outline">{fail.action}</Badge>
                            <span className="dsh-code text-destructive">{fail.code}</span>
                          </div>
                          <span className="text-muted-foreground">{fail.count} 次（{fail.terminals} 台）</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      )}

      {detailTab === "activity" && (
        <section className="dsh-surface overflow-hidden">
          {selectedAudit.length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-muted-foreground">暂无该能力的操作记录</p>
          ) : (
            <ol className="divide-y divide-border">
              {selectedAudit.map((entry, index) => (
                <li key={`${entry.at}-${index}`} className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div>
                    <strong className="text-sm font-medium">
                      {auditActionLabels[entry.action] ?? entry.action}
                      <span className="dsh-code ml-2 text-xs font-normal text-muted-foreground">v{entry.version}</span>
                    </strong>
                    <time className="mt-1 block text-[11px] text-[var(--tertiary-foreground)] tabular-nums">{formatDate(entry.at)}</time>
                  </div>
                  <Badge variant="outline" className="tabular-nums">v{entry.version}</Badge>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </div>
  )
}
