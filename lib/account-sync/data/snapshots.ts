/**
 * Account Sync Phase 3b — Encrypted Snapshots, Op-Log Compaction, `410`
 * Recovery, and Tombstone GC.
 *
 * Snapshot payloads are chunked into bounded slices (`SNAPSHOT_CHUNK_TARGET_BYTES`),
 * encrypted with AES-256-GCM under the epoch's `op` subkey with per-chunk AAD,
 * integrity-checked by SHA-256, and authenticated by a manifest signed by the
 * creating device (verified against the space's `FoldedRegistry`).
 */

import {
  buffer,
  canonicalJsonBytes,
  ecdsaSign,
  ecdsaVerifyWithKey,
  encodeHlc,
  fromBase64Url,
  fromUtf8,
  importEcdsaPublicKey,
  labelled,
  maxHlc,
  opKey,
  parseHlc,
  randomBytes,
  settingsPropertyOf,
  sha256,
  toBase64Url,
  utf8,
  type ClockedValue,
  type FoldedRegistry,
  type OpPayload,
} from "@cognia/sync-protocol"

import type { DeviceKeys, EpochKeyChain } from "@/lib/account-sync/crypto"
import type {
  SnapshotChunkDescriptor,
  SnapshotManifestView,
  SyncApi,
} from "@/lib/account-sync/sync-api"
import { removeMessageProjections } from "@/lib/db/chat-search-text"
import type { CogniaDB } from "@/lib/db/schema"
import { recordTombstones } from "@/lib/db/tombstones"
import type { SyncableTable } from "@/lib/sync/types"

import {
  COMPANION_TOMBSTONE_TABLES,
  MessageIndexChanges,
  mergeSnapshotState,
  mergeStores,
  type ApplyResult,
  type SnapshotStateItem,
} from "./applier"
import { assertBound } from "./binding"
import { SETTINGS_VALUE_FIELD, classOn, markRemoteTransaction } from "./capture-middleware"
import {
  SETTINGS_MERGED_BY_PROPERTY,
  SETTINGS_ROW_ID,
  SYNCED_SETTINGS_KEYS,
  SYNCED_TABLES,
  SYNC_SCHEMA_VERSION,
  TABLE_POLICIES,
  isSyncedTable,
} from "./tables"
import type {
  AccountSyncCaptureState,
  AccountSyncCursorState,
  SyncFieldClocksRow,
  SyncedTableName,
} from "./types"

/** Trigger snapshot compaction once op log grows past 2,000 ops or 10 MiB. */
export const SNAPSHOT_COMPACTION_OP_THRESHOLD = 2_000
export const SNAPSHOT_COMPACTION_BYTE_THRESHOLD = 10 * 1024 * 1024
/** Unencrypted chunk slice target before AES-GCM framing. */
export const SNAPSHOT_CHUNK_TARGET_BYTES = 512 * 1024
/** Devices silent longer than 90 days are excluded from minAckedSeq and rebuild via 410. */
export const SNAPSHOT_STALE_DEVICE_DAYS = 90

export class SnapshotIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SnapshotIntegrityError"
  }
}

export function shouldTriggerCompaction(
  serverSeq: number,
  latestSnapshotSeq: number,
  estimatedLogBytes = 0
): boolean {
  return (
    serverSeq - latestSnapshotSeq >= SNAPSHOT_COMPACTION_OP_THRESHOLD ||
    estimatedLogBytes >= SNAPSHOT_COMPACTION_BYTE_THRESHOLD
  )
}

interface SnapshotChunkPayload {
  v: 1
  sections: {
    table: SyncedTableName | "syncFieldClocks"
    rows: Record<string, unknown>[]
  }[]
}

function chunkAad(spaceId: string, snapshotId: string, epoch: number, index: number): Uint8Array {
  return labelled(
    "op",
    canonicalJsonBytes({ kind: "snapshot-chunk", spaceId, snapshotId, epoch, index })
  )
}

export function snapshotManifestSigningBytes(
  manifest: Omit<SnapshotManifestView, "sig">
): Uint8Array {
  return labelled("op-sig", canonicalJsonBytes({ kind: "snapshot-manifest", ...manifest }))
}

export async function verifySnapshotManifest(
  manifest: SnapshotManifestView,
  registry: FoldedRegistry
): Promise<void> {
  if (manifest.spaceId !== registry.state.spaceId) {
    throw new SnapshotIntegrityError("snapshot belongs to a different sync space")
  }
  if (manifest.schemaVer > SYNC_SCHEMA_VERSION) {
    throw new SnapshotIntegrityError(
      `snapshot schema v${manifest.schemaVer} requires a newer build`
    )
  }
  const creator = registry.state.devices[manifest.createdBy]
  if (!creator) {
    throw new SnapshotIntegrityError("snapshot creator is not in the verified device list")
  }
  let ok = false
  try {
    const pubKey = await importEcdsaPublicKey(fromBase64Url(creator.signPub))
    const { sig, ...unsigned } = manifest
    ok = await ecdsaVerifyWithKey(
      pubKey,
      fromBase64Url(sig),
      snapshotManifestSigningBytes(unsigned)
    )
  } catch {
    throw new SnapshotIntegrityError("snapshot signature or creator key is malformed")
  }
  if (!ok) {
    throw new SnapshotIntegrityError("snapshot manifest signature verification failed")
  }
}

async function importSnapshotAesKey(
  epochKey: Uint8Array,
  spaceId: string,
  usage: "encrypt" | "decrypt"
): Promise<CryptoKey> {
  const raw = await opKey(epochKey, spaceId)
  return crypto.subtle.importKey("raw", buffer(raw), "AES-GCM", false, [usage])
}

async function sealSnapshotChunk(
  aesKey: CryptoKey,
  spaceId: string,
  snapshotId: string,
  epoch: number,
  index: number,
  payload: SnapshotChunkPayload
): Promise<Uint8Array> {
  const nonce = randomBytes(12)
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: buffer(nonce),
        additionalData: buffer(chunkAad(spaceId, snapshotId, epoch, index)),
      },
      aesKey,
      buffer(utf8(JSON.stringify(payload)))
    )
  )
  const frame = new Uint8Array(12 + ct.byteLength)
  frame.set(nonce, 0)
  frame.set(ct, 12)
  return frame
}

async function openSnapshotChunk(
  aesKey: CryptoKey,
  spaceId: string,
  snapshotId: string,
  epoch: number,
  index: number,
  frame: Uint8Array
): Promise<SnapshotChunkPayload> {
  if (frame.byteLength <= 12) {
    throw new SnapshotIntegrityError(`snapshot chunk ${index} is truncated`)
  }
  const nonce = frame.subarray(0, 12)
  const ct = frame.subarray(12)
  let plaintext: Uint8Array
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: buffer(nonce),
          additionalData: buffer(chunkAad(spaceId, snapshotId, epoch, index)),
        },
        aesKey,
        buffer(ct)
      )
    )
  } catch {
    throw new SnapshotIntegrityError(`snapshot chunk ${index} failed decryption`)
  }
  let parsed: Partial<SnapshotChunkPayload>
  try {
    parsed = JSON.parse(fromUtf8(plaintext))
  } catch {
    throw new SnapshotIntegrityError("snapshot chunk " + index + " is malformed")
  }
  if (parsed?.v !== 1 || !Array.isArray(parsed.sections)) {
    throw new SnapshotIntegrityError(`snapshot chunk ${index} is malformed`)
  }
  return parsed as SnapshotChunkPayload
}

function projectSyncedFields(
  table: SyncedTableName,
  row: Record<string, unknown>
): Record<string, unknown> {
  if (table === "settings") {
    const out: Record<string, unknown> = { id: SETTINGS_ROW_ID }
    for (const key of SYNCED_SETTINGS_KEYS) {
      if (row[key] !== undefined) out[key] = row[key]
    }
    return out
  }
  const policy = TABLE_POLICIES[table]
  const out: Record<string, unknown> = { id: row.id }
  for (const [field, kind] of Object.entries(policy.fields)) {
    if (kind === "sync" && row[field] !== undefined) out[field] = row[field]
  }
  return out
}

export interface CreateSnapshotDeps {
  db: CogniaDB
  api: SyncApi
  device: DeviceKeys
  chain: EpochKeyChain
  spaceId: string
  epoch: number
  upToSeq: number
  minAckedSeq: number
  leaseGeneration: number
  /** Optional HLC watermark corresponding to `minAckedSeq`; tombstones <= this are pruned from snapshot. */
  minAckedHlc?: string
  now?: () => number
  chunkTargetBytes?: number
}

/**
 * Build, encrypt, chunk, upload, and commit a signed Phase 3b snapshot covering
 * all 11 synced tables + `syncFieldClocks`.
 */
export async function createAndUploadSnapshot(
  deps: CreateSnapshotDeps
): Promise<SnapshotManifestView> {
  const epochKey = deps.chain.get(deps.epoch)
  if (!epochKey) throw new Error(`no key for snapshot epoch ${deps.epoch}`)
  const aesKey = await importSnapshotAesKey(epochKey, deps.spaceId, "encrypt")
  const snapshotId = `snap_${deps.upToSeq}_${crypto.randomUUID().slice(0, 8)}`
  const targetBytes = deps.chunkTargetBytes ?? SNAPSHOT_CHUNK_TARGET_BYTES

  // Pack rows sequentially into bounded chunks.
  const pendingChunks: SnapshotChunkPayload[] = []
  let current: SnapshotChunkPayload = { v: 1, sections: [] }
  let currentBytes = 32
  const flushChunk = () => {
    if (current.sections.length > 0) {
      pendingChunks.push(current)
      current = { v: 1, sections: [] }
      currentBytes = 32
    }
  }
  const pushSectionRow = (
    table: SyncedTableName | "syncFieldClocks",
    row: Record<string, unknown>
  ) => {
    const est = JSON.stringify(row).length + 4
    if (current.sections.length > 0 && currentBytes + est > targetBytes) flushChunk()
    let section = current.sections.at(-1)
    if (!section || section.table !== table) {
      section = { table, rows: [] }
      current.sections.push(section)
    }
    section.rows.push(row)
    currentBytes += est
  }

  for (const table of SYNCED_TABLES) {
    const policy = TABLE_POLICIES[table]
    if (table === "settings") {
      const settingsRow = (await deps.db.settings.get(SETTINGS_ROW_ID)) as
        Record<string, unknown> | undefined
      if (settingsRow) pushSectionRow("settings", projectSyncedFields("settings", settingsRow))
      continue
    }
    const rows = (await deps.db.table(table).toArray()) as Record<string, unknown>[]
    for (const row of rows) {
      if (!policy.syncsRow(row)) continue
      pushSectionRow(table, projectSyncedFields(table, row))
    }
  }

  const clockRows = await deps.db.syncFieldClocks.toArray()
  for (const clockRow of clockRows) {
    if (
      deps.minAckedHlc &&
      clockRow.tombstone !== undefined &&
      Object.keys(clockRow.fields).length === 0 &&
      clockRow.tombstone <= deps.minAckedHlc
    ) {
      continue
    }
    pushSectionRow("syncFieldClocks", clockRow as unknown as Record<string, unknown>)
  }
  flushChunk()

  const descriptors: SnapshotChunkDescriptor[] = []
  for (let index = 0; index < pendingChunks.length; index++) {
    const frame = await sealSnapshotChunk(
      aesKey,
      deps.spaceId,
      snapshotId,
      deps.epoch,
      index,
      pendingChunks[index]!
    )
    const digest = toBase64Url(await sha256(frame))
    await deps.api.uploadSnapshotChunk(deps.device, snapshotId, index, frame, deps.leaseGeneration)
    descriptors.push({ index, size: frame.byteLength, sha256: digest })
  }

  const unsigned: Omit<SnapshotManifestView, "sig"> = {
    snapshotId,
    spaceId: deps.spaceId,
    upToSeq: deps.upToSeq,
    epoch: deps.epoch,
    schemaVer: SYNC_SCHEMA_VERSION,
    minAckedSeq: deps.minAckedSeq,
    createdBy: deps.device.deviceId,
    createdAt: (deps.now ?? Date.now)(),
    chunks: descriptors,
  }
  const sig = toBase64Url(
    await ecdsaSign(deps.device.sign.privateKey, snapshotManifestSigningBytes(unsigned))
  )
  const manifest: SnapshotManifestView = { ...unsigned, sig }
  await deps.api.commitSnapshot(deps.device, snapshotId, manifest, deps.leaseGeneration)
  return manifest
}

export interface RestoreSnapshotDeps {
  db: CogniaDB
  api: SyncApi
  device: DeviceKeys
  registry: FoldedRegistry
  chain: EpochKeyChain
  spaceId: string
  now?: () => number
  /** Aborted when the engine this work belongs to stops (`binding.ts`). */
  signal?: AbortSignal
}

export interface RestoreSnapshotResult {
  upToSeq: number
  tables: Set<SyncedTableName>
  chunksRestored: number
}

/**
 * Download, verify, decrypt, and atomically merge the latest Phase 3b snapshot
 * (triggered when `pullOps` returns HTTP `410 snapshot_required`).
 *
 * The snapshot is merged, never swapped in: every row and settings key is
 * merged field by field against this device's clocks, as the ops that built
 * it would be (protocol §9). So local fields stay, writes still in the outbox
 * keep their newer clocks, and so do writes this round already pushed: a
 * round pushes before it pulls, and a pull skips this device's own ops, so a
 * write pushed past `upToSeq` would never come back to this device.
 */
export async function restoreFromLatestSnapshot(
  deps: RestoreSnapshotDeps
): Promise<RestoreSnapshotResult> {
  const manifest = await deps.api.latestSnapshot(deps.device)
  if (!manifest) {
    throw new SnapshotIntegrityError(
      "server required a snapshot rebuild but has no latest snapshot"
    )
  }
  await verifySnapshotManifest(manifest, deps.registry)
  const epochKey = deps.chain.get(manifest.epoch)
  if (!epochKey) {
    throw new SnapshotIntegrityError(`missing epoch key ${manifest.epoch} for snapshot restore`)
  }
  const aesKey = await importSnapshotAesKey(epochKey, deps.spaceId, "decrypt")

  const rowsByTable = new Map<SyncedTableName, Record<string, unknown>[]>()
  const clocks: SyncFieldClocksRow[] = []
  let settingsOverlay: Record<string, unknown> | null = null

  for (const descriptor of manifest.chunks) {
    const frame = await deps.api.fetchSnapshotChunk(
      deps.device,
      manifest.snapshotId,
      descriptor.index
    )
    const actualSha = toBase64Url(await sha256(frame))
    if (actualSha !== descriptor.sha256) {
      throw new SnapshotIntegrityError(`snapshot chunk ${descriptor.index} digest mismatch`)
    }
    const payload = await openSnapshotChunk(
      aesKey,
      deps.spaceId,
      manifest.snapshotId,
      manifest.epoch,
      descriptor.index,
      frame
    )
    for (const section of payload.sections) {
      if (section.table === "syncFieldClocks") {
        clocks.push(...(section.rows as unknown as SyncFieldClocksRow[]))
      } else if (section.table === "settings") {
        settingsOverlay = section.rows[0] ?? null
      } else if (isSyncedTable(section.table)) {
        const list = rowsByTable.get(section.table) ?? []
        list.push(...section.rows)
        rowsByTable.set(section.table, list)
      }
    }
  }

  const now = deps.now ?? Date.now
  const state = snapshotStateItems(rowsByTable, settingsOverlay, clocks, manifest.createdBy)
  const merged: ApplyResult = { applied: 0, parked: 0, tables: new Set() }
  const messages = new MessageIndexChanges()

  await deps.db.transaction("rw", mergeStores(deps.db), async (tx) => {
    markRemoteTransaction(tx.idbtrans)
    await assertBound({ ...deps, deviceId: deps.device.deviceId })
    const capture = (await deps.db.accountSyncState.get("capture")) as
      AccountSyncCaptureState | undefined
    for (const table of await dropRowsDeletedBeforeSnapshot(
      deps.db,
      capture,
      deps.device.deviceId,
      state.keys,
      now(),
      messages
    )) {
      merged.tables.add(table)
    }
    await mergeSnapshotState(
      { db: deps.db, spaceId: deps.spaceId, now },
      state.items,
      merged,
      messages
    )
    // Parked ops at or below `upToSeq` are in the snapshot; the pull that
    // follows re-delivers every later one.
    await deps.db.accountSyncInbox.clear()

    const cursor = (await deps.db.accountSyncState.get("cursor")) as
      AccountSyncCursorState | undefined
    await deps.db.accountSyncState.put({
      id: "cursor",
      spaceId: deps.spaceId,
      deviceSeq: cursor?.spaceId === deps.spaceId ? cursor.deviceSeq : 0,
      serverSeq: manifest.upToSeq,
    })
  })
  messages.queue(deps.db)

  return {
    upToSeq: manifest.upToSeq,
    tables: merged.tables,
    chunksRestored: manifest.chunks.length,
  }
}

/** The snapshot's state as merge items, and the rows and keys it holds. */
function snapshotStateItems(
  rowsByTable: ReadonlyMap<SyncedTableName, Record<string, unknown>[]>,
  settingsOverlay: Record<string, unknown> | null,
  clocks: readonly SyncFieldClocksRow[],
  createdBy: string
): { items: SnapshotStateItem[]; keys: Map<SyncedTableName, Set<string>> } {
  const clockOf = new Map<string, SyncFieldClocksRow>()
  for (const row of clocks) clockOf.set(`${row.table}\u0000${row.rowId}`, row)
  // A value the snapshot holds without a clock is older than every clocked
  // write: it fills a field this device has no clock for, and loses to any.
  const unclocked = encodeHlc({ ms: 0, c: 0, deviceId: createdBy })
  const items: SnapshotStateItem[] = []
  const keys = new Map<SyncedTableName, Set<string>>()
  const add = (payload: OpPayload, hlcs: Iterable<string>) => {
    const newest = parseHlc(maxHlc(hlcs) ?? unclocked)!
    items.push({ kind: "state", payload, hlc: { ms: newest.ms, c: newest.c } })
  }

  for (const [table, rows] of rowsByTable) {
    const held = new Set<string>()
    keys.set(table, held)
    const policy = TABLE_POLICIES[table]
    for (const row of rows) {
      const id = String(row.id)
      held.add(id)
      const clock = clockOf.get(`${table}\u0000${id}`)
      if (clock?.tombstone !== undefined) {
        add({ t: table, id, k: "delete", at: clock.tombstone }, [clock.tombstone])
      }
      const f: Record<string, ClockedValue> = {}
      for (const [field, kind] of Object.entries(policy.fields)) {
        if (kind !== "sync") continue
        const hlc = clock?.fields[field]
        if (hlc !== undefined) f[field] = [row[field] ?? null, hlc]
        else if (row[field] !== undefined) f[field] = [row[field], unclocked]
      }
      const u: Record<string, ClockedValue> = { ...clock?.unknown }
      add({ t: table, id, k: "upsert", f, ...(Object.keys(u).length > 0 ? { u } : {}) }, [
        ...Object.values(f).map(([, hlc]) => hlc),
        ...Object.values(u).map(([, hlc]) => hlc),
      ])
    }
  }
  // A row the snapshot holds only as a tombstone was deleted everywhere.
  for (const clock of clocks) {
    if (clock.table === "settings" || clock.tombstone === undefined) continue
    if (!isSyncedTable(clock.table) || keys.get(clock.table)?.has(clock.rowId)) continue
    let held = keys.get(clock.table)
    if (!held) {
      held = new Set()
      keys.set(clock.table, held)
    }
    held.add(clock.rowId)
    add({ t: clock.table, id: clock.rowId, k: "delete", at: clock.tombstone }, [clock.tombstone])
  }

  // Settings keys, each a row of its own (`value`, and per property for the
  // keys merged by property).
  const settingKeys = new Set<string>()
  for (const key of Object.keys(settingsOverlay ?? {})) settingKeys.add(key)
  for (const clock of clocks) if (clock.table === "settings") settingKeys.add(clock.rowId)
  for (const key of settingKeys) {
    if (!SYNCED_SETTINGS_KEYS.has(key)) continue
    const value = settingsOverlay?.[key]
    const clock = clockOf.get(`settings\u0000${key}`)
    const f: Record<string, ClockedValue> = {}
    const wholeHlc = clock?.fields[SETTINGS_VALUE_FIELD]
    if (wholeHlc !== undefined) f[SETTINGS_VALUE_FIELD] = [value ?? null, wholeHlc]
    else if (value !== undefined) f[SETTINGS_VALUE_FIELD] = [value, unclocked]
    if (SETTINGS_MERGED_BY_PROPERTY.has(key)) {
      const record =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {}
      for (const [field, hlc] of Object.entries(clock?.fields ?? {})) {
        const property = settingsPropertyOf(field)
        if (property === null) continue
        f[field] = [Object.hasOwn(record, property) ? record[property] : null, hlc]
      }
    }
    if (Object.keys(f).length === 0) continue
    add(
      { t: "settings", id: key, k: "upsert", f },
      Object.values(f).map(([, hlc]) => hlc)
    )
  }
  return { items, keys }
}

/**
 * Delete the local rows the snapshot no longer holds because another device
 * deleted them, and return the tables that changed.
 *
 * A tombstone leaves the snapshot once every active device has acknowledged
 * it, and a device unseen for 90 days, the one restarting here, is not
 * waited for. So a row missing from the snapshot was deleted when every clock
 * it holds came from another device: this device pulled those writes below
 * its cursor, which the snapshot covers. A row with a clock of this device's
 * own may have been pushed past `upToSeq`, or not pushed yet, and stays; so
 * does a row of a class this device does not sync, or one without clocks.
 */
async function dropRowsDeletedBeforeSnapshot(
  db: CogniaDB,
  capture: AccountSyncCaptureState | undefined,
  deviceId: string,
  held: ReadonlyMap<SyncedTableName, ReadonlySet<string>>,
  now: number,
  messages: MessageIndexChanges
): Promise<Set<SyncedTableName>> {
  const changed = new Set<SyncedTableName>()
  for (const table of SYNCED_TABLES) {
    if (table === "settings") continue
    const policy = TABLE_POLICIES[table]
    if (capture && !classOn(capture, policy)) continue
    const rows = (await db.table(table).toArray()) as Record<string, unknown>[]
    const absent = rows
      .filter((row) => policy.syncsRow(row) && !held.get(table)?.has(String(row.id)))
      .map((row) => String(row.id))
    if (absent.length === 0) continue
    const keys = absent.map((id) => [table, id] as [SyncedTableName, string])
    const [rowClocks, queued] = await Promise.all([
      db.syncFieldClocks.bulkGet(keys),
      db.accountSyncOutbox.bulkGet(keys),
    ])
    const deleted = absent.filter((_, index) => {
      const clock = rowClocks[index]
      if (!clock || queued[index]) return false
      const hlcs = [
        ...Object.values(clock.fields),
        ...Object.values(clock.unknown ?? {}).map(([, hlc]) => hlc),
        ...(clock.tombstone !== undefined ? [clock.tombstone] : []),
      ]
      return hlcs.length > 0 && hlcs.every((hlc) => parseHlc(hlc)?.deviceId !== deviceId)
    })
    if (deleted.length === 0) continue
    if (COMPANION_TOMBSTONE_TABLES.has(table)) {
      await recordTombstones(table as SyncableTable, deleted, now, undefined, db)
    }
    await db.table(table).bulkDelete(deleted)
    if (table === "messages") {
      await removeMessageProjections(db, deleted)
      messages.remove(deleted)
    }
    await db.syncFieldClocks.bulkDelete(deleted.map((id) => [table, id]))
    changed.add(table)
  }
  return changed
}

/**
 * Local `syncFieldClocks` tombstone GC once every active device in the space
 * has acknowledged past `minAckedHlc`.
 */
export async function pruneClockTombstonesUpTo(db: CogniaDB, minAckedHlc: string): Promise<number> {
  const rows = await db.syncFieldClocks.toArray()
  const expiredKeys: [string, string][] = []
  for (const row of rows) {
    if (
      row.tombstone !== undefined &&
      Object.keys(row.fields).length === 0 &&
      row.tombstone <= minAckedHlc
    ) {
      expiredKeys.push([row.table, row.rowId])
    }
  }
  if (expiredKeys.length > 0) {
    await db.syncFieldClocks.bulkDelete(expiredKeys)
  }
  return expiredKeys.length
}
