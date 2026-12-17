"use client"

import { useSyncExternalStore } from "react"

/**
 * Typed focus handoff from a chat surface (live run strip, interrupted
 * recovery bar, bottom toolbar usage popovers) to whichever inspector host is
 * currently mounted beside the conversation (desktop `ArtifactWorkspaceDock`
 * or mobile `ContextWorkbenchMobileDrawer`).
 *
 * Lives in the `chat` kernel (`dependsOn` direction: `artifact` → `chat`,
 * `context-workbench` → `chat`) so neither kernel surfaces nor
 * `context-workbench` ever introduce reverse imports into `artifact`
 * (ADR-0250 §14 G2), and embedded hosts without a dock (Workflow Editor,
 * Agent Builder) automatically observe `canInspect === false` and fall back
 * to bounded inline inspection.
 */
export type ConversationFocus =
  | { kind: "run-trace"; spanId?: string }
  | { kind: "tool-call"; callId?: string }
  | { kind: "session-usage" }

export type ConversationFocusHandler = (sessionId: string, focus: ConversationFocus) => void

const handlers: ConversationFocusHandler[] = []
const pendingBySession = new Map<string, ConversationFocus>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getHasHandlerSnapshot(): boolean {
  return handlers.length > 0
}

/**
 * Register the active conversation-focus receiver (called on mount by
 * `ArtifactWorkspaceDock`). Returns an idempotent disposer for unmount.
 */
export function registerConversationFocusHandler(handler: ConversationFocusHandler): () => void {
  handlers.push(handler)
  emit()
  let released = false
  return () => {
    if (released) return
    released = true
    const idx = handlers.lastIndexOf(handler)
    if (idx !== -1) {
      handlers.splice(idx, 1)
      emit()
    }
  }
}

/** True when a dock/drawer host is mounted and ready to receive focus handoffs. */
export function canInspectConversationFocus(): boolean {
  return handlers.length > 0
}

/** React hook subscribing to whether a dock/drawer inspector host is mounted. */
export function useCanInspectConversationFocus(): boolean {
  return useSyncExternalStore(subscribe, getHasHandlerSnapshot, () => false)
}

/**
 * Route a focus request to the most recently registered inspector host and
 * record the one-shot target for the receiving panel (e.g. `RunContextPanel`'s
 * Trace tab). Returns `false` when no host is mounted so callers can fall back
 * inline.
 */
export function inspectConversationFocus(sessionId: string, focus: ConversationFocus): boolean {
  const active = handlers[handlers.length - 1]
  if (!active) return false
  if (focus.kind === "run-trace" || focus.kind === "tool-call") {
    pendingBySession.set(sessionId, focus)
    emit()
  }
  active(sessionId, focus)
  return true
}

/** Subscribe to any unconsumed Trace/tool focus request for `sessionId`. */
export function usePendingConversationFocus(sessionId: string): ConversationFocus | null {
  return useSyncExternalStore(
    subscribe,
    () => pendingBySession.get(sessionId) ?? null,
    () => null
  )
}

/** Consume the pending focus request once the target panel has applied it. */
export function consumePendingConversationFocus(sessionId: string): void {
  if (!pendingBySession.has(sessionId)) return
  pendingBySession.delete(sessionId)
  emit()
}

/** Test-only helper to guarantee clean handler and pending state between cases. */
export function __resetConversationFocusForTesting(): void {
  handlers.length = 0
  pendingBySession.clear()
  emit()
}
