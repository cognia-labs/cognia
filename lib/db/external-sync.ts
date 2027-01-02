import { getDb } from "./schema"
import type {
  ExternalSyncMode,
  ExternalSyncSubscription,
  ExternalSyncTarget,
} from "@/lib/external-services/sync/types"

export interface ExternalSyncGeneration {
  id: string
  mode: ExternalSyncMode
  startedAt: number
  page?: string
  pages: number
  applied: number
  /** A terminal page has applied; retry finalization without refetching the scan. */
  terminalCursor?: string
}

export interface ExternalSyncCursorRow extends ExternalSyncTarget {
  cursor?: string
  committedAt?: number
  generation?: ExternalSyncGeneration
  /** The next run scans everything: the cursor was refused, or a full scan is owed. */
  invalidated?: boolean
  backoffUntil?: number
  failures: number
  lastErrorCode?: string
  lastSuccessAt?: number
  deferredOffline?: boolean
  subscription?: ExternalSyncSubscription
}

export interface ExternalSyncSeenRow {
  key: string
  generation: string
  itemId: string
}

export function getExternalSyncCursor(key: string): Promise<ExternalSyncCursorRow | undefined> {
  return getDb().externalSyncCursors.get(key)
}

export function listDeferredExternalSyncs(): Promise<ExternalSyncCursorRow[]> {
  return getDb()
    .externalSyncCursors.filter((row) => row.deferredOffline === true)
    .toArray()
}

export function listExternalSyncSubscriptions(): Promise<ExternalSyncCursorRow[]> {
  return getDb()
    .externalSyncCursors.filter((row) => row.subscription !== undefined)
    .toArray()
}

/** Where a generation keeps the page tokens it was given, beside the ids it saw. */
const pagesOf = (generation: string) => `${generation}:pages`

/** Forget what a generation saw: its items and its pages. */
export function deleteExternalSyncSeen(key: string, generation: string): Promise<number> {
  return getDb()
    .externalSyncSeen.where("[key+generation]")
    .anyOf([
      [key, generation],
      [key, pagesOf(generation)],
    ])
    .delete()
}

/** Remember a page token, so that a service that repeats one is noticed after a restart too. */
export async function addExternalSyncPage(
  key: string,
  generation: string,
  page: string
): Promise<void> {
  await getDb().externalSyncSeen.put({ key, generation: pagesOf(generation), itemId: page })
}

export async function hasExternalSyncPage(
  key: string,
  generation: string,
  page: string
): Promise<boolean> {
  return (await getDb().externalSyncSeen.get([key, pagesOf(generation), page])) !== undefined
}

/** Every page token of a generation, including those of its earlier runs. */
export async function listExternalSyncPages(key: string, generation: string): Promise<string[]> {
  const rows = await getDb()
    .externalSyncSeen.where("[key+generation]")
    .equals([key, pagesOf(generation)])
    .toArray()
  return rows.map((row) => row.itemId)
}

const SEEN_BATCH = 500

/** Which of `ids` the generation did not see, read in batches rather than as one set. */
export async function listUnseenExternalIds(
  key: string,
  generation: string,
  ids: readonly string[]
): Promise<string[]> {
  const unseen: string[] = []
  for (let from = 0; from < ids.length; from += SEEN_BATCH) {
    const batch = ids.slice(from, from + SEEN_BATCH)
    const rows = await getDb().externalSyncSeen.bulkGet(
      batch.map((id): [string, string, string] => [key, generation, id])
    )
    unseen.push(...batch.filter((_, index) => rows[index] === undefined))
  }
  return unseen
}
