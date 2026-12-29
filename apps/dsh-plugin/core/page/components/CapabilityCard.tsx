import { memo } from "react"
import { ChevronRight, ExternalLink, RotateCcw, SlidersHorizontal } from "lucide-react"
import { Badge } from "@ui/components/ui/badge"
import { Button } from "@ui/components/ui/button"
import { Card, CardContent } from "@ui/components/ui/card"
import { Progress } from "@ui/components/ui/progress"
import { Switch } from "@ui/components/ui/switch"
import { cn } from "@ui/lib/utils"
import {
  type Action,
  type Capability,
  type ClientSyncFailure,
  type DraftAttempt,
  type LocalState,
  type Operation,
  type RequiredRefresh,
  type RequiredRefreshBridge,
  typeLabels,
} from "../types"
import { isUpdateAvailable, statusForCapability } from "../utils"
import { TypeIcon } from "./TypeIcon"

interface CapabilityCardProps {
  item: Capability
  local: LocalState
  online: boolean
  isUnread: boolean
  operation?: Operation
  draft?: DraftAttempt
  refresh?: RequiredRefresh
  refreshBridge: RequiredRefreshBridge
  desktopShell: boolean
  clientSyncFailure?: ClientSyncFailure
  clientSyncing: boolean
  recoveryRequired: boolean
  canRestart: boolean
  restartPending: boolean
  catalogById: Map<string, Capability>
  refreshRequired: Map<string, RequiredRefresh>
  hasConfig: boolean
  downloadCount?: number
  advancedMode?: boolean
  onSelect: (id: string) => void
  onToggle: (item: Capability, enabled: boolean) => void
  onRunAction: (item: Capability, action: Action) => void
  onUninstall: (item: Capability) => void
  onRequestReload: (item: Capability, refresh: RequiredRefresh) => void
  onRestartHost: () => void
  onRetryClientSync: () => void
  onOpenTrial: (item: Capability) => void
  onOpenConfig: (item: Capability) => void
}

export const CapabilityCard = memo(function CapabilityCard({
  item,
  local,
  online,
  isUnread,
  operation,
  draft,
  refresh,
  refreshBridge,
  desktopShell,
  clientSyncFailure,
  clientSyncing,
  recoveryRequired,
  canRestart,
  restartPending,
  catalogById,
  refreshRequired,
  hasConfig,
  downloadCount,
  advancedMode = false,
  onSelect,
  onToggle,
  onRunAction,
  onUninstall,
  onRequestReload,
  onRestartHost,
  onRetryClientSync,
  onOpenTrial,
  onOpenConfig,
}: CapabilityCardProps) {
  const status = statusForCapability(item, local, online, refreshRequired, desktopShell)
  const updating = Boolean(operation && !operation.terminal)
  const hasUpdate = Boolean(local.installed && isUpdateAvailable(item, local, online))
  const lockedByComposite = Boolean(local.dependencyOwners?.length) && local.enabled !== false
  const switchable = Boolean(local.installed && local.togglable !== false && !item.revoked && !lockedByComposite)
  const currentVer = local.currentVersion ?? item.version

  return (
    <li>
      <Card className="h-full border-border bg-card transition-colors duration-150 hover:border-border-strong">
        <CardContent className="flex h-full flex-col p-5">
          <button
            type="button"
            className="rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onSelect(item.id)}
            aria-label={`查看 ${item.name} 详情`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 gap-3">
                <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
                  <TypeIcon item={item} className="size-4" />
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-semibold">{item.name}</span>
                    {local.installed && item.delisted && <Badge variant="secondary">已下架</Badge>}
                    {isUnread && <Badge variant="new">上新</Badge>}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground tabular-nums">
                    {advancedMode ? (
                      <>
                        {item.category === "mcp" ? "MCP" : typeLabels[item.type]}
                        {" · "}
                        {hasUpdate ? `v${currentVer} → v${item.version}` : `v${currentVer}`}
                        {item.scenarios?.length ? ` · ${item.scenarios.join(" / ")}` : ""}
                        {typeof downloadCount === "number" && downloadCount > 0 ? ` · 累计下载 ${downloadCount} 次` : ""}
                      </>
                    ) : (
                      <>
                        {item.scenarios?.length ? item.scenarios.join(" · ") : (item.category === "mcp" ? "MCP" : typeLabels[item.type])}
                        {hasUpdate ? " · 有新版本" : ""}
                        {typeof downloadCount === "number" && downloadCount > 0 ? ` · ${downloadCount} 次安装` : ""}
                      </>
                    )}
                  </div>
                </div>
              </div>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </div>
            <p className="mt-3 line-clamp-2 text-sm leading-6 text-muted-foreground">{item.description}</p>
            {hasUpdate && item.changelog?.trim() && (
              <p className="mt-2 line-clamp-1 rounded-md border border-[var(--info-border)] bg-[var(--info-bg)] px-2.5 py-1 text-xs text-primary">
                v{item.version} 更新：{item.changelog.trim().replace(/\s+/gu, " ")}
              </p>
            )}
            {item.type === "composite" && item.dependencies?.length ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span>包含：</span>
                {item.dependencies.slice(0, 4).map(dep => (
                  <span key={dep.id} className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground">
                    {catalogById.get(dep.id)?.name ?? dep.id}
                  </span>
                ))}
                {item.dependencies.length > 4 && <span>等 {item.dependencies.length} 项</span>}
              </div>
            ) : null}
          </button>

          {updating && operation && (
            <div className="mt-4 space-y-2">
              <div className="flex justify-between gap-2 text-xs">
                <span>{operation.phase}</span>
                <span className="tabular-nums">{Math.round(operation.progress * 100)}%</span>
              </div>
              <Progress value={operation.progress * 100} />
            </div>
          )}
          {operation?.status === "failed" && (
            <p className="mt-3 text-xs text-destructive">{operation.error ?? operation.phase}</p>
          )}
          {clientSyncFailure && (
            <p className="mt-3 text-xs text-destructive">界面热加载失败：{clientSyncFailure.message}</p>
          )}
          {draft && (
            <p className={cn("mt-3 text-xs", draft.status === "error" ? "text-destructive" : "text-muted-foreground")}>
              {draft.message}
            </p>
          )}

          <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-4">
            <div className="flex items-center gap-2.5">
              <Badge variant={status.tone} title={status.detail}>{status.label}</Badge>
              {switchable && (
                <Switch
                  checked={local.enabled !== false}
                  disabled={updating || recoveryRequired}
                  aria-label={`${local.enabled === false ? "启用" : "停用"} ${item.name}`}
                  title={local.enabled === false ? "点击启用该能力" : "点击临时停用该能力"}
                  onCheckedChange={enabled => onToggle(item, enabled)}
                />
              )}
              {lockedByComposite && (
                <span className="text-[11px] text-[var(--tertiary-foreground)]" title={`已被能力包 ${local.dependencyOwners?.join("、")} 引用`}>
                  由能力包管理
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              {clientSyncFailure && (
                <Button size="sm" variant="outline" disabled={clientSyncing} onClick={onRetryClientSync}>
                  <RotateCcw />
                  重试加载
                </Button>
              )}
              {refresh && local.ready && (
                desktopShell
                  ? (canRestart
                    ? <Button size="sm" onClick={onRestartHost} disabled={restartPending}>{restartPending ? "正在重启" : "重启 DSH"}</Button>
                    : <span className="text-xs text-muted-foreground">需重启 DSH 生效</span>)
                  : (refreshBridge.reload
                    ? <Button size="sm" onClick={() => onRequestReload(item, refresh)}>刷新页面生效</Button>
                    : <span className="text-xs text-muted-foreground">已生效，请手动刷新页面</span>)
              )}
              {!refresh && local.activation === "restart-required" && (
                canRestart
                  ? (
                    <Button size="sm" variant="outline" onClick={onRestartHost} disabled={restartPending}>
                      {restartPending ? "正在重启" : "重启 DSH"}
                    </Button>
                  )
                  : <span className="text-xs text-muted-foreground">需重启 DSH</span>
              )}
              {!refresh && !local.installed && !item.revoked && !item.delisted && (
                <Button
                  size="sm"
                  disabled={!online || updating || recoveryRequired}
                  onClick={() => onRunAction(item, "install")}
                >
                  {operation?.action === "install" && updating ? "安装中" : "安装"}
                </Button>
              )}
              {!refresh && hasUpdate && (
                <Button
                  size="sm"
                  disabled={updating || recoveryRequired}
                  onClick={() => onRunAction(item, "update")}
                >
                  {operation?.action === "update" && updating ? "更新中" : "更新"}
                </Button>
              )}
              {!refresh && item.revoked && local.installed && !hasUpdate && !local.preexisting && (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={updating || recoveryRequired}
                  onClick={() => onUninstall(item)}
                >
                  卸载
                </Button>
              )}
              {!refresh && local.installed && local.ready && !item.revoked && hasConfig && (
                <Button size="sm" variant="outline" onClick={() => onOpenConfig(item)}>
                  <SlidersHorizontal />
                  配置
                </Button>
              )}
              {!refresh && local.installed && local.ready && !item.revoked && item.trialAvailable !== false && (
                <Button size="sm" variant="outline" onClick={() => onOpenTrial(item)} disabled={draft?.status === "pending"}>
                  <ExternalLink />
                  {draft?.status === "pending" ? "正在打开…" : "去使用"}
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </li>
  )
})
