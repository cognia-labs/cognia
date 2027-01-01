"use client"

import { mergeInboundMessagesForStream } from "@/lib/db/inbound-stored-parts"
import { persistStreamingMessages } from "@/lib/db/messages"
import { SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import { chatTurnPerformance } from "@/lib/perf/chat-turn-performance"
import { useChatStore } from "@/stores/chat"
import { loggers } from "@cognia/logging"

/**
 * The coalescers a chat turn streams through: one store commit a frame, and a
 * debounced checkpoint to the message table.
 */
export function createAgentChatCoalescing(persistDelayMs: number): SessionCoalescingRegistry {
  return new SessionCoalescingRegistry({
    onCommit: (sessionId, streamed) => {
      const chat = useChatStore.getState()
      const messages = mergeInboundMessagesForStream(
        streamed,
        chat.sessions[sessionId]?.messages ?? []
      )
      chat.replaceSessionMessages(sessionId, messages)
      // Stamp per-tool start/end times off the freshly-committed parts so the
      // Run Panel can show per-tool elapsed (no-op when nothing transitioned).
      useChatStore.getState().syncToolTimestamps?.(sessionId, messages)
      // The first visible text is measured after the store commit lands, and
      // only where the session has an open pane (audit UI01).
      if (chatTurnPerformance.awaitsFirstVisibleCommit(sessionId)) {
        chatTurnPerformance.markFirstTextCommitted(sessionId)
      }
    },
    onPersist: (sessionId, messages, options) =>
      void persistStreamingMessages(sessionId, messages, options).catch((error) =>
        loggers.chat.error("debounced persistStreamingMessages failed", error)
      ),
    persistDelayMs,
  })
}
