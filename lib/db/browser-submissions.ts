/**
 * Browser Companion submission side-notes — Dexie table `browserSubmissions`
 * (v199).
 *
 * Not the submission itself. The durable record of the work is the
 * `WorkSubmission` ledger plus the session it created; this table is the small
 * amount the side panel needs that neither of those can answer: which browser
 * device sent it, what capture mode the user picked, and which site it came
 * from. Deleting a row here does not delete a Cognia session.
 *
 * Every read is device-scoped. `browser.read-own` is not "read submissions" —
 * it is "read the ones this device made", so a second browser paired to the
 * same Host cannot enumerate the first one's history.
 *
 * Mechanical module — no network, no gating.
 */
import type { BrowserSubmissionRow } from "./browser-submissions-types"
import { getDb } from "./schema"

/**
 * How many rows one device keeps, besides those whose work is still going.
 *
 * The panel shows 20. Keeping a few multiples of that means a user can scroll
 * back through a week without the table growing without bound on a machine
 * that never opens the extension again.
 */
export const MAX_BROWSER_SUBMISSIONS_PER_DEVICE = 100

/**
 * How many rows the whole table keeps, across every device.
 *
 * The per-device cap alone does not bound the table: every re-pairing mints a
 * new device id, so a browser paired, reset and paired again for a year leaves
 * a hundred rows behind per identity with nothing ever reading them again.
 */
export const MAX_BROWSER_SUBMISSIONS_TOTAL = 1_000

/**
 * How long a row is kept at all.
 *
 * Ninety days: well past anything the panel's recent list or the append-target
 * catalogue would still offer, and short enough that a side note about a page
 * somebody captured does not outlive their memory of capturing it. The session
 * the row points at is not affected — it lives in Cognia, where the user
 * decides how long it stays.
 */
export const BROWSER_SUBMISSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1_000

export async function getBrowserSubmission(
  submissionId: string
): Promise<BrowserSubmissionRow | undefined> {
  return getDb().browserSubmissions.get(submissionId)
}

/**
 * One device's submissions, newest first; all it keeps unless `limit` says
 * fewer.
 *
 * `deviceId` is a parameter rather than an option with a default: a call that
 * forgets it would return every device's history, and a default would make
 * that the easy mistake to make.
 */
export async function listBrowserSubmissions(
  deviceId: string,
  limit = Number.POSITIVE_INFINITY
): Promise<BrowserSubmissionRow[]> {
  const rows = await getDb().browserSubmissions.where("deviceId").equals(deviceId).toArray()
  return rows
    .sort(
      (left, right) =>
        right.submittedAt - left.submittedAt || left.submissionId.localeCompare(right.submissionId)
    )
    .slice(0, Math.max(1, limit))
}

/** Every device's submissions sent after `since`, off the `submittedAt` index. */
export async function listBrowserSubmissionsSince(since: number): Promise<BrowserSubmissionRow[]> {
  return getDb().browserSubmissions.where("submittedAt").above(since).toArray()
}

/**
 * Every submission that started a conversation acting in its browser
 * (ADR-0228 §6), newest first — what rebinds those conversations to their
 * browsers after a restart.
 *
 * A scan rather than an index: the table is capped at
 * {@link MAX_BROWSER_SUBMISSIONS_TOTAL} rows and this runs once at startup.
 */
export async function listBrowserAgentSubmissions(
  targetId: string
): Promise<BrowserSubmissionRow[]> {
  const rows = await getDb()
    .browserSubmissions.filter((row) => row.targetId === targetId && Boolean(row.sessionId))
    .toArray()
  return rows.sort((left, right) => right.submittedAt - left.submittedAt)
}

export interface BrowserSubmissionRetention {
  now?: number
  /**
   * Which of these rows' work is still going. Those are kept whatever their
   * age or number: the row is the only thing the browser can follow or stop
   * that work by. Asked only about rows retention would otherwise drop.
   */
  liveIds: (rows: readonly BrowserSubmissionRow[]) => Promise<ReadonlySet<string>>
}

/**
 * Record a submission, and apply retention: this device's cap, then the age
 * ceiling and the table-wide cap.
 *
 * `put` rather than `add` so a replayed idempotent submission overwrites its
 * own row instead of throwing — the RPC layer replays the original receipt in
 * that case, and a constraint error here would turn a correct replay into a
 * failure.
 *
 * Retention runs here because this is the only writer: a separate sweep would
 * need a schedule, and a Host that is rarely open would rarely run it. The row
 * being written is never pruned by its own write, even when it is old — a
 * redrive rewrites a row with its original `submittedAt`, and deleting it
 * mid-redrive would lose the record the retry exists to finish.
 */
export async function putBrowserSubmission(
  row: BrowserSubmissionRow,
  retention: BrowserSubmissionRetention
): Promise<void> {
  await getDb().browserSubmissions.put(row)
  await applyRetention(retention, row)
}

/**
 * Apply the age ceiling and the table-wide cap, outside of a write.
 *
 * For a Host that has stopped receiving submissions altogether — the one case
 * the prune inside {@link putBrowserSubmission} never reaches. Answers how many
 * rows went.
 */
export async function pruneBrowserSubmissions(
  retention: BrowserSubmissionRetention
): Promise<number> {
  return applyRetention(retention)
}

/**
 * Drop what is past the caps and has settled.
 *
 * Whether work is still going lives in other tables, so the rows are chosen
 * first, asked about, and then deleted, rather than all in one transaction.
 * Nothing makes a settled row live again except its own redrive, which writes
 * the row and is kept by the same call.
 */
async function applyRetention(
  { now = Date.now(), liveIds }: BrowserSubmissionRetention,
  written?: BrowserSubmissionRow
): Promise<number> {
  const table = getDb().browserSubmissions
  const candidates = new Map<string, BrowserSubmissionRow>()
  const cutoff = now - BROWSER_SUBMISSION_MAX_AGE_MS
  for (const row of await table.where("submittedAt").below(cutoff).toArray()) {
    // A row redriven recently is not stale, whenever it was first submitted.
    if (Math.max(row.submittedAt, row.updatedAt) < cutoff) candidates.set(row.submissionId, row)
  }
  if (written) {
    const own = await listBrowserSubmissions(written.deviceId)
    for (const row of own.slice(MAX_BROWSER_SUBMISSIONS_PER_DEVICE)) {
      candidates.set(row.submissionId, row)
    }
  }
  const excess = (await table.count()) - candidates.size - MAX_BROWSER_SUBMISSIONS_TOTAL
  if (excess > 0) {
    const oldest = await table
      .orderBy("submittedAt")
      .filter((row) => !candidates.has(row.submissionId))
      .limit(excess)
      .toArray()
    for (const row of oldest) candidates.set(row.submissionId, row)
  }
  if (written) candidates.delete(written.submissionId)
  if (candidates.size === 0) return 0
  const live = await liveIds([...candidates.values()])
  const doomed = [...candidates.keys()].filter((submissionId) => !live.has(submissionId))
  await table.bulkDelete(doomed)
  return doomed.length
}

/**
 * Forget one device's history.
 *
 * Called by the Host's own control — Settings → Connectivity → Pairing →
 * Browser Companion → "Clear recorded submissions" — one device at a time.
 * NOT by the extension: its "Clear local data" forgets the panel's cached
 * appearance and last workspace in `chrome.storage.local`, and no RPC lets a
 * browser delete rows here. That is deliberate — a browser device holds
 * `browser.read-own`, not a right to rewrite the Host's record of what it sent.
 */
export async function clearBrowserSubmissions(deviceId: string): Promise<number> {
  return getDb().browserSubmissions.where("deviceId").equals(deviceId).delete()
}

/**
 * What this Host has recorded, in aggregate.
 *
 * Device ids rather than a count alone, because clearing is device-scoped and
 * must stay that way: `clearBrowserSubmissions` is the only delete a person
 * asks for, and a "clear everything" that reached past it would be a second,
 * unscoped delete path sitting next to the one the security model describes.
 * The caller iterates the ids instead. (Retention in `putBrowserSubmission`
 * also deletes, but only by age and count — never by a caller's choice.)
 */
export async function summarizeBrowserSubmissions(): Promise<{
  deviceIds: string[]
  total: number
}> {
  const rows = await getDb().browserSubmissions.toArray()
  return { deviceIds: [...new Set(rows.map((row) => row.deviceId))], total: rows.length }
}
