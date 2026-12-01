"use client"

/**
 * Host-side push coverage for the companion sync protocol.
 *
 * `publishSyncInvalidate` has existed since ADR-0131, but only four writers
 * ever called it — the connector inbox relay's `messages`,
 * `conversationOverrides`, `connectorDrafts` and `outboundQueue` — plus
 * `workflowRuns` from the run-event publisher. The other twenty syncable
 * tables were pull-only in practice: a session created on the Host, a plan
 * approved, a memory written, a skill installed, an MCP server configured, a
 * template imported — none of it reached a paired client until that client
 * happened to run a sync for another reason (foreground, network up, a manual
 * "Sync now"). The data was *reachable*, so it looked wired; it just arrived
 * minutes late, or not until the user went looking.
 *
 * Closing that by hand would mean finding and editing every writer of twenty
 * tables and keeping the twenty-first honest forever. Dexie already offers the
 * one place all of them pass through: the table's own `creating` / `updating` /
 * `deleting` hooks. One subscription per table, derived from the protocol's own
 * table list, and a new syncable table cannot be added without this file
 * failing to compile.
 *
 * HOST-ONLY. Install it exactly where the sync source is installed — the
 * desktop sync-source provider and its headless twin — and nowhere else. On a
 * client these same tables are a *mirror*: every row is written by the sync
 * apply step, so hooks there would publish an invalidation for the data that
 * just arrived. `publishSyncInvalidate` additionally stands down whenever this
 * process is itself a thin client of a remote host
 * (`isRemoteHostActive()`), which covers the desktop-as-client case that the
 * install site alone cannot.
 *
 * Bursts are already handled downstream: `publishSyncInvalidate` coalesces to
 * one frame per table per 150 ms, and the client coalesces again at 100 ms, so
 * a streaming turn writing `messages` on every token still costs one
 * `sync_pull` per window.
 */

import { SYNC_TABLE_SOURCES } from "@/lib/data-governance/table-catalog"
import { getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import { loggers } from "@cognia/logging"
import type { Table } from "dexie"

import { publishSyncInvalidate } from "./host-invalidate"
import { SYNCABLE_TABLE_NAMES, type SyncableTable } from "./types"

const log = loggers.sync

export { SYNC_TABLE_SOURCES } from "@/lib/data-governance/table-catalog"

/**
 * Marker for pure notification-only Dexie table hooks that neither read nor
 * mutate rows inside the write transaction. Batch writers such as
 * `lib/collab/shared-chat-sync.ts` can keep using `bulkPut` when only
 * batch-safe subscribers are attached, while still firing every hook.
 */
export const BATCH_SAFE_DEXIE_HOOK = Symbol.for("cognia.dexie.batchSafeHook")

/** The Dexie surface this module needs — narrowed so tests can hand it a stub. */
interface HookableTable {
  hook(event: "creating" | "updating" | "deleting", handler: (...args: unknown[]) => void): unknown
}

interface HookRegistry {
  hook(event: "creating" | "updating" | "deleting"): {
    unsubscribe(handler: (...args: unknown[]) => void): void
  }
}

export interface HostTableInvalidationDeps {
  /** Resolve a Dexie table by name; defaults to the active account database. */
  getTable?: (name: string) => HookableTable | undefined
  /** Announce that a table changed; defaults to the coalescing publisher. */
  publish?: (table: SyncableTable) => void
}

const HOOK_EVENTS = ["creating", "updating", "deleting"] as const

let installed = false

/**
 * Subscribe to every syncable table's writes and announce them.
 *
 * Idempotent: a second install while one is live is a no-op that returns a
 * no-op teardown, so a provider that re-runs its effect cannot double-publish.
 * A table that is missing from the database (an older schema, a stubbed test
 * db) is skipped rather than throwing — one absent table must not cost the
 * other twenty-four their push.
 */
export function installHostTableInvalidation(deps: HostTableInvalidationDeps = {}): () => void {
  if (installed) return () => {}

  const resolveTable =
    deps.getTable ??
    ((name: string) => {
      const db = getDb() as unknown as Record<string, Table<unknown, unknown> | undefined>
      return db[name] as unknown as HookableTable | undefined
    })
  const publish = deps.publish ?? publishSyncInvalidate

  let teardowns: Array<() => void> = []

  const clearHooks = () => {
    for (const teardown of teardowns) teardown()
    teardowns = []
  }

  const attachHooks = () => {
    clearHooks()
    for (const table of SYNCABLE_TABLE_NAMES) {
      const sourceName = SYNC_TABLE_SOURCES[table]
      let source: HookableTable | undefined
      try {
        source = resolveTable(sourceName)
      } catch (error) {
        log.warn("host invalidation: table unavailable", {
          table,
          source: sourceName,
          error: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      if (!source || typeof source.hook !== "function") continue

      for (const event of HOOK_EVENTS) {
        // One handler identity per (table, event) so the unsubscribe below can
        // find it again — Dexie removes hooks by reference, not by name.
        const handler = () => {
          try {
            publish(table)
          } catch {
            // A push failure must never fail the write that triggered it.
          }
        }
        ;(handler as unknown as Record<symbol, unknown>)[BATCH_SAFE_DEXIE_HOOK] = true
        try {
          source.hook(event, handler)
        } catch (error) {
          log.warn("host invalidation: hook rejected", {
            table,
            event,
            error: error instanceof Error ? error.message : String(error),
          })
          continue
        }
        teardowns.push(() => {
          try {
            ;(source as unknown as HookRegistry).hook(event).unsubscribe(handler)
          } catch {
            // Teardown is best-effort; a closed database has already forgotten it.
          }
        })
      }
    }
  }

  attachHooks()
  // Account / runtime-target switches close the active CogniaDB singleton and
  // create a fresh instance on the next `getDb()`. Re-attach hooks so live
  // companion push invalidations do not silently stop until app restart.
  const unsubscribeDbChange =
    !deps.getTable && typeof onActiveDatabaseChange === "function"
      ? onActiveDatabaseChange(() => {
          if (!installed) return
          attachHooks()
        })
      : () => {}

  installed = true
  return () => {
    installed = false
    unsubscribeDbChange()
    clearHooks()
  }
}

/** Test-only — forget the singleton guard between cases. */
export function __resetHostTableInvalidationForTests(): void {
  installed = false
}
