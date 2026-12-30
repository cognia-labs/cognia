/**
 * Drawing a member agent's live reply beside the Host's timeline.
 *
 * The brain persists the reply about once a second while the live frames
 * (`live-frames.ts`) arrive every tenth of a second, so a timeline read during
 * the turn already holds an older copy of the same reply. The live reply wins
 * for that turn: the timeline keeps the turn's user side and drops its reply
 * previews, and the live tail draws the reply. A turn the timeline has not
 * read yet is drawn whole from the chat store's tail plus the live reply.
 */

import type { UIMessage } from "ai"
import type { TranscriptTimelineItem } from "@cognia/agent-config-types"

import { continuationRuntimeOf } from "@/lib/chat/continuation"
import { runMetadataOf } from "@/lib/chat/message-run-metadata"
import { steerMetaOf } from "@/lib/chat/steer"
import { turnAdmissionMetaOf } from "@/lib/chat/turn-admission"
import type { TranscriptLiveTurn } from "./live-frames"

/** Whether a timeline item is the turn that answers `userMessageId`. */
function isTurnOf(item: TranscriptTimelineItem, userMessageId: string): boolean {
  if (item.kind === "system") return false
  if (item.turnKey === `turn:${userMessageId}`) return true
  return item.kind === "completed-turn"
    ? item.userMessages.some((message) => message.id === userMessageId)
    : item.messages.some((message) => message.id === userMessageId)
}

/**
 * Whether the timeline holds the message `messageId`, as a turn's question or
 * one of its rows: a message a client sent has reached the Host's transcript.
 */
export function transcriptHasMessage(
  items: readonly TranscriptTimelineItem[],
  messageId: string
): boolean {
  return items.some((item) => isTurnOf(item, messageId))
}

/**
 * The rows of the chat store's newest turn, from its question on. A follow-up
 * sent into a running turn, or waiting behind it, is part of that turn until a
 * reply of its own comes after it.
 */
export function newestTurn(messages: UIMessage[]): UIMessage[] {
  let start = -1
  let answered = false
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === "assistant") answered = true
    if (message.role !== "user") continue
    start = index
    if (answered || !steerMetaOf(message.metadata)) break
  }
  return start < 0 ? messages.slice(-1) : messages.slice(start)
}

/**
 * Whether this page keeps a copy of the turn that says more than the Host's
 * until the Host's has the reply: an external agent answered it, or it was
 * sent to one and has no answer.
 */
export function isExternalTurn(turn: readonly UIMessage[]): boolean {
  if (turn.some((message) => runMetadataOf(message)?.providerId === "external")) return true
  const kind = continuationRuntimeOf(turn[0]?.metadata)?.kind
  return isUnsettledQuestion(turn[0]) && (kind === "external" || kind === "host")
}

/** Whether the question says that its turn failed, or that nobody knows how it ended. */
export function isUnsettledQuestion(question: UIMessage | undefined): boolean {
  const state = turnAdmissionMetaOf(question?.metadata)?.state
  return state === "failed" || state === "outcome_unknown"
}

/** How much of a turn the timeline has: not even its question, no reply yet, or its reply. */
export type TimelineHold = "nothing" | "question" | "reply"

export function timelineHoldOf(
  items: readonly TranscriptTimelineItem[],
  turn: readonly UIMessage[]
): TimelineHold {
  const reply = turn.findLast((message) => message.role === "assistant")
  const asked = turn.findLast((message) => message.role === "user")
  const holdsReply =
    reply !== undefined &&
    items.some((item) => {
      if (item.kind === "system") return false
      if (item.kind === "active-turn")
        return item.messages.some((message) => message.id === reply.id)
      if (item.finalResponse?.id === reply.id || item.visibleResult?.id === reply.id) return true
      // A reply that says nothing has no preview, only a detail to open.
      return (
        !item.finalResponse &&
        item.collapsed.exists &&
        asked !== undefined &&
        isTurnOf(item, asked.id)
      )
    })
  if (holdsReply) return "reply"
  return turn[0] && transcriptHasMessage(items, turn[0].id) ? "question" : "nothing"
}

function withoutReply(item: TranscriptTimelineItem, replyId: string): TranscriptTimelineItem {
  if (item.kind === "completed-turn") {
    const { finalResponse, visibleResult, ...rest } = item
    return {
      ...rest,
      ...(finalResponse && finalResponse.id !== replyId ? { finalResponse } : {}),
      ...(visibleResult && visibleResult.id !== replyId ? { visibleResult } : {}),
      // Its detail holds the same reply, older: not while it is drawn live.
      collapsed: { ...item.collapsed, exists: false },
    }
  }
  if (item.kind === "active-turn") {
    return { ...item, messages: item.messages.filter((message) => message.id !== replyId) }
  }
  return item
}

/**
 * The timeline without what the store's unfinished tail draws. A timeline read
 * during the turn already holds the rows the Host persisted so far (the
 * question, a partial reply) as a folded turn; drawn beside the tail, the turn
 * appeared twice. The tail is the newer copy, so the timeline gives up those
 * messages, and the turn itself once nothing else of it is left.
 */
function withoutTail(items: TranscriptTimelineItem[], tail: UIMessage[]): TranscriptTimelineItem[] {
  if (tail.length === 0) return items
  const drawn = new Set(tail.map((message) => message.id))
  let changed = false
  const kept: TranscriptTimelineItem[] = []
  for (const item of items) {
    const next = withoutMessages(item, drawn)
    if (next !== item) changed = true
    if (next) kept.push(next)
  }
  return changed ? kept : items
}

/** `item` minus the messages in `ids`; `null` when none of it remains. */
function withoutMessages(
  item: TranscriptTimelineItem,
  ids: ReadonlySet<string>
): TranscriptTimelineItem | null {
  if (item.kind === "system") return ids.has(item.message.id) ? null : item
  if (item.kind === "active-turn") {
    if (!item.messages.some((message) => ids.has(message.id))) return item
    const messages = item.messages.filter((message) => !ids.has(message.id))
    return messages.length > 0 ? { ...item, messages } : null
  }
  const covered =
    item.userMessages.some((message) => ids.has(message.id)) ||
    (item.finalResponse !== undefined && ids.has(item.finalResponse.id)) ||
    (item.visibleResult !== undefined && ids.has(item.visibleResult.id))
  if (!covered) return item
  const { finalResponse, visibleResult, ...rest } = item
  const userMessages = item.userMessages.filter((message) => !ids.has(message.id))
  const keepFinal = finalResponse && !ids.has(finalResponse.id) ? finalResponse : undefined
  const keepResult = visibleResult && !ids.has(visibleResult.id) ? visibleResult : undefined
  if (userMessages.length === 0 && !keepFinal && !keepResult) return null
  return {
    ...rest,
    userMessages,
    ...(keepFinal ? { finalResponse: keepFinal } : {}),
    ...(keepResult ? { visibleResult: keepResult } : {}),
    // Its detail holds the same rows, older: not while the tail draws them.
    collapsed: { ...item.collapsed, exists: false },
  }
}

export interface LiveTurnView {
  items: TranscriptTimelineItem[]
  liveMessages: UIMessage[]
}

/**
 * The timeline and live tail to draw. `tail` is the chat store's unfinished
 * tail (`useTranscriptTail`); `live` is the reply to draw, or `null`.
 */
export function withLiveTurn(input: {
  items: TranscriptTimelineItem[]
  tail: UIMessage[]
  live: TranscriptLiveTurn | null
}): LiveTurnView {
  const { items, tail, live } = input
  if (!live) return { items: withoutTail(items, tail), liveMessages: tail }
  const reply: UIMessage = { id: live.messageId, role: "assistant", parts: live.parts }
  const turn = items.findIndex((item) => isTurnOf(item, live.replyTo))
  if (turn >= 0) {
    return {
      items: items.map((item, index) =>
        index === turn ? withoutReply(item, live.messageId) : item
      ),
      liveMessages: [reply],
    }
  }
  return { items, liveMessages: withLiveReply(tail, live) }
}

/**
 * A message list with a live reply drawn in: in place of its stored copy
 * (whose other fields stay), or after the rest when nothing is stored yet.
 * Shared by the timeline's live tail above and a shared run's members, who
 * draw a flat list (ADR-0241).
 */
export function withLiveReply(messages: UIMessage[], live: TranscriptLiveTurn | null): UIMessage[] {
  if (!live) return messages
  const reply: UIMessage = { id: live.messageId, role: "assistant", parts: live.parts }
  return messages.some((message) => message.id === live.messageId)
    ? messages.map((message) =>
        message.id === live.messageId ? { ...message, ...reply } : message
      )
    : [...messages, reply]
}

/**
 * Whether a settled reply has been replaced by the timeline: the timeline has
 * read past the revision the brain had persisted before its final frame.
 * Without that revision, any timeline read after the settle counts.
 */
export function settledReplyCaughtUp(
  live: TranscriptLiveTurn,
  timelineRevision: number | null,
  revisionAtSettle: number | null
): boolean {
  if (live.state !== "settled" || timelineRevision === null) return false
  if (live.afterRevision !== undefined) return timelineRevision > live.afterRevision
  return revisionAtSettle !== null && timelineRevision !== revisionAtSettle
}

function textOf(message: UIMessage): string {
  return message.parts
    .flatMap((part) =>
      part.type === "text" && typeof (part as { text?: unknown }).text === "string"
        ? [(part as { text: string }).text]
        : []
    )
    .join("\n")
}

/**
 * The question a regenerate sends again: the last user message the view
 * draws, by id and the words it shows. The live tail is newer than the
 * timeline. `null` when the conversation has no question yet.
 */
export function lastUserMessageOf(view: LiveTurnView): { id: string; text: string } | null {
  for (let index = view.liveMessages.length - 1; index >= 0; index -= 1) {
    const message = view.liveMessages[index]
    if (message.role === "user") return { id: message.id, text: textOf(message) }
  }
  for (let index = view.items.length - 1; index >= 0; index -= 1) {
    const item = view.items[index]
    if (item.kind === "completed-turn") {
      const question = item.userMessages.at(-1)
      if (question) return { id: question.id, text: question.text ?? "" }
    } else if (item.kind === "active-turn") {
      const question = item.messages.findLast((message) => message.role === "user")
      if (question) return { id: question.id, text: textOf(question as unknown as UIMessage) }
    }
  }
  return null
}
