/**
 * Rebuilding from a snapshot (protocol §8): a device with nothing pulled yet,
 * or one whose next ops are gone from the log.
 *
 * A snapshot is merged, never swapped in, and nothing is deleted for being
 * absent from it: its payloads are ops, and merge by clock like ops. So local
 * fields, unsent writes and rows only this device has all stay.
 *
 * Each chunk is one transaction that also records how far the restore got. An
 * interrupted restore goes on from there while the service still has that
 * snapshot. The pull cursor moves only after the last chunk, so until then the
 * device knows it is not caught up.
 */

import type { FoldedRegistry } from "@cognia/sync-protocol"

import type { DeviceKeys, EpochKeyChain } from "@/lib/account-sync/crypto"
import { SyncApiError, type SnapshotManifest, type SyncApi } from "@/lib/account-sync/sync-api"
import type { CogniaDB } from "@/lib/db/schema"
import { loggers } from "@cognia/logging"

import {
  MessageIndexChanges,
  mergeSnapshotPayloads,
  mergeStores,
  type ApplyResult,
} from "./applier"
import { CursorMovedError, assertBound, cursorOf, type SyncBinding } from "./binding"
import { markRemoteTransaction } from "./capture-middleware"
import { SnapshotIntegrityError, verifiedSnapshotCipher } from "./snapshot-format"
import { SYNC_SCHEMA_VERSION } from "./tables"
import type { AccountSyncRestoreState, SyncedTableName } from "./types"

/** How far a restore got, in chunks. */
export interface RestoreProgress {
  done: number
  total: number
}

export interface RestoreSnapshotDeps {
  db: CogniaDB
  api: SyncApi
  device: DeviceKeys
  registry: FoldedRegistry
  chain: EpochKeyChain
  spaceId: string
  now: () => number
  /** Aborted when the engine this work belongs to stops (`binding.ts`). */
  signal?: AbortSignal
  /** Called with the tables a chunk wrote to, once its transaction committed. */
  onApplied?: (tables: ReadonlySet<SyncedTableName>) => void
  /** Called as chunks land, and with null when the restore is over. */
  onProgress?: (progress: RestoreProgress | null) => void
}

export type RestoreOutcome =
  | { kind: "restored"; applied: number; tables: ReadonlySet<SyncedTableName> }
  /** No snapshot this device can use, and why (null: there is none). */
  | { kind: "unusable"; error: Error | null }

/**
 * Merges the newest snapshot this device can use. A damaged one is passed over
 * for the one before it: the service keeps every op after that one.
 */
export async function restoreFromSnapshot(deps: RestoreSnapshotDeps): Promise<RestoreOutcome> {
  let error: Error | null = null
  const manifests = await deps.api.snapshots(deps.device)
  // The one already under way first, even if a newer one exists by now.
  const begun = (await restoreState(deps.db))?.snapshotId
  const ordered = [
    ...manifests.filter((manifest) => manifest.snapshotId === begun),
    ...manifests.filter((manifest) => manifest.snapshotId !== begun),
  ]
  for (const manifest of ordered) {
    if (manifest.schemaVer > SYNC_SCHEMA_VERSION) {
      error ??= new SyncApiError("client_too_old", 0, "a newer Cognia made the snapshot")
      continue
    }
    try {
      return await restore(deps, manifest)
    } catch (caught) {
      if (!(caught instanceof SnapshotIntegrityError)) throw caught
      loggers.sync.warn("account snapshot refused", {
        snapshotId: manifest.snapshotId,
        reason: caught.message,
      })
      error ??= caught
    } finally {
      deps.onProgress?.(null)
    }
  }
  return { kind: "unusable", error }
}

/** A chunk the service no longer has makes its snapshot as useless as a damaged one. */
async function storedChunk(read: () => Promise<Uint8Array>): Promise<Uint8Array> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof SyncApiError && error.code === "snapshot_unknown")
      throw new SnapshotIntegrityError("the service no longer has the whole snapshot")
    throw error
  }
}

async function restoreState(db: CogniaDB): Promise<AccountSyncRestoreState | undefined> {
  return (await db.accountSyncState.get("restore")) as AccountSyncRestoreState | undefined
}

async function restore(
  deps: RestoreSnapshotDeps,
  manifest: SnapshotManifest
): Promise<RestoreOutcome> {
  const { db, api, device, spaceId } = deps
  const { snapshotId, chunks } = manifest
  const cipher = await verifiedSnapshotCipher(manifest, deps.registry, deps.chain)
  const binding: SyncBinding = { db, spaceId, deviceId: device.deviceId, signal: deps.signal }
  /** The progress row is this restore's right to go on: a rewound cursor takes it away. */
  const assertAt = async (nextChunk: number) => {
    const state = await restoreState(db)
    if (state?.snapshotId !== snapshotId || state.nextChunk !== nextChunk)
      throw new CursorMovedError()
  }
  const reached = (nextChunk: number) =>
    db.accountSyncState.put({ id: "restore", spaceId, snapshotId, nextChunk })

  const resumeAt = await db.transaction("rw", db.accountSyncState, async () => {
    await assertBound(binding)
    const state = await restoreState(db)
    if (state?.snapshotId === snapshotId) return state.nextChunk
    await reached(0)
    return 0
  })

  const result: ApplyResult = { applied: 0, parked: 0, tables: new Set() }
  for (let index = resumeAt; index < chunks.length; index++) {
    deps.onProgress?.({ done: index, total: chunks.length })
    const descriptor = chunks[index]!
    const sealed = await storedChunk(() =>
      api.snapshotChunk(device, snapshotId, index, descriptor.size)
    )
    const payloads = await cipher.open(index, descriptor, sealed)
    const merged: ApplyResult = { applied: 0, parked: 0, tables: new Set() }
    const messages = new MessageIndexChanges()
    await db.transaction("rw", mergeStores(db), async (tx) => {
      markRemoteTransaction(tx.idbtrans)
      await assertBound(binding)
      await assertAt(index)
      await mergeSnapshotPayloads({ db, spaceId, now: deps.now }, payloads, merged, messages)
      await reached(index + 1)
    })
    messages.queue(db)
    result.applied += merged.applied
    for (const table of merged.tables) result.tables.add(table)
    if (merged.tables.size > 0) deps.onApplied?.(merged.tables)
  }

  await db.transaction("rw", [db.accountSyncState, db.accountSyncInbox], async () => {
    await assertBound(binding)
    await assertAt(chunks.length)
    await db.accountSyncState.put({ ...(await cursorOf(db, spaceId)), serverSeq: manifest.upToSeq })
    await db.accountSyncState.delete("restore")
    // Parked ops at or below `upToSeq` are in the snapshot; the pull that
    // follows re-delivers every later one.
    await db.accountSyncInbox.clear()
  })
  return { kind: "restored", applied: result.applied, tables: result.tables }
}
