import { useRef } from "react"
import { Clipboard, Download, RefreshCw, Server, Trash2, Upload } from "lucide-react"
import { Button } from "../../../../web/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../../web/components/ui/dialog"
import { Input } from "../../../../web/components/ui/input"
import { Label } from "../../../../web/components/ui/label"
import { formatBytes } from "../../../../web/lib/format"
import { cn } from "../../../../web/lib/utils"
import type { StorageUsage } from "../types"

interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  serverUrl: string
  onServerUrlChange: (url: string) => void
  preview: boolean
  settingsError: string
  activeCoreVersion?: string | null
  coreError?: { title: string; detail: string } | null
  coreCheckSummary: string
  activeServerUrl: string
  coreBusy: "check" | "stage" | "activate" | null
  storage: StorageUsage | null
  gcBusy: boolean
  diagBusy: boolean
  backupBusy: boolean
  catalogResetBusy: boolean
  onCheckCore: () => void
  onRunGc: () => void
  onResetCatalogCache: () => void
  onCopyDiagnostics: () => void
  onDownloadDiagnostics: () => void
  onExportProfileBackup: () => void
  onImportProfileBackup: (file: File) => void
  onSaveServer: (event: React.FormEvent) => void
}

export function SettingsDialog({
  open,
  onOpenChange,
  serverUrl,
  onServerUrlChange,
  preview,
  settingsError,
  activeCoreVersion,
  coreError,
  coreCheckSummary,
  activeServerUrl,
  coreBusy,
  storage,
  gcBusy,
  diagBusy,
  backupBusy,
  catalogResetBusy,
  onCheckCore,
  onRunGc,
  onResetCatalogCache,
  onCopyDiagnostics,
  onDownloadDiagnostics,
  onExportProfileBackup,
  onImportProfileBackup,
  onSaveServer,
}: SettingsDialogProps) {
  const backupInputRef = useRef<HTMLInputElement | null>(null)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>设置</DialogTitle>
          <DialogDescription>管理目录服务器地址与能力中心核心版本。</DialogDescription>
        </DialogHeader>
        <form className="space-y-5" onSubmit={onSaveServer}>
          <div className="space-y-2">
            <Label htmlFor="server-url">分发服务器地址</Label>
            <Input
              id="server-url"
              type="url"
              value={serverUrl}
              disabled={preview}
              onChange={event => onServerUrlChange(event.target.value)}
              spellCheck={false}
            />
            <p className={cn("text-xs leading-5", settingsError ? "text-destructive" : "text-muted-foreground")}>
              {settingsError || "默认使用内置分发服务器地址，可按需修改。"}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
            <div className="space-y-0.5">
              <div className="text-sm font-medium">能力中心核心 {activeCoreVersion ? `v${activeCoreVersion}` : ""}</div>
              <p className="text-xs text-muted-foreground">
                {coreError?.detail || coreCheckSummary || "系统会定期自动检查核心更新，也可在此手动检查。"}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCheckCore}
              disabled={!activeServerUrl || coreBusy !== null || preview}
            >
              <RefreshCw className={cn(coreBusy === "check" && "animate-spin")} />
              检查核心
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
            <div className="space-y-0.5">
              <div className="text-sm font-medium">
                本机缓存与空间 {storage ? `（${formatBytes(storage.totalBytes)}）` : ""}
              </div>
              <p className="text-xs text-muted-foreground">
                保留当前已安装版本及可回滚核心，清理过期制品缓存、历史运行目录与已完成回滚备份。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onResetCatalogCache}
                disabled={!activeServerUrl || catalogResetBusy || preview}
                title="清除本机目录修订号基准并重新拉取（不影响已安装能力）"
              >
                {catalogResetBusy ? "重置中…" : "重置目录缓存"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRunGc}
                disabled={gcBusy || preview}
              >
                <Trash2 />
                {gcBusy ? "清理中…" : "清理过期缓存"}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
            <div className="space-y-0.5">
              <div className="text-sm font-medium">已装能力清单备份与恢复</div>
              <p className="text-xs text-muted-foreground">
                导出本机已安装能力清单（含启停状态），换机或重装后可一键按清单恢复。
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                ref={backupInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={event => {
                  const file = event.target.files?.[0]
                  event.target.value = ""
                  if (file) onImportProfileBackup(file)
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onExportProfileBackup}
                disabled={backupBusy || preview}
              >
                <Download />
                导出清单
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => backupInputRef.current?.click()}
                disabled={backupBusy || preview}
              >
                <Upload />
                {backupBusy ? "处理中…" : "导入恢复"}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
            <div className="space-y-0.5">
              <div className="text-sm font-medium">环境自检与脱敏诊断报告</div>
              <p className="text-xs text-muted-foreground">
                导出系统、宿主版本、账本状态与最近操作日志（不含凭据），便于内网排障。
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <Button type="button" variant="outline" size="sm" onClick={onCopyDiagnostics} disabled={diagBusy || preview}>
                <Clipboard />
                复制摘要
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={onDownloadDiagnostics} disabled={diagBusy || preview}>
                <Download />
                导出 JSON
              </Button>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
            <Button type="submit" disabled={preview}>
              <Server />
              保存并刷新
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
