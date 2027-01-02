/**
 * External service synchronization engine with cursor tracking and lease locking.
 *
 * Coordinates full and incremental sync runs against external providers while
 * preventing concurrent runs via named locks and sync leases, handling
 * pagination, tombstones, backoff, and cancellation.
 */

import type { Table } from "dexie"
import { getDb } from "@/lib/db/schema"
import {
  addExternalSyncPage,
  deleteExternalSyncSeen,
  hasExternalSyncPage,
  listUnseenExternalIds,
  type ExternalSyncCursorRow,
  type ExternalSyncGeneration,
} from "@/lib/db/external-sync"
import { SyncLeaseLost } from "@/lib/db/sync-leases"
import { NamedLockUnavailable, withNamedLock } from "@/lib/locks/named-lock"
import { acquireSyncLease, type SyncLease } from "../sync-lease"
import {
  ExternalSyncCursorInvalid,
  ExternalSyncRateLimited,
  type ExternalSyncDriver,
  type ExternalSyncMode,
  type ExternalSyncOptions,
  type ExternalSyncOutcome,
  type ExternalSyncTarget,
} from "./types"

class SyncProtocolError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** A purged or replaced target must never be resurrected by a stale run. */
class ExternalSyncTargetRemoved extends Error {}

const activeRuns = new Map<string, Set<AbortController>>()
/** Return true if at least one external sync run is currently active for `key`. */
export function isExternalSyncRunning(key: string): boolean {
  return (activeRuns.get(key)?.size ?? 0) > 0
}
/** Abort all currently active external sync runs associated with `key`. */
export function abortExternalSyncRuns(key: string): void {
  for (const controller of activeRuns.get(key) ?? []) controller.abort()
}

/** Same bounded retry curve for sync failures and subscription renewal. */
export function externalSyncBackoff(failures: number, random: () => number = Math.random): number {
  return Math.round(
    Math.min(30_000 * 2 ** Math.min(30, failures - 1), 30 * 60_000) * (0.9 + 0.2 * random())
  )
}

const RATE_LIMITED = "rate-limited"
/** As long as a sync lease lives: by then its holder has finished, or has lost it. */
const BUSY_RETRY_MS = 30_000
/** A run that used up its page budget leaves the service alone this long before it goes on. */
const BUDGET_PAUSE_MS = 60_000

/** The service itself asked for the wait, so that not even a person's request shortens it. */
export function isRateLimited(
  row: Pick<ExternalSyncCursorRow, "backoffUntil" | "lastErrorCode">,
  now: number
): boolean {
  return (
    row.lastErrorCode === RATE_LIMITED && row.backoffUntil !== undefined && now < row.backoffUntil
  )
}

/** What the next run of a target does unless it is told otherwise. */
export function nextExternalSyncMode(
  row?: Pick<ExternalSyncCursorRow, "invalidated" | "generation" | "cursor">
): ExternalSyncMode {
  if (!row || row.invalidated) return "full"
  return row.generation?.mode ?? (row.cursor ? "incremental" : "full")
}

/** Execute a full or incremental external sync run for `target` using `driver`. */
export async function runExternalSync<Item>(
  target: ExternalSyncTarget,
  driver: ExternalSyncDriver<Item>,
  options: ExternalSyncOptions = {}
): Promise<ExternalSyncOutcome> {
  const db = getDb()
  const now = options.now ?? Date.now
  let mode: ExternalSyncMode = "full"
  let generation: ExternalSyncGeneration | undefined
  let tombstoned = 0
  const outcome = (
    status: ExternalSyncOutcome["status"],
    errorCode?: string,
    retryAt?: number
  ): ExternalSyncOutcome => ({
    status,
    mode,
    pages: generation?.pages ?? 0,
    applied: generation?.applied ?? 0,
    tombstoned,
    ...(errorCode ? { errorCode } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
  })
  const initial = await db.externalSyncCursors.get(target.key)
  const matchesTarget = (row: ExternalSyncCursorRow) =>
    row.owner === target.owner && row.connectionRef === target.connectionRef
  const updateCursor = async (patch: Partial<ExternalSyncCursorRow>) => {
    if (!(await db.externalSyncCursors.update(target.key, patch)))
      throw new ExternalSyncTargetRemoved()
  }
  const selectMode = (row?: ExternalSyncCursorRow): ExternalSyncMode =>
    options.mode === "full" || driver.fullScanOnly ? "full" : nextExternalSyncMode(row)
  /** A full scan that cannot run now is still owed, whoever runs next. */
  const owed = options.mode === "full" ? { invalidated: true } : {}
  mode = selectMode(initial)
  if (options.signal?.aborted) return outcome("cancelled")
  if (initial && !matchesTarget(initial)) return outcome("failed", "target-mismatch")
  if (
    (options.isOffline ?? (() => typeof navigator !== "undefined" && navigator.onLine === false))()
  ) {
    try {
      await db.transaction("rw", db.externalSyncCursors, async () => {
        const row = await db.externalSyncCursors.get(target.key)
        if (
          (initial && !row) ||
          (row && (!matchesTarget(row) || row.generation?.id !== initial?.generation?.id))
        )
          throw new ExternalSyncTargetRemoved()
        options.signal?.throwIfAborted()
        if (row) await updateCursor({ deferredOffline: true, ...owed })
        else await db.externalSyncCursors.add({ ...target, failures: 0, deferredOffline: true })
        options.signal?.throwIfAborted()
      })
    } catch (error) {
      if (error instanceof ExternalSyncTargetRemoved || options.signal?.aborted)
        return outcome("cancelled")
      throw error
    }
    return outcome("deferred-offline")
  }

  const run = async (
    lease?: SyncLease,
    assertHeld: () => void = () => {}
  ): Promise<ExternalSyncOutcome> => {
    const controller = new AbortController()
    const controllers = activeRuns.get(target.key) ?? new Set<AbortController>()
    controllers.add(controller)
    activeRuns.set(target.key, controllers)
    const abort = () => controller.abort()
    for (const signal of [options.signal, lease?.signal]) {
      if (signal?.aborted) abort()
      signal?.addEventListener("abort", abort, { once: true })
    }
    const signal = controller.signal
    const check = () => {
      signal.throwIfAborted()
      assertHeld()
    }
    const tables: Table[] = [db.externalSyncCursors, db.externalSyncSeen]
    let persisted = initial !== undefined
    let expectedGeneration = initial?.generation?.id
    const assertTarget = async (allowCreate = false) => {
      check()
      const current = await db.externalSyncCursors.get(target.key)
      check()
      if (
        (!current && !allowCreate) ||
        (current && (!matchesTarget(current) || current.generation?.id !== expectedGeneration))
      )
        throw new ExternalSyncTargetRemoved()
    }
    const commit = async <T>(task: () => Promise<T>, allowCreate = false): Promise<T> => {
      check()
      const guarded = async () => {
        // The existence, target identity and generation fence share the write transaction.
        await assertTarget(allowCreate)
        const result = await task()
        check()
        return result
      }
      return lease ? lease.commit(tables, guarded) : db.transaction("rw", tables, guarded)
    }
    let renewing = false
    const timer = lease
      ? setInterval(() => {
          if (renewing || signal.aborted) return
          renewing = true
          void lease
            .renew()
            .then((held) => {
              if (!held) abort()
            }, abort)
            .finally(() => {
              renewing = false
            })
        }, 10_000)
      : undefined
    try {
      const current = await db.externalSyncCursors.get(target.key)
      check()
      if ((persisted && !current) || (current && !matchesTarget(current)))
        throw new ExternalSyncTargetRemoved()
      let row = current ?? { ...target, failures: 0 }
      persisted = current !== undefined
      expectedGeneration = row.generation?.id
      mode = selectMode(row)
      generation = row.generation
      if (
        row.backoffUntil !== undefined &&
        now() < row.backoffUntil &&
        (options.mode !== "full" || isRateLimited(row, now()))
      ) {
        if (options.mode === "full") await commit(() => updateCursor(owed))
        return outcome("backoff", row.lastErrorCode, row.backoffUntil)
      }
      let invalidations = 0
      let fetchedPages = 0
      while (true) {
        // A checkpoint that lists its page tokens itself was written before they had
        // rows of their own. Nothing reads that list now, so its scan starts again.
        if (!generation || generation.mode !== mode || "pageTokens" in generation) {
          const previous = generation
          generation = { id: crypto.randomUUID(), mode, startedAt: now(), pages: 0, applied: 0 }
          const next = generation
          await commit(async () => {
            if (previous) await deleteExternalSyncSeen(target.key, previous.id)
            const existing = await db.externalSyncCursors.get(target.key)
            check()
            if (existing) await updateCursor({ generation: next })
            else await db.externalSyncCursors.add({ ...row, generation: next })
          }, !persisted)
          persisted = true
          expectedGeneration = next.id
        }
        const pending = generation
        while (pending.terminalCursor === undefined) {
          await assertTarget()
          let page
          try {
            page = await driver.fetchPage({
              mode,
              cursor: mode === "incremental" ? row.cursor : undefined,
              page: pending.page,
              signal,
            })
          } catch (error) {
            if (!(error instanceof ExternalSyncCursorInvalid)) throw error
            await commit(async () => {
              await deleteExternalSyncSeen(target.key, pending.id)
              await updateCursor({
                cursor: undefined,
                generation: undefined,
                invalidated: true,
              })
            })
            row = { ...row, cursor: undefined, generation: undefined, invalidated: true }
            generation = undefined
            expectedGeneration = undefined
            if (invalidations++ > 0) throw new SyncProtocolError("cursor-invalid")
            mode = "full"
            break
          }
          await assertTarget()
          if (
            page.nextPage !== undefined &&
            (await hasExternalSyncPage(target.key, pending.id, page.nextPage))
          )
            throw new SyncProtocolError("page-cursor-repeated")
          if (page.nextPage === undefined && !page.cursor)
            throw new SyncProtocolError("terminal-cursor-missing")
          const items = [...new Map(page.items.map((item) => [driver.itemId(item), item])).values()]
          await driver.applyPage(
            { items, deleted: [...new Set(page.deleted ?? [])] },
            { mode, generation: pending.id, signal }
          )
          check()
          const checkpoint: ExternalSyncGeneration = {
            ...pending,
            page: page.nextPage,
            pages: pending.pages + 1,
            applied: pending.applied + items.length,
            ...(page.nextPage === undefined ? { terminalCursor: page.cursor } : {}),
          }
          await commit(async () => {
            if (mode === "full" && items.length)
              await db.externalSyncSeen.bulkPut(
                items.map((item) => ({
                  key: target.key,
                  generation: pending.id,
                  itemId: driver.itemId(item),
                }))
              )
            if (page.nextPage !== undefined)
              await addExternalSyncPage(target.key, pending.id, page.nextPage)
            await updateCursor({ generation: checkpoint })
          })
          Object.assign(pending, checkpoint)
          fetchedPages += 1
          if (page.nextPage !== undefined && fetchedPages >= (driver.pageBudget ?? Infinity))
            return {
              ...outcome("completed", undefined, now() + BUDGET_PAUSE_MS),
              truncated: true,
            }
        }
        if (!generation) continue
        await assertTarget()
        if (mode === "full" && driver.listKnownIds && driver.tombstone) {
          const known = [...new Set(await driver.listKnownIds(signal))]
          check()
          const unseen = await listUnseenExternalIds(target.key, pending.id, known)
          await assertTarget()
          if (unseen.length) await driver.tombstone(unseen, { generation: pending.id, signal })
          check()
          tombstoned = unseen.length
        }
        await driver.complete?.({ generation: pending.id, signal })
        await assertTarget()
        await commit(async () => {
          await updateCursor({
            cursor: pending.terminalCursor,
            committedAt: now(),
            lastSuccessAt: now(),
            generation: undefined,
            // A full scan asked for while this run was incremental is still owed.
            ...(mode === "full" ? { invalidated: undefined } : {}),
            failures: 0,
            backoffUntil: undefined,
            lastErrorCode: undefined,
            deferredOffline: undefined,
          })
          await deleteExternalSyncSeen(target.key, pending.id)
        })
        const settled = await db.externalSyncCursors.get(target.key)
        return outcome("completed", undefined, settled?.invalidated ? now() : undefined)
      }
    } catch (error) {
      if (
        signal.aborted ||
        error instanceof ExternalSyncTargetRemoved ||
        error instanceof SyncLeaseLost ||
        (error instanceof Error && error.name === "AbortError")
      )
        return outcome("cancelled")
      const code =
        error instanceof ExternalSyncRateLimited
          ? RATE_LIMITED
          : error instanceof SyncProtocolError
            ? error.code
            : "sync-failed"
      let retryAt: number | undefined
      try {
        await commit(async () => {
          const current = await db.externalSyncCursors.get(target.key)
          if (!current) throw new ExternalSyncTargetRemoved()
          const failures = current.failures + 1
          const retry =
            error instanceof ExternalSyncRateLimited
              ? Math.max(
                  1000,
                  Math.min(
                    3_600_000,
                    Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 1000
                  )
                )
              : externalSyncBackoff(failures, options.random)
          const backoffUntil = now() + retry
          await updateCursor({ failures, backoffUntil, lastErrorCode: code })
          retryAt = backoffUntil
        })
      } catch (commitError) {
        if (
          signal.aborted ||
          commitError instanceof SyncLeaseLost ||
          commitError instanceof ExternalSyncTargetRemoved
        )
          return outcome("cancelled")
        // Storage failure cannot authorize advancing the cursor.
        retryAt = now() + externalSyncBackoff(1, options.random)
      }
      return outcome(error instanceof ExternalSyncRateLimited ? "backoff" : "failed", code, retryAt)
    } finally {
      clearInterval(timer)
      controllers.delete(controller)
      if (!controllers.size) activeRuns.delete(target.key)
      for (const input of [options.signal, lease?.signal])
        input?.removeEventListener("abort", abort)
    }
  }

  const busy = async (): Promise<ExternalSyncOutcome> => {
    if (options.mode === "full")
      await db.externalSyncCursors
        .where("key")
        .equals(target.key)
        .and(matchesTarget)
        .modify((row) => void Object.assign(row, owed))
    return outcome("busy", undefined, now() + BUSY_RETRY_MS)
  }
  if (target.connectionRef) {
    const lease = await acquireSyncLease(target.connectionRef, `sync:${target.key}`)
    if (!lease) return busy()
    try {
      return await run(lease)
    } finally {
      await lease.release()
    }
  }
  try {
    return await withNamedLock(
      `cognia-external-sync:${target.key}`,
      (held) => run(undefined, held),
      {
        ifAvailable: true,
        ...(typeof window === "undefined" ? { mode: "in-process" as const } : {}),
      }
    )
  } catch (error) {
    if (error instanceof NamedLockUnavailable) return busy()
    throw error
  }
}
