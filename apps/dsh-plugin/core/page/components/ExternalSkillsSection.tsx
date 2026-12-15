import { useMemo, useRef, useState } from "react"
import {
  Clipboard,
  FileText,
  FolderOpen,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react"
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
} from "../../../../web/components/ui/alert-dialog"
import { Badge } from "../../../../web/components/ui/badge"
import { Button } from "../../../../web/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../../../web/components/ui/dialog"
import { Input } from "../../../../web/components/ui/input"
import { Label } from "../../../../web/components/ui/label"
import { Switch } from "../../../../web/components/ui/switch"
import { copyText } from "../../../../web/lib/copy"
import { formatBytes } from "../../../../web/lib/format"
import { cn } from "../../../../web/lib/utils"
import type { ExternalSkill, ExternalSkillDetail } from "../types"
import { requestJson } from "../utils"

type SourceFilter = "all" | "manual" | "other"

interface ExternalSkillsSectionProps {
  skills: ExternalSkill[]
  loading: boolean
  error: string | null
  preview: boolean
  onRefresh: () => void
  onSkillsChange: (next: ExternalSkill[]) => void
}

export function ExternalSkillsSection({
  skills,
  loading,
  error,
  preview,
  onRefresh,
  onSkillsChange,
}: ExternalSkillsSectionProps) {
  const [query, setQuery] = useState("")
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all")
  const [busyId, setBusyId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [overwritePending, setOverwritePending] = useState<{
    file: File
    dirName: string
    message: string
  } | null>(null)
  const [previewSkill, setPreviewSkill] = useState<ExternalSkillDetail | null>(null)
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ExternalSkill | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const counts = useMemo(() => ({
    all: skills.length,
    manual: skills.filter(item => item.source === "manual").length,
    other: skills.filter(item => item.source !== "manual").length,
  }), [skills])

  const visibleSkills = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase("zh-CN")
    return skills.filter(item => {
      if (sourceFilter === "manual" && item.source !== "manual") return false
      if (sourceFilter === "other" && item.source === "manual") return false
      if (!normalized) return true
      return item.name.toLocaleLowerCase("zh-CN").includes(normalized)
        || item.dirName.toLocaleLowerCase("zh-CN").includes(normalized)
        || item.description.toLocaleLowerCase("zh-CN").includes(normalized)
        || item.sourceLabel.toLocaleLowerCase("zh-CN").includes(normalized)
        || item.path.toLocaleLowerCase("zh-CN").includes(normalized)
    })
  }, [skills, sourceFilter, query])

  async function uploadSkillZip(file: File, overwrite = false) {
    if (preview) {
      toast.info("本地预览模式下无法导入技能。")
      return
    }
    if (!file.name.toLowerCase().endsWith(".zip")) {
      toast.error("请选择包含 SKILL.md 的 .zip 压缩包。")
      return
    }
    if (file.size > 20 * 1024 * 1024) {
      toast.error("本地技能 ZIP 大小不能超过 20 MiB。")
      return
    }
    setImporting(true)
    try {
      const params = new URLSearchParams({ fileName: file.name })
      if (overwrite) params.set("overwrite", "1")
      const response = await fetch(`/dsh-cc/api/external-skills/import?${params.toString()}`, {
        method: "POST",
        headers: {
          "content-type": "application/zip",
          "x-dsh-cc": "1",
        },
        body: file,
      })
      const payload = await response.json().catch(() => ({})) as {
        code?: string
        message?: string
        details?: { dirName?: string }
        imported?: { name: string; dirName: string; overwritten?: boolean }
        skills?: ExternalSkill[]
      }
      if (!response.ok) {
        if (response.status === 409 && payload.code === "skill-target-exists" && !overwrite) {
          setOverwritePending({
            file,
            dirName: payload.details?.dirName || file.name.replace(/\.zip$/iu, ""),
            message: payload.message || "本机已存在同名技能，是否覆盖导入？",
          })
          return
        }
        throw new Error(payload.message || `导入失败（HTTP ${response.status}）`)
      }
      if (Array.isArray(payload.skills)) {
        onSkillsChange(payload.skills)
      }
      const importedName = payload.imported?.name || payload.imported?.dirName || file.name
      toast.success(
        payload.imported?.overwritten
          ? `已覆盖导入技能「${importedName}」`
          : `已导入技能「${importedName}」，可直接在对话中使用`,
      )
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setImporting(false)
    }
  }

  async function openPreview(skill: ExternalSkill) {
    if (preview) {
      toast.info("本地预览模式下无法读取磁盘文件。")
      return
    }
    setPreviewLoadingId(skill.id)
    try {
      const detail = await requestJson<ExternalSkillDetail>(
        `/dsh-cc/api/external-skills/content?id=${encodeURIComponent(skill.id)}`,
        { headers: { accept: "application/json" } },
      )
      setPreviewSkill(detail)
    } catch (cause) {
      toast.error(`读取 SKILL.md 失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setPreviewLoadingId(null)
    }
  }

  async function toggleSkill(skill: ExternalSkill, enabled: boolean) {
    if (busyId || preview) return
    setBusyId(skill.id)
    try {
      const result = await requestJson<{ skills: ExternalSkill[] }>("/dsh-cc/api/external-skills/toggle", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ id: skill.id, enabled }),
      })
      onSkillsChange(result.skills)
      toast.success(enabled ? `已恢复技能「${skill.name}」` : `已停用技能「${skill.name}」（已移入隔离目录，可随时恢复）`)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusyId(null)
    }
  }

  async function confirmDelete(skill: ExternalSkill) {
    if (busyId || preview) return
    setBusyId(skill.id)
    try {
      const result = await requestJson<{ skills: ExternalSkill[] }>("/dsh-cc/api/external-skills/delete", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dsh-cc": "1" },
        body: JSON.stringify({ id: skill.id, confirm: true }),
      })
      onSkillsChange(result.skills)
      toast.success(`已删除外部技能「${skill.name}」`)
    } catch (cause) {
      toast.error(`删除失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div
      className={cn(
        "rounded-xl transition-colors",
        dragging && "ring-2 ring-primary/40 ring-offset-4 ring-offset-background",
      )}
      onDragOver={event => {
        if (preview || importing) return
        event.preventDefault()
        if (!dragging) setDragging(true)
      }}
      onDragLeave={event => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDragging(false)
      }}
      onDrop={event => {
        event.preventDefault()
        setDragging(false)
        if (preview || importing) return
        const file = event.dataTransfer.files?.[0]
        if (file) void uploadSkillZip(file, false)
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,application/zip,application/x-zip-compressed"
        className="hidden"
        onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ""
          if (file) void uploadSkillZip(file, false)
        }}
      />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs leading-5 text-muted-foreground">
          展示非能力中心安装的本机技能（支持直接导入 .zip 压缩包，自动解压到 DSH skills 目录）及插件/内置技能。本机技能支持停用隔离与删除，插件或内置技能仅支持预览。
        </p>
        <Button
          type="button"
          size="sm"
          disabled={preview || importing}
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload />
          {importing ? "导入中…" : "导入本地技能 (.zip)"}
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="按名称、目录名、来源或路径搜索外部技能"
            className={cn("h-10 pl-9", query !== "" && "pr-10")}
          />
          {query !== "" && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute right-1 top-1/2 size-8 -translate-y-1/2 rounded-md"
              onClick={() => setQuery("")}
              aria-label="清空搜索"
            >
              <X />
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按来源筛选外部技能">
          {([
            { value: "all", label: "全部", count: counts.all },
            { value: "manual", label: "本机手动", count: counts.manual },
            { value: "other", label: "插件/其他", count: counts.other },
          ] as const).map(entry => {
            const active = sourceFilter === entry.value
            return (
              <button
                key={entry.value}
                type="button"
                aria-pressed={active}
                onClick={() => setSourceFilter(entry.value)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-[var(--info-border)] bg-[var(--info-bg)] font-semibold text-primary"
                    : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <span>{entry.label}</span>
                <span className={cn(
                  "rounded px-1.5 py-0.5 text-[11px] leading-none tabular-nums",
                  active ? "bg-primary/15 text-primary" : "bg-muted text-foreground",
                )}>
                  {entry.count}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {error ? (
        <div className="mt-3 rounded-xl border border-[var(--destructive-border)] bg-card p-8 text-center">
          <div className="font-medium">扫描外部技能失败</div>
          <p className="mt-1 text-sm text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={onRefresh}>重试</Button>
        </div>
      ) : loading && skills.length === 0 ? (
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          {[0, 1].map(value => <div key={value} className="h-40 animate-pulse rounded-xl border bg-card" />)}
        </div>
      ) : visibleSkills.length === 0 ? (
        <div className="mt-3 rounded-xl border bg-card p-10 text-center">
          <FolderOpen className="mx-auto mb-3 size-8 text-muted-foreground/60" />
          <div className="font-medium">
            {skills.length === 0 ? "未发现其他来源的技能" : "没有匹配的外部技能"}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {skills.length === 0
              ? "点击右上角「导入本地技能 (.zip)」或将 .zip 压缩包拖到此处，即可一键安装到本机 skills 目录。"
              : "可清空搜索词或切换上方来源筛选。"}
          </p>
        </div>
      ) : (
        <ol className="mt-3 grid gap-3 md:grid-cols-2">
          {visibleSkills.map(skill => {
            const busy = busyId === skill.id
            const previewBusy = previewLoadingId === skill.id
            return (
              <li
                key={skill.id}
                className="flex flex-col rounded-xl border border-border bg-card p-5 transition-[border-color,box-shadow] hover:border-ring/35 hover:shadow-sm"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[15px] font-semibold leading-snug tracking-[-0.01em]">{skill.name}</h3>
                      <Badge variant="outline">{skill.sourceLabel}</Badge>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                      <span className="dsh-code">{skill.dirName}</span>
                      {skill.source === "manual" && !skill.isSymlink && (
                        <>
                          <span>·</span>
                          <span>{skill.fileCount} 个文件 / {formatBytes(skill.bytes)}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <Badge variant={skill.enabled ? "success" : "secondary"} className="shrink-0">
                    {skill.enabled ? "已启用" : "已停用"}
                  </Badge>
                </div>

                <p className="mt-3 line-clamp-2 text-[13px] leading-relaxed text-muted-foreground">
                  {skill.description}
                </p>

                {skill.path && (
                  <p className="dsh-code mt-2 truncate text-[11px] text-muted-foreground" title={skill.path}>
                    {skill.path}
                  </p>
                )}

                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-4">
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={previewBusy}
                      onClick={() => void openPreview(skill)}
                    >
                      <FileText />
                      {previewBusy ? "读取中…" : "预览 SKILL.md"}
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {skill.manageable ? (
                      <>
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <Label htmlFor={`ext-skill-${skill.id}`} className="cursor-pointer">
                            {skill.enabled ? "已启用" : "已停用"}
                          </Label>
                          <Switch
                            id={`ext-skill-${skill.id}`}
                            checked={skill.enabled}
                            disabled={busy}
                            onCheckedChange={checked => void toggleSkill(skill, checked)}
                          />
                        </div>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:bg-[var(--destructive-bg)] hover:text-destructive"
                          disabled={busy}
                          onClick={() => setDeleteTarget(skill)}
                        >
                          <Trash2 />
                          删除
                        </Button>
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {skill.readonlyReason || "只读来源"}
                      </span>
                    )}
                  </div>
                </div>
              </li>
            )
          })}
        </ol>
      )}

      <Dialog open={previewSkill !== null} onOpenChange={open => !open && setPreviewSkill(null)}>
        <DialogContent className="max-w-3xl">
          {previewSkill && (
            <>
              <DialogHeader>
                <div className="flex flex-wrap items-center gap-2">
                  <DialogTitle>{previewSkill.name}</DialogTitle>
                  <Badge variant="outline">{previewSkill.sourceLabel}</Badge>
                  <Badge variant={previewSkill.enabled ? "success" : "secondary"}>
                    {previewSkill.enabled ? "已启用" : "已停用"}
                  </Badge>
                </div>
                <DialogDescription className="dsh-code break-all text-xs">
                  {previewSkill.skillMdPath || previewSkill.path || previewSkill.dirName}
                </DialogDescription>
              </DialogHeader>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">SKILL.md 原文</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={async () => {
                    if (await copyText(previewSkill.content)) toast.success("SKILL.md 已复制")
                  }}
                >
                  <Clipboard />
                  复制全文
                </Button>
              </div>
              <pre className="dsh-code max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-4 text-xs leading-6 text-foreground">
                {previewSkill.content || "（SKILL.md 内容为空）"}
              </pre>
            </>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteTarget !== null} onOpenChange={open => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除外部技能「{deleteTarget?.name}」</AlertDialogTitle>
            <AlertDialogDescription>
              将永久删除磁盘目录 <span className="dsh-code break-all">{deleteTarget?.path}</span> 及其中的全部文件，此操作不可恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                const target = deleteTarget
                setDeleteTarget(null)
                if (target) void confirmDelete(target)
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={overwritePending !== null} onOpenChange={open => !open && setOverwritePending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>覆盖已有技能「{overwritePending?.dirName}」</AlertDialogTitle>
            <AlertDialogDescription>
              {overwritePending?.message} 覆盖后原目录内容将被新 ZIP 中的文件替换。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const pending = overwritePending
                setOverwritePending(null)
                if (pending) void uploadSkillZip(pending.file, true)
              }}
            >
              确认覆盖导入
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
