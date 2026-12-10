import { useEffect, useMemo, useState } from "react"
import { Clipboard } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "../../../web/components/ui/badge"
import { Button } from "../../../web/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../../web/components/ui/dialog"
import { Tabs, TabsList, TabsTrigger } from "../../../web/components/ui/tabs"
import { copyText } from "../../../web/lib/copy"
import { formatBytes, formatDate } from "../../../web/lib/format"
import type { VersionRecord } from "../types"
import { diffDeclarations, displayNameOf } from "../utils"
import { StateBadge } from "./Shared"

export function DeclarationDialog({
  declaration,
  siblingVersions,
  onClose,
}: {
  declaration: VersionRecord | null
  siblingVersions: VersionRecord[]
  onClose: () => void
}) {
  const [mode, setMode] = useState<"json" | "diff">("json")
  const [compareVersion, setCompareVersion] = useState<string>("")

  const others = useMemo(
    () => siblingVersions.filter(v => declaration && v.version !== declaration.version),
    [siblingVersions, declaration],
  )

  useEffect(() => {
    setMode("json")
    setCompareVersion(others[0]?.version ?? "")
  }, [declaration?.id, declaration?.version, others])

  const baseline = useMemo(
    () => others.find(v => v.version === compareVersion) ?? null,
    [others, compareVersion],
  )

  const diffs = useMemo(
    () => (declaration && baseline ? diffDeclarations(baseline.item, declaration.item) : []),
    [declaration, baseline],
  )

  return (
    <Dialog open={declaration !== null} onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{declaration ? `${displayNameOf(declaration.item)} · v${declaration.version}` : ""}</DialogTitle>
          <DialogDescription>版本声明、上传回执与制品校验摘要</DialogDescription>
        </DialogHeader>
        {declaration && (
          <div className="min-h-0 space-y-4 overflow-auto pr-1">
            <dl className="grid gap-3 rounded-xl border border-border bg-[var(--muted)]/45 p-4 text-sm sm:grid-cols-[124px_minmax(0,1fr)]">
              <dt className="text-muted-foreground">能力 ID</dt>
              <dd className="dsh-code break-all text-xs">{declaration.id}</dd>
              <dt className="text-muted-foreground">当前状态</dt>
              <dd><StateBadge state={declaration.state} /></dd>
              <dt className="text-muted-foreground">上传时间</dt>
              <dd className="text-xs tabular-nums">{formatDate(declaration.created)}</dd>
              <dt className="text-muted-foreground">上传包大小</dt>
              <dd className="text-xs tabular-nums">{formatBytes(declaration.upload_bytes)}</dd>
              <dt className="text-muted-foreground">上传包 SHA-256</dt>
              <dd className="flex items-start justify-between gap-2">
                <span className="dsh-code break-all text-xs leading-5">{declaration.upload_sha256 ?? "未记录"}</span>
                {declaration.upload_sha256 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 shrink-0 px-2 text-xs"
                    onClick={async () => {
                      if (await copyText(declaration.upload_sha256!)) toast.success("上传包 SHA-256 已复制")
                    }}
                  >
                    复制
                  </Button>
                )}
              </dd>
              <dt className="text-muted-foreground">制品路径</dt>
              <dd className="dsh-code break-all text-xs">{declaration.item.artifact?.path ?? "组合引用，无独立制品"}</dd>
            </dl>

            <div className="flex flex-wrap items-center justify-between gap-2">
              {others.length > 0 ? (
                <Tabs value={mode} onValueChange={v => setMode(v as "json" | "diff")}>
                  <TabsList>
                    <TabsTrigger value="json" className="h-7 text-xs">规范化声明 JSON</TabsTrigger>
                    <TabsTrigger value="diff" className="h-7 text-xs">版本差异对比</TabsTrigger>
                  </TabsList>
                </Tabs>
              ) : (
                <span className="text-xs font-medium text-muted-foreground">规范化声明 JSON</span>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  if (await copyText(JSON.stringify(declaration.item, null, 2))) toast.success("声明 JSON 已复制")
                  else toast.error("当前环境无法自动复制")
                }}
              >
                <Clipboard />
                复制 JSON
              </Button>
            </div>

            {mode === "json" ? (
              <pre className="dsh-code max-h-[42vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-[var(--muted)] p-4 text-xs leading-5">
                {JSON.stringify(declaration.item, null, 2)}
              </pre>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground">对比基准版本：</span>
                  <select
                    aria-label="选择对比版本"
                    className="h-8 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground"
                    value={compareVersion}
                    onChange={event => setCompareVersion(event.target.value)}
                  >
                    {others.map(candidate => (
                      <option key={candidate.version} value={candidate.version}>
                        v{candidate.version}
                      </option>
                    ))}
                  </select>
                  <span className="text-muted-foreground tabular-nums">
                    共 {diffs.length} 处字段差异
                  </span>
                </div>
                {diffs.length === 0 ? (
                  <p className="rounded-xl border border-border bg-[var(--muted)]/40 p-4 text-center text-xs text-muted-foreground">
                    两版声明字段完全一致
                  </p>
                ) : (
                  <ul className="max-h-[38vh] divide-y divide-border overflow-auto rounded-xl border border-border">
                    {diffs.map(diff => (
                      <li key={`${diff.kind}:${diff.path}`} className="space-y-1.5 p-3 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <code className="dsh-code font-medium text-foreground">{diff.path}</code>
                          <Badge variant={diff.kind === "added" ? "success" : diff.kind === "removed" ? "destructive" : "warning"}>
                            {diff.kind === "added" ? "新增" : diff.kind === "removed" ? "移除" : "变更"}
                          </Badge>
                        </div>
                        {diff.before !== undefined && (
                          <div className="dsh-code break-all rounded bg-[var(--destructive-bg)] px-2 py-1 text-destructive">
                            - {JSON.stringify(diff.before)}
                          </div>
                        )}
                        {diff.after !== undefined && (
                          <div className="dsh-code break-all rounded bg-[var(--success-bg)] px-2 py-1 text-[var(--success)]">
                            + {JSON.stringify(diff.after)}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
