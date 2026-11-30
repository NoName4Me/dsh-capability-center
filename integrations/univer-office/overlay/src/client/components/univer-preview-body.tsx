import * as React from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { openUniverWorkspace } from './univer-workspace.tsx'

/**
 * Every `.univer` file entry hands its resolved session and path to the one
 * session-scoped workspace. The entry itself renders no second Viewer, so a
 * file never opens in the right Sidebar or as a floating overlay.
 */
export function UniverPreviewBody(props: {
  readonly ctx: ClientContext
  readonly path: string
  readonly sessionId: string
  readonly title: string
  /** The entry point that opened this preview, for diagnostics. */
  readonly surface: string
}): React.ReactElement {
  React.useEffect(() => {
    openUniverWorkspace({
      file: props.path,
      worktreeId: null,
      preferredUnitId: null
    })
  }, [props.path])

  return (
    <div className="uvf_fileView" data-surface={props.surface}>
      <div className="uvf_note" role="status">
        <strong>正在左侧分栏中打开 {props.title}</strong>
        <span>预览与对话保持并排，不再使用悬浮窗口。</span>
      </div>
    </div>
  )
}
