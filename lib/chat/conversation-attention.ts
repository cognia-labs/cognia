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
 *
 * The person's own attention state (`sessionState`) takes rows back out: a
 * snooze holds any row out of the band until it ends, and "Mark handled"
 * clears an error that began before the mark. An approval or a question
 * leaves only when answered.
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
  /** When each erroring conversation's error began (the chat slice's `errorAt`). */
  errorAt?: ReadonlyMap<string, number>
  /** The person's attention state per conversation (`sessionState`). */
  states?: ReadonlyMap<string, ConversationAttentionState>
  /** The clock snoozes are judged by. */
  now?: number
}

/** The `sessionState` fields the band reads. */
export interface ConversationAttentionState {
  snoozedUntil?: number
  errorsHandledThrough?: number
}

export interface ConversationAttention {
  /** Conversations that need the person, with why, in a fixed reason order. */
  needsYou: ReadonlyMap<string, readonly NeedsYouReason[]>
  /** Conversations with a streaming turn that need nothing from the person. */
  working: ReadonlySet<string>
  /** Conversations the band would hold but a snooze keeps out. */
  snoozed: ReadonlySet<string>
  /** The earliest end among those snoozes: when the band must be judged again. */
  wakeAt: number | null
}

const REASON_ORDER: readonly NeedsYouReason[] = ["approval", "question", "elicitation", "error"]

export const NO_CONVERSATION_ATTENTION: ConversationAttention = Object.freeze({
  needsYou: new Map<string, readonly NeedsYouReason[]>(),
  working: new Set<string>(),
  snoozed: new Set<string>(),
  wakeAt: null,
})

/** Every conversation a signal names: the ids whose attention state matters. */
export function conversationAttentionCandidates(
  signals: Pick<
    ConversationAttentionSignals,
    "approvals" | "questions" | "elicitations" | "runStatus"
  >
): string[] {
  const ids = new Set<string>([...signals.approvals, ...signals.questions, ...signals.elicitations])
  for (const [id, status] of signals.runStatus) {
    if (status === "error" || status === "streaming") ids.add(id)
  }
  return [...ids].sort()
}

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
  for (const [id, status] of signals.runStatus) {
    if (status !== "error") continue
    const handledThrough = signals.states?.get(id)?.errorsHandledThrough
    if (handledThrough !== undefined && handledThrough >= (signals.errorAt?.get(id) ?? 0)) continue
    add(id, "error")
  }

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
  // A snooze takes any row out until it ends.
  const snoozed = new Set<string>()
  let wakeAt: number | null = null
  const now = signals.now ?? 0
  for (const id of [...needsYou.keys(), ...working]) {
    const until = signals.states?.get(id)?.snoozedUntil
    if (until === undefined || until <= now) continue
    snoozed.add(id)
    needsYou.delete(id)
    working.delete(id)
    wakeAt = wakeAt === null ? until : Math.min(wakeAt, until)
  }
  if (needsYou.size === 0 && working.size === 0 && snoozed.size === 0) {
    return NO_CONVERSATION_ATTENTION
  }
  return { needsYou, working, snoozed, wakeAt }
}

/** A row's part in the live band, for its menu (Snooze, Unsnooze, Mark handled). */
export interface ConversationRowAttention {
  /** In the band because a run ended in error: "Mark handled" applies. */
  errored: boolean
  /** Held out of the band by a snooze: "Unsnooze" applies, "Snooze" does not. */
  snoozed: boolean
}

const ERRORED: ConversationRowAttention = Object.freeze({ errored: true, snoozed: false })
const IN_BAND: ConversationRowAttention = Object.freeze({ errored: false, snoozed: false })
const SNOOZED: ConversationRowAttention = Object.freeze({ errored: false, snoozed: true })

/**
 * Each band row's {@link ConversationRowAttention}; rows outside the band and
 * not snoozed have none. Shared frozen values, so a memoized row sees the same
 * object until its part changes.
 */
export function conversationRowAttention(
  attention: ConversationAttention
): ReadonlyMap<string, ConversationRowAttention> {
  const rows = new Map<string, ConversationRowAttention>()
  for (const [id, reasons] of attention.needsYou) {
    rows.set(id, reasons.includes("error") ? ERRORED : IN_BAND)
  }
  for (const id of attention.working) rows.set(id, IN_BAND)
  for (const id of attention.snoozed) rows.set(id, SNOOZED)
  return rows
}
