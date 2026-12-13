"use client"

/**
 * Jump to a message in a conversation that may not be open yet.
 *
 * Within one conversation the viewport store's `jumpToMessage` is enough: the
 * list is already mounted and either has the row or does not. Crossing a
 * conversation boundary adds a wait nobody can skip — focusing a session only
 * *starts* its history load, and the pane that owns the jump has not mounted
 * yet. Firing straight after `setActiveSession` (or one animation frame later)
 * reports "message not found" for a message that exists and is about to render.
 *
 * ADR-0094 states the rule as: consumption waits for the target session's
 * history to hydrate. This is that wait, in one place, so every caller gets the
 * same ceiling instead of its own guess.
 */

import { getSessionHistoryMode, subscribeSessionHistoryMode } from "@/lib/sync/session-history"
import { useChatStore } from "@/stores/chat"
import { useChatViewportStore } from "@/stores/chat/chat-viewport-store"

/**
 * How long to keep waiting for the target session's history.
 *
 * A ceiling is required: the id may be stale (the conversation was deleted, the
 * link came from another device), and without one a caller would wait for the
 * rest of the session and eventually fire at whatever appeared.
 */
export const CROSS_SESSION_JUMP_TIMEOUT_MS = 10_000

/**
 * How long a list's refusal stands before it is the answer.
 *
 * The store can hold a row a list has not committed yet — history lands in the
 * store, then React renders it — so a refusal in that window is retried on the
 * next store or list change. With nothing changing for this long, it is real.
 */
export const JUMP_REFUSAL_SETTLE_MS = 400

export interface CrossSessionJumpOptions {
  /** Where the row should land. Mirrors `jumpToMessage`'s own option. */
  align?: "center" | "start"
  /** Override the hydration ceiling. Tests use this; product code should not. */
  timeoutMs?: number
  /** Keep this parent active while targeting a mounted side-chat list. */
  activeSessionId?: string
  signal?: AbortSignal
}

/**
 * How a jump ended.
 *
 * - `landed`: the message is on screen.
 * - `missing`: it no longer exists in that conversation (deleted, or the link
 *   names a message it never held).
 * - `left`: the person moved to another conversation, or the caller cancelled.
 * - `unavailable`: it exists, but its history did not arrive or the list could
 *   not show it within the ceiling.
 */
export type SessionJumpOutcome = "landed" | "missing" | "left" | "unavailable"

/** Whether `sessionId`'s loaded history holds `messageId`. */
function rowIsLoaded(sessionId: string, messageId: string, activeSessionId: string): boolean {
  const state = useChatStore.getState()
  if (sessionId !== activeSessionId) {
    const slice = state.sessions[sessionId]
    return !!slice && !slice.messagesLoading && slice.messages.some((m) => m.id === messageId)
  }
  if (state.messagesLoading) return false
  // The ROW, not merely "loading finished": the list owns the jump and can only
  // reach a message it renders.
  return state.messages.some((message) => message.id === messageId)
}

/** Whether the message is still stored in that conversation. */
async function messageIsStored(sessionId: string, messageId: string): Promise<boolean> {
  try {
    const { getDb } = await import("@/lib/db/schema")
    const row = await getDb().messages.get(messageId)
    return row?.sessionId === sessionId
  } catch {
    // Unknown is not gone: say it could not be shown rather than that it was
    // deleted.
    return true
  }
}

/**
 * Focus `sessionId`, wait for it to be able to show `messageId`, then jump —
 * and say how it ended.
 *
 * The jump goes to the list registered FOR `sessionId` (`sessionJumps`), never
 * to "whichever list is primary": right after a switch the primary is still
 * the previous conversation's list, which answered "not found" for a message
 * that was about to render, and the wait then ended on that answer. When the
 * row is not in the loaded history — a Host-projected timeline, or older turns
 * not paged in yet — the conversation's own locator (`sessionAsyncJumps`, the
 * one a permalink uses) pages or expands to it instead.
 */
export function jumpToSessionMessageOutcome(
  sessionId: string,
  messageId: string,
  options: CrossSessionJumpOptions = {}
): Promise<SessionJumpOutcome> {
  const {
    align,
    timeoutMs = CROSS_SESSION_JUMP_TIMEOUT_MS,
    activeSessionId = sessionId,
    signal,
  } = options
  if (signal?.aborted) return Promise.resolve("left")

  if (useChatStore.getState().activeSessionId !== activeSessionId) {
    useChatStore.getState().setActiveSession(activeSessionId)
  }
  const jumpOptions = align ? { align } : undefined

  return new Promise<SessionJumpOutcome>((resolve) => {
    let settled = false
    let locating = false
    let refusalTimer: ReturnType<typeof setTimeout> | null = null
    const cleanups: (() => void)[] = []

    const finish = (outcome: SessionJumpOutcome) => {
      if (settled) return
      settled = true
      for (const cleanup of cleanups) cleanup()
      if (refusalTimer) clearTimeout(refusalTimer)
      resolve(outcome)
    }
    /** Not shown: gone from the conversation, or there but out of reach. */
    const finishUnshown = () => {
      if (settled) return
      void messageIsStored(sessionId, messageId).then((stored) =>
        finish(stored ? "unavailable" : "missing")
      )
    }

    const check = () => {
      if (settled || locating) return
      // The user moved on. Dragging them back would be worse than not landing.
      const active = useChatStore.getState().activeSessionId
      if (active !== activeSessionId) {
        if (active !== null) finish("left")
        return
      }
      const viewport = useChatViewportStore.getState()
      const loaded = rowIsLoaded(sessionId, messageId, activeSessionId)
      const locate = viewport.sessionAsyncJumps[sessionId]
      if (locate && (getSessionHistoryMode(sessionId) === "timeline" || !loaded)) {
        locating = true
        void locate(messageId, jumpOptions).then(
          (landed) => {
            if (useChatStore.getState().activeSessionId !== activeSessionId) finish("left")
            else finish(landed ? "landed" : "missing")
          },
          () => finishUnshown()
        )
        return
      }
      if (!loaded) return
      // History is here but the conversation's list has not registered yet —
      // keep waiting rather than reporting a failure the next tick disproves.
      const jump = viewport.sessionJumps[sessionId]
      if (!jump) return
      if (jump(messageId, undefined, jumpOptions)) {
        finish("landed")
        return
      }
      if (refusalTimer) clearTimeout(refusalTimer)
      refusalTimer = setTimeout(finishUnshown, JUMP_REFUSAL_SETTLE_MS)
    }

    cleanups.push(useChatStore.subscribe(check))
    // The list registers its jump through the viewport store, which is a
    // separate store — without this the wait can outlast the row's arrival.
    cleanups.push(useChatViewportStore.subscribe(check))
    // A paired conversation turns into a Host timeline after it was focused.
    cleanups.push(subscribeSessionHistoryMode(sessionId, check))
    const timer = setTimeout(finishUnshown, timeoutMs)
    cleanups.push(() => clearTimeout(timer))
    if (signal) {
      const abort = () => finish("left")
      signal.addEventListener("abort", abort, { once: true })
      cleanups.push(() => signal.removeEventListener("abort", abort))
    }
    check()
  })
}

/**
 * {@link jumpToSessionMessageOutcome}, answering only whether it landed.
 *
 * `false` covers every way it can fail, so callers can say so instead of
 * appearing to ignore the click.
 */
export async function jumpToSessionMessage(
  sessionId: string,
  messageId: string,
  options: CrossSessionJumpOptions = {}
): Promise<boolean> {
  return (await jumpToSessionMessageOutcome(sessionId, messageId, options)) === "landed"
}
