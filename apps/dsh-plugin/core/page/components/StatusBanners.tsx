import { Clipboard, RefreshCw, RotateCcw, Wrench } from "lucide-react"
import { toast } from "sonner"
import { Alert, AlertDescription, AlertTitle } from "@ui/components/ui/alert"
import { Button } from "@ui/components/ui/button"
import { copyText } from "@ui/lib/copy"
import type { Capability, ClientSyncState, CoreCheck, StatusFilter } from "../types"

interface StatusBannersProps {
  preview: boolean
  legacyManagerEnabled: boolean
  recoveryRequired: boolean
  recoveryMessages: string[]
  resolvingRecovery: boolean
  revokedCount: number
  showCoreErrorBanner: boolean
  coreError: { title: string; detail: string } | null
  coreCheck: CoreCheck | null
  clientSync: ClientSyncState
  restartRequiredItems: Capability[]
  canRestart: boolean
  restartPending: boolean
  restartError: string
  onlineError: string | null
  catalogResetBusy: boolean
  onResolveRecovery: () => void
  onSetStatusFilter: (next: StatusFilter) => void
  onRestartHost: () => void
  onRetryClientSync: () => void
  onRetryStatus: () => void
  onResetCatalogCache: () => void
  onOpenSettings: () => void
}

export function StatusBanners({
  preview,
  legacyManagerEnabled,
  recoveryRequired,
  recoveryMessages,
  resolvingRecovery,
  revokedCount,
  showCoreErrorBanner,
  coreError,
  coreCheck,
  clientSync,
  restartRequiredItems,
  canRestart,
  restartPending,
  restartError,
  onlineError,
  catalogResetBusy,
  onResolveRecovery,
  onSetStatusFilter,
  onRestartHost,
  onRetryClientSync,
  onRetryStatus,
  onResetCatalogCache,
  onOpenSettings,
}: StatusBannersProps) {
  return (
    <div className="mt-4 space-y-3 empty:hidden">
      {preview && (
        <Alert variant="info">
          <AlertTitle>本地预览</AlertTitle>
          <AlertDescription>可以查看界面；安装、更新和宿主刷新需要在 DSH 中执行。</AlertDescription>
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
      {revokedCount > 0 && (
        <Alert variant="destructive">
          <AlertTitle>存在已撤回能力</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-2">
            <span>{revokedCount} 项已安装能力已被服务端安全撤回，请尽快升级或卸载。</span>
            <Button variant="outline" size="sm" onClick={() => onSetStatusFilter("installed")}>
              查看已安装
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {!preview && clientSync.syncing && (
        <Alert variant="info">
          <AlertTitle>正在热同步插件界面</AlertTitle>
          <AlertDescription className="flex items-center gap-2">
            <RefreshCw className="size-3.5 animate-spin" />
            <span>DSH 正在将新安装或更新的插件界面热加载到当前窗口，无需刷新或重启。</span>
          </AlertDescription>
        </Alert>
      )}
      {!preview && clientSync.failures.length > 0 && (
        <Alert variant="warning">
          <AlertTitle>部分插件界面热加载失败</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
            <span>
              {clientSync.failures.map(item => `${item.id}（${item.message}）`).join("；")}
            </span>
            <Button size="sm" variant="outline" disabled={clientSync.syncing} onClick={onRetryClientSync}>
              <RotateCcw />
              重试热加载
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {!preview && restartRequiredItems.length > 0 && (
        <Alert variant="warning">
          <AlertTitle>有 {restartRequiredItems.length} 项能力需要重启 DSH 后生效</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
            <span>
              {restartRequiredItems.slice(0, 3).map(item => item.name).join("、")}
              {restartRequiredItems.length > 3 ? ` 等 ${restartRequiredItems.length} 项` : ""}
              {canRestart
                ? " 的宿主运行态需要重启后接管；可先完成其他安装，再统一重启一次。"
                : " 的宿主运行态需要重启后接管；当前 DSH 未向插件开放自动重启接口，请在全部操作完成后完全退出并重新打开 DSH。"}
            </span>
            {canRestart && (
              <Button size="sm" onClick={onRestartHost} disabled={restartPending}>
                {restartPending ? "正在重启…" : "立即重启 DSH"}
              </Button>
            )}
            {restartError && <span className="text-xs text-destructive">{restartError}</span>}
          </AlertDescription>
        </Alert>
      )}
      {showCoreErrorBanner && coreError && (
        <Alert variant="destructive">
          <AlertTitle>{coreError.title}</AlertTitle>
          <AlertDescription className="flex w-full flex-wrap items-center justify-between gap-3">
            <span>{coreError.detail}</span>
            {coreCheck?.downloadUrl && (
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  if (await copyText(coreCheck.downloadUrl!)) {
                    toast.success("更新地址已复制，可在 DSH 插件页粘贴安装")
                  }
                }}
              >
                <Clipboard />
                复制更新地址
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      {onlineError && (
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
