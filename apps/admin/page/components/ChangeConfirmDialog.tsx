import { AlertTriangle, ShieldAlert } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "../../../web/components/ui/alert"
import { Button } from "../../../web/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../web/components/ui/dialog"
import { Input } from "../../../web/components/ui/input"
import { Label } from "../../../web/components/ui/label"
import { type ChangeAction, type VersionRecord, actionLabels } from "../types"
import { displayNameOf } from "../utils"

export function ChangeConfirmDialog({
  pendingChange,
  changeBusy,
  revokeConfirmText,
  missingDeps,
  onRevokeTextChange,
  onCancel,
  onConfirm,
}: {
  pendingChange: { record: VersionRecord; action: ChangeAction } | null
  changeBusy: boolean
  revokeConfirmText: string
  missingDeps: { id: string; version: string }[]
  onRevokeTextChange: (next: string) => void
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog open={pendingChange !== null} onOpenChange={open => !open && !changeBusy && onCancel()}>
      <DialogContent className="max-w-md">
        {pendingChange && (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                {pendingChange.action === "revoke" && <ShieldAlert className="size-5 text-destructive" />}
                {`${actionLabels[pendingChange.action]} ${displayNameOf(pendingChange.record.item)} v${pendingChange.record.version}`}
              </DialogTitle>
              <DialogDescription>
                {pendingChange.action === "publish"
                  ? (pendingChange.record.item.type === "core"
                    ? "发布后将写入核心更新索引（/core-release-index.json），供已安装终端升级能力中心核心。"
                    : "发布后该版本将立即进入公开目录（/catalog.json），供内网 DSH 终端发现与安装。")
                  : pendingChange.action === "delist"
                    ? "暂停向新终端分发该版本（需要时可随时重新点击“发布”恢复）；已安装该版本的终端仍可正常使用与管理。"
                    : "请仔细确认以下高危影响："}
              </DialogDescription>
            </DialogHeader>

            {missingDeps.length > 0 && (
              <Alert variant="warning">
                <AlertTriangle className="size-4" />
                <AlertTitle>存在尚未发布的子能力依赖</AlertTitle>
                <AlertDescription>
                  请先上传并发布：{missingDeps.map(dep => `${dep.id}@${dep.version}`).join("、")}，否则组合包发布会被拒绝。
                </AlertDescription>
              </Alert>
            )}

            {pendingChange.action === "revoke" && (
              <div className="space-y-4">
                <Alert variant="destructive">
                  <AlertTitle>此操作永久不可逆！</AlertTitle>
                  <AlertDescription>
                    安全撤回后，版本号 <code className="dsh-code font-semibold">v{pendingChange.record.version}</code> 将永久作废（无法恢复发布，也无法重新上传同版本号），且所有已安装终端会收到红色安全撤回警告。若仅需暂停新终端下载，请取消并改用「下架」。
                  </AlertDescription>
                </Alert>
                <div className="space-y-2">
                  <Label htmlFor="confirm-revoke-version">
                    请输入版本号 <code className="dsh-code font-semibold text-foreground">{pendingChange.record.version}</code> 以确认永久撤回
                  </Label>
                  <Input
                    id="confirm-revoke-version"
                    className="dsh-code"
                    value={revokeConfirmText}
                    onChange={event => onRevokeTextChange(event.target.value)}
                    placeholder={pendingChange.record.version}
                    autoFocus
                  />
                </div>
              </div>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={changeBusy}
                onClick={onCancel}
              >
                取消
              </Button>
              <Button
                type="button"
                variant={pendingChange.action === "revoke" ? "destructive" : "default"}
                disabled={
                  changeBusy
                  || missingDeps.length > 0
                  || (pendingChange.action === "revoke" && revokeConfirmText.trim() !== pendingChange.record.version)
                }
                onClick={onConfirm}
              >
                {changeBusy
                  ? "正在提交…"
                  : pendingChange.action === "revoke"
                    ? "确认永久撤回"
                    : `确认${actionLabels[pendingChange.action]}`}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
