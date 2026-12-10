import { Clipboard, Mail } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "../../../../web/components/ui/alert"
import { Button } from "../../../../web/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../../web/components/ui/dialog"
import { copyText } from "../../../../web/lib/copy"

interface FeedbackDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  feedbackEmail: string | null
  feedbackHint: string
  onCopyTemplate: () => void
  onOpenMail: () => void
}

export function FeedbackDialog({
  open,
  onOpenChange,
  feedbackEmail,
  feedbackHint,
  onCopyTemplate,
  onOpenMail,
}: FeedbackDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>反馈问题或需求</DialogTitle>
          <DialogDescription>可通过系统邮件应用发送，或复制反馈模板在内网邮箱提交。</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <p className="text-sm leading-6 text-muted-foreground">
            请补充问题及需求、能力版本、系统与 DSH 版本、步骤与结果，并附能说明问题的截图。
          </p>
          {feedbackEmail ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-[var(--muted)]/50 px-3.5 py-2.5 text-xs">
              <span className="text-muted-foreground">接收邮箱：<strong className="dsh-code font-medium text-foreground">{feedbackEmail}</strong></span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={async () => {
                  if (await copyText(feedbackEmail)) toast.success("邮箱地址已复制")
                }}
              >
                复制邮箱
              </Button>
            </div>
          ) : (
            <Alert variant="warning"><AlertDescription>当前尚未配置反馈接收邮箱，可先复制反馈模板提交给内网管理员。</AlertDescription></Alert>
          )}
          {feedbackHint && <p className="text-xs text-muted-foreground" role="status">{feedbackHint}</p>}
        </div>
        <DialogFooter className="flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={onCopyTemplate}>
            <Clipboard />
            复制邮箱与模板
          </Button>
          {feedbackEmail && (
            <Button type="button" onClick={onOpenMail}>
              <Mail />
              打开邮件应用
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
