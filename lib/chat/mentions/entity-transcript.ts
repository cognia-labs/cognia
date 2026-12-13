/**
 * Render another conversation into the text `@chat:` stages.
 *
 * Split out of `entity-sources.ts` so the registry stays free of message-part
 * knowledge, and so this can be unit-tested against parts without touching the
 * registry at all.
 *
 * Each message reads as `@msg:` reads it (`projectMessageBody`): newlines and
 * code fences intact, a sent context envelope noted, reasoning left out. Tool
 * calls stay (which tool, with what) but not what they returned — one file read
 * can be tens of KB, and `@msg:` is the way to reference an output. This used
 * to be the search projection, which collapses whitespace and silently cuts a
 * message at 8k characters: right for an index, wrong for text a model reasons
 * about — a code reply became one line and a long answer lost its end.
 */

import { truncationMarker } from "@/lib/docs-providers/limits"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import { MAX_ENTITY_SNAPSHOT_CHARS } from "./entity-sources"
import { projectMessageBody } from "./message-reference"

/**
 * Most messages included, newest-last.
 *
 * The TAIL, not the head: a conversation is referenced for where it got to, and
 * the opening exchange of a long session is the least useful part of it. The
 * cut is announced in the returned text so the model never reads a truncated
 * transcript as a complete one.
 */
export const MAX_TRANSCRIPT_MESSAGES = 40

/** Room kept for the line that says which messages are shown. */
const RANGE_NOTE_RESERVE = 240

interface TranscriptMessage {
  role: string
  parts: unknown
}

export interface FormatTranscriptOptions {
  /**
   * The caller read a bounded tail, so it knows a cut happened but not how big
   * it was. The note then omits the count rather than reporting the one
   * message the over-read happens to expose, which would understate the cut by
   * however many messages were never read.
   */
  earlierUnknown?: boolean
  /** Characters the whole text may take. Defaults to one record's snapshot. */
  budget?: number
}

/**
 * Format an already-loaded message list: the most recent whole messages that
 * fit, oldest first, with a note saying which part of the conversation it is.
 *
 * Filled from the newest message back, and stopped at the first one that does
 * not fit, so what is kept is always the latest unbroken run. The text used to
 * be joined oldest-first and then cut at the snapshot limit, so three long
 * messages pushed the conversation's last word — the conclusion it was
 * referenced for — out of the body. Only when the newest message alone is
 * longer than the budget is a message cut, and the cut is said.
 */
export function formatTranscript(
  messages: readonly TranscriptMessage[],
  { earlierUnknown = false, budget = MAX_ENTITY_SNAPSHOT_CHARS }: FormatTranscriptOptions = {}
): string | null {
  // A message that projects to nothing (a bare tool result, an image with no
  // alt) contributes an empty turn; skipping it keeps the transcript readable
  // rather than padding it with blank role labels.
  const blocks = messages.flatMap((message) => {
    const body = projectMessageBody(message.parts, { includeToolOutputs: false })
    return body ? [`${message.role}: ${body}`] : []
  })
  // Every message projected to nothing — a transcript of nothing but images or
  // tool results. Returning null makes the caller say the record is unreadable
  // instead of staging an empty chip that claims to carry a conversation.
  if (blocks.length === 0) return null

  const room = budget - RANGE_NOTE_RESERVE
  const kept: string[] = []
  let used = 0
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (kept.length === MAX_TRANSCRIPT_MESSAGES) break
    const block = blocks[index]!
    const cost = block.length + (kept.length > 0 ? 2 : 0)
    if (used + cost > room) {
      if (kept.length === 0) {
        // The newest message alone is longer than the whole snapshot: its
        // beginning, said to be cut, rather than nothing at all.
        const marker = (chars: number) => truncationMarker("this message", chars, "characters")
        const head = room - marker(room).length
        kept.push(block.slice(0, head) + marker(head))
      }
      break
    }
    kept.push(block)
    used += cost
  }
  kept.reverse()

  const omitted = blocks.length - kept.length
  const shown =
    kept.length === 1
      ? "only the most recent message is"
      : `only the most recent ${kept.length} are`
  const note = earlierUnknown
    ? `[Earlier messages of this conversation are not included — ${shown} shown.]`
    : omitted > 0
      ? `[Earlier ${omitted} message(s) of this conversation are not included — ${shown} shown.]`
      : null
  return note ? [note, ...kept].join("\n\n") : kept.join("\n\n")
}

/**
 * Load and format a session's transcript, or null when it has no readable body.
 *
 * Reads the TAIL only (`listRecentMessages`), not the whole conversation. The
 * previous `listMessages(sessionId)` pulled every row of the session *with its
 * `parts`* — a single tool result can be tens of KB — and then discarded all
 * but the last 40. One extra message is read only to learn that a cut
 * happened; it is not shown, and the exact size of the cut is unknowable
 * without counting the whole session, so the note is phrased for that.
 */
export async function getSessionTranscriptText(sessionId: string): Promise<string | null> {
  const { listRecentMessages } = await import("@/lib/db/messages")
  // A staged cross-conversation reference has no admitted consuming run yet.
  const { messages } = await preparePersonalHistory(
    undefined,
    (await listRecentMessages(sessionId, MAX_TRANSCRIPT_MESSAGES + 1)).map((message) => ({
      ...message,
      sessionId,
    }))
  )
  if (messages.length === 0) return null
  const earlierUnknown = messages.length > MAX_TRANSCRIPT_MESSAGES
  return formatTranscript(
    (earlierUnknown ? messages.slice(-MAX_TRANSCRIPT_MESSAGES) : messages).map((m) => ({
      role: m.role,
      parts: m.parts,
    })),
    { earlierUnknown }
  )
}
