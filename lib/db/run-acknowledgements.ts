/**
 * Finished work the person has seen — Dexie table `runAcknowledgements`
 * (v284, ADR-0273 §8).
 *
 * A finished conversation has its own unread count. A workflow run, a
 * scheduled run, a Squad run or an external agent's turn has none, so it stays
 * unread until it is opened in the main window or cleared, which writes one row
 * here. Work counts as seen when its row is at least as new as its end: an
 * external session keeps one key across turns, and its next finished turn is
 * news again.
 *
 * The `tracking-since` row marks when the app first began to track this. Work
 * that ended before it is never unread, so an update does not greet the person
 * with a week of old runs.
 *
 * Local to this device: only the desktop shows it.
 */

import { getDb } from "./schema"

export interface RunAcknowledgementRow {
  /** {@link runWorkKey}, or {@link TRACKING_SINCE_KEY}. */
  key: string
  acknowledgedAt: number
}

/** What finished: the first half of an acknowledgement's key. */
export type RunWorkOrigin = "workflow" | "scheduled" | "squad" | "external"

export const TRACKING_SINCE_KEY = "tracking-since"

/** Longer than unread work is shown, so nothing seen comes back as unread. */
export const RUN_ACKNOWLEDGEMENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export function runWorkKey(origin: RunWorkOrigin, runId: string): string {
  return `${origin}:${runId}`
}

/** What has been seen, and since when unseen work is tracked. */
export interface RunAcknowledgements {
  /** Null until {@link startRunAcknowledgements} ran once. */
  trackingSince: number | null
  /** When each key was last acknowledged. */
  at: ReadonlyMap<string, number>
}

export async function readRunAcknowledgements(): Promise<RunAcknowledgements> {
  const at = new Map<string, number>()
  let trackingSince: number | null = null
  for (const row of await getDb().runAcknowledgements.toArray()) {
    if (row.key === TRACKING_SINCE_KEY) trackingSince = row.acknowledgedAt
    else at.set(row.key, row.acknowledgedAt)
  }
  return { trackingSince, at }
}

/** Begin tracking, once per database. */
export async function startRunAcknowledgements(now = Date.now()): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.runAcknowledgements, async () => {
    if (await db.runAcknowledgements.get(TRACKING_SINCE_KEY)) return
    await db.runAcknowledgements.put({ key: TRACKING_SINCE_KEY, acknowledgedAt: now })
  })
}

/** Mark finished work as seen, and drop acknowledgements past their retention. */
export async function acknowledgeRuns(keys: readonly string[], now = Date.now()): Promise<void> {
  if (keys.length === 0) return
  const db = getDb()
  await db.transaction("rw", db.runAcknowledgements, async () => {
    await db.runAcknowledgements
      .where("acknowledgedAt")
      .below(now - RUN_ACKNOWLEDGEMENT_RETENTION_MS)
      .and((row) => row.key !== TRACKING_SINCE_KEY)
      .delete()
    await db.runAcknowledgements.bulkPut(keys.map((key) => ({ key, acknowledgedAt: now })))
  })
}
