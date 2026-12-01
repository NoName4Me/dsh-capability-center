/**
 * Child slots owned by the Univer main workspace.
 *
 * `main.conversation` is supplied by ui-conversation and keeps the native
 * conversation mounted. The preview is session-optional so it can render its
 * empty state before a Session exists, while still receiving the live
 * `sessionId` whenever the Conversation has one.
 */
import type { Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Root panel seat shared by the conversation and the Univer workspace. */
    main: {
      kind: 'keyed'
      scope: 'root'
    }
    'dsh-cc-univer-office.preview': {
      kind: 'single'
      scope: 'session-maybe'
      inject: { readonly ctx: Context }
    }
  }
}

export const UNIVER_PREVIEW_SLOT = 'dsh-cc-univer-office.preview' as const
