import { SYNC_TABLE_SOURCES } from "@/lib/data-governance/table-catalog"
import type { CogniaDB } from "@/lib/db/schema"
import { recordTombstones } from "@/lib/db/tombstones"

import { PAGED_SYNC_TABLES, SYNCABLE_TABLE_NAMES, type SyncableTable } from "./types"

/**
 * Synced tables whose clients ask for rows by time alone, by the store they are
 * read from. Not `settings`, one row that is stamped on every write, and not
 * `memories`: its readers take a tombstone as proof of deletion.
 */
const TIME_CURSOR_TABLES: ReadonlyMap<string, SyncableTable> = new Map(
  SYNCABLE_TABLE_NAMES.filter(
    (table) => !PAGED_SYNC_TABLES.includes(table) && table !== "settings" && table !== "memories"
  ).map((table) => [SYNC_TABLE_SOURCES[table], table])
)

/**
 * Tell paired clients about rows a restore wrote back with the stamps they were
 * exported with. A client past those stamps never asks for them, so a plugin
 * deleted and then restored stayed deleted on it. The marker makes the next
 * pull read each id again, and an id whose row is live is sent as that row
 * (`readTableSnapshot`).
 *
 * Call it in the transaction that wrote the rows, with their primary keys.
 * Does nothing for a store no client pages by time.
 */
export async function announceRestoredRows(
  db: CogniaDB,
  source: string,
  ids: readonly string[]
): Promise<void> {
  const table = TIME_CURSOR_TABLES.get(source)
  if (table) await recordTombstones(table, [...new Set(ids)], Date.now(), undefined, db)
}
