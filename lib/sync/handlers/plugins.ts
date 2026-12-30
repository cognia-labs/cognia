import { deriveCursorNamespace } from "@/lib/companion/credential-book/types"
import { listPlugins } from "@/lib/db/plugins"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { publishMirroredPluginRows } from "@/lib/plugin/core/mirrored-client"
import productProfile from "@/lib/plugin/distribution/product-profile.json"
import {
  getActiveRuntimeTargetContext,
  getRuntimeTargetContextRevision,
} from "@/lib/runtime/runtime-target-context"
import { getCompanionConfigGeneration } from "@/lib/tauri/transport-companion"
import type { Transport } from "@/lib/tauri/transport-types"
import type { PluginRow } from "@/lib/db/plugin-types"

import { currentHostCursorKey, mirrorOwnership } from "../cursor-store"
import type { SyncCursor, SyncOutcome } from "../types"
import { runSyncHandler } from "./base"

const localViewers = new Set(productProfile.browser.map(({ id }) => id))

function capturePluginMirror(operation: "snapshot" | "pull") {
  const database = captureDatabaseScope()
  const revision = getRuntimeTargetContextRevision()
  const generation = getCompanionConfigGeneration()
  const target = getActiveRuntimeTargetContext()
  const pairedKey = currentHostCursorKey()
  const serverKey =
    pairedKey ||
    (target
      ? deriveCursorNamespace({ accountNamespace: target.accountId, hostId: target.targetId })
      : "")
  const assertCurrent = () => {
    database.assertActive()
    if (revision !== getRuntimeTargetContextRevision()) throw new Error("Sync scope changed")
    const current = getCompanionConfigGeneration()
    if (current === generation) return
    // Only a local snapshot can span the first pairing hydration of its already selected Host.
    if (
      operation === "snapshot" &&
      !pairedKey &&
      target &&
      current === generation + 1 &&
      currentHostCursorKey() === serverKey
    ) {
      return
    }
    throw new Error("Sync scope changed")
  }
  return { serverKey, assertCurrent }
}

export async function readMirroredPluginSnapshot() {
  const { serverKey, assertCurrent } = capturePluginMirror("snapshot")
  const db = getDb()
  return db.transaction("r", db.plugins, db.hostSyncCursors, async () => {
    assertCurrent()
    const [rows, ownership, cursor] = await Promise.all([
      listPlugins(),
      mirrorOwnership(db, serverKey),
      db.hostSyncCursors.get([serverKey, "plugins"]),
    ])
    assertCurrent()
    // A shared database can still hold the previous Host's mirror until its first pull.
    if (ownership === "foreign") {
      return { rows: [], removed: [], assertCurrent }
    }
    return { rows, removed: cursor?.removedPluginIds ?? [], assertCurrent }
  })
}

async function applyPluginSlice(
  serverKey: string,
  slice: { rows: PluginRow[] } | { deleted: string[] },
  assertCurrent: () => void
) {
  const db = getDb()
  await db.transaction("rw", db.plugins, db.hostSyncCursors, async () => {
    assertCurrent()
    if ("rows" in slice) await db.plugins.bulkPut(slice.rows)
    else await db.plugins.bulkDelete(slice.deleted)
    const cursor = await db.hostSyncCursors.get([serverKey, "plugins"])
    const removed = new Set(cursor?.removedPluginIds)
    const previous = removed.size
    if ("rows" in slice) {
      for (const { id } of slice.rows) removed.delete(id)
    } else {
      for (const id of slice.deleted) if (localViewers.has(id)) removed.add(id)
    }
    if (removed.size !== previous) {
      await db.hostSyncCursors.put({
        serverKey,
        table: "plugins",
        since: 0,
        lastSyncAt: null,
        lastError: null,
        ...cursor,
        removedPluginIds: [...removed],
      })
    }
    assertCurrent()
  })
}

/**
 * Pull plugin registry upserts from the desktop. Powers the mobile
 * "Plugins" surface inside the Me settings + the per-plugin enable toggles.
 */
export function syncPlugins(transport: Transport, cursor: SyncCursor): Promise<SyncOutcome> {
  const { serverKey, assertCurrent } = capturePluginMirror("pull")
  return runSyncHandler<PluginRow>(
    {
      table: "plugins",
      getTable: () => getDb().plugins,
      relatedTables: ["hostSyncCursors"],
      applyRows: (rows, check) => applyPluginSlice(serverKey, { rows }, check),
      applyDeletes: (deleted, check) => applyPluginSlice(serverKey, { deleted }, check),
      afterApply: publishMirroredPluginRows,
    },
    transport,
    {
      ...cursor,
      assertCurrent() {
        cursor.assertCurrent?.()
        assertCurrent()
      },
    }
  )
}
