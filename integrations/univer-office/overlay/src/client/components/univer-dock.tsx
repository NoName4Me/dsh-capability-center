import * as React from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  opensFloatingWindow,
  resolveTurnFiles,
  type UniverTurnOperation
} from '../conversation/univer-turn-definition.ts'
import { univerTurnsFromChat } from '../univer-chat.ts'
import type { UniverPreferences } from '../settings/univer-preferences.ts'

interface WorkspaceTargetInput {
  readonly file: string
  readonly worktreeId: string | null
  readonly preferredUnitId: string | null
}

interface UniverDockShared extends PropsLocale<'univer'> {
  readonly preferences: UniverPreferences
  readonly openWorkspace: (target: WorkspaceTargetInput) => void
  readonly syncWorkspaceTarget?: (target: WorkspaceTargetInput) => void
}

export type UniverDockProps = PropsRuntime<'conversation.input.dock'> & UniverDockShared

interface WorkspaceTarget extends WorkspaceTargetInput {
  readonly callId: string
}

/**
 * Headless auto-open entry. The first successful write-like Univer operation
 * for each `(turn, file)` switches to the left split, including when the Turn
 * settles before the browser observes it. Subsequent operations on the same
 * `(turn, file)` only sync the active split target without forcibly reopening
 * a split the user already closed.
 */
export function UniverDock(props: UniverDockProps): React.ReactElement | null {
  const chat = props.useChat((snapshot: ChatSnapshot) => snapshot)
  const cwd = props.useSessions((state: SessionListState) => state.byId[props.sessionId]?.cwd)
  return (
    <UniverSessionAutoOpen
      key={props.sessionId}
      {...props}
      chat={chat}
      cwd={cwd}
    />
  )
}

function UniverSessionAutoOpen(
  props: UniverDockShared & {
    readonly sessionId: SessionId
    readonly chat: ChatSnapshot
    readonly cwd: string | undefined
  }
): React.ReactElement | null {
  const livePreviewEnabled = React.useSyncExternalStore(
    props.preferences.subscribe,
    () => props.preferences.getSnapshot().livePreview,
    () => props.preferences.getSnapshot().livePreview
  )
  const seenCalls = React.useRef(new Set<string>())
  const openedTurnFiles = React.useRef(new Set<string>())

  React.useEffect(() => {
    if (!livePreviewEnabled) return
    const turns = univerTurnsFromChat(props.chat)
    const latestTurn = [...turns.keys()].sort((left, right) => right - left)[0]
    if (latestTurn === undefined) return
    const files = turns.get(latestTurn)?.files
    if (files === undefined) return
    for (const file of resolveTurnFiles(files, props.cwd)) {
      let latestOperation: UniverTurnOperation | undefined
      for (const operation of file.operations) {
        if (
          operation.phase !== 'succeeded' ||
          !opensFloatingWindow(operation) ||
          seenCalls.current.has(operation.callId)
        )
          continue
        seenCalls.current.add(operation.callId)
        latestOperation = operation
      }
      if (latestOperation === undefined) continue
      const target = targetOf(latestOperation, file.file)
      const turnFileKey = `${latestTurn}\0${file.file}`
      if (!openedTurnFiles.current.has(turnFileKey)) {
        openedTurnFiles.current.add(turnFileKey)
        props.openWorkspace(target)
        return
      }
      props.syncWorkspaceTarget?.(target)
    }
  }, [props.chat, props.cwd, livePreviewEnabled, props.openWorkspace, props.syncWorkspaceTarget])

  return null
}

function targetOf(operation: UniverTurnOperation, file: string): WorkspaceTarget {
  return {
    callId: operation.callId,
    file,
    worktreeId: operation.name === 'new' ? null : operation.worktreeId,
    preferredUnitId: operation.unitId
  }
}
