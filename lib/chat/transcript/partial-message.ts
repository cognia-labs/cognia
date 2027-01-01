/**
 * A Host's timeline sends the beginning of a long message (ADR-0127). The
 * surface marks the row it draws from one, so nothing copies, quotes, edits or
 * resends the beginning as if it were the message, and asks the Host for the
 * rest. Pure.
 */

/** Where on a preview message's metadata the mark lives. */
export const TRANSCRIPT_PARTIAL_METADATA_KEY = "transcriptPartial"

/** Whether only the beginning of this message is here. */
export function isPartialTranscriptMessage(message: { metadata?: unknown }): boolean {
  const metadata = message.metadata as Record<string, unknown> | undefined
  return metadata?.[TRANSCRIPT_PARTIAL_METADATA_KEY] === true
}
