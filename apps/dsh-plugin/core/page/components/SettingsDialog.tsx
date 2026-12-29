import { useRef } from "react"
import { Clipboard, Download, FolderCog, RefreshCw, RotateCcw, Server, Trash2, Upload } from "lucide-react"
import { Button } from "@ui/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@ui/components/ui/dialog"
import { Input } from "@ui/components/ui/input"
import { Label } from "@ui/components/ui/label"
import { Switch } from "@ui/components/ui/switch"
import { formatBytes } from "@ui/lib/format"
import { cn } from "@ui/lib/utils"
import type { StorageUsage } from "../types"

interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  serverUrl: string
  defaultServerUrl: string
  onServerUrlChange: (url: string) => void
  onRestoreDefaultServer: () => void
  preview: boolean
  settingsError: string
  advancedMode: boolean
  onAdvancedModeChange: (enabled: boolean) => void
  externalSkillsCount: number
  onOpenExternalSkills: () => void
  activeCoreVersion?: string | null
  coreError?: { title: string; detail: string } | null
  coreCheckSummary: string
  hasCenterUpdate: boolean
  activeServerUrl: string
  coreBusy: "check" | "stage" | "activate" | "bootstrap" | null
  storage: StorageUsage | null
  gcBusy: boolean
  diagBusy: boolean
  backupBusy: boolean
  catalogResetBusy: boolean
  onCheckCore: () => void
  onUpgradeCenter: () => void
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
  defaultServerUrl,
  onServerUrlChange,
  onRestoreDefaultServer,
  preview,
  settingsError,
  advancedMode,
  onAdvancedModeChange,
  externalSkillsCount,
  onOpenExternalSkills,
  activeCoreVersion,
  coreError,
  coreCheckSummary,
  hasCenterUpdate,
  activeServerUrl,
  coreBusy,
  storage,
  gcBusy,
  diagBusy,
  backupBusy,
  catalogResetBusy,
  onCheckCore,
  onUpgradeCenter,
  onRunGc,
  onResetCatalogCache,
  onCopyDiagnostics,
  onDownloadDiagnostics,
  onExportProfileBackup,
  onImportProfileBackup,
  onSaveServer,
}: SettingsDialogProps) {
  const backupInputRef = useRef<HTMLInputElement | null>(null)
  const canRestoreDefault = Boolean(
    defaultServerUrl
    && (serverUrl.trim() !== defaultServerUrl || activeServerUrl !== defaultServerUrl),
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>设置</DialogTitle>
          <DialogDescription>管理能力中心更新、本机维护与高级选项。</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
              <div className="space-y-0.5">
                <div className="text-sm font-medium">能力中心 {activeCoreVersion ? `v${activeCoreVersion}` : ""}</div>
                <p className="text-xs text-muted-foreground">
                  {coreError?.detail || coreCheckSummary || "系统会自动检查能力中心新版本，也可在此手动检查。"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {hasCenterUpdate && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={onUpgradeCenter}
                    disabled={!activeServerUrl || coreBusy !== null || preview}
                  >
                    <Download />
                    {coreBusy === "stage"
                      ? "正在下载…"
                      : coreBusy === "activate" || coreBusy === "bootstrap"
                        ? "正在更新…"
                        : "立即更新"}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onCheckCore}
                  disabled={!activeServerUrl || coreBusy !== null || preview}
                >
                  <RefreshCw className={cn(coreBusy === "check" && "animate-spin")} />
                  检查更新
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
              <div className="space-y-0.5">
                <div className="text-sm font-medium">已装能力清单备份与恢复</div>
                <p className="text-xs text-muted-foreground">
                  导出本机已安装能力清单（含启停状态），换机或重装后可按清单恢复。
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
                <div className="text-sm font-medium">
                  本机缓存与空间 {storage ? `（${formatBytes(storage.totalBytes)}）` : ""}
                </div>
                <p className="text-xs text-muted-foreground">
                  保留当前已安装能力及可回滚版本，清理过期缓存以释放磁盘空间。
                </p>
              </div>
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

            <details className="rounded-xl border border-border" open={advancedMode}>
              <summary className="flex cursor-pointer items-center justify-between gap-2 px-4 py-3 text-sm font-medium select-none">
                <span>高级管理 · 维护与诊断</span>
                <span className="text-xs font-normal text-muted-foreground">
                  高级视图、外部技能、服务器地址与诊断报告
                </span>
              </summary>
              <div className="space-y-3 border-t border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/80 px-3.5 py-2.5">
                  <div className="space-y-0.5">
                    <Label htmlFor="advanced-mode-switch" className="cursor-pointer text-sm font-medium">
                      高级视图（开发者 / 运维）
                    </Label>
                    <p className="text-xs text-muted-foreground">
                      开启后在目录页展示技术类型筛选、详细版本号及底层校验信息；仅影响界面展示。
                    </p>
                  </div>
                  <Switch
                    id="advanced-mode-switch"
                    checked={advancedMode}
                    onCheckedChange={onAdvancedModeChange}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/80 px-3.5 py-2.5">
                  <div className="space-y-0.5">
                    <div className="text-sm font-medium">
                      本机外部技能（{externalSkillsCount} 项）
                    </div>
                    <p className="text-xs text-muted-foreground">
                      管理非能力中心安装的本机技能，支持导入 .zip、启停隔离、删除与预览 SKILL.md。
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onOpenExternalSkills}
                  >
                    <FolderCog />
                    管理外部技能
                  </Button>
                </div>

                <form className="space-y-2.5 rounded-lg border border-border/80 px-3.5 py-3" onSubmit={onSaveServer}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Label htmlFor="server-url" className="text-sm font-medium">分发服务器地址</Label>
                    {canRestoreDefault && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        disabled={preview}
                        onClick={onRestoreDefaultServer}
                      >
                        <RotateCcw className="size-3.5" />
                        恢复默认地址
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      id="server-url"
                      type="url"
                      className="min-w-0 flex-1"
                      value={serverUrl}
                      disabled={preview}
                      onChange={event => onServerUrlChange(event.target.value)}
                      spellCheck={false}
                    />
                    <Button type="submit" size="sm" disabled={preview}>
                      <Server />
                      保存并刷新
                    </Button>
                  </div>
                  <p className={cn("text-xs leading-5", settingsError ? "text-destructive" : "text-muted-foreground")}>
                    {settingsError || (defaultServerUrl
                      ? `默认地址：${defaultServerUrl}（仅在切换内网环境时修改）`
                      : "默认使用内置分发服务器地址，仅在切换内网环境时修改。")}
                  </p>
                </form>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/80 px-3.5 py-2.5">
                  <div className="space-y-0.5">
                    <div className="text-sm font-medium">目录同步缓存</div>
                    <p className="text-xs text-muted-foreground">
                      清除本机目录修订号基准并立即重新拉取（不影响已安装能力），仅在服务器迁移或重建后使用。
                    </p>
                  </div>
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
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/80 px-3.5 py-2.5">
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
              </div>
            </details>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}
