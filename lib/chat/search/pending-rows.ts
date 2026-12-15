/**
 * Search-text projections for the messages the idle indexer has not written yet.
 *
 * The index deliberately trails streaming writes, so the message a user is most
 * likely searching for — the one that just arrived — is the one Dexie does not
 * have. `searchChatHistory` scans these first and de-duplicates their ids
 * against the resident corpus.
 *
 * Lives here rather than inside `use-chat-history-search.ts` because it is not
 * hook state: it is shared by the sidebar's history search, global search
 * and the composer's `@msg:` source. It stays
 * OUT of `engine.ts` for the reason that module's `pendingRows` dep exists at
 * all — the engine is store-free, and a static import of the chat store there
 * would make every engine test mount one.
 */

import type { UIMessage } from "ai"

import { mentionAwareSearchText, type ChatSearchTextRow } from "@/lib/db/chat-search-text"
import { isCommittedMessage } from "./committed-messages"
import { canSearchCommittedMessages } from "./indexer"
import { useChatStore } from "@/stores/chat"

function createdAtOf(message: UIMessage): number {
  const value = (message.metadata as { createdAt?: unknown } | undefined)?.createdAt
  return typeof value === "number" && Number.isFinite(value) ? value : Date.now()
}

const projections = new WeakMap<UIMessage, ChatSearchTextRow>()
const changes = new WeakMap<readonly UIMessage[], { sessionId: string; messages: UIMessage[] }>()

function changedMessages(sessionId: string, messages: readonly UIMessage[]) {
  // A stable immutable slice can only lose pending entries as writes commit.
  // A different session writing must never send us back over this history.
  const cached = changes.get(messages)
  const candidates = cached?.sessionId === sessionId ? cached.messages : messages
  const pending = candidates.filter((message) => !isCommittedMessage(sessionId, message))
  changes.set(messages, { sessionId, messages: pending })
  return pending
}

/** Preserve loaded but not yet indexed history while the initial backfill runs. */
export function pendingSearchRows(indexed?: boolean): ChatSearchTextRow[] {
  const state = useChatStore.getState()
  const bySession = new Map<string, readonly UIMessage[]>()
  for (const [sessionId, slice] of Object.entries(state.sessions)) {
    bySession.set(sessionId, slice.messages)
  }
  if (state.activeSessionId) {
    bySession.set(state.activeSessionId, state.messages)
  }

  const rows: ChatSearchTextRow[] = []
  const seen = new Set<string>()
  for (const [sessionId, messages] of bySession) {
    const onlyChanges = indexed && canSearchCommittedMessages(sessionId)
    for (const message of onlyChanges ? changedMessages(sessionId, messages) : messages) {
      if (!message.id || seen.has(message.id)) continue
      seen.add(message.id)
      const cached = projections.get(message)
      if (cached?.sessionId === sessionId) {
        if (cached.text || indexed !== undefined) rows.push(cached)
        continue
      }
      const row = {
        messageId: message.id,
        sessionId,
        // Empty, not the real workspace: these rows never reach a
        // `[projectId+createdAt]` index — they are scanned in memory — and the
        // engine's workspace filter reads the SESSION, not the row.
        projectId: "",
        role: message.role,
        createdAt: createdAtOf(message),
        text: mentionAwareSearchText(message),
      }
      projections.set(message, row)
      // An edit that erased all text must still shadow a stale indexed match.
      if (row.text || indexed !== undefined) rows.push(row)
    }
  }
  return rows
}
