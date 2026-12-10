import { ArrowLeft, Clipboard, PackageOpen, Trash2, Upload } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "../../../web/components/ui/badge"
import { Button } from "../../../web/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "../../../web/components/ui/tabs"
import { copyText } from "../../../web/lib/copy"
import { formatBytes, formatDate } from "../../../web/lib/format"
import { StateBadge, TypeGlyph } from "../components/Shared"
import {
  type AdminRoute,
  type AuditRecord,
  type CapabilityGroup,
  type ChangeAction,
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
  onNavigate: (next: AdminRoute) => void
  onSelectDeclaration: (record: VersionRecord) => void
  onOpenChangeModal: (record: VersionRecord, action: ChangeAction) => void
  onDeleteDraft: (record: VersionRecord) => void
}

export function DetailView({
  selectedCapability,
  detailTab,
  onDetailTabChange,
  selectedAudit,
  versionMap,
  capabilityNameById,
  downloadsByVersion,
  onNavigate,
  onSelectDeclaration,
  onOpenChangeModal,
  onDeleteDraft,
}: DetailViewProps) {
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
          <Button variant="outline" onClick={() => onNavigate({ view: "upload" })}>
            <Upload />
            上传新版本
          </Button>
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

      <Tabs value={detailTab} onValueChange={onDetailTabChange}>
        <TabsList>
          <TabsTrigger value="versions" className="h-8">版本历史</TabsTrigger>
          <TabsTrigger value="activity" className="h-8">操作记录</TabsTrigger>
        </TabsList>
      </Tabs>

      {detailTab === "versions" && (
        <section className="dsh-surface overflow-hidden">
          <div className="overflow-x-auto">
            <table className="detail-table w-full min-w-[740px] border-collapse text-sm">
              <thead className="bg-[var(--muted)]">
                <tr>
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
                  return (
                    <tr key={record.version} className="transition-colors hover:bg-[var(--row-hover)]">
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
