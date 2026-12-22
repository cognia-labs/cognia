/**
 * Where a live voice tool approval is shown: as a card in its conversation's
 * approval queue, the one the chat, the island and the pet card all read. The
 * policy and the waiting live in `./approval`; only this file knows the chat
 * store, loaded on first use so a caller that never asks does not pay for it.
 */

import type { PendingApproval } from "@cognia/agent-config-types"

export interface ShownRealtimeApproval {
  clear(): void
}

function clearIn(
  store: typeof import("@/stores/chat/chat-store"),
  sessionId: string,
  requestId: string
): void {
  try {
    store.useChatStore.getState().clearApproval(requestId, sessionId)
  } catch {
    // The chat session may already have been removed: no card is left to clear.
  }
}

/** Load the surface before asking, so a cancel during the load shows nothing. */
export async function openRealtimeApprovalSurface(): Promise<{
  show(approval: PendingApproval): ShownRealtimeApproval
}> {
  const store = await import("@/stores/chat/chat-store")
  return {
    show(approval) {
      const { sessionId, requestId } = approval
      const state = store.useChatStore.getState()
      // Preserve the chat slice's real status (`idle` for a voice-only call) so
      // clearing this approval does not flip an idle text chat to `streaming`
      // (AV08).
      const priorStatus =
        state.sessions?.[sessionId]?.status ??
        (state.activeSessionId === sessionId ? state.status : "idle")
      state.pushApproval(approval, {
        restoreStatus: priorStatus === "awaiting_approval" ? "idle" : (priorStatus ?? "idle"),
      })
      return { clear: () => clearIn(store, sessionId, requestId) }
    },
  }
}

/** Take down a card whose voice session is gone. */
export async function clearRealtimeApproval(sessionId: string, requestId: string): Promise<void> {
  clearIn(await import("@/stores/chat/chat-store"), sessionId, requestId)
}
