import { useChatStore } from "@/stores/chat"

/**
 * Monotonic conversation navigation epoch incremented whenever the focused
 * conversation or split pane changes, plus a per-session counter incremented
 * whenever a session transitions in or out of `openSessionIds`.
 *
 * A pure state-equality snapshot allows an A → B → A round-trip to look
 * unchanged when a slow async reveal started in A resolves after returning to A.
 * Comparing the monotonic epoch ensures any intervening navigation invalidates
 * the stale lookup.
 */
let navigationEpoch = 0
let lastFocusSignature: string | null = null
let lastOpenSessions = new Set<string>()
const sessionMembershipEpoch = new Map<string, number>()
let subscribed = false

function focusSignature(state: ReturnType<typeof useChatStore.getState>): string {
  return `${state.activeSessionId ?? ""}\u0000${state.splitSessionId ?? ""}`
}

function syncNavigationEpochs(state: ReturnType<typeof useChatStore.getState>): void {
  const nextFocus = focusSignature(state)
  if (lastFocusSignature !== null && nextFocus !== lastFocusSignature) {
    navigationEpoch += 1
  }
  lastFocusSignature = nextFocus

  const nextOpen = new Set(state.openSessionIds)
  for (const id of lastOpenSessions) {
    if (!nextOpen.has(id)) {
      sessionMembershipEpoch.set(id, (sessionMembershipEpoch.get(id) ?? 0) + 1)
    }
  }
  for (const id of nextOpen) {
    if (!lastOpenSessions.has(id)) {
      sessionMembershipEpoch.set(id, (sessionMembershipEpoch.get(id) ?? 0) + 1)
    }
  }
  lastOpenSessions = nextOpen
}

function ensureNavigationTracking(): void {
  if (subscribed) return
  subscribed = true
  const initial = useChatStore.getState()
  lastFocusSignature = focusSignature(initial)
  lastOpenSessions = new Set(initial.openSessionIds)
  useChatStore.subscribe((state) => {
    syncNavigationEpochs(state)
  })
}

/**
 * Snapshot the conversation navigation a link click came from. The returned
 * check becomes permanently false once the focused conversation, the split
 * pane, or whether the clicked conversation is open changes — even if the user
 * later navigates back to the same conversation (A → B → A) — so an async
 * reveal that resolves after the user moved on is dropped instead of
 * repopulating the dock. A click from a secondary split pane stays current.
 */
export function captureChatNavigation(sessionId: string): () => boolean {
  ensureNavigationTracking()
  const state = useChatStore.getState()
  syncNavigationEpochs(state)
  const atClickEpoch = navigationEpoch
  const atClickFocus = focusSignature(state)
  const atClickOpen = state.openSessionIds.includes(sessionId)
  const atClickMembershipEpoch = sessionMembershipEpoch.get(sessionId) ?? 0
  return () => {
    const current = useChatStore.getState()
    syncNavigationEpochs(current)
    return (
      navigationEpoch === atClickEpoch &&
      focusSignature(current) === atClickFocus &&
      current.openSessionIds.includes(sessionId) === atClickOpen &&
      (sessionMembershipEpoch.get(sessionId) ?? 0) === atClickMembershipEpoch
    )
  }
}
