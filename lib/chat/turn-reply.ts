/**
 * Which assistant message a turn's result belongs to. A turn that failed before
 * it wrote anything has none: the last assistant message is then an earlier
 * turn's, and its usage, model and sources are not this turn's to change.
 */

import type { SDKMessage, SDKResultMessage } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"

import { isUndeliveredSteer } from "@/lib/chat/steer"

const lastAssistant = (messages: readonly UIMessage[]) =>
  messages.findLast((message) => message.role === "assistant")

/** Whether the event wrote into the turn's reply: text, reasoning or a tool call of its main loop. */
export function writesTurnReply(
  event: SDKMessage,
  before: readonly UIMessage[],
  after: readonly UIMessage[]
): boolean {
  return (
    (event.type === "assistant" || event.type === "stream_event") &&
    !event.parent_tool_use_id &&
    lastAssistant(before) !== lastAssistant(after)
  )
}

/**
 * The reply a result closes. `wrote` says whether the turn's own events wrote
 * one; a listener that joined late has not seen them, and takes the last
 * assistant message of a finished turn when nothing was asked after it.
 */
export function turnReplyOf(
  messages: readonly UIMessage[],
  { wrote, finished }: { wrote: boolean; finished: boolean }
): UIMessage | undefined {
  const reply = lastAssistant(messages)
  if (!reply || wrote) return reply
  const askedSince = messages
    .slice(messages.indexOf(reply) + 1)
    .some((message) => message.role === "user" && !isUndeliveredSteer(message))
  return finished && !askedSince ? reply : undefined
}

/** The ledger id of an attempt that spent without leaving a reply to file the spend under. */
export function unansweredTurnUsageId(
  result: SDKResultMessage,
  turnId: string | undefined,
  /** Attempts of the turn before this one. */
  fallbacks = 0
): string | undefined {
  return (result as { uuid?: string }).uuid ?? (turnId && `${turnId}:${fallbacks}`)
}
