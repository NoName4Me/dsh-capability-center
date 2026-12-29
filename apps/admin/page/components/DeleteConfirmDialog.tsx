import { AlertTriangle, Trash2 } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@ui/components/ui/alert"
import { Badge } from "@ui/components/ui/badge"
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
import { type PendingDelete, stateLabels } from "../types"

interface DeleteConfirmDialogProps {
  pendingDelete: PendingDelete | null
  deleteBusy: boolean
  confirmText: string
  installedTerminals: number
  onConfirmTextChange: (next: string) => void
  onCancel: () => void
  onConfirm: () => void
}

export function DeleteConfirmDialog({
  pendingDelete,
  deleteBusy,
  confirmText,
  installedTerminals,
  onConfirmTextChange,
  onCancel,
  onConfirm,
}: DeleteConfirmDialogProps) {
  if (!pendingDelete) {
    return (
      <Dialog open={false} onOpenChange={() => {}}>
        <DialogContent className="max-w-md" />
      </Dialog>
    )
  }

  const targetRecords = pendingDelete.mode === "capability"
    ? pendingDelete.group.versions
    : pendingDelete.records
  const hasPublished = targetRecords.some(record => record.state === "published")
  const hasRevoked = targetRecords.some(record => record.state === "revoked")
  const isWholeCapability = pendingDelete.mode === "capability"
    || (pendingDelete.group.versions.length > 0 && targetRecords.length >= pendingDelete.group.versions.length)
  const requiredToken = pendingDelete.mode === "capability"
    ? pendingDelete.group.id
    : (hasPublished || hasRevoked)
      ? (targetRecords.length === 1 ? targetRecords[0].version : pendingDelete.group.id)
      : null
  const isConfirmed = requiredToken === null || confirmText.trim() === requiredToken
  const previewRecords = targetRecords.slice(0, 8)
  const overflowCount = Math.max(0, targetRecords.length - previewRecords.length)

  const title = pendingDelete.mode === "capability"
    ? `删除能力 ${pendingDelete.group.displayName}`
    : targetRecords.length === 1
      ? `删除 ${pendingDelete.group.displayName} v${targetRecords[0].version}`
      : `批量删除 ${targetRecords.length} 个版本`

  return (
    <Dialog open onOpenChange={open => !open && !deleteBusy && onCancel()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <Trash2 className="size-5 shrink-0" />
            <span className="truncate">{title}</span>
          </DialogTitle>
          <DialogDescription>
            将永久移除对应数据库记录、上传回执与下载/使用统计，并清理磁盘上的 <code className="dsh-code">packages/</code> 与 <code className="dsh-code">uploads/</code> 原件；操作记录仍保留删除留痕。删除后可重新上传同版本号。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="rounded-lg border border-border bg-[var(--muted)]/40 p-3">
            <div className="text-xs font-medium text-muted-foreground">
              {pendingDelete.mode === "capability"
                ? `即将清理全部 ${targetRecords.length} 个版本（含能力本身）：`
                : `即将删除以下 ${targetRecords.length} 个版本：`}
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {previewRecords.map(record => (
                <Badge key={record.version} variant={record.state === "published" ? "success" : record.state === "revoked" ? "destructive" : record.state === "draft" ? "warning" : "secondary"} className="dsh-code">
                  v{record.version} · {stateLabels[record.state]}
                </Badge>
              ))}
              {overflowCount > 0 && (
                <Badge variant="outline">另有 {overflowCount} 个版本</Badge>
              )}
            </div>
            {isWholeCapability && pendingDelete.mode === "versions" && (
              <p className="mt-2 text-[11px] text-muted-foreground">
                本次操作将清空该能力下的全部版本，能力记录本身也会从列表移除。
              </p>
            )}
          </div>

          {hasPublished && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>包含已发布版本</AlertTitle>
              <AlertDescription>
                {pendingDelete.group.item.type === "core"
                  ? "删除后将立即从核心更新索引移除并推进目录修订号。"
                  : "删除后将立即从公开目录移除并推进目录修订号；若仍被已发布的组合能力引用，本次删除会被阻止。"}
              </AlertDescription>
            </Alert>
          )}

          {hasRevoked && (
            <Alert variant="warning">
              <AlertTriangle className="size-4" />
              <AlertTitle>包含已撤回版本</AlertTitle>
              <AlertDescription>
                删除后对应版本也会从撤回清单移除，已安装终端将不再收到该版本的安全撤回警告。
              </AlertDescription>
            </Alert>
          )}

          {installedTerminals > 0 && (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertTitle>已有 {installedTerminals} 台活跃终端安装</AlertTitle>
              <AlertDescription>
                从管理台删除不会自动卸载终端本机已安装副本；若后续使用相同版本号重新发布，已安装该版本的终端需先手动卸载后重装。
              </AlertDescription>
            </Alert>
          )}

          {requiredToken !== null && (
            <div className="space-y-2 pt-1">
              <Label htmlFor="confirm-delete-token">
                请输入{requiredToken === pendingDelete.group.id ? "能力 ID " : "版本号 "}
                <code className="dsh-code font-semibold text-foreground">{requiredToken}</code> 以确认永久删除
              </Label>
              <Input
                id="confirm-delete-token"
                className="dsh-code"
                value={confirmText}
                onChange={event => onConfirmTextChange(event.target.value)}
                placeholder={requiredToken}
                autoFocus
              />
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={deleteBusy}
            onClick={onCancel}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={deleteBusy || !isConfirmed}
            onClick={onConfirm}
          >
            {deleteBusy ? "正在删除…" : pendingDelete.mode === "capability" ? "确认删除能力" : targetRecords.length > 1 ? `确认删除 ${targetRecords.length} 个版本` : "确认永久删除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
