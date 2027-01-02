"use client"

/**
 * Consume a `?session=…&message=…` deep link and land on that message.
 *
 * Three things have to happen in order, and only the first is synchronous:
 *
 *  1. focus the conversation (the store seeds a loading slice for one it has
 *     never opened),
 *  2. WAIT for its history to hydrate out of Dexie — the message list cannot
 *     scroll to a row that does not exist yet, and a jump fired too early is a
 *     silent no-op,
 *  3. let the rows that arrived show, jump, then strip the params.
 *
 * Step 3 matters as much as the others: leaving the query in place means every
 * later re-render (and every back/forward) re-fires the jump, so the user cannot
 * scroll away from the linked message. `replaceState` rather than a router
 * navigation, so a consumed link does not become a history entry the Back
 * button returns to.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  parseMessagePermalink,
  resolveSessionLinkTarget,
  type ReadableParams,
  type SessionLinkLookup,
} from "@/lib/chat/message-permalink"
import { followSessionWorkspace } from "@/lib/chat/focus-session"
import { revealSideChat } from "@/lib/slash-commands/actions/side-chat"
import { getSessionHistoryMode } from "@/lib/sync/session-history"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { useChatStore } from "@/stores/chat"
import { useChatViewportStore } from "@/stores/chat/chat-viewport-store"

/**
 * How long to keep waiting for the session's history before giving up.
 *
 * A ceiling is required: the id may be stale (the conversation was deleted, or
 * the link came from another device), and without one the hook would sit armed
 * for the rest of the session and eventually fire at whatever message happened
 * to appear.
 */
export const PERMALINK_HYDRATION_TIMEOUT_MS = 10_000

/** Longest wait for a paint. A tab in the background does not paint at all. */
export const ROWS_PAINT_LIMIT_MS = 100

/**
 * Runs `jump` once the rows now in the document have been painted. Without the
 * wait, a jump above the list's opening window mounts every row down to its
 * target in the task that draws the first ones, and nothing shows until all
 * are drawn. Returns the cancel.
 */
function afterRowsPaint(jump: () => void): () => void {
  let timer = setTimeout(jump, ROWS_PAINT_LIMIT_MS)
  const frame = requestAnimationFrame(() => {
    clearTimeout(timer)
    timer = setTimeout(jump, 0)
  })
  return () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
}

export interface UseMessagePermalinkOptions {
  /** Usually `useSearchParams()`. */
  params: ReadableParams | null
  /** Injected for tests; defaults to stripping the query via `replaceState`. */
  onConsumed?: () => void
  /**
   * Called when the target was reachable in the store but the list refused the
   * jump, or when the hydration ceiling expired without the row ever arriving.
   * The caller owns the message, since only it knows which surface is showing.
   */
  onUnresolved?: () => void
  lookup?: SessionLinkLookup
}

function stripPermalinkParams() {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  url.search = ""
  window.history.replaceState(window.history.state, "", url.toString())
}

/**
 * How a message link ended — the "can it be traced back" half of the
 * reference events, since a reference card opens its source through one.
 * Reported where each attempt ends; tearing the hook down reports nothing.
 */
function reportJump(outcome: "landed" | "missing" | "left" | "unavailable"): void {
  void trackEvent("chat.reference.jumped", { via: "permalink", outcome })
}

export function useMessagePermalink({
  params,
  onConsumed,
  onUnresolved,
  lookup,
}: UseMessagePermalinkOptions): void {
  const parsed = parseMessagePermalink(params)
  // Primitives, so the effects below can depend on the target without a new
  // object identity re-arming the link on every render.
  const sessionId = parsed?.sessionId ?? null
  const messageId = parsed?.messageId ?? null

  const armedKeyRef = useRef<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [target, setTarget] = useState<{
    key: string
    navigation: Awaited<ReturnType<typeof resolveSessionLinkTarget>>
  } | null>(null)
  const resolvedTargetRef = useRef<typeof target>(null)
  useEffect(() => {
    resolvedTargetRef.current = null
    if (!sessionId || !messageId) return
    let cancelled = false
    let settled = false
    const initialActive = useChatStore.getState().activeSessionId
    const settle = (navigation: NonNullable<typeof target>["navigation"]) => {
      if (cancelled || settled) return
      settled = true
      // Do not reclaim focus after the user moved on during the metadata read.
      if (useChatStore.getState().activeSessionId !== initialActive) return
      const resolved = { key: `${sessionId}::${messageId}`, navigation }
      resolvedTargetRef.current = resolved
      setTarget(resolved)
    }
    const timer = setTimeout(() => settle(null), PERMALINK_HYDRATION_TIMEOUT_MS)
    void resolveSessionLinkTarget(sessionId, lookup).then(
      (navigation) => {
        clearTimeout(timer)
        settle(navigation)
      },
      () => {
        clearTimeout(timer)
        settle(null)
      }
    )
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [sessionId, messageId, lookup])
  // Held in a ref, and refreshed in an effect rather than during render, so
  // `disarm` can stay identity-stable: it is what the giving-up timer closes
  // over, and a new identity per render would rearm that timer endlessly.
  const onConsumedRef = useRef(onConsumed)
  const onUnresolvedRef = useRef(onUnresolved)
  useEffect(() => {
    onConsumedRef.current = onConsumed
    onUnresolvedRef.current = onUnresolved
  }, [onConsumed, onUnresolved])

  const isTracking = Boolean(sessionId && messageId)
  const jumpToMessage = useChatViewportStore((s) => (isTracking ? s.jumpToMessage : null))
  const asyncJump = useChatViewportStore((s) =>
    isTracking && sessionId ? s.sessionAsyncJumps[sessionId] : undefined
  )
  const locatingKeyRef = useRef<string | null>(null)
  // Gate subscriptions on `isTracking` so ordinary chat pages without a
  // permalink query never re-render on streaming message chunks.
  const hasTargetMessage = useChatStore((s) =>
    isTracking && messageId ? s.messages.some((m) => m.id === messageId) : false
  )
  const messagesLoading = useChatStore((s) => (isTracking ? s.messagesLoading : false))
  const activeSessionId = useChatStore((s) => (isTracking ? s.activeSessionId : null))

  const disarm = useCallback((consumed: boolean) => {
    armedKeyRef.current = null
    locatingKeyRef.current = null
    if (timerRef.current != null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!consumed) return
    const done = onConsumedRef.current
    if (done) done()
    else stripPermalinkParams()
  }, [])

  // Arm: focus the conversation and start the giving-up clock. Keyed so the
  // same link is never armed twice, and a different link re-arms.
  useEffect(() => {
    if (!sessionId || !messageId) return
    const key = `${sessionId}::${messageId}`
    if (target?.key !== key || target !== resolvedTargetRef.current) return
    const navigation = target.navigation
    if (!navigation) {
      disarm(true)
      reportJump("missing")
      onUnresolvedRef.current?.()
      return
    }
    if (armedKeyRef.current === key) return
    armedKeyRef.current = key
    if (!followSessionWorkspace(navigation.session)) {
      // The reason has been told: no second "this link leads nowhere".
      disarm(true)
      reportJump("unavailable")
      return
    }
    if (useChatStore.getState().activeSessionId !== navigation.sessionId) {
      useChatStore.getState().setActiveSession(navigation.sessionId)
    }
    if (navigation.asideId) {
      const controller = new AbortController()
      void revealSideChat(
        navigation.sessionId,
        navigation.asideId,
        messageId,
        controller.signal
      ).then(
        (landed) => {
          if (controller.signal.aborted) return
          disarm(true)
          reportJump(landed ? "landed" : "missing")
          if (!landed) onUnresolvedRef.current?.()
        },
        () => {
          if (controller.signal.aborted) return
          disarm(true)
          reportJump("unavailable")
          onUnresolvedRef.current?.()
        }
      )
      return () => {
        controller.abort()
        disarm(false)
      }
    }
    if (timerRef.current != null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      // The ceiling expiring means the row never arrived — a stale id, a
      // deleted conversation, a link from another device. Strip the params so
      // it cannot re-fire, but say why rather than just doing nothing.
      disarm(true)
      reportJump("unavailable")
      onUnresolvedRef.current?.()
    }, PERMALINK_HYDRATION_TIMEOUT_MS)
    return () => disarm(false)
  }, [sessionId, messageId, target, disarm])

  // Fire as soon as the linked message is actually on screen (or once a Host
  // timeline surface mounts and can page/expand to it asynchronously, F6).
  useEffect(() => {
    if (!sessionId || !messageId) return
    const key = `${sessionId}::${messageId}`
    if (armedKeyRef.current !== key) return
    if (target?.navigation?.asideId) return
    // Read fresh: `activeSessionId` from the subscription above is a render
    // behind the `setActiveSession` the arm effect just performed, so trusting
    // it here would disarm the link on the very first pass.
    const state = useChatStore.getState()
    if (state.activeSessionId !== sessionId) {
      // The user navigated elsewhere in the meantime. Dragging them back would
      // be worse than dropping the link.
      disarm(false)
      reportJump("left")
      return
    }
    const timelineMode = getSessionHistoryMode(sessionId) === "timeline"
    if (asyncJump && (timelineMode || !state.messages.some((m) => m.id === messageId))) {
      if (locatingKeyRef.current === key) return
      locatingKeyRef.current = key
      void asyncJump(messageId, { align: "center" }).then(
        (landed) => {
          if (armedKeyRef.current !== key) return
          if (useChatStore.getState().activeSessionId !== sessionId) {
            disarm(false)
            reportJump("left")
            return
          }
          disarm(true)
          reportJump(landed ? "landed" : "missing")
          if (!landed) onUnresolvedRef.current?.()
        },
        () => {
          if (armedKeyRef.current !== key) return
          disarm(true)
          reportJump("unavailable")
          onUnresolvedRef.current?.()
        }
      )
      return
    }
    if (timelineMode) return
    if (state.messagesLoading || !jumpToMessage) return
    // Wait for the ROW, not merely for `messagesLoading` to clear: the list is
    // what owns the jump, and it can only reach a message it renders.
    if (!state.messages.some((message) => message.id === messageId)) return

    return afterRowsPaint(() => {
      if (armedKeyRef.current !== key) return
      // Jump BEFORE disarming, so a refusal is still a refusal of a real attempt
      // (the row is in `messages` but the list would not take it).
      if (jumpToMessage(messageId, undefined, { align: "center" })) {
        disarm(true)
        reportJump("landed")
        return
      }
      // Consume on refusal too, exactly as the hydration ceiling does. Leaving
      // the query in place looks like it preserves a retry, but does the
      // opposite: re-pushing the identical URL is a router no-op, so nothing
      // re-renders and the arm effect's deps never change — the second
      // "Locate in conversation" for the same tab did nothing at all. Clearing it
      // makes the next push a genuine change the hook can observe.
      disarm(true)
      reportJump("unavailable")
      onUnresolvedRef.current?.()
    })
  }, [
    sessionId,
    messageId,
    target,
    activeSessionId,
    hasTargetMessage,
    messagesLoading,
    jumpToMessage,
    asyncJump,
    disarm,
  ])

  useEffect(() => () => disarm(false), [disarm])
}
