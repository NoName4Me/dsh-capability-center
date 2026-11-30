import * as React from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { FileState, WorktreeState, WorktreeStatus } from '../../shared/wire/state.ts'
import { basename } from '../conversation/univer-turn-definition.ts'

type CardStatus = WorktreeStatus | 'trunk' | 'loading' | 'unavailable'

/** Compact Turn-tail card; the document itself always opens in the left split. */
export function ReviewPanel(props: {
  readonly file: string
  readonly state: FileState | undefined
  readonly error: Error | undefined
  readonly worktreeId: string | null
  readonly preferredUnitId: string | null
  readonly historical: boolean
  readonly t: TranslateNS<'univer'>
  readonly openWorkspace: (target: {
    readonly file: string
    readonly worktreeId: string | null
    readonly preferredUnitId: string | null
  }) => void
}): React.ReactElement {
  const worktree =
    props.worktreeId === null
      ? undefined
      : props.state?.worktrees.find((entry) => entry.worktreeId === props.worktreeId)
  const status: CardStatus =
    props.state === undefined
      ? props.error === undefined
        ? 'loading'
        : 'unavailable'
      : props.worktreeId === null
        ? 'trunk'
        : (worktree?.status ?? 'unavailable')
  const title = worktree?.name || worktree?.worktreeId || props.t('dock.currentVersion')
  const merged = status === 'merged'
  const discarded = status === 'discarded'

  return (
    <section
      className="uvf_panel"
      data-status={status}
      aria-label={basename(props.file)}
    >
      <header className="uvf_panelHead">
        <span className="uvf_panelGlyph" aria-hidden="true">
          <UniverMark merged={merged} discarded={discarded} />
        </span>
        <span className="uvf_panelIdentity">
          <span className="uvf_panelTitleRow">
            <span className="uvf_panelTitle">{basename(props.file)}</span>
            <span className="uvf_panelWorktree">{title}</span>
          </span>
          <span className="uvf_panelMeta" title={props.file}>
            {props.file}
          </span>
        </span>
        <span className="uvf_panelChip" data-status={status}>
          <span className="uvf_panelStatusDot" aria-hidden="true" />
          {statusLabel(status, props.t)}
        </span>
        <PanelControl
          action="workspace"
          label={props.historical ? '在左侧分栏中打开' : '打开左侧分栏'}
          onClick={() => {
            props.openWorkspace({
              file: props.file,
              worktreeId: props.worktreeId,
              preferredUnitId: props.preferredUnitId
            })
          }}
        >
          <SplitIcon />
        </PanelControl>
      </header>
    </section>
  )
}

function statusLabel(status: CardStatus, t: TranslateNS<'univer'>): string {
  if (status === 'draft') return t('dock.draft')
  if (status === 'ready') return t('dock.mergeReady')
  if (status === 'merged') return t('dock.merged')
  if (status === 'discarded') return t('dock.discarded')
  if (status === 'trunk') return t('dock.currentVersion')
  if (status === 'loading') return t('dock.loading')
  return t('dock.unavailable')
}

function PanelControl(props: {
  readonly action: string
  readonly label: string
  readonly onClick: () => void
  readonly children: React.ReactNode
}): React.ReactElement {
  return (
    <button
      type="button"
      className="uvf_btn"
      data-panel-action={props.action}
      title={props.label}
      aria-label={props.label}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  )
}

function UniverMark(props: {
  readonly merged: boolean
  readonly discarded: boolean
}): React.ReactElement {
  if (props.merged)
    return (
      <svg viewBox="0 0 20 20">
        <path d="m5 10 3 3 7-7" />
      </svg>
    )
  if (props.discarded)
    return (
      <svg viewBox="0 0 20 20">
        <path d="M6 10h8" />
      </svg>
    )
  return (
    <svg viewBox="0 0 20 20">
      <rect x="4" y="4" width="12" height="12" rx="2" />
      <path d="M4 8h12M8 4v12" />
    </svg>
  )
}

function SplitIcon(): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M8 3v10" />
    </svg>
  )
}
