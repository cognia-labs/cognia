/**
 * Persistent cursor store for the companion sync orchestrator (Wave 4 / ADR-0026).
 *
 * `lib/sync/companion-sync.ts` holds an in-memory `Map<SyncableTable, SyncState>`
 * for hot reads on every sync iteration. This module is the durable backstop —
 * the orchestrator hydrates the map from `loadCursors()` once at boot and
 * fire-and-forgets `saveCursor()` on every success/failure. The Dexie write is
 * intentionally off the critical path so handler latency is unchanged.
 *
 * Cursors are scoped to a host (`serverKey`, v130). The table layout
 * (`&[serverKey+table], table, lastSyncAt, since`) is defined in
 * `lib/db/schema.ts`; `lastSyncAt` / `since` stay indexed for diagnostic
 * ordering ("which table is most stale?").
 */

import { companionCursorNamespace } from "@/lib/companion/credential-book/adapter"
import { getDb } from "@/lib/db/schema"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"

import type { SyncCursorRow, SyncableTable } from "./types"

/**
 * Which host these cursors belong to (ADR-0097).
 *
 * The key is the host's **cursor namespace** — `{accountNamespace}:{hostId}`
 * — not the device id it issued at pair time. Two things change with that:
 *
 *   • The same desktop reached from two local accounts no longer shares one
 *     watermark, so account A's pull cannot advance account B's cursor.
 *   • A *re-pair to the same host* keeps its watermark. `deviceId` is minted
 *     per pairing, so it used to read as a different host and forced a full
 *     re-pull of every table; `hostId` is stable across re-pairs.
 *
 * Unpaired clients get `""`, which is a real key: it keeps their (empty)
 * cursors from colliding with any host's, and the moment they pair, the key
 * changes and the sync orchestrator reconciles the mirror.
 */
export function currentHostCursorKey(): string {
  const config = loadCompanionConfig()
  return config ? companionCursorNamespace(config) : ""
}

export async function mirrorOwnership(db: ReturnType<typeof getDb>, serverKey: string) {
  const keys = await db.hostSyncCursors.toCollection().primaryKeys()
  if (keys.length === 0) return "unclaimed"
  return keys.every(([owner]) => owner === serverKey) ? "current" : "foreign"
}

/**
 * Load one host's persisted cursors into a map keyed by table name.
 *
 * Returns an empty map if Dexie is unavailable (SSR, tests with no DB) — the
 * orchestrator then falls back to `since: 0`, which matches pre-v44 behaviour
 * and is always safe: a full re-pull, never a watermark from somewhere else.
 */
export async function loadCursors(serverKey: string): Promise<Map<SyncableTable, SyncCursorRow>> {
  const map = new Map<SyncableTable, SyncCursorRow>()
  try {
    const rows = await getDb().hostSyncCursors.where("serverKey").equals(serverKey).toArray()
    for (const row of rows) {
      map.set(row.table, row)
    }
  } catch {
    // Dexie unavailable (no IndexedDB, schema not opened yet). Safe to
    // return empty — the orchestrator treats missing rows as `since: 0`.
  }
  return map
}

/**
 * Upsert a single cursor row. Fire-and-forget from the orchestrator's
 * success/failure branches so handler latency is unaffected. Failures here
 * (e.g. quota exhaustion) are swallowed — the next successful sync will
 * overwrite the row anyway, and the in-memory cursor remains correct for
 * the current session.
 */
export async function saveCursor(row: SyncCursorRow): Promise<void> {
  try {
    const db = getDb()
    if (row.table !== "plugins") {
      await db.hostSyncCursors.put(row)
      return
    }
    // The page transaction owns removals. A later watermark must not replace them.
    await db.transaction("rw", db.hostSyncCursors, async () => {
      const current = await db.hostSyncCursors.get([row.serverKey, row.table])
      await db.hostSyncCursors.put({ ...row, removedPluginIds: current?.removedPluginIds })
    })
  } catch {
    // Intentionally swallowed — see jsdoc.
  }
}

/**
 * Wipe every persisted cursor, for every host. Used by
 * `__resetSyncStateForTests` and by the "Resync from scratch" diagnostic.
 */
export async function clearCursors(): Promise<void> {
  try {
    await getDb().hostSyncCursors.clear()
  } catch {
    // Same rationale as `saveCursor` — non-fatal.
  }
}
