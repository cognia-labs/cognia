/**
 * Unread counts for the mobile shell's two badges.
 *
 * Both used to count `inboundLedger` rows newer than `lastInboxViewedAt`. That
 * table is a host-only dedupe ledger, it is not in the companion sync protocol,
 * and it never will be: it is unbounded, pruned by count, and a dedupe record
 * is the wrong artifact to mirror in order to draw a number. So the Chat tab
 * badge and the Inbox dot were both permanently 0 on every paired device.
 *
 * The honest source is `sessionState`, which is what the desktop's own unread
 * badges read (`hooks/shell/use-guild-unread.ts`) and which now syncs. Both
 * shells go through one read and one filter (`lib/chat/unread-sessions.ts`):
 * two shells that agree by construction beat two implementations of "unread"
 * that drift. Components read the live counts through `useMobileUnread`
 * (`hooks/shell/use-unread-sessions.ts`), one observer per window.
 *
 * Deliberately NOT derived from `messages.createdAt > lastReadAt`. That counts
 * the user's own turns, assistant replies and system messages, and it counts
 * them in conversations that have nothing to do with the Inbox.
 */

import { isBadgeableUnread } from "@/lib/chat/unread-sessions"
import type { ChatSession } from "@cognia/agent-config-types"

/**
 * The session fields the counts actually read. Mirrors `UnreadSession` in
 * `use-guild-unread.ts` and adds `platformBinding`, which is the exact
 * membership predicate `filterConversationSessions` uses for `/inbox`.
 */
export type UnreadCountSession = Pick<
  ChatSession,
  "id" | "kind" | "archivedAt" | "visibility" | "projectId" | "platformBinding"
>

export interface MobileUnreadCounts {
  /** Unread conversations the Chat tab would show. */
  chat: number
  /** The subset `/inbox` actually lists in the active workspace. */
  inbox: number
}

export interface CountMobileUnreadOptions {
  /**
   * Active workspace id on `/inbox`. Matches `filterConversationSessions`:
   * workspace-less sessions remain visible, while sessions pinned to a
   * different workspace are excluded from the Inbox dot (F09).
   */
  activeProjectId?: string | null
}

export const EMPTY_UNREAD_COUNTS: MobileUnreadCounts = Object.freeze({ chat: 0, inbox: 0 })

/**
 * Whether `/inbox` actually files this conversation (`filterConversationSessions`
 * parity, F09): requires a real `platformBinding` (excluding integration-only
 * sessions) and matches the active workspace when one is selected.
 */
function isInboxConversation(
  session: UnreadCountSession,
  activeProjectId?: string | null
): boolean {
  if (session.platformBinding == null) return false
  if (activeProjectId && session.projectId && session.projectId !== activeProjectId) {
    return false
  }
  return true
}

/**
 * Pure aggregation: one unread conversation counts once.
 *
 * Same filter as the desktop guild badge (`isBadgeableUnread`), for the same
 * reason: an archived conversation and a transcript the main list never shows
 * must not contribute to a badge that promises something tappable. `chat` has
 * no workspace scope because the phone's Chat tab lists every workspace;
 * `inbox` matches `/inbox`'s `platformBinding` + `activeProjectId` filter.
 */
export function countMobileUnread(
  sessions: ReadonlyArray<UnreadCountSession | undefined>,
  unreadBySession: ReadonlyMap<string, number>,
  options: CountMobileUnreadOptions = {}
): MobileUnreadCounts {
  let chat = 0
  let inbox = 0
  for (const session of sessions) {
    if (!session || !unreadBySession.has(session.id)) continue
    if (!isBadgeableUnread(session)) continue
    chat += 1
    if (isInboxConversation(session, options.activeProjectId)) inbox += 1
  }
  return { chat, inbox }
}
