/**
 * The recordings the user has not finished, and nobody else will.
 *
 * A bundle on disk and a row in the database say different things: the bundle
 * holds what was recorded, the row what the user made of it. A crash can leave
 * either behind without the other, so both have to be asked.
 *
 * Nothing here is deleted or resumed on its own. The panel lists what this
 * returns and the user decides, one recording at a time.
 */

import type { SkillRecordingRow } from "@/lib/db/skill-recordings"
import type { InterruptReason, RecordingId, RecoverableBundle } from "./types"

export interface UnfinishedRecording {
  /** The row's id, or the bundle's own when there is no row for it. */
  id: RecordingId
  startedAt: number
  stepCount: number
  /** Empty for the whole desktop, and for steps that came from a conversation. */
  scopeSummary: string
  hasDraft: boolean
  interruptReason?: InterruptReason
}

function scopeOf(bundle: RecoverableBundle): string {
  return bundle.scopeKind === "desktop" ? "" : bundle.scopeSummary
}

/** Newest first. `rows` must be every row there is: a saved one claims its bundle too. */
export function unfinishedRecordings(
  rows: readonly SkillRecordingRow[],
  bundles: readonly RecoverableBundle[],
  liveId: RecordingId | undefined
): UnfinishedRecording[] {
  const onDisk = new Map(bundles.map((bundle) => [bundle.recordingId, bundle]))
  const claimed = new Set(rows.map((row) => row.bundleId))

  const fromRows = rows.flatMap((row): UnfinishedRecording[] => {
    const bundle = onDisk.get(row.bundleId)
    // Without its bundle a row has no steps left to review.
    if (row.status === "saved" || row.id === liveId || !(bundle || row.source)) return []
    return [
      {
        id: row.id,
        startedAt: row.createdAt,
        stepCount: bundle?.stepCount ?? row.stepCount,
        scopeSummary: bundle ? scopeOf(bundle) : "",
        hasDraft: row.draft !== undefined,
        interruptReason: row.interrupt?.reason,
      },
    ]
  })
  const unclaimed = bundles
    .filter((bundle) => bundle.recordingId !== liveId && !claimed.has(bundle.recordingId))
    .map((bundle) => ({
      id: bundle.recordingId,
      startedAt: bundle.startedAt,
      stepCount: bundle.stepCount,
      scopeSummary: scopeOf(bundle),
      hasDraft: false,
      interruptReason: bundle.interruptReason,
    }))
  return [...fromRows, ...unclaimed].sort((a, b) => b.startedAt - a.startedAt)
}
