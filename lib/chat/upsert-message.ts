/**
 * Write one message into a conversation from outside its page. On disk as one
 * row, and in memory only where the conversation is loaded: writing into a
 * slice that is not would create one holding just this message.
 */

import type { UIMessage } from "ai"

import { commitMessageDelta } from "@/lib/db/messages"
import { useChatStore } from "@/stores/chat"

export async function upsertConversationMessage(
  sessionId: string,
  message: UIMessage
): Promise<void> {
  const store = useChatStore.getState()
  if (store.sessions[sessionId] || store.activeSessionId === sessionId) {
    store.upsertSessionMessages(sessionId, [message])
  }
  await commitMessageDelta(sessionId, { upserts: [message] })
}
