/**
 * Which messages a learner reads next, from its position in the conversation.
 *
 * Pure: no Dexie, no clock. The unit is an exchange, one or more messages from
 * the user and the replies to them, because a reply without its question, or a
 * question without its reply, teaches the wrong thing.
 */

import type { UIMessage } from "ai"
import { isAutomatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import type { LearningPosition } from "@/lib/db/learning-progress"
import { isOpenToolPart } from "@/lib/chat/phantom-run"
import { memoryTranscriptProse } from "@/lib/memory/write/project-transcript-text"

export interface LearningMessage {
  id: string
  role: string
  createdAt: number
  parts?: readonly unknown[]
}

export interface LearningTranscriptMessage extends LearningMessage {
  /** What the speaker wrote. Attached and generated context is left out. */
  text: string
  /** True when a person wrote it. An automation's prompt has the same role. */
  byPerson: boolean
  /** Holds the marks that keep a message to one person, which are read before any model sees it. */
  metadata: unknown
}

/** Stored messages as the learners read them. */
export function learningTranscript(messages: readonly UIMessage[]): LearningTranscriptMessage[] {
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    createdAt: Number((message.metadata as { createdAt?: number } | undefined)?.createdAt ?? 0),
    parts: message.parts,
    text: memoryTranscriptProse(message.parts),
    byPerson: message.role === "user" && !isAutomatedTurnMetadata(message.metadata),
    metadata: message.metadata,
  }))
}

export interface LearningExchange<T> {
  messages: T[]
  /** The messages just before it, already handled. For understanding only. */
  context: T[]
}

/** Messages shown in front of an exchange so "that one" still has a meaning. */
export const LEARNING_CONTEXT_MESSAGES = 2

/** The last reply that is finished: a tool call without its result ends the window before it. */
function lastFinishedReply(transcript: readonly LearningMessage[], before = Infinity): number {
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const message = transcript[index]!
    if (message.role !== "assistant" || message.createdAt >= before) continue
    if (!(message.parts ?? []).some(isOpenToolPart)) return index
  }
  return -1
}

/** The first of the user messages that the reply at `index` answers. */
function questionBefore(transcript: readonly LearningMessage[], index: number): number {
  let start = index
  while (start > 0 && transcript[start]!.role !== "user") start -= 1
  while (start > 0 && transcript[start - 1]!.role === "user") start -= 1
  return start
}

/**
 * Index of the first message after `position`, or the transcript's length when
 * there is none. Without a position, the start of the last exchange.
 */
export function firstUnread(
  transcript: readonly LearningMessage[],
  position: LearningPosition | undefined,
  end: number = transcript.length - 1
): number {
  if (!position) return questionBefore(transcript, end)
  const handled = position.lastMessageId
    ? transcript.findIndex((message) => message.id === position.lastMessageId)
    : -1
  if (handled >= 0) return handled + 1
  // The message is gone: an edit, a regenerated reply, a cut. What was sent up
  // to then is handled, except a question whose reply was replaced.
  const next = transcript.findIndex((message) => message.createdAt > position.lastMessageAt)
  if (next < 0) return transcript.length
  return transcript[next]!.role === "user" ? next : questionBefore(transcript, next)
}

export type LearningWindow<T> =
  | { ok: true; exchanges: LearningExchange<T>[] }
  /** The message the window was to end at is no longer in the conversation. */
  | { ok: false; code: "source_missing" }

/**
 * The exchanges after `position`, up to one message or else the last finished
 * reply. Without a position, the last exchange alone.
 */
export function learningWindow<T extends LearningMessage>(
  transcript: readonly T[],
  position: LearningPosition | undefined,
  until: { messageId?: string; before?: number } = {}
): LearningWindow<T> {
  const end = until.messageId
    ? transcript.findIndex((message) => message.id === until.messageId)
    : lastFinishedReply(transcript, until.before)
  if (end < 0) {
    return until.messageId ? { ok: false, code: "source_missing" } : { ok: true, exchanges: [] }
  }

  const exchanges: LearningExchange<T>[] = []
  let answered = true
  for (let index = firstUnread(transcript, position, end); index <= end; index += 1) {
    const message = transcript[index]!
    if (exchanges.length === 0 || (message.role === "user" && answered)) {
      exchanges.push({
        messages: [],
        context: transcript.slice(Math.max(0, index - LEARNING_CONTEXT_MESSAGES), index),
      })
      answered = false
    }
    exchanges.at(-1)!.messages.push(message)
    if (message.role === "assistant") answered = true
  }
  return { ok: true, exchanges }
}

/** The position just before `message`, for a learner that starts at it. */
export function positionBefore(
  transcript: readonly LearningMessage[],
  message: LearningMessage
): LearningPosition {
  const previous = transcript[transcript.findIndex((entry) => entry.id === message.id) - 1]
  return previous
    ? { lastMessageId: previous.id, lastMessageAt: previous.createdAt }
    : { lastMessageId: null, lastMessageAt: message.createdAt - 1 }
}
