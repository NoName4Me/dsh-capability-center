import { useState } from "react"
import { FileArchive, SlidersHorizontal, Trash2, Upload } from "lucide-react"
import { Badge } from "@ui/components/ui/badge"
import { Button } from "@ui/components/ui/button"
import { Progress } from "@ui/components/ui/progress"
import { formatBytes } from "@ui/lib/format"
import { cn } from "@ui/lib/utils"
import { CapabilityMetadataEditor, type CapabilityMetadataSavePayload } from "../components/CapabilityMetadataEditor"
import {
  stateLabels,
  type AdminRoute,
  type CapabilityOverride,
  type UploadQueueItem,
  type VersionItem,
  type VersionRecord,
} from "../types"

interface UploadViewProps {
  queue: UploadQueueItem[]
  uploading: boolean
  batchPublishing: boolean
  pendingUploadCount: number
  stagedQueueCount: number
  versionMap: Map<string, VersionRecord>
  overrides: Record<string, CapabilityOverride>
  scenarioPresets: string[]
  llmEnabled: boolean
  onSaveMetadata: (id: string, payload: CapabilityMetadataSavePayload) => Promise<void>
  onSuggestTags: (id: string, item: VersionItem) => Promise<string[]>
  onSuggestTrial: (id: string, item: VersionItem) => Promise<string>
  onEnqueueFiles: (incoming: FileList | File[] | null) => void
  onStartUploadQueue: () => void
  onPublishQueueItem: (entry: UploadQueueItem) => void
  onPublishAllStaged: () => void
  onRemoveQueueItem: (key: string) => void
  onClearQueue: () => void
  onNavigate: (next: AdminRoute) => void
}

export function UploadView({
  queue,
  uploading,
  batchPublishing,
  pendingUploadCount,
  stagedQueueCount,
  versionMap,
  overrides,
  scenarioPresets,
  llmEnabled,
  onSaveMetadata,
  onSuggestTags,
  onSuggestTrial,
  onEnqueueFiles,
  onStartUploadQueue,
  onPublishQueueItem,
  onPublishAllStaged,
  onRemoveQueueItem,
  onClearQueue,
  onNavigate,
}: UploadViewProps) {
  const [dragging, setDragging] = useState(false)
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({})

  function toggleExpanded(key: string) {
    setExpandedKeys(prev => ({ ...prev, [key]: !prev[key] }))
  }

  return (
    <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_390px]">
      <section className="dsh-surface space-y-5 p-5 md:p-6">
        <div>
          <h2 className="text-base font-semibold">上传离线能力包（支持多文件队列）</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            可一次选择或拖入多个 <code className="dsh-code">.upload.zip</code> 文件，自动排队上传校验，并在校验通过后直接发布。
          </p>
        </div>

        <label
          className={cn(
            "grid min-h-48 cursor-pointer place-items-center rounded-xl border border-dashed bg-[var(--muted)]/45 px-5 py-7 text-center transition-colors hover:border-[var(--border-strong)] hover:bg-accent/60",
            dragging && "border-primary bg-[var(--info-bg)]",
          )}
          onDragEnter={event => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragOver={event => event.preventDefault()}
          onDragLeave={() => setDragging(false)}
          onDrop={event => {
            event.preventDefault()
            setDragging(false)
            onEnqueueFiles(event.dataTransfer.files)
          }}
        >
          <input
            className="sr-only"
            type="file"
            multiple
            accept=".zip,application/zip"
            onChange={event => {
              onEnqueueFiles(event.target.files)
              event.target.value = ""
            }}
          />
          <div>
            <span className="mx-auto grid size-11 place-items-center rounded-xl border border-border bg-card text-muted-foreground">
              <FileArchive className="size-5" />
            </span>
            <div className="mt-3.5 text-sm font-medium">点击选择或将多个 .upload.zip 拖入此处</div>
            <div className="mt-1 text-xs text-muted-foreground">
              单包上限 128 MiB，单个内部制品上限 96 MiB；重复拖入同名同大小文件会自动去重
            </div>
          </div>
        </label>

        {queue.length > 0 && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                上传队列（共 {queue.length} 个文件）
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {stagedQueueCount > 1 && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={batchPublishing || uploading}
                    onClick={onPublishAllStaged}
                  >
                    {batchPublishing ? "正在按序发布…" : `一键按序全部发布 (${stagedQueueCount})`}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={uploading}
                  onClick={onClearQueue}
                >
                  清空列表
                </Button>
              </div>
            </div>

            <ul className="divide-y divide-border rounded-xl border border-border">
              {queue.map(entry => {
                const stagedRecord = entry.resultId && entry.resultVersion
                  ? versionMap.get(`${entry.resultId}@${entry.resultVersion}`)
                  : undefined
                const canEditMetadata = Boolean(
                  stagedRecord
                  && stagedRecord.item.type !== "core"
                  && (entry.status === "staged" || entry.status === "published"),
                )
                const isExpanded = Boolean(expandedKeys[entry.key])
                return (
                  <li key={entry.key} className="space-y-2.5 p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <strong className="truncate text-sm font-medium">{entry.file.name}</strong>
                          <span className="text-xs text-muted-foreground tabular-nums">{formatBytes(entry.file.size)}</span>
                          {entry.resultId && entry.resultVersion && (
                            <span className="dsh-code text-xs text-muted-foreground">
                              → {entry.resultId}@{entry.resultVersion}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {entry.status === "pending" && entry.existingState && (
                          <Badge variant="warning">版本已登记（{stateLabels[entry.existingState]}）</Badge>
                        )}
                        {entry.status === "pending" && <Badge variant="secondary">待上传</Badge>}
                        {entry.status === "uploading" && <Badge variant="default">正在上传 {entry.progress}%</Badge>}
                        {entry.status === "verifying" && <Badge variant="warning">正在校验摘要…</Badge>}
                        {entry.alreadyExists && (entry.status === "staged" || entry.status === "published") && (
                          <Badge variant="secondary">已存在（内容一致）</Badge>
                        )}
                        {canEditMetadata && (
                          <Button
                            type="button"
                            size="sm"
                            variant={isExpanded ? "secondary" : "outline"}
                            onClick={() => toggleExpanded(entry.key)}
                          >
                            <SlidersHorizontal className="size-3.5" />
                            {isExpanded ? "收起配置" : "标签与去使用"}
                          </Button>
                        )}
                        {entry.status === "staged" && (
                          <>
                            <Badge variant="warning">草稿已就绪</Badge>
                            <Button size="sm" onClick={() => onPublishQueueItem(entry)}>
                              立即发布
                            </Button>
                          </>
                        )}
                        {entry.status === "published" && <Badge variant="success">已发布</Badge>}
                        {entry.status === "error" && <Badge variant="destructive">校验失败</Badge>}
                        {entry.resultId && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => onNavigate({ view: "detail", id: entry.resultId })}
                          >
                            详情
                          </Button>
                        )}
                        {(entry.status === "pending" || entry.status === "error") && !uploading && (
                          <Button
                            size="icon"
                            variant="ghost"
                            className="size-8 text-muted-foreground"
                            aria-label={`移除 ${entry.file.name}`}
                            onClick={() => onRemoveQueueItem(entry.key)}
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        )}
                      </div>
                    </div>

                    {(entry.status === "uploading" || entry.status === "verifying") && (
                      <Progress value={entry.progress} />
                    )}
                    {entry.status === "pending" && entry.existingState && (
                      <p className="text-xs text-[var(--warning)]">
                        版本 {entry.existingId}@{entry.existingVersion} 已登记（{stateLabels[entry.existingState]}）：若内容完全一致将保持原样，若代码已修改会被拒绝，请递增版本号后重新打包。
                      </p>
                    )}
                    {entry.error && (
                      <p className="text-xs text-destructive">{entry.error}</p>
                    )}
                    {canEditMetadata && isExpanded && stagedRecord && entry.resultId && (
                      <CapabilityMetadataEditor
                        compact
                        capabilityId={entry.resultId}
                        item={stagedRecord.item}
                        override={overrides[entry.resultId]}
                        scenarioPresets={scenarioPresets}
                        llmEnabled={llmEnabled}
                        isPublished={entry.status === "published"}
                        onSave={onSaveMetadata}
                        onSuggestTags={onSuggestTags}
                        onSuggestTrial={onSuggestTrial}
                        onGoSettings={() => onNavigate({ view: "settings" })}
                      />
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="text-xs text-muted-foreground">
            上传并校验生成草稿后，可直接在本页点击“立即发布”或“一键按序全部发布”。
          </p>
          <Button disabled={pendingUploadCount === 0 || uploading} onClick={onStartUploadQueue}>
            <Upload />
            {uploading ? "正在排队上传与校验…" : `开始上传并校验${pendingUploadCount > 0 ? ` (${pendingUploadCount})` : ""}`}
          </Button>
        </div>
      </section>

      <div className="space-y-4">
        <section className="dsh-surface space-y-3 p-5">
          <h2 className="text-sm font-semibold">上传与发布顺序指引</h2>
          <ol className="list-decimal space-y-2 pl-4 text-xs leading-5 text-muted-foreground">
            <li>
              <strong className="font-medium text-foreground">先基础能力，后能力包</strong>：组合能力包仅引用已发布的子能力版本；使用本页“一键按序全部发布”会自动先发插件/技能，最后发能力包。
            </li>
            <li>
              <strong className="font-medium text-foreground">同版本号不可覆盖</strong>：已上传登记的 <code className="dsh-code">id@version</code> 声明与 SHA-256 不可篡改；若修改了代码，请递增版本号后重新打包上传。
            </li>
            <li>
              <strong className="font-medium text-foreground">下架与安全撤回区别</strong>：日常停发旧版请用可恢复的“下架”；“安全撤回”仅用于严重缺陷紧急熔断，永久不可逆。
            </li>
          </ol>
        </section>

        <details className="dsh-surface p-5 text-sm">
          <summary className="cursor-pointer font-semibold">服务端存储规则（备查）</summary>
          <p className="mt-2 text-xs leading-5 text-muted-foreground">
            新上传的包在 <code className="dsh-code">CAPABILITY_CENTER_ADMIN_DATA</code> 下按能力 ID 和版本存放。
          </p>
          <dl className="mt-3 space-y-3 text-xs">
            <div>
              <dt className="font-medium">上传原件</dt>
              <dd className="dsh-code mt-1 break-all rounded-lg bg-[var(--muted)] px-3 py-2 text-muted-foreground">
                uploads/&lt;能力 ID&gt;/&lt;版本&gt;/source.zip
              </dd>
            </div>
            <div>
              <dt className="font-medium">发布制品</dt>
              <dd className="dsh-code mt-1 break-all rounded-lg bg-[var(--muted)] px-3 py-2 text-muted-foreground">
                packages/&lt;能力 ID&gt;/&lt;版本&gt;/&lt;制品文件名&gt;
              </dd>
            </div>
            <div>
              <dt className="font-medium">版本与审计</dt>
              <dd className="dsh-code mt-1 break-all rounded-lg bg-[var(--muted)] px-3 py-2 text-muted-foreground">
                catalog.sqlite
              </dd>
            </div>
          </dl>
        </details>
      </div>
    </div>
  )
}
