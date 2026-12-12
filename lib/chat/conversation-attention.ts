/**
 * Which conversations need the person, and which are working (ADR-0270 §4).
 *
 * The conversation list lifts these into a live band above Pinned: "Needs
 * you" for a tool waiting for approval, an Agent question (`ask_user`), an
 * external elicitation, or a run that ended in error; "Working" for a turn
 * that is streaming. A finished but unread conversation is neither: it keeps
 * its unread badge where it is.
 *
 * The signals already exist per conversation (`useSessionNeedsYou`, the chat
 * run status); this is the list-wide view of the same facts, as plain sets
 * and maps so the list model and the rail's count read one answer. Pure: the
 * stores are read by `useConversationAttention`.
 */

import type { ChatStatus } from "@/stores/chat/chat-store"

export type NeedsYouReason = "approval" | "question" | "elicitation" | "error"

/** What the stores say, per conversation id. */
export interface ConversationAttentionSignals {
  /** Conversations with an approval still waiting (an interrupted one is not). */
  approvals: Iterable<string>
  /** Conversations an `ask_user` question is waiting in. */
  questions: Iterable<string>
  /** Conversations an external agent's elicitation is waiting in. */
  elicitations: Iterable<string>
  /** Each conversation's run status; idle ones may be left out. */
  runStatus: ReadonlyMap<string, ChatStatus>
}

export interface ConversationAttention {
  /** Conversations that need the person, with why, in a fixed reason order. */
  needsYou: ReadonlyMap<string, readonly NeedsYouReason[]>
  /** Conversations with a streaming turn that need nothing from the person. */
  working: ReadonlySet<string>
}

const REASON_ORDER: readonly NeedsYouReason[] = ["approval", "question", "elicitation", "error"]

export const NO_CONVERSATION_ATTENTION: ConversationAttention = Object.freeze({
  needsYou: new Map<string, readonly NeedsYouReason[]>(),
  working: new Set<string>(),
})

export function deriveConversationAttention(
  signals: ConversationAttentionSignals
): ConversationAttention {
  const reasons = new Map<string, Set<NeedsYouReason>>()
  const add = (id: string, reason: NeedsYouReason) => {
    const set = reasons.get(id)
    if (set) set.add(reason)
    else reasons.set(id, new Set([reason]))
  }
  for (const id of signals.approvals) add(id, "approval")
  for (const id of signals.questions) add(id, "question")
  for (const id of signals.elicitations) add(id, "elicitation")
  for (const [id, status] of signals.runStatus) if (status === "error") add(id, "error")

  const needsYou = new Map<string, readonly NeedsYouReason[]>()
  for (const [id, set] of reasons) {
    needsYou.set(
      id,
      REASON_ORDER.filter((reason) => set.has(reason))
    )
  }
  // A streaming turn that is also waiting on the person (a question asked
  // mid-turn) belongs to Needs you only: a row is never in both.
  const working = new Set<string>()
  for (const [id, status] of signals.runStatus) {
    if (status === "streaming" && !needsYou.has(id)) working.add(id)
  }
  if (needsYou.size === 0 && working.size === 0) return NO_CONVERSATION_ATTENTION
  return { needsYou, working }
}
