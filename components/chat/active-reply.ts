/**
 * Which row of a transcript is the reply being written.
 *
 * Every surface that draws a running conversation asks this: to stream the row,
 * to keep it out of the measured list, to leave it out of a selection. It is
 * not the last row: a follow-up typed while the reply streams, or a notice the
 * run posts, lands below it. One definition, so a reply does not stop streaming
 * on one surface while another still draws it live.
 */

import type { UIMessage } from "ai"

import { readPetDelivery } from "@/lib/chat/pet-turns"
import { streamingReplyIndex } from "@/lib/chat/steer"
import { isCompactBoundaryMessage } from "./message-parts/compact-boundary-part"
import { isHookNoticeMessage } from "./message-parts/hook-notice-part"
import { isSessionNoticeMessage } from "./message-parts/session-notice-part"

/** Rows a list draws as markers between messages, not as messages someone sent. */
export function isTranscriptMarker(message: UIMessage): boolean {
  return (
    isCompactBoundaryMessage(message) ||
    isSessionNoticeMessage(message) ||
    isHookNoticeMessage(message) ||
    readPetDelivery((message as { metadata?: unknown }).metadata) !== null
  )
}

/**
 * The index of the reply being written, or -1 when no turn runs or the reply
 * has not started. Reads back from the end and stops at the first message, so
 * it costs the same however long the history is.
 */
export function activeReplyIndex(messages: readonly UIMessage[], status: string): number {
  return status === "streaming" || status === "awaiting_approval"
    ? streamingReplyIndex(messages, isTranscriptMarker)
    : -1
}
