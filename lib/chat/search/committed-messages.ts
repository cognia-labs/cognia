import type { UIMessage } from "ai"

// Store-free so database reads and writes can establish the baseline without
// importing the renderer store. The chat adapter replaces edited objects.
const committed = new WeakMap<UIMessage, string>()

export function noteCommittedMessage(sessionId: string, message: UIMessage): UIMessage {
  committed.set(message, sessionId)
  return message
}

export function isCommittedMessage(sessionId: string, message: UIMessage): boolean {
  return committed.get(message) === sessionId
}
