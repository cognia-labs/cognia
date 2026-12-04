// Keeps the pet's task list (pet audit F35) current in the main window and
// publishes it to the pet store, which the cross-window bridge mirrors to the
// quick menu. Main window only: the live conversation states and the attention
// projection exist in this window's memory, not in the pet's webviews.
//
// It reads three sources it does not own and never writes them:
//   - the chat store's per-session slices (status, turn start, run counter)
//   - the attention projection (approvals, gates, fleet waits, run interrupts)
//   - the unread read (conversations with unread replies the badges count)
// and one Dexie live read of the titles of the conversations those name.
//
// A failed turn stays listed until it is handled: retried (the slice leaves
// `error`), or opened (the conversation is focused while it shows the
// failure). The handled turn is remembered by its run counter, so the next
// failure in the same conversation lists again.

import Dexie from "dexie"
import type { AttentionItem } from "@/lib/attention/types"
import { getAttentionSnapshot, subscribeAttention } from "@/lib/attention/attention-store"
import {
  getUnreadSessionsSnapshot,
  isBadgeableUnread,
  subscribeUnreadSessions,
  type UnreadSessions,
} from "@/lib/chat/unread-sessions"
import { getDb } from "@/lib/db/schema"
import { useChatStore } from "@/stores/chat/chat-store"
import { usePetStore } from "@/stores/pet/pet-store"
import {
  capPetTaskRows,
  collectPetTaskRows,
  petTaskSeenKey,
  samePetTaskList,
  type PetTaskList,
  type PetTaskSessionInfo,
  type PetTaskSessionStatus,
} from "./task-list"

/** The slice fields the publisher reads. */
export interface PetTaskChatSlice {
  status: PetTaskSessionStatus["status"]
  runTiming?: { startedAt: number | null } | null
  runId?: number
}

export interface PetTaskChatState {
  activeSessionId?: string | null
  sessions?: Readonly<Record<string, PetTaskChatSlice>>
}

interface Source<T> {
  get: () => T
  subscribe: (listener: () => void) => () => void
}

export interface PetTaskPublisherDeps {
  chat?: Source<PetTaskChatState>
  attention?: Source<readonly AttentionItem[]>
  unread?: Source<UnreadSessions | null>
  /** Live titles for a set of conversation ids; returns an unsubscribe. */
  watchSessionInfo?: (
    ids: readonly string[],
    next: (info: Map<string, PetTaskSessionInfo>) => void
  ) => () => void
  publish?: (list: PetTaskList | null) => void
  now?: () => number
}

function defaultWatchSessionInfo(
  ids: readonly string[],
  next: (info: Map<string, PetTaskSessionInfo>) => void
): () => void {
  // `Dexie.liveQuery`, not a named import (see `lib/chat/unread-sessions.ts`).
  const subscription = Dexie.liveQuery(() => getDb().sessions.bulkGet([...ids])).subscribe({
    next: (rows) => {
      const info = new Map<string, PetTaskSessionInfo>()
      for (const row of rows) {
        if (row) {
          info.set(row.id, {
            title: row.title,
            ...(typeof row.lastMessageAt === "number" ? { lastMessageAt: row.lastMessageAt } : {}),
          })
        }
      }
      next(info)
    },
    // A title that cannot be read drops its row rather than showing a blank one.
    error: () => next(new Map()),
  })
  return () => subscription.unsubscribe()
}

const defaultChat: Source<PetTaskChatState> = {
  get: () => useChatStore.getState() as PetTaskChatState,
  subscribe: (listener) => useChatStore.subscribe(listener),
}

const defaultAttention: Source<readonly AttentionItem[]> = {
  get: getAttentionSnapshot,
  subscribe: subscribeAttention,
}

const defaultUnread: Source<UnreadSessions | null> = {
  get: getUnreadSessionsSnapshot,
  subscribe: subscribeUnreadSessions,
}

/** Start publishing; returns the stop function, which also clears the list. */
export function startPetTaskListPublisher(deps: PetTaskPublisherDeps = {}): () => void {
  const chat = deps.chat ?? defaultChat
  const attention = deps.attention ?? defaultAttention
  const unread = deps.unread ?? defaultUnread
  const watchSessionInfo = deps.watchSessionInfo ?? defaultWatchSessionInfo
  const publish = deps.publish ?? ((list) => usePetStore.getState().setTaskList(list))
  const now = deps.now ?? Date.now

  let stopped = false
  let published: PetTaskList | null = null
  let sessionInfo = new Map<string, PetTaskSessionInfo>()
  let watchedKey = ""
  let unwatch: (() => void) | null = null
  // Sentinel: the first chat read always rebuilds.
  let chatSignature = "\u0000"
  const firstSeen = new Map<string, number>()
  /** `${sessionId}:${runId}` of failed turns the person has opened. */
  const handledFailures = new Set<string>()

  const liveSessions = (): Record<string, PetTaskSessionStatus> => {
    const state = chat.get()
    const out: Record<string, PetTaskSessionStatus> = {}
    for (const [id, slice] of Object.entries(state.sessions ?? {})) {
      if (!slice || slice.status === "idle") continue
      if (slice.status === "error") {
        const key = `${id}:${slice.runId ?? 0}`
        if (state.activeSessionId === id) handledFailures.add(key)
        if (handledFailures.has(key)) continue
      }
      out[id] = { status: slice.status, startedAt: slice.runTiming?.startedAt ?? null }
    }
    // Forget handled failures whose conversation has moved on.
    for (const key of [...handledFailures]) {
      const id = key.slice(0, key.lastIndexOf(":"))
      const slice = state.sessions?.[id]
      if (!slice || slice.status !== "error" || key !== `${id}:${slice.runId ?? 0}`) {
        handledFailures.delete(key)
      }
    }
    return out
  }

  const unreadIds = (): string[] =>
    (unread.get()?.sessions ?? []).filter((session) => isBadgeableUnread(session)).map((s) => s.id)

  const rebuild = () => {
    if (stopped) return
    const sessions = liveSessions()
    const items = attention.get()
    const unreadSessionIds = unreadIds()

    // Keep the title read pointed at exactly the conversations in play.
    const ids = new Set<string>([...Object.keys(sessions), ...unreadSessionIds])
    for (const item of items) if (item.source === "chat" && item.sessionId) ids.add(item.sessionId)
    const key = [...ids].sort().join("\n")
    if (key !== watchedKey) {
      watchedKey = key
      unwatch?.()
      unwatch = null
      sessionInfo = new Map([...sessionInfo].filter(([id]) => ids.has(id)))
      if (ids.size > 0) {
        unwatch = watchSessionInfo([...ids], (info) => {
          if (stopped) return
          sessionInfo = info
          rebuild()
        })
      }
    }

    const at = now()
    const rows = collectPetTaskRows({
      attention: items,
      sessions,
      unreadSessionIds,
      sessionInfo,
      firstSeen,
      now: at,
    })
    const live = new Set(rows.map(petTaskSeenKey))
    for (const seen of [...firstSeen.keys()]) if (!live.has(seen)) firstSeen.delete(seen)
    for (const seen of live) if (!firstSeen.has(seen)) firstSeen.set(seen, at)

    const list = capPetTaskRows(rows)
    if (samePetTaskList(published, list)) return
    published = list
    publish(list)
  }

  // Chat slices change on every streamed token; rebuild only when what the
  // list reads (status, turn start, run counter, focus) changed.
  const onChat = () => {
    const state = chat.get()
    const parts = [state.activeSessionId ?? ""]
    for (const [id, slice] of Object.entries(state.sessions ?? {})) {
      if (slice && slice.status !== "idle") {
        parts.push(`${id}|${slice.status}|${slice.runTiming?.startedAt ?? ""}|${slice.runId ?? 0}`)
      }
    }
    const signature = parts.join("\n")
    if (signature === chatSignature) return
    chatSignature = signature
    rebuild()
  }

  const offChat = chat.subscribe(onChat)
  const offAttention = attention.subscribe(rebuild)
  const offUnread = unread.subscribe(rebuild)
  onChat()

  return () => {
    stopped = true
    offChat()
    offAttention()
    offUnread()
    unwatch?.()
    unwatch = null
    publish(null)
  }
}
