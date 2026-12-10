import { Clipboard, Download, Wrench } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription, AlertTitle } from "../../../../web/components/ui/alert"
import { Button } from "../../../../web/components/ui/button"
import { copyText } from "../../../../web/lib/copy"
import type { CoreCheck, RequiredRefreshBridge, StatusFilter, UpdateSummary } from "../types"

interface StatusBannersProps {
  preview: boolean
  localOnly: boolean
  serverUrl: string
  legacyManagerEnabled: boolean
  recoveryRequired: boolean
  recoveryMessages: string[]
  resolvingRecovery: boolean
  updates: UpdateSummary
  unread: number
  updateCount: number
  revokedCount: number
  statusFilter: StatusFilter
  updatableCount: number
  batchUpdating: boolean
  showCoreBanner: boolean
  noticeTitle: string
  coreError: { title: string; detail: string } | null
  corePending?: string
  coreCheck: CoreCheck | null
  activeCoreVersion?: string | null
  coreBusy: "check" | "stage" | "activate" | null
  refreshBridge: RequiredRefreshBridge
  canRestart: boolean
  restartPending: boolean
  restartError: string
  onlineError: string | null
  catalogResetBusy: boolean
  onSetOfflineMode: (next: boolean) => void
  onResolveRecovery: () => void
  onSetStatusFilter: (next: StatusFilter) => void
  onMarkNewRead: () => void
  onUpdateAll: () => void
  onStageCore: () => void
  onActivateCore: () => void
  onRestartHost: () => void
  onRetryStatus: () => void
  onResetCatalogCache: () => void
  onOpenSettings: () => void
}

export function StatusBanners({
  preview,
  localOnly,
  serverUrl,
  legacyManagerEnabled,
  recoveryRequired,
  recoveryMessages,
  resolvingRecovery,
  updates,
  unread,
  updateCount,
  revokedCount,
  statusFilter,
  updatableCount,
  batchUpdating,
  showCoreBanner,
  noticeTitle,
  coreError,
  corePending,
  coreCheck,
  activeCoreVersion,
  coreBusy,
  refreshBridge,
  canRestart,
  restartPending,
  restartError,
  onlineError,
  catalogResetBusy,
  onSetOfflineMode,
  onResolveRecovery,
  onSetStatusFilter,
  onMarkNewRead,
  onUpdateAll,
  onStageCore,
  onActivateCore,
  onRestartHost,
  onRetryStatus,
  onResetCatalogCache,
  onOpenSettings,
}: StatusBannersProps) {
  return (
    <div className="mt-4 space-y-3">
      {preview && (
        <Alert variant="info">
          <AlertTitle>本地预览</AlertTitle>
          <AlertDescription>可以查看界面；安装、更新和宿主刷新需要在 DSH 中执行。</AlertDescription>
        </Alert>
      )}
      {localOnly && !preview && (
        <Alert variant="warning">
          <AlertTitle>当前处于仅本机离线模式</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-3">
            <span>仅显示已缓存与已安装的能力，不会连接内网分发服务器检查更新。</span>
            {serverUrl && (
              <Button size="sm" variant="outline" onClick={() => onSetOfflineMode(false)}>
                恢复连接目录
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      {legacyManagerEnabled && (
        <Alert variant="warning">
          <AlertTitle>检测到旧版管理器</AlertTitle>
          <AlertDescription>请在 DSH 插件页停用并移除 capability-center-demo 一次。</AlertDescription>
        </Alert>
      )}
      {recoveryRequired && (
        <Alert variant="destructive">
          <AlertTitle>需要恢复确认</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
            <span>{recoveryMessages.join("；") || "检测到未完成操作，已停止自动修改。"}</span>
            <span className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={resolvingRecovery || preview}
                onClick={onResolveRecovery}
              >
                <Wrench />
                {resolvingRecovery ? "正在核对环境…" : "核对环境并解除锁定"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  if (await copyText(recoveryMessages.join("\n") || "recoveryRequired")) {
                    toast.success("恢复诊断信息已复制")
                  }
                }}
              >
                <Clipboard />
                复制诊断信息
              </Button>
            </span>
          </AlertDescription>
        </Alert>
      )}
      {(unread > 0 || updateCount > 0 || revokedCount > 0 || updates.stale) && (
        <Alert variant={revokedCount > 0 ? "destructive" : "info"}>
          <AlertTitle>目录动态</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-2">
            <span>
              {[
                unread ? `${unread} 项新能力` : "",
                updateCount ? `${updateCount} 项可更新` : "",
                revokedCount ? `${revokedCount} 项被撤回（请尽快升级或卸载）` : "",
                updates.stale ? "正在使用上次确认的数据" : "",
              ].filter(Boolean).join(" · ")}
            </span>
            <span className="flex flex-wrap items-center gap-2">
              {unread > 0 && (
                <>
                  <Button variant="outline" size="sm" onClick={() => onSetStatusFilter("new")}>查看上新</Button>
                  <Button variant="ghost" size="sm" onClick={onMarkNewRead}>全部已读</Button>
                </>
              )}
              {(updateCount > 0 || revokedCount > 0) && statusFilter !== "updates" && (
                <Button variant="outline" size="sm" onClick={() => onSetStatusFilter("updates")}>
                  查看待处理
                </Button>
              )}
              {updatableCount > 1 && !recoveryRequired && (
                <Button size="sm" disabled={batchUpdating} onClick={onUpdateAll}>
                  {batchUpdating ? "正在批量更新…" : `全部更新 (${updatableCount})`}
                </Button>
              )}
            </span>
          </AlertDescription>
        </Alert>
      )}
      {showCoreBanner && noticeTitle && (
        <Alert variant={coreError ? "destructive" : "info"}>
          <AlertTitle>{noticeTitle}</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
            <span>
              {coreError?.detail ?? (corePending
                ? "核心更新包已下载完成，激活后生效。"
                : `当前版本 v${coreCheck?.currentVersion ?? activeCoreVersion ?? "未知"}，可下载并切换到新版本。`)}
            </span>
            <span className="flex flex-wrap items-center gap-2">
              {coreCheck?.updateAvailable && !corePending && (
                <Button size="sm" onClick={onStageCore} disabled={coreBusy !== null}>
                  <Download />
                  {coreBusy === "stage" ? "正在下载…" : "下载更新"}
                </Button>
              )}
              {corePending && refreshBridge.coreActivation && (
                <Button size="sm" onClick={onActivateCore} disabled={coreBusy !== null}>
                  {coreBusy === "activate" ? "正在切换" : "刷新生效"}
                </Button>
              )}
              {corePending && !refreshBridge.coreActivation && canRestart && (
                <Button size="sm" onClick={onRestartHost} disabled={restartPending}>
                  {restartPending ? "正在重启" : "重启 DSH"}
                </Button>
              )}
            </span>
            {restartError && <span className="text-xs">{restartError}</span>}
          </AlertDescription>
        </Alert>
      )}
      {onlineError && !localOnly && (
        <Alert variant="warning">
          <AlertTitle>目录暂时不可用</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
            <span>{onlineError.replace(/。+$/u, "")}。已安装能力仍可在本机管理。</span>
            <span className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={onRetryStatus}>重试连接</Button>
              {(onlineError.includes("旧目录") || onlineError.includes("修订号")) && (
                <Button size="sm" variant="outline" onClick={onResetCatalogCache} disabled={catalogResetBusy || preview}>
                  {catalogResetBusy ? "重置中…" : "重置目录缓存"}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={onOpenSettings}>连接设置</Button>
            </span>
          </AlertDescription>
        </Alert>
      )}
    </div>
  )
}
