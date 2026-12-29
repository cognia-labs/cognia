/**
 * Making a snapshot of the account from this device's database (protocol §8),
 * so the service can drop old ops and a new device need not replay them.
 *
 * A device can speak for the account only when its rows hold every op up to
 * its cursor, which it then signs as `upToSeq`. Rows are read in pages while
 * writes and pulls go on, so the snapshot may hold later changes too. That is
 * harmless: whoever restores it merges those ops again, by clock, to the same
 * result. Memory holds one chunk at a time, whatever the account's size.
 *
 * Deleted rows stay in the snapshot as their tombstones, always. So a device
 * that was away for a year still learns of every delete, and a row missing
 * from a snapshot never has to be guessed about.
 */

import Dexie from "dexie"

import { utf8, type FoldedRegistry } from "@cognia/sync-protocol"

import type { DeviceKeys, EpochKeyChain } from "@/lib/account-sync/crypto"
import type {
  SnapshotChunkDescriptor,
  SnapshotManifest,
  SyncApi,
} from "@/lib/account-sync/sync-api"
import type { CogniaDB } from "@/lib/db/schema"

import { CursorMovedError, assertBound, assertRunning, cursorOf, type SyncBinding } from "./binding"
import { payloadStores, readPayloads, type PayloadRequest, type RowPayload } from "./pusher"
import { chunkDescriptor, signSnapshotManifest, snapshotCipher } from "./snapshot-format"
import { SYNCED_TABLES, tableSchemaVersion } from "./tables"
import type { AccountSyncCaptureState, SyncFieldClocksRow, SyncedTableName } from "./types"

/** Rows a chunk collects before it is sealed, as JSON bytes. */
export const SNAPSHOT_CHUNK_BYTES = 2 * 1024 * 1024
/** What the service takes as one chunk; only a single huge row can reach it. */
export const MAX_SEALED_CHUNK_BYTES = 16 * 1024 * 1024
/** Rows read per transaction. */
const PAGE = 100

export interface ProduceSnapshotDeps {
  db: CogniaDB
  api: SyncApi
  device: DeviceKeys
  registry: FoldedRegistry
  chain: EpochKeyChain
  spaceId: string
  now: () => number
  /** Aborted when the engine this work belongs to stops (`binding.ts`). */
  signal?: AbortSignal
  /** Test seam: {@link SNAPSHOT_CHUNK_BYTES}. */
  chunkBytes?: number
}

/**
 * The op up to which this database holds everything the account does, or null
 * when it does not: a class is off here, rows are still being joined, or ops
 * wait for a key or a newer build.
 */
export async function completeUpTo(binding: SyncBinding): Promise<number | null> {
  const { db, spaceId } = binding
  return db.transaction("r", [db.accountSyncState, db.accountSyncInbox], async () => {
    await assertBound(binding)
    const capture = (await db.accountSyncState.get("capture")) as AccountSyncCaptureState
    if (!capture.classes.content || !capture.classes.settings || capture.seedPending) return null
    if ((await db.accountSyncInbox.count()) > 0) return null
    return (await cursorOf(db, spaceId)).serverSeq || null
  })
}

/** One row as the payloads that rebuild it: its delete, its fields, or both when it came back. */
async function rowPayloads(
  db: CogniaDB,
  clocks: readonly SyncFieldClocksRow[]
): Promise<RowPayload[]> {
  const requests = clocks.map(({ table, rowId, fields }): PayloadRequest => ({
    table,
    rowId,
    fields: Object.keys(fields),
    deleted: false,
    resend: true,
  }))
  const upserts = await readPayloads(db, requests)
  return clocks.flatMap(({ table, rowId, tombstone }, index) => {
    const upsert = upserts[index]
    return [
      ...(tombstone === undefined
        ? []
        : [
            {
              payload: { t: table, id: rowId, k: "delete" as const, at: tombstone },
              schemaVer: tableSchemaVersion(table),
            },
          ]),
      ...(upsert ? [upsert] : []),
    ]
  })
}

/** Every synced row, a page at a time, in the order a join seeds them. */
async function* accountPayloads(
  binding: SyncBinding,
  upToSeq: number
): AsyncGenerator<RowPayload[]> {
  const { db, spaceId } = binding
  for (const table of SYNCED_TABLES) {
    let after: [SyncedTableName, string] | null = null
    for (;;) {
      const from: unknown[] = after ?? [table]
      const page: { last: SyncFieldClocksRow; payloads: RowPayload[] } | null =
        await db.transaction("r", payloadStores(db), async () => {
          await assertBound(binding)
          // Emptied and pulling again (`join.ts`): what is left is not the account.
          if ((await cursorOf(db, spaceId)).serverSeq < upToSeq) throw new CursorMovedError()
          const clocks = await db.syncFieldClocks
            .where(":id")
            .between(from, [table, Dexie.maxKey], false, false)
            .limit(PAGE)
            .toArray()
          return clocks.length === 0
            ? null
            : { last: clocks.at(-1)!, payloads: await rowPayloads(db, clocks) }
        })
      if (!page) break
      after = [table, page.last.rowId]
      yield page.payloads
    }
  }
}

/**
 * Makes, uploads and commits a snapshot. Null when this device cannot speak
 * for the account now. The service's refusals (`snapshot_busy`,
 * `snapshot_not_due`: another device did it) reach the caller.
 */
export async function produceSnapshot(deps: ProduceSnapshotDeps): Promise<SnapshotManifest | null> {
  const { db, api, device, spaceId } = deps
  const binding: SyncBinding = {
    db,
    spaceId,
    deviceId: device.deviceId,
    signal: deps.signal,
  }
  const upToSeq = await completeUpTo(binding)
  if (upToSeq === null) return null
  const epoch = deps.registry.state.epoch
  const epochKey = deps.chain.get(epoch)
  if (!epochKey) throw new Error(`no key for the current epoch ${epoch}`)

  const { snapshotId } = await api.openSnapshot(device)
  const cipher = await snapshotCipher(epochKey, { spaceId, snapshotId, epoch })
  const target = deps.chunkBytes ?? SNAPSHOT_CHUNK_BYTES
  const chunks: SnapshotChunkDescriptor[] = []
  let texts: string[] = []
  let bytes = 0
  // One row needs the whole snapshot's reader to be that new.
  let schemaVer = 1
  const flush = async () => {
    if (texts.length === 0) return
    const sealed = await cipher.seal(chunks.length, texts)
    texts = []
    bytes = 0
    // One row past what the service stores: it could not sync as an op either
    // (`too_large`), so it stays on the devices that have it.
    if (sealed.length > MAX_SEALED_CHUNK_BYTES) return
    assertRunning(deps.signal)
    await api.uploadSnapshotChunk(device, snapshotId, chunks.length, sealed)
    chunks.push(await chunkDescriptor(sealed))
  }
  for await (const payloads of accountPayloads(binding, upToSeq)) {
    for (const { payload, schemaVer: needed } of payloads) {
      schemaVer = Math.max(schemaVer, needed)
      const text = JSON.stringify(payload)
      const size = utf8(text).length
      if (bytes + size > target) await flush()
      texts.push(text)
      bytes += size
    }
  }
  await flush()
  if (chunks.length === 0) return null

  const manifest = await signSnapshotManifest(device, {
    snapshotId,
    spaceId,
    upToSeq,
    epoch,
    schemaVer,
    createdBy: device.deviceId,
    createdAt: deps.now(),
    chunks,
  })
  await api.commitSnapshot(device, manifest)
  return manifest
}
