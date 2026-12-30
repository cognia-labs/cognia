/**
 * Which messages a queued mining job covers.
 *
 * A job stores where its window starts and ends, never what the messages say,
 * so the worker finds them again when it runs. They are found by id: a count
 * alone would read the wrong messages once an edit or a regenerated reply
 * leaves the conversation at the same length.
 *
 * The count at the end of the dedupe key is used only for a job without a
 * checkpoint, which a backup can leave behind.
 *
 * Pure: no Dexie, no I/O. The worker maps the returned failure codes onto its
 * own terminal/retryable error classes.
 */

import type { MemoryJob } from "@cognia/memory/types"

/** Minimum shape this module needs from a transcript entry. */
export interface TranscriptWindowEntry {
  id?: string
  role: string
  text: string
}

export type TranscriptWindowFailureCode =
  /** A window endpoint no longer exists — the messages are gone, replay is meaningless. */
  | "source_missing"
  /** The window still resolves but spans a different number of messages than at enqueue time. */
  | "snapshot_changed"
  /** Neither a checkpoint nor a parsable legacy count — nothing to slice by. */
  | "transcript_checkpoint_unavailable"

export type TranscriptWindowResolution<T> =
  | {
      ok: true
      transcript: T[]
      /** Set when the session advanced past the checkpoint but the window verified intact. */
      resultCode?: "revision_advanced_window_intact"
    }
  | { ok: false; code: TranscriptWindowFailureCode; terminal: boolean }

/** Legacy path: the trailing `:<n>` of the dedupe key is the prefix length. */
export function legacyTranscriptCheckpoint(dedupeKey: string): number | undefined {
  const match = dedupeKey.match(/:(\d+)$/)
  if (!match) return undefined
  const length = Number(match[1])
  return Number.isSafeInteger(length) && length > 0 ? length : undefined
}

/**
 * Resolve the transcript slice a job was enqueued for.
 *
 * `sessionTranscriptRevision` drift is a SOFT signal: it only triggers the id +
 * count verification below. Treating drift as fatal would discard the majority
 * of valid jobs, because a metadata patch bumps the revision without touching a
 * single character of any message.
 */
export function resolveJobTranscriptWindow<T extends TranscriptWindowEntry>(
  job: Pick<MemoryJob, "dedupeKey" | "checkpoint">,
  fullTranscript: readonly T[],
  sessionTranscriptRevision: number | undefined
): TranscriptWindowResolution<T> {
  const checkpoint = job.checkpoint
  if (checkpoint) {
    const firstIndex = fullTranscript.findIndex((entry) => entry.id === checkpoint.firstMessageId)
    if (firstIndex < 0) return { ok: false, code: "source_missing", terminal: true }
    const lastIndex = fullTranscript.findIndex(
      (entry, index) => index >= firstIndex && entry.id === checkpoint.lastMessageId
    )
    if (lastIndex < 0) return { ok: false, code: "source_missing", terminal: true }

    const window = fullTranscript.slice(firstIndex, lastIndex + 1)
    if (window.length !== checkpoint.messageCount) {
      return { ok: false, code: "snapshot_changed", terminal: true }
    }
    const drifted =
      sessionTranscriptRevision !== undefined &&
      sessionTranscriptRevision !== checkpoint.transcriptRevision
    return drifted
      ? { ok: true, transcript: window, resultCode: "revision_advanced_window_intact" }
      : { ok: true, transcript: window }
  }

  const length = legacyTranscriptCheckpoint(job.dedupeKey)
  if (length === undefined || length > fullTranscript.length) {
    // Retryable, not terminal: the tail may simply not have been persisted yet.
    return { ok: false, code: "transcript_checkpoint_unavailable", terminal: false }
  }
  return { ok: true, transcript: fullTranscript.slice(0, length) }
}
