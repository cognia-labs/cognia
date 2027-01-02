/**
 * Generic sync-pull handler.
 *
 * Wraps the `_rpc/sync_pull` round-trip + Dexie apply step so each table
 * only has to provide its name + a typed table getter. The transport is
 * injected so tests can mock it cleanly.
 */

import type { Transport } from "@/lib/tauri/transport-types"
import type { Table } from "dexie"

import { yieldToMain } from "@/lib/utils/yield-to-main"
import { applyInSlices } from "../scheduling"
import type { SyncCursor, SyncDelta, SyncFailure, SyncOutcome, SyncableTable } from "../types"
import { PAGED_SYNC_TABLES, SNAPSHOT_MIRROR_TABLES } from "../types"

export interface SyncHandlerOptions<TRow extends { id: string }> {
  table: SyncableTable
  /** Returns the Dexie table to write into. Lazy so tests can inject. */
  getTable: () => Table<TRow, string>
  /** Optional row filter applied before the apply step (e.g. drop built-in rows). */
  rowFilter?: (row: TRow) => boolean
  /**
   * Optional override for how upsert rows are written. Defaults to
   * `getTable().bulkPut(rows)`. Used by the settings singleton to merge only
   * cross-platform fields onto the local row instead of clobbering it
   * (`handlers/app-settings.ts`). Deletes go through {@link applyDeletes}.
   *
   * Called once per slice (see {@link SYNC_APPLY_SLICE_SIZE}), never once per
   * page, so an override must be safe to run repeatedly over disjoint row sets
   * — every current one is (they write the rows they are handed, plus
   * idempotent housekeeping).
   */
  applyRows?: (rows: TRow[], assertCurrent: () => void) => Promise<void | SyncApplyHold>
  /**
   * Optional override for how tombstoned ids are removed. Defaults to
   * `getTable().bulkDelete(ids)`, which is right whenever the wire id IS the
   * local primary key and nothing else hangs off the row. A table whose rows
   * feed derived state (`sessionUsage` retracts them from its rollups), or
   * whose local key is not the wire id, removes them here, or `bulkDelete`
   * would leave the derived state counting them or delete nothing at all.
   *
   * Called once per slice, like {@link applyRows}.
   */
  applyDeletes?: (ids: string[], assertCurrent: () => void) => Promise<void>
  afterApply?: (
    rows: readonly TRow[],
    removed: readonly string[],
    assertCurrent: () => void
  ) => Promise<void>
  /** The other stores {@link applyDeletes} writes, for the transaction a rebuild calls it in. */
  relatedTables?: readonly string[]
  /** Override the write slice size (tests). */
  applySliceSize?: number
}

/**
 * What an {@link SyncHandlerOptions.applyRows} override reports when it did
 * not write some rows it was handed (a Bot installation with a relayed write
 * still in flight). The cursor stays below `deferredFrom`, the lowest cursor
 * watermark of a deferred row, so the next pull hands those rows back instead
 * of the table reporting them applied and moving past them for good. A held
 * pull ends its round, so a paged table does not fetch the same page again.
 */
export interface SyncApplyHold {
  deferred: number
  deferredFrom: number
}

/**
 * Rows written to Dexie per uninterruptible job.
 *
 * A page can be 500 rows of message JSON, and `bulkPut` serialises and
 * structured-clones the whole array in one go — a job the browser cannot
 * interrupt, and the shape of the freeze a first pairing used to produce.
 * Sliced, the same write becomes several jobs with a paint opportunity
 * between each; 200 keeps the per-slice transaction overhead negligible
 * against the work it lets the browser interleave.
 */
export const SYNC_APPLY_SLICE_SIZE = 200

/** A mirrored row's own time, which any local edit moves away from its stamp. */
function rowTime(row: object): number | undefined {
  const { updatedAt, importedAt, ts, createdAt } = row as Record<string, number | Date | undefined>
  const time = updatedAt ?? importedAt ?? ts ?? createdAt
  return time === undefined ? undefined : new Date(time).getTime()
}

// Replaying a failed page recovers wire tombstones, but an eviction computed
// during a rebuild vanishes from Dexie before the runtime can acknowledge it.
const pendingEvictions = new WeakMap<Set<string>, { table: object; ids: string[] }>()

/**
 * Free the unique values `rows` bring, where a copy of a row the Host no longer
 * has still holds one here: a project deleted there and a new one under its key.
 * Both reach this device in one page, and `bulkPut` refuses the new row, so the
 * table would fail on every pull from then on. A row made or edited here is not
 * ours to remove and keeps its value.
 */
async function releaseUniqueValues<TRow extends { id: string }>(
  table: Table<TRow, string>,
  rows: readonly TRow[],
  deletedIds: ReadonlySet<string>,
  remove: (ids: string[]) => Promise<void>
): Promise<void> {
  const keyPath = table.schema?.primKey.keyPath
  if (typeof keyPath !== "string") return
  const read = (row: TRow, path: string) => (row as Record<string, unknown>)[path]
  const released = new Set<string>()
  for (const index of table.schema.indexes) {
    if (!index.unique || index.multi || !index.keyPath) continue
    const paths = [index.keyPath].flat()
    const owners = new Map<string, unknown>()
    const values: string[] = []
    for (const row of rows) {
      const parts = paths.map((path) => read(row, path))
      if (parts.some((part) => part === undefined || part === null)) continue
      values.push((Array.isArray(index.keyPath) ? parts : parts[0]) as string)
      owners.set(JSON.stringify(parts), read(row, keyPath))
    }
    if (values.length === 0) continue
    for (const held of await table.where(index.name).anyOf(values).toArray()) {
      const id = String(read(held, keyPath))
      if (owners.get(JSON.stringify(paths.map((path) => read(held, path)))) === id) continue
      const { syncedFromHostAt } = held as TRow & { syncedFromHostAt?: number }
      const unchangedCopy = syncedFromHostAt !== undefined && syncedFromHostAt === rowTime(held)
      if (unchangedCopy || deletedIds.has(id)) released.add(id)
    }
  }
  if (released.size > 0) await remove([...released])
}

const SYNC_RPC = "sync_pull"
export const RETRIEVAL_CONTENT_PROTOCOL_VERSION = 1

/**
 * Safety cap on the pagination drain loop. Single-shot tables exit after one
 * pull (no `has_more`); paged tables loop once per page. A large backlog
 * stops with an incomplete outcome and a resumable checkpoint at this cap.
 * Non-advancing pages fail immediately below.
 */
const MAX_PAGES = 100

/**
 * Run a sync-pull + Dexie apply, draining all pages.
 *
 * Most tables return a single delta with no `has_more`, so this does exactly
 * one round-trip. Incremental message pulls and other paged tables set
 * `has_more` when a page filled to capacity; this loop keeps pulling with the
 * advanced cursor until the server stops setting it.
 *
 * Returns `{ ok: true, result }` on success, `{ ok: false, failure }`
 * otherwise. Never throws — the caller fans out across tables and renders
 * a per-table status row in the UI.
 */
export async function runSyncHandler<TRow extends { id: string }>(
  opts: SyncHandlerOptions<TRow>,
  transport: Transport,
  cursor: SyncCursor
): Promise<SyncOutcome> {
  let since = cursor.since
  let nextCursor = cursor.cursor
  let useCursor = PAGED_SYNC_TABLES.includes(opts.table) || nextCursor !== undefined
  let applied = 0
  const { rebuild } = cursor
  const result = () => ({
    table: opts.table,
    applied,
    nextSince: since,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  })
  const failure = (value: SyncFailure): SyncOutcome => ({
    ok: false,
    failure: {
      ...value,
      ...(since !== cursor.since || nextCursor !== cursor.cursor ? { progress: result() } : {}),
    },
  })

  let target: Table<TRow, string>
  try {
    cursor.assertCurrent?.()
    target = opts.getTable()
  } catch (error) {
    return failure(classifyTransportError(opts.table, error))
  }
  const assertCurrent = () => {
    cursor.assertCurrent?.()
    if (opts.getTable() !== target) throw new Error("Sync scope changed")
  }

  for (let page = 0; page < MAX_PAGES; page++) {
    let delta: SyncDelta<TRow>
    try {
      assertCurrent()
      const args = {
        table: opts.table,
        since,
        content_protocol_version: RETRIEVAL_CONTENT_PROTOCOL_VERSION,
        ...(useCursor ? { cursor: nextCursor ?? "" } : {}),
      }
      try {
        delta = await transport.call<SyncDelta<TRow>>(SYNC_RPC, args)
      } catch (error) {
        // Older strict contracts reject the additive cursor argument before
        // dispatch. Retry this read once without it, never discard a durable
        // composite cursor after a host downgrade.
        if (
          !useCursor ||
          !(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "contract_input_violation"
          )
        )
          throw error
        if (nextCursor !== undefined)
          throw new Error("upgrade_required: host does not support the saved sync cursor")
        useCursor = false
        const { cursor: _cursor, ...legacyArgs } = args
        assertCurrent()
        delta = await transport.call<SyncDelta<TRow>>(SYNC_RPC, legacyArgs)
      }
    } catch (err: unknown) {
      return failure(classifyTransportError(opts.table, err))
    }

    try {
      assertCurrent()
    } catch (error) {
      return failure(classifyTransportError(opts.table, error))
    }

    if (
      !delta ||
      !Array.isArray(delta.rows) ||
      !Array.isArray(delta.deleted_ids) ||
      !delta.deleted_ids.every((id) => typeof id === "string") ||
      !Number.isSafeInteger(delta.next_since) ||
      delta.next_since < 0 ||
      (delta.next_cursor !== undefined &&
        (typeof delta.next_cursor !== "string" || delta.next_cursor.length > 4096))
    ) {
      return failure({ table: opts.table, reason: "schema", message: "Invalid sync delta" })
    }
    if (nextCursor !== undefined && !delta.next_cursor) {
      return failure({
        table: opts.table,
        reason: "upgrade_required",
        message: "Host did not preserve the saved sync cursor",
      })
    }
    if (
      delta.has_more &&
      delta.next_since <= since &&
      (delta.next_cursor === undefined || delta.next_cursor === nextCursor)
    ) {
      return failure({
        table: opts.table,
        reason: "schema",
        message: "Sync page cursor did not advance",
      })
    }

    const filtered = opts.rowFilter ? delta.rows.filter(opts.rowFilter) : delta.rows
    let deferred = 0
    let deferredFrom: number | undefined

    try {
      const t = target
      const mirrored = SNAPSHOT_MIRROR_TABLES.has(opts.table)
      const sliceSize = opts.applySliceSize ?? SYNC_APPLY_SLICE_SIZE
      const deleteSlice =
        opts.applyDeletes ?? ((ids: string[]) => t.bulkDelete(ids).then(() => undefined))
      const deletedIds = new Set(delta.deleted_ids)
      const applySlice =
        opts.applyRows ??
        (async (rows: TRow[]) => {
          await releaseUniqueValues(t, rows, deletedIds, (ids) => deleteSlice(ids, assertCurrent))
          assertCurrent()
          await t.bulkPut(rows)
        })
      const upserts = mirrored
        ? filtered.map((row) => {
            const syncedFromHostAt = rowTime(row)
            return syncedFromHostAt === undefined ? row : { ...row, syncedFromHostAt }
          })
        : filtered
      await applyInSlices(upserts, sliceSize, async (slice) => {
        assertCurrent()
        const hold = await applySlice(slice as TRow[], assertCurrent)
        if (hold && hold.deferred > 0) {
          deferred += hold.deferred
          deferredFrom = Math.min(deferredFrom ?? hold.deferredFrom, hold.deferredFrom)
        }
        assertCurrent()
      })
      await applyInSlices(delta.deleted_ids, sliceSize, async (slice) => {
        assertCurrent()
        await deleteSlice(slice as string[], assertCurrent)
        assertCurrent()
      })
      let removed = delta.deleted_ids
      if (rebuild) {
        const key = t.schema.primKey.keyPath as string
        const keyOf = (row: object) => String((row as Record<string, unknown>)[key])
        for (const row of filtered) rebuild.add(keyOf(row))
        for (const id of delta.deleted_ids) rebuild.delete(id)
        if (!delta.has_more) {
          // Only an unchanged copy is ours to evict: a row without a stamp was
          // made here, and one whose time moved was edited here. Check and
          // remove in one transaction so an edit cannot land in between.
          const stores = [t, ...(opts.relatedTables ?? []).map((name) => t.db.table(name))]
          const pending = pendingEvictions.get(rebuild)
          const retry = pending?.table === t ? new Set(pending.ids) : undefined
          const evicted = await t.db.transaction("rw", stores, async () => {
            assertCurrent()
            const stale = await t
              .filter((row) => {
                retry?.delete(keyOf(row))
                const stamp = (row as TRow & { syncedFromHostAt?: number }).syncedFromHostAt
                return stamp !== undefined && stamp === rowTime(row) && !rebuild.has(keyOf(row))
              })
              .primaryKeys()
            if (stale.length) await deleteSlice(stale, assertCurrent)
            assertCurrent()
            return stale
          })
          applied += evicted.length
          if (opts.afterApply && (evicted.length || retry?.size)) {
            const ids = retry ? [...retry, ...evicted] : evicted
            pendingEvictions.set(rebuild, { table: t, ids })
            removed = [...new Set([...removed, ...ids])]
          }
        }
      }
      if (opts.afterApply && !deferred && (upserts.length || removed.length)) {
        assertCurrent()
        await opts.afterApply(upserts, removed, assertCurrent)
        assertCurrent()
      }
      if (rebuild && !delta.has_more && !deferred) pendingEvictions.delete(rebuild)
    } catch (err: unknown) {
      try {
        assertCurrent()
      } catch (error) {
        return failure(classifyTransportError(opts.table, error))
      }
      return failure({
        table: opts.table,
        reason: "schema",
        message: err instanceof Error ? err.message : String(err),
      })
    }

    applied += filtered.length - deferred + delta.deleted_ids.length
    if (deferredFrom !== undefined) {
      // Never past a deferred row, and never behind where this pull started.
      since = Math.max(since, Math.min(delta.next_since, deferredFrom - 1))
      return { ok: true, result: { ...result(), held: true } }
    }
    since = delta.next_since
    nextCursor = delta.next_cursor

    // Single-shot table, or the server has no more pages past the cursor.
    if (!delta.has_more) {
      return { ok: true, result: result() }
    }

    // A paged table drains as fast as the Host answers. Between pages is the
    // one point where the loop is guaranteed to hold nothing, so it is where
    // the thread goes back — otherwise a deep history is one unbroken run of
    // parse → write → request with no gap for a frame.
    await yieldToMain()
  }

  // Keep the applied checkpoint, but never report an unfinished drain as success.
  return failure({
    table: opts.table,
    reason: "transport",
    message: `Sync is incomplete after ${MAX_PAGES} pages; resume from the saved cursor`,
  })
}

/**
 * The two fields a `CompanionError` carries that matter here, read structurally
 * rather than by importing the class. `lib/tauri/transport-companion` imports
 * the sync registry, so naming the type here would close a cycle, and the RTC
 * transport raises its own error object with the same two fields anyway.
 */
function quotaRefusal(err: unknown): { retryAfterMs?: number } | null {
  if (!err || typeof err !== "object") return null
  const candidate = err as { code?: unknown; retryAfterMs?: unknown; message?: unknown }
  const message = typeof candidate.message === "string" ? candidate.message : ""
  const isQuota =
    candidate.code === "rate_limited" || candidate.code === "http_429" || /\b429\b/.test(message)
  if (!isQuota) return null
  return typeof candidate.retryAfterMs === "number" && Number.isFinite(candidate.retryAfterMs)
    ? { retryAfterMs: candidate.retryAfterMs }
    : {}
}

/**
 * Codes a transport raises when there is no host at all to answer:
 * `CompanionTransport` before a pairing exists, and the plain-browser
 * `WebStubTransport` (`lib/tauri/transport-web.ts`). Read structurally for the
 * same import-cycle reason as {@link quotaRefusal}.
 */
const NO_HOST_CODES: ReadonlySet<unknown> = new Set(["not_paired", "no_host_transport"])

function isNoHostRefusal(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    NO_HOST_CODES.has((err as { code?: unknown }).code)
  )
}

function classifyTransportError(table: SyncableTable, err: unknown): SyncFailure {
  const message = err instanceof Error ? err.message : String(err)
  // Before every other bucket: with no host, the pull never happened, so the
  // message is about this device, not about the table.
  if (isNoHostRefusal(err)) {
    return { table, reason: "no_host", message }
  }
  if (/upgrade_required/i.test(message)) {
    return { table, reason: "upgrade_required", message }
  }
  // Before the generic transport bucket: a quota refusal is the host declining
  // to answer yet, not this table failing.
  const quota = quotaRefusal(err)
  if (quota) {
    return {
      table,
      reason: "rate_limited",
      message,
      ...(quota.retryAfterMs === undefined ? {} : { retryAfterMs: quota.retryAfterMs }),
    }
  }
  // The Rust server rejects unknown RPCs with a 404 / "command not found"
  // response — surface as `not_implemented` so the orchestrator can mark
  // the table as "server doesn't ship sync_pull yet" rather than red.
  if (/not.found|unknown command|not implemented|404/i.test(message)) {
    return { table, reason: "not_implemented", message }
  }
  return { table, reason: "transport", message }
}
