"use client"

/**
 * React access to the window's one unread read (`lib/chat/unread-sessions.ts`).
 *
 * Every badge that counts unread conversations — the desktop guild badges and
 * the app badge through `useGuildUnread`, the mobile Chat tab badge and Inbox
 * dot through `useMobileUnread` — subscribes to the same refcounted Dexie
 * observer through `useSyncExternalStore`, so a window pays for one live query
 * however many badges it draws.
 */

import { useMemo, useSyncExternalStore } from "react"

import {
  getUnreadSessionsServerSnapshot,
  getUnreadSessionsSnapshot,
  subscribeUnreadSessions,
  type UnreadSessions,
} from "@/lib/chat/unread-sessions"
import {
  countMobileUnread,
  EMPTY_UNREAD_COUNTS,
  type MobileUnreadCounts,
} from "@/lib/inbox/unread-count"
import { useProjectStore } from "@/stores/project/project-store"

const DISABLED_SUBSCRIBE = () => () => {}
const DISABLED_SNAPSHOT = () => null

/** The window's unread conversations, or `null` when disabled or before the first read lands. */
export function useUnreadSessions(enabled = true): UnreadSessions | null {
  return useSyncExternalStore(
    enabled ? subscribeUnreadSessions : DISABLED_SUBSCRIBE,
    enabled ? getUnreadSessionsSnapshot : DISABLED_SNAPSHOT,
    getUnreadSessionsServerSnapshot
  )
}

/** The mobile shell's two unread counts, from the shared read. Zero when disabled or until it lands. */
export function useMobileUnread(enabled = true): MobileUnreadCounts {
  const unread = useUnreadSessions(enabled)
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  return useMemo(
    () =>
      enabled && unread && unread.unreadBySession.size > 0
        ? countMobileUnread(unread.sessions, unread.unreadBySession, { activeProjectId })
        : EMPTY_UNREAD_COUNTS,
    [enabled, unread, activeProjectId]
  )
}
