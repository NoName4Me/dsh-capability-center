import * as React from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationTimelineSnapshot } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  opensFloatingWindow,
  resolveTurnFiles,
  type UniverTurnOperation
} from '../conversation/univer-turn-definition.ts'
import type { UniverPreferences } from '../settings/univer-preferences.ts'

interface UniverDockShared extends PropsLocale<'univer'> {
  readonly preferences: UniverPreferences
  readonly openWorkspace: (target: {
    readonly file: string
    readonly worktreeId: string | null
    readonly preferredUnitId: string | null
  }) => void
}

export type UniverDockProps = PropsRuntime<'conversation.input.dock'> & UniverDockShared

interface WorkspaceTarget {
  readonly callId: string
  readonly file: string
  readonly worktreeId: string | null
  readonly preferredUnitId: string | null
}

/**
 * Headless auto-open entry. The first successful write-like Univer operation
 * in the running Turn switches to the left split. A per-Session seen set
 * prevents a timeline replay from reopening a split the user already closed.
 */
export function UniverDock(props: UniverDockProps): React.ReactElement | null {
  const timeline = props.useChat((snapshot: ChatSnapshot) => snapshot.timeline)
  const cwd = props.useSessions((state: SessionListState) => state.byId[props.sessionId]?.cwd)
  return (
    <UniverSessionAutoOpen
      key={props.sessionId}
      {...props}
      timeline={timeline}
      cwd={cwd}
      running={props.session?.running === true}
    />
  )
}

function UniverSessionAutoOpen(
  props: UniverDockShared & {
    readonly sessionId: SessionId
    readonly timeline: ConversationTimelineSnapshot | undefined
    readonly cwd: string | undefined
    readonly running: boolean
  }
): React.ReactElement | null {
  const livePreviewEnabled = React.useSyncExternalStore(
    props.preferences.subscribe,
    () => props.preferences.getSnapshot().livePreview,
    () => props.preferences.getSnapshot().livePreview
  )
  const seen = React.useRef(new Set<string>())

  React.useEffect(() => {
    if (!props.running || !livePreviewEnabled) return
    const latestTurn = props.timeline?.turnOrder.at(-1)
    if (latestTurn === undefined) return
    const files = props.timeline?.turns.get(latestTurn)?.data.get('univerTurn')?.files
    if (files === undefined) return
    for (const file of resolveTurnFiles(files, props.cwd)) {
      for (const operation of file.operations) {
        if (
          operation.phase === 'failed' ||
          !opensFloatingWindow(operation) ||
          seen.current.has(operation.callId)
        )
          continue
        seen.current.add(operation.callId)
        props.openWorkspace(targetOf(operation, file.file))
        return
      }
    }
  }, [props.running, props.timeline, props.cwd, livePreviewEnabled, props.openWorkspace])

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
