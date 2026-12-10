import * as React from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { InjectFace, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { FileState, WorktreeState } from '../../shared/wire/state.ts'
import { useUniverStates } from '../hooks/use-univer-state.ts'
import { useUniverLocale } from '../hooks/use-univer-locale.ts'
import { UNIVER_PREVIEW_SLOT } from '../slot-contract.ts'
import { localizeViewerUrl } from '../viewer-locale.ts'
import type { ViewerLocale } from '../viewer-locale.ts'
import { PreviewNotice } from './preview-notice.tsx'
import { UnitChips, unitViewerUrl } from './unit-chips.tsx'

const PANEL_ID = 'dsh-cc-univer-office'
const STORAGE_KEY = 'dsh-univer-office.workspace.v1'

interface WorkspaceTarget {
  readonly file: string
  readonly worktreeId: string | null
  readonly preferredUnitId: string | null
}

interface WorkspaceStore {
  target: WorkspaceTarget | undefined
  splitPercent: number
}

interface LayoutService {
  selectPanel(panelId: string | null): void
  toggleSidebar?(): void
}

const listeners = new Set<() => void>()
const store: WorkspaceStore = {
  target: readStoredWorkspace(),
  splitPercent: 70
}
let layoutService: LayoutService | undefined
let workspaceMounted = false

export function configureUniverWorkspace(layout: LayoutService): void {
  layoutService = layout
}

export function openUniverWorkspace(target: WorkspaceTarget): void {
  store.target = target
  persistWorkspace(target)
  notify()
  layoutService?.selectPanel(PANEL_ID)
}

export function syncUniverWorkspaceTarget(target: WorkspaceTarget): void {
  if (!workspaceMounted) return
  store.target = target
  persistWorkspace(target)
  notify()
}

export function setUniverWorkspaceSplitPercent(value: number): void {
  store.splitPercent = Math.max(34, Math.min(82, value))
  notify()
}

export function useUniverWorkspace(): WorkspaceStore {
  return React.useSyncExternalStore(subscribe, snapshot, snapshot)
}

interface UniverPreviewInjected {
  readonly ctx: ClientContext
}

export function UniverPreviewPanel(
  props: PropsRuntime<typeof UNIVER_PREVIEW_SLOT> & InjectFace<UniverPreviewInjected>
): React.ReactElement {
  if (props.sessionId === undefined) {
    return (
      <div className="uvf_workspaceLeft" data-dsh-cc-univer-workspace="">
        <header className="uvf_workspaceHead">
          <span className="uvf_workspaceTitle">Univer Office</span>
        </header>
        <div className="uvf_note">
          <strong>请先选择一个会话</strong>
          <span>会话就绪后，左侧预览和右侧对话会在这里并排显示。</span>
        </div>
      </div>
    )
  }
  return <UniverPreviewReady {...props} sessionId={props.sessionId} />
}

function UniverPreviewReady(
  props: PropsRuntime<typeof UNIVER_PREVIEW_SLOT> &
    InjectFace<UniverPreviewInjected> & { readonly sessionId: SessionId }
): React.ReactElement {
  const workspace = useUniverWorkspace()
  const { t, viewerLocale } = useUniverLocale(props.ctx)
  const observation = useUniverStates(
    workspace.target === undefined ? [] : [workspace.target.file],
    props.sessionId
  )[workspace.target?.file ?? '']
  const target = workspace.target
  const worktree =
    target === undefined || target.worktreeId === null
      ? undefined
      : observation?.state?.worktrees.find((entry) => entry.worktreeId === target.worktreeId)
  const units = worktree?.units ?? []
  const selectedUnit =
    target?.preferredUnitId !== null &&
    target?.preferredUnitId !== undefined &&
    units.some((entry) => entry.unitId === target.preferredUnitId)
      ? target.preferredUnitId
      : units[0]?.unitId
  const viewerUrl = workspaceViewerUrl(
    observation?.state,
    target?.worktreeId ?? null,
    worktree,
    selectedUnit,
    viewerLocale
  )

  return (
    <div className="uvf_workspaceLeft" data-dsh-cc-univer-workspace="">
      <header className="uvf_workspaceHead">
        <span className="uvf_workspaceTitle">Univer Office</span>
        {target === undefined ? null : (
          <>
            <span className="uvf_workspaceFile" title={target.file}>
              {basename(target.file)}
            </span>
            <span className="uvf_workspaceMeta">{statusLabel(observation?.state, worktree)}</span>
          </>
        )}
        <button
          type="button"
          className="uvf_workspaceAction"
          onClick={() => layoutService?.selectPanel(null)}
        >
          返回聊天
        </button>
      </header>
      {target === undefined ? (
        <div className="uvf_note">
          <strong>请先打开一个 Univer 文件</strong>
          <span>从文件树或对话中的 Office 卡片进入后，将在这里直接分栏预览。</span>
        </div>
      ) : viewerUrl === undefined ? (
        <div className="uvf_note">
          <PreviewNotice
            t={t}
            error={observation?.error}
            loading={observation?.state === undefined}
            gatewayStopped={observation?.state?.gatewayRunning === false}
          />
        </div>
      ) : (
        <>
          <UnitChips
            units={units}
            selected={selectedUnit}
            t={t}
            onSelect={(unitId) => {
              openUniverWorkspace({ ...target, preferredUnitId: unitId })
            }}
          />
          <iframe
            className="uvf_workspaceFrame"
            src={viewerUrl}
            title={`Univer · ${basename(target.file)}`}
          />
        </>
      )}
    </div>
  )
}

export function UniverWorkspacePanel(
  props: PropsRuntime<'main'> &
    PropsRenderSlots<'main.conversation' | typeof UNIVER_PREVIEW_SLOT> & {
    readonly ctx: ClientContext
    readonly layout: LayoutService
  }
): React.ReactElement {
  const workspace = useUniverWorkspace()
  const splitPercent = workspace.splitPercent
  const collapsedSidebarRef = React.useRef(false)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const dragRef = React.useRef<number>()

  React.useEffect(() => {
    workspaceMounted = true
    return () => {
      workspaceMounted = false
    }
  }, [])

  React.useEffect(() => {
    const frame = document.querySelector('[data-shell-bottom]')?.parentElement
    if (
      frame != null &&
      !frame.hasAttribute('data-sidebar-collapsed') &&
      typeof props.layout.toggleSidebar === 'function'
    ) {
      props.layout.toggleSidebar()
      collapsedSidebarRef.current = true
    }
    return () => {
      if (!collapsedSidebarRef.current) return
      const current = document.querySelector('[data-shell-bottom]')?.parentElement
      if (
        current?.getAttribute('data-sidebar-collapsed') === 'true' &&
        typeof props.layout.toggleSidebar === 'function'
      ) {
        props.layout.toggleSidebar()
      }
      collapsedSidebarRef.current = false
    }
  }, [props.layout])

  React.useEffect(() => {
    const move = (event: PointerEvent): void => {
      if (dragRef.current === undefined) return
      const rect = rootRef.current?.getBoundingClientRect()
      if (rect === undefined || rect.width <= 0) return
      const percent = ((event.clientX - rect.left) / rect.width) * 100
      setUniverWorkspaceSplitPercent(percent)
    }
    const up = (): void => {
      dragRef.current = undefined
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [])

  return (
    <div ref={rootRef} className="uvf_workspace" data-dsh-cc-univer-workspace="">
      <section
        className="uvf_workspacePane uvf_workspacePreview"
        style={{ flexBasis: `${splitPercent}%` }}
        aria-label="Univer Office 预览"
      >
        {props.renderSlot(UNIVER_PREVIEW_SLOT, {})}
      </section>
      <div
        className="uvf_workspaceSplit"
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={Math.round(splitPercent)}
        onPointerDown={(event) => {
          event.preventDefault()
          dragRef.current = event.pointerId
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }}
      />
      <section className="uvf_workspacePane uvf_workspaceChat" aria-label="原会话">
        <div className="uvf_workspaceChatBody">
          {props.renderSlot('main.conversation', {})}
        </div>
      </section>
    </div>
  )
}

function workspaceViewerUrl(
  state: FileState | undefined,
  worktreeId: string | null,
  worktree: WorktreeState | undefined,
  unitId: string | undefined,
  viewerLocale: ViewerLocale
): string | undefined {
  if (state === undefined) return undefined
  const target =
    worktreeId === null
      ? state.viewerUrl ?? undefined
      : worktree === undefined
        ? undefined
        : unitViewerUrl(
            worktree.status === 'ready' ? worktree.mergeUrl : worktree.worktreeUrl,
            worktree.units,
            unitId,
            worktree.status === 'ready' ? 'merge' : 'worktree'
          ) ?? (worktree.status === 'draft' ? worktree.openUrl : undefined)
  if (target === undefined) return undefined
  return localizeViewerUrl(target, viewerLocale)
}

function statusLabel(state: FileState | undefined, worktree: WorktreeState | undefined): string {
  if (state === undefined) return '正在加载'
  if (worktree === undefined) return '当前版本'
  if (worktree.status === 'draft') return '修改中'
  if (worktree.status === 'ready') return '待确认'
  if (worktree.status === 'merged') return '已合入'
  return '已丢弃'
}

function basename(file: string): string {
  const index = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
  return index === -1 ? file : file.slice(index + 1)
}

function readStoredWorkspace(): WorkspaceTarget | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as {
      target?: Partial<WorkspaceTarget>
    }
    const target = value?.target
    if (
      typeof target?.file !== 'string' ||
      target.file === '' ||
      (target.worktreeId !== null && typeof target.worktreeId !== 'string') ||
      (target.preferredUnitId !== null && typeof target.preferredUnitId !== 'string')
    )
      return undefined
    return {
      file: target.file.slice(0, 32_768),
      worktreeId: target.worktreeId?.slice(0, 512) ?? null,
      preferredUnitId: target.preferredUnitId?.slice(0, 512) ?? null
    }
  } catch {
    return undefined
  }
}

function persistWorkspace(target: WorkspaceTarget): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ target }))
  } catch {
    // The active split still works in a private profile that rejects storage.
  }
}

function snapshot(): WorkspaceStore {
  return store
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify(): void {
  for (const listener of listeners) listener()
}

