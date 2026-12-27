/**
 * How a host answers a companion sync pull for one table: the rows past the
 * client's cursor, the tombstones recorded since, and the cursor to send back.
 * The host's own readers (`./desktop-sync-source.ts`) and the readers modules
 * contribute (`./module-handlers.ts`) both build their delta here, so every
 * table folds tombstones and advances its cursor the same way.
 */

import { utf8ByteLength } from "@cognia/companion-client"

import { SYNC_TABLE_SOURCES } from "@/lib/data-governance/table-catalog"
import { getDb } from "@/lib/db/schema"
import { readTombstonesSinceInDb } from "@/lib/db/tombstones"
import type { SyncDelta, SyncableTable } from "./types"

type DeltaDb = ReturnType<typeof getDb>

/** A row as most tables store it: an id and an `updatedAt` / `createdAt` watermark. */
export interface UpdatedAtRow {
  id: string
  updatedAt?: number
  createdAt?: number
}

/** Rows one page of a paged reader carries, unless more share its last instant. */
export const DELTA_PAGE_ROWS = 500

/**
 * Encoded bytes one page of a paged reader carries, unless its first instant
 * alone is larger. A WebRTC message above 1 MiB is refused whole
 * (`RTC_MAX_MESSAGE_BYTES`), which a page has to stay well under.
 */
export const DELTA_PAGE_BYTES = 512 * 1024

export interface TableDeltaReader<R, W = R> {
  /**
   * The table's rows past the cursor. Runs inside the snapshot's transaction,
   * so it may read only this table. A paged reader may stop after `limit` rows
   * of its cursor order; the others are asked for everything.
   */
  read: (db: DeltaDb, limit: number) => Promise<R[]>
  /** Which stored rows this Host serves. Rows of others never move the cursor. */
  serves?: (row: R) => boolean
  /** A row's cursor watermark. Defaults to `updatedAt ?? createdAt`. */
  cursorOf?: (row: R) => number
  /** A row as it crosses. Defaults to the row as it is stored. */
  wire?: (row: R) => W
  /**
   * Send the rows in pages of at most this many, for a table that grows with
   * use. Leave it out where a client acts on a row missing from one response:
   * it reconciles a full snapshot, or predates the paged read
   * (`readHostTable` in `lib/remote-host/migration`).
   */
  pageRows?: number
  pageBytes?: number
}

/** How many of these rows, from the first, fit the byte budget as they cross. */
export function rowsWithinBytes(wireRows: readonly unknown[], maxBytes = DELTA_PAGE_BYTES): number {
  let count = 0
  for (let bytes = 0; count < wireRows.length; count++) {
    bytes += utf8ByteLength(JSON.stringify(wireRows[count]))
    if (bytes > maxBytes) break
  }
  return count
}

/** One page of a cursor walk: the stored rows it took, and the same rows as they cross. */
export interface WirePage<R, W> {
  rows: R[]
  wire: W[]
  /** The read holds rows past this page. */
  hasMore: boolean
}

/**
 * Cut what a cursor walk read to one page: at most `limit` rows, and only as
 * many as fit {@link DELTA_PAGE_BYTES} once projected. The walk continues after
 * `rows.at(-1)`, so a row left out is sent next and none is measured by its
 * stored size alone. A row larger than the budget goes out by itself: skipping
 * it would lose it, and the transport carries one that size.
 *
 * `project` must answer one row for each row, in order.
 */
export async function cutWirePage<R, W = R>(
  read: readonly R[],
  limit: number,
  project: (rows: R[]) => W[] | Promise<W[]> = (rows) => rows as unknown as W[]
): Promise<WirePage<R, W>> {
  const candidates = read.slice(0, limit)
  // What cannot fit as stored is not worth projecting for this page.
  const fitting = candidates.slice(0, Math.max(1, rowsWithinBytes(candidates)))
  const wire = await project(fitting)
  if (wire.length !== fitting.length) throw new Error("a sync projection changed the row count")
  const count = Math.min(wire.length, Math.max(1, rowsWithinBytes(wire)))
  return {
    rows: fitting.slice(0, count),
    wire: wire.slice(0, count),
    hasMore: read.length > count,
  }
}

export interface TableSnapshot<W> {
  rows: W[]
  deletedIds: string[]
  nextSince: number
  hasMore: boolean
}

/**
 * A table's rows past `since` and its tombstones as of one moment.
 *
 * Both advance one cursor, so they have to come from one transaction. Read
 * apart, a row deleted in between was sent as live and its tombstone dropped
 * as contradicted, while the cursor moved past both; a row rewritten in
 * between was skipped by a later deletion the same way.
 */
export async function readTableSnapshot<R, W = R>(
  table: SyncableTable,
  since: number,
  reader: TableDeltaReader<R, W>,
  db: DeltaDb = getDb()
): Promise<TableSnapshot<W>> {
  const store = db.table<R, string>(SYNC_TABLE_SOURCES[table])
  const keyOf = (row: R) => (row as Record<string, unknown>)[store.schema.primKey.keyPath as string]
  const cursorOf =
    reader.cursorOf ??
    ((row: R) => {
      const stamped = row as { updatedAt?: number; createdAt?: number }
      return Number(stamped.updatedAt ?? stamped.createdAt ?? 0)
    })
  const serves = reader.serves ?? (() => true)
  const wire = reader.wire ?? ((row: R) => row as unknown as W)
  return db.transaction("r", store, db.syncTombstones, async () => {
    const { rows, hasMore } =
      reader.pageRows === undefined
        ? { rows: (await reader.read(db, Infinity)).filter(serves), hasMore: false }
        : await readPage(db, { ...reader, serves, cursorOf, wire, pageRows: reader.pageRows })
    let nextSince = since
    for (const row of rows) nextSince = Math.max(nextSince, cursorOf(row))
    // A page may only acknowledge deletions up to where it ends.
    const tombstones = await readTombstonesSinceInDb(
      db,
      table,
      since,
      hasMore ? nextSince : undefined
    )
    // A tombstoned key can hold a live row again: a plugin reinstalled under
    // its manifest id, a backup restored with its original `updatedAt`. The
    // client applies rows before deletions, so it gets the row and no deletion.
    const live = new Set(rows.map(keyOf))
    const missing = tombstones.ids.filter((id) => !live.has(id))
    for (const row of missing.length ? await store.bulkGet(missing) : []) {
      if (row === undefined || !serves(row)) continue
      rows.push(row)
      live.add(keyOf(row))
    }
    return {
      rows: rows.map(wire),
      deletedIds: missing.filter((id) => !live.has(id)),
      nextSince: Math.max(nextSince, tombstones.maxDeletedAt),
      hasMore,
    }
  })
}

/**
 * One page that ends where an instant ends. A numeric cursor can only say
 * "after this millisecond", so rows sharing one are sent together: a page cut
 * inside it would never send the rest.
 */
async function readPage<R, W>(
  db: DeltaDb,
  reader: Required<Omit<TableDeltaReader<R, W>, "pageBytes">> & { pageBytes?: number }
): Promise<{ rows: R[]; hasMore: boolean }> {
  const { cursorOf, wire, pageRows, pageBytes = DELTA_PAGE_BYTES } = reader
  for (let limit = pageRows + 1; ; limit *= 2) {
    const read = await reader.read(db, limit)
    const complete = read.length < limit
    const rows = read.filter(reader.serves).sort((a, b) => cursorOf(a) - cursorOf(b))
    let end = rowsWithinBytes(rows.slice(0, pageRows).map(wire), pageBytes)
    if (end === rows.length) {
      if (complete) return { rows, hasMore: false }
      continue
    }
    const splitsInstant = (at: number) =>
      at > 0 && at < rows.length && cursorOf(rows[at - 1]) === cursorOf(rows[at])
    const limitedEnd = end
    while (splitsInstant(end)) end--
    if (end === 0) {
      // The first instant is over the limit by itself, so it goes out whole.
      end = Math.max(limitedEnd, 1)
      while (splitsInstant(end)) end++
    }
    if (end < rows.length) return { rows: rows.slice(0, end), hasMore: true }
    if (complete) return { rows, hasMore: false }
  }
}

/** {@link readTableSnapshot} as the answer to a pull. */
export async function readTableDelta<R, W = R>(
  table: SyncableTable,
  since: number,
  reader: TableDeltaReader<R, W> & {
    /** A projection that awaits more than this table. Runs after the snapshot's transaction. */
    project?: (rows: W[]) => Promise<W[]>
  }
): Promise<SyncDelta<W>> {
  const { rows, deletedIds, nextSince, hasMore } = await readTableSnapshot(table, since, reader)
  return {
    rows: reader.project ? await reader.project(rows) : rows,
    deleted_ids: deletedIds,
    next_since: nextSince,
    has_more: hasMore,
  }
}

/**
 * Drop every tombstoned id whose row is also in this delta. The rows are read
 * from the live table, so an id present there exists on the Host now: it was
 * deleted and then recreated inside one pull window. The client applies rows
 * before deletions, so sending both would delete the live row it had just
 * written.
 */
export function excludeLiveIds(
  rows: ReadonlyArray<{ id: string }>,
  deletedIds: readonly string[]
): string[] {
  const live = new Set(rows.map((row) => row.id))
  return deletedIds.filter((id) => !live.has(id))
}
