import { useEffect, useState } from "react"
import { Clipboard, ExternalLink, History, RotateCcw, ShieldCheck, SlidersHorizontal, Wrench } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@ui/components/ui/alert"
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
import { Label } from "@ui/components/ui/label"
import { Progress } from "@ui/components/ui/progress"
import { Switch } from "@ui/components/ui/switch"
import { copyText } from "@ui/lib/copy"
import {
  type Action,
  type Capability,
  type ClientSyncState,
  type DraftAttempt,
  type LocalState,
  type Operation,
  type RequiredRefresh,
  type RequiredRefreshBridge,
  type UpdateSummary,
  typeLabels,
} from "../types"
import { isUpdateAvailable, statusForCapability } from "../utils"

interface CapabilityDetailDialogProps {
  selected: Capability | null
  localStates: Record<string, LocalState>
  online: boolean
  updates: UpdateSummary
  operations: Record<string, Operation>
  draftAttempts: Record<string, DraftAttempt>
  refreshRequired: Map<string, RequiredRefresh>
  refreshBridge: RequiredRefreshBridge
  clientSync: ClientSyncState
  recoveryRequired: boolean
  canRestart: boolean
  restartPending: boolean
  catalogById: Map<string, Capability>
  configurablePackages: Set<string>
  downloads?: Record<string, number>
  advancedMode?: boolean
  onClose: () => void
  onToggle: (item: Capability, enabled: boolean) => void
  onRunAction: (item: Capability, action: Action) => void
  onSwitchVersion: (item: Capability, targetVersion: string) => void
  onUninstall: (item: Capability) => void
  onRequestReload: (item: Capability, refresh: RequiredRefresh) => void
  onRestartHost: () => void
  onRetryClientSync: () => void
  onOpenTrial: (item: Capability) => void
  onOpenConfig: (item: Capability) => void
}

export function CapabilityDetailDialog({
  selected,
  localStates,
  online,
  updates,
  operations,
  draftAttempts,
  refreshRequired,
  refreshBridge,
  clientSync,
  recoveryRequired,
  canRestart,
  restartPending,
  catalogById,
  configurablePackages,
  downloads,
  advancedMode = false,
  onClose,
  onToggle,
  onRunAction,
  onSwitchVersion,
  onUninstall,
  onRequestReload,
  onRestartHost,
  onRetryClientSync,
  onOpenTrial,
  onOpenConfig,
}: CapabilityDetailDialogProps) {
  const [targetVersion, setTargetVersion] = useState("")
  const [confirmingSwitch, setConfirmingSwitch] = useState(false)

  useEffect(() => {
    setTargetVersion("")
    setConfirmingSwitch(false)
  }, [selected?.id])
  return (
    <Dialog open={selected !== null} onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-w-2xl">
        {selected && (() => {
          const local = localStates[selected.id] ?? {}
          const status = statusForCapability(selected, local, online, refreshRequired, clientSync.desktopShell)
          const clientSyncFailure = selected.type === "plugin" && selected.install?.packageName
            ? clientSync.failures.find(entry => entry.id === selected.install?.packageName)
            : undefined
          const operation = operations[selected.id]
          const updating = Boolean(operation && !operation.terminal)
          const refresh = refreshRequired.get(selected.id)
          const draft = draftAttempts[selected.id]
          const hasUpdate = Boolean(local.installed && isUpdateAvailable(selected, local, online))
          const hasConfig = Boolean(
            selected.type === "plugin"
            && selected.install?.packageName
            && configurablePackages.has(selected.install.packageName),
          )
          const currentVer = local.currentVersion ?? selected.version
          const downloadCount = downloads?.[selected.id] ?? 0
          const lockedByComposite = Boolean(local.dependencyOwners?.length) && local.enabled !== false
          const switchableVersions = (selected.availableVersions ?? []).filter(v => v !== currentVer)
          const canSwitchVersion = Boolean(
            online
            && local.installed
            && !local.preexisting
            && !lockedByComposite
            && selected.type !== "composite"
            && switchableVersions.length > 0,
          )
          const chosenVersion = switchableVersions.includes(targetVersion) ? targetVersion : (switchableVersions[0] ?? "")
          const sourceLabel = local.source || (selected.delisted ? "本机缓存（已下架）" : "内网能力目录")

          return (
            <>
              <DialogHeader>
                <div className="flex flex-wrap items-center gap-2">
                  <DialogTitle>{selected.name}</DialogTitle>
                  <Badge variant={status.tone}>{status.label}</Badge>
                  {local.installed && selected.delisted && <Badge variant="secondary">已下架</Badge>}
                  {updates.unread?.includes(selected.id) && <Badge variant="new">上新</Badge>}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <DialogDescription className="tabular-nums">
                    {advancedMode ? (
                      <>
                        {selected.category === "mcp" ? "MCP" : typeLabels[selected.type]}
                        {" · "}
                        {hasUpdate ? `本机 v${currentVer} → 最新 v${selected.version}` : `v${currentVer}`}
                        {downloadCount > 0 ? ` · 累计下载 ${downloadCount} 次` : ""}
                      </>
                    ) : (
                      <>
                        {selected.scenarios?.length ? selected.scenarios.join(" · ") : (selected.category === "mcp" ? "MCP" : typeLabels[selected.type])}
                        {" · "}
                        {hasUpdate ? `当前 v${currentVer}（可更新至 v${selected.version}）` : `v${currentVer}`}
                        {downloadCount > 0 ? ` · ${downloadCount} 次安装` : ""}
                      </>
                    )}
                  </DialogDescription>
                  {local.installed && local.togglable !== false && !selected.revoked && !lockedByComposite && (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Label htmlFor={`capability-enabled-${selected.id}`} className="cursor-pointer">
                        {local.enabled === false ? "已停用" : "已启用"}
                      </Label>
                      <Switch
                        id={`capability-enabled-${selected.id}`}
                        checked={local.enabled !== false}
                        disabled={updating || recoveryRequired}
                        onCheckedChange={enabled => onToggle(selected, enabled)}
                      />
                    </div>
                  )}
                  {local.installed && (local.togglable === false || lockedByComposite) && (
                    <span className="text-xs text-muted-foreground">
                      {lockedByComposite
                        ? `由能力包（${local.dependencyOwners?.map(id => catalogById.get(id)?.name ?? id).join("、")}）统一管理`
                        : (local.toggleHint ?? "该能力不可单独启停")}
                    </span>
                  )}
                </div>
              </DialogHeader>
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
                {local.installed && selected.delisted && !selected.revoked && (
                  <Alert variant="default">
                    <AlertDescription>该能力已下架，本机仍可正常使用或卸载</AlertDescription>
                  </Alert>
                )}

                {/* 第一层：业务信息 */}
                <section className="space-y-3">
                  <p className="text-sm leading-6 text-muted-foreground">{selected.description}</p>
                  {selected.scenarios?.length ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-muted-foreground">适用场景：</span>
                      {selected.scenarios.map(tag => (
                        <Badge key={tag} variant="secondary" className="font-normal">{tag}</Badge>
                      ))}
                    </div>
                  ) : null}
                </section>

                {operation && (
                  <div className="rounded-lg border p-4">
                    <div className="mb-2 flex justify-between gap-2 text-sm">
                      <span>{operation.status === "failed" ? "操作失败" : operation.phase}</span>
                      <span className="tabular-nums">{Math.round(operation.progress * 100)}%</span>
                    </div>
                    <Progress value={operation.progress * 100} />
                    {operation.error && <p className="mt-2 text-xs text-destructive">{operation.error}</p>}
                    {operation.logs?.length ? (
                      <details className="mt-3 text-xs text-muted-foreground">
                        <summary className="flex cursor-pointer items-center justify-between">
                          <span>查看执行日志</span>
                        </summary>
                        <ol className="mt-2 space-y-1">
                          {operation.logs.map((entry, index) => <li key={index}>{entry.message}</li>)}
                        </ol>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="mt-2 h-7 px-2 text-xs"
                          onClick={async () => {
                            const report = [
                              `能力: ${selected.id}@${currentVer}`,
                              `动作: ${operation.action} (${operation.status})`,
                              operation.error ? `错误: ${operation.error}` : "",
                              ...operation.logs!.map(entry => `- ${entry.message}`),
                            ].filter(Boolean).join("\n")
                            if (await copyText(report)) toast.success("执行日志已复制")
                          }}
                        >
                          <Clipboard />
                          复制执行日志
                        </Button>
                      </details>
                    ) : null}
                  </div>
                )}

                {selected.usage && (
                  <section className="rounded-lg border p-4 space-y-3">
                    <h3 className="text-sm font-semibold">使用说明</h3>
                    {selected.usage.steps?.length ? (
                      <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-6 text-muted-foreground">
                        {selected.usage.steps.map(step => <li key={step}>{step}</li>)}
                      </ol>
                    ) : null}
                    <dl className="grid gap-2.5 border-t border-border/70 pt-3 text-sm sm:grid-cols-[72px_minmax(0,1fr)]">
                      {selected.usage.inputs && <><dt className="text-muted-foreground">输入</dt><dd>{selected.usage.inputs}</dd></>}
                      {selected.usage.output && <><dt className="text-muted-foreground">输出</dt><dd>{selected.usage.output}</dd></>}
                      {selected.usage.example && <><dt className="text-muted-foreground">示例</dt><dd>{selected.usage.example}</dd></>}
                    </dl>
                  </section>
                )}

                {/* 第二层：运行与管理信息 */}
                {selected.changelog?.trim() && (
                  <section
                    className={
                      hasUpdate
                        ? "rounded-lg border border-[var(--info-border)] bg-[var(--info-bg)] p-3.5 text-sm space-y-1.5"
                        : "rounded-lg border p-3.5 text-sm space-y-1.5"
                    }
                  >
                    <h3 className={hasUpdate ? "text-xs font-semibold text-primary" : "text-xs font-semibold text-foreground"}>
                      {hasUpdate ? `v${selected.version} 更新内容` : `v${selected.version} 更新日志`}
                    </h3>
                    <p className="whitespace-pre-line text-xs leading-5 text-muted-foreground">
                      {selected.changelog.trim()}
                    </p>
                  </section>
                )}

                {selected.dependencies?.length ? (
                  <section>
                    <h3 className="mb-2 text-sm font-semibold">
                      {selected.type === "composite" ? "包含子能力" : "依赖能力"}
                    </h3>
                    <ul className="divide-y divide-border rounded-lg border">
                      {selected.dependencies.map(dep => {
                        const child = catalogById.get(dep.id)
                        const childLocal = localStates[dep.id]
                        return (
                          <li key={dep.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm">
                            <div className="min-w-0">
                              <span className="font-medium">{child?.name ?? dep.id}</span>
                              <span className="dsh-code ml-2 text-xs text-muted-foreground">v{dep.version}</span>
                            </div>
                            <Badge variant={childLocal?.installed ? "success" : "secondary"}>
                              {childLocal?.installed ? "本机已安装" : "随包自动安装"}
                            </Badge>
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                ) : null}

                {selected.permissions && (
                  <section className="rounded-lg border p-4 text-sm space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-medium">
                        <ShieldCheck className="size-4 text-muted-foreground" />
                        <span>发布来源 · 权限与运行边界</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">{sourceLabel}</Badge>
                        <Badge
                          variant={selected.permissions.level === "elevated"
                            ? "warning"
                            : selected.permissions.level === "medium"
                              ? "secondary"
                              : "success"}
                        >
                          {selected.permissions.level === "elevated"
                            ? "宿主扩展级"
                            : selected.permissions.level === "medium"
                              ? "本地受管环境"
                              : "纯目录低风险"}
                        </Badge>
                      </div>
                    </div>
                    <p className="text-xs leading-5 text-muted-foreground">{selected.permissions.summary}</p>
                    {selected.permissions.badges.length > 0 && (
                      <ul className="space-y-1.5 text-xs leading-5 text-muted-foreground">
                        {selected.permissions.badges.map(badge => (
                          <li key={badge.id} className="flex items-start gap-2">
                            <Badge
                              variant={badge.tone === "safe"
                                ? "success"
                                : badge.tone === "elevated"
                                  ? "warning"
                                  : badge.tone === "medium"
                                    ? "secondary"
                                    : "outline"}
                              className="mt-0.5 shrink-0"
                            >
                              {badge.label}
                            </Badge>
                            <span>{badge.reason}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )}

                {/* 第三层：高级诊断与版本管理 */}
                <details className="rounded-lg border p-4 text-sm" open={advancedMode}>
                  <summary className="cursor-pointer font-medium">高级诊断 · 制品与依赖校验</summary>
                  <dl className="mt-3 grid gap-3 sm:grid-cols-[96px_minmax(0,1fr)]">
                    <dt className="text-muted-foreground">能力 ID</dt>
                    <dd className="dsh-code break-all text-xs">{selected.id}</dd>
                    <dt className="text-muted-foreground">能力类型</dt>
                    <dd className="text-xs">{selected.category === "mcp" ? "MCP 插件" : typeLabels[selected.type]}</dd>
                    <dt className="text-muted-foreground">来源</dt>
                    <dd className="text-xs">{sourceLabel}</dd>
                    <dt className="text-muted-foreground">制品路径</dt>
                    <dd className="dsh-code break-all text-xs">{selected.artifact?.path ?? "组合引用，无独立制品"}</dd>
                    {selected.artifact?.sha256 && (
                      <>
                        <dt className="text-muted-foreground">SHA-256</dt>
                        <dd className="flex items-start justify-between gap-2">
                          <span className="dsh-code break-all text-xs leading-5">{selected.artifact.sha256}</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 shrink-0 px-2 text-xs"
                            onClick={async () => {
                              if (await copyText(selected.artifact!.sha256)) toast.success("SHA-256 已复制")
                            }}
                          >
                            复制
                          </Button>
                        </dd>
                      </>
                    )}
                    <dt className="text-muted-foreground">依赖声明</dt>
                    <dd className="dsh-code text-xs">{selected.dependencies?.map(value => `${value.id}@${value.version}`).join("、") || "无"}</dd>
                  </dl>
                </details>

                {canSwitchVersion && (
                  <details className="rounded-lg border p-4 text-sm">
                    <summary className="flex cursor-pointer items-center gap-2 font-medium">
                      <History className="size-4 text-muted-foreground" />
                      <span>切换或回退已发布版本</span>
                    </summary>
                    <div className="mt-3 space-y-2.5">
                      <p className="text-xs text-muted-foreground">
                        当前本机为 v{currentVer}；如新版存在环境兼容问题，可显式切换到目录中其他已发布版本（支持回滚保护）。
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label="选择目标版本"
                          className="h-8 rounded-lg border border-border bg-card px-2.5 text-xs text-foreground"
                          value={chosenVersion}
                          disabled={updating || recoveryRequired}
                          onChange={event => {
                            setTargetVersion(event.target.value)
                            setConfirmingSwitch(false)
                          }}
                        >
                          {switchableVersions.map(ver => (
                            <option key={ver} value={ver}>v{ver}</option>
                          ))}
                        </select>
                        {!confirmingSwitch ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={updating || recoveryRequired || !chosenVersion}
                            onClick={() => setConfirmingSwitch(true)}
                          >
                            切换至 v{chosenVersion}
                          </Button>
                        ) : (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="destructive"
                              disabled={updating || recoveryRequired || !chosenVersion}
                              onClick={() => {
                                setConfirmingSwitch(false)
                                onSwitchVersion(selected, chosenVersion)
                              }}
                            >
                              确认从 v{currentVer} 切换至 v{chosenVersion}
                            </Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmingSwitch(false)}>
                              取消
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  </details>
                )}
              </div>

              {draft && (
                <Alert variant={draft.status === "error" ? "destructive" : "info"}>
                  <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-2">
                    <span>{draft.message}</span>
                    {draft.status === "error" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => onOpenTrial(selected)}
                      >
                        重试
                      </Button>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  {local.installed && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={updating || recoveryRequired}
                      onClick={() => onRunAction(selected, "diagnose")}
                    >
                      <Wrench />
                      检查与修复
                    </Button>
                  )}
                  {local.installed && !local.preexisting && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:bg-[var(--destructive-bg)] hover:text-destructive"
                      disabled={updating || recoveryRequired}
                      onClick={() => onUninstall(selected)}
                    >
                      卸载
                    </Button>
                  )}
                  {local.preexisting && <span className="text-xs text-muted-foreground">卸载需到 DSH 插件页管理</span>}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {clientSyncFailure && (
                    <Button size="sm" variant="outline" disabled={clientSync.syncing} onClick={onRetryClientSync}>
                      <RotateCcw />
                      重试热加载
                    </Button>
                  )}
                  {local.activation === "restart-required" && canRestart && (
                    <Button size="sm" onClick={onRestartHost} disabled={restartPending}>
                      {restartPending ? "正在重启" : "重启 DSH"}
                    </Button>
                  )}
                  {local.activation === "restart-required" && !canRestart && (
                    <span className="text-xs text-muted-foreground">请退出并重新打开 DSH</span>
                  )}
                  {refresh && local.ready && (
                    clientSync.desktopShell
                      ? (canRestart
                        ? <Button size="sm" onClick={onRestartHost} disabled={restartPending}>{restartPending ? "正在重启" : "重启 DSH"}</Button>
                        : <span className="text-xs text-muted-foreground">请退出并重新打开 DSH</span>)
                      : (refreshBridge.reload
                        ? <Button size="sm" onClick={() => onRequestReload(selected, refresh)}>刷新页面生效</Button>
                        : <span className="text-xs text-muted-foreground">已生效，请手动刷新页面</span>)
                  )}
                  {!refresh && !local.installed && !selected.revoked && !selected.delisted && (
                    <Button
                      size="sm"
                      disabled={!online || updating || recoveryRequired}
                      onClick={() => onRunAction(selected, "install")}
                    >
                      {operation?.action === "install" && updating ? "安装中…" : "安装"}
                    </Button>
                  )}
                  {!refresh && hasUpdate && (
                    <Button
                      size="sm"
                      disabled={updating || recoveryRequired}
                      onClick={() => onRunAction(selected, "update")}
                    >
                      {operation?.action === "update" && updating ? "更新中…" : `更新至 v${selected.version}`}
                    </Button>
                  )}
                  {!refresh && local.installed && local.ready && !selected.revoked && hasConfig && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onOpenConfig(selected)}
                    >
                      <SlidersHorizontal />
                      配置
                    </Button>
                  )}
                  {!refresh && local.installed && local.ready && !selected.revoked && selected.trialAvailable !== false && (
                    <Button
                      size="sm"
                      variant={hasUpdate ? "outline" : "default"}
                      onClick={() => onOpenTrial(selected)}
                      disabled={draft?.status === "pending"}
                    >
                      <ExternalLink />
                      {draft?.status === "pending" ? "正在打开…" : "去使用"}
                    </Button>
                  )}
                </div>
              </DialogFooter>
            </>
          )
        })()}
      </DialogContent>
    </Dialog>
  )
}
