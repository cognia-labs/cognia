/**
 * Pushing this device's changes (protocol §7.3).
 *
 * The outbox holds row ids and field names only; the op carries the row's
 * values as they are now, each with its clock. So a row written fifty times
 * while a reply streamed goes up once, with its final text.
 *
 * Ops are sealed under the list's current epoch, take consecutive device
 * sequence numbers from the cursor, and are pushed at most 256 at a time and
 * within the push size limit. An outbox entry is removed only if nothing
 * changed it while its push was in flight (`mutationId` and `rev`), and only
 * if the server stored its op: ops under sequence numbers the server already holds (a push
 * whose answer was lost, then rebuilt from newer values) are acknowledged but
 * not stored, so their entries stay and go out again under fresh numbers.
 *
 * Entries of a class this device switched off stay where they are: capture
 * keeps recording them (`capture-middleware.ts`), and they go up once the
 * class is on again, never before.
 */

import { personalMessageForCopy } from "@/lib/execution/personal-marks"
import type { StoredMessage } from "@cognia/agent-config-types"
import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import {
  MAX_OPS_PER_PUSH,
  MAX_OP_PLAINTEXT_BYTES,
  MAX_PUSH_BYTES,
  buffer,
  maxHlc,
  opAad,
  opKey,
  pad,
  parseHlc,
  randomBytes,
  signOp,
  toBase64Url,
  utf8,
  type ClockedValue,
  type Op,
  type OpHeader,
  type OpPayload,
} from "@cognia/sync-protocol"

import type { DeviceKeys, EpochKeyChain } from "@/lib/account-sync/crypto"
import type { PushView } from "@/lib/account-sync/sync-api"
import type { CogniaDB } from "@/lib/db/schema"

import { assertBound, assertRunning, type SyncBinding } from "./binding"
import { SETTINGS_VALUE_FIELD, classOn } from "./capture-middleware"
import { propertyValueToPush, wholeValueToPush } from "./settings-properties"
import {
  SETTINGS_MERGED_BY_PROPERTY,
  SETTINGS_ROW_ID,
  SYNCED_TABLES,
  SYNC_SCHEMA_VERSION,
  TABLE_POLICIES,
  syncedFields,
} from "./tables"
import type {
  AccountSyncCaptureState,
  AccountSyncCursorState,
  AccountSyncOutboxRow,
  SyncFieldClocksRow,
  SyncedTableName,
} from "./types"

/** Rough JSON size of an op on the wire beyond its ciphertext. */
const OP_ENVELOPE_BYTES = 400
/** Outbox rows read per round. */
const OUTBOX_PAGE = 512
/** Minimum JSON byte length before optional gzip compression is attempted (Track 5 Q6). */
export const OP_COMPRESSION_MIN_BYTES = 1024
/** Hard cap on decompressed op payloads to neutralize zip-bomb attacks. */
export const MAX_DECOMPRESSED_OP_BYTES = 2 * 1024 * 1024

/**
 * Optional gzip compression helper for op payloads (Track 5 `comp: "gzip"`).
 * Returns compressed bytes only when CompressionStream is available and gzip
 * actually shrinks the payload; otherwise returns null.
 */
export async function compressOpPlaintext(plaintext: Uint8Array): Promise<Uint8Array | null> {
  if (plaintext.length < OP_COMPRESSION_MIN_BYTES) return null
  if (typeof CompressionStream === "undefined") return null
  const stream = new CompressionStream("gzip")
  const writer = stream.writable.getWriter()
  const writeDone = writer
    .write(plaintext.slice())
    .then(() => writer.close())
    .catch(() => undefined)
  const reader = stream.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      total += value.byteLength
    }
  }
  await writeDone
  if (total >= plaintext.length) return null
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Bounded gzip decompressor enforcing {@link MAX_DECOMPRESSED_OP_BYTES}.
 */
export async function decompressOpPlaintext(
  compressed: Uint8Array,
  maxBytes = MAX_DECOMPRESSED_OP_BYTES
): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("gzip decompression is unavailable in this runtime")
  }
  const stream = new DecompressionStream("gzip")
  const writer = stream.writable.getWriter()
  const writeDone = writer
    .write(compressed.slice())
    .then(() => writer.close())
    .catch(() => undefined)
  const reader = stream.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        await writeDone
        throw new Error(`decompressed op exceeds ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  }
  await writeDone
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export interface PushDeps {
  db: CogniaDB
  spaceId: string
  device: DeviceKeys
  chain: EpochKeyChain
  epoch: number
  /** Aborted when the engine this push belongs to stops (`binding.ts`). */
  signal?: AbortSignal
  push: (ops: Op[]) => Promise<PushView>
}

export interface PushResult {
  pushed: number
  /** Rows dropped from the outbox without an op (gone, filtered, or too large). */
  dropped: number
  /** Rows whose change cannot sync as one op (a field over the op size limit). */
  tooLarge: string[]
}

interface Outgoing {
  entry: AccountSyncOutboxRow
  payload: OpPayload
}

async function readCursor(db: CogniaDB, spaceId: string): Promise<AccountSyncCursorState> {
  const stored = (await db.accountSyncState.get("cursor")) as AccountSyncCursorState | undefined
  return stored?.spaceId === spaceId
    ? stored
    : { id: "cursor", spaceId, serverSeq: 0, deviceSeq: 0 }
}

/** The op for one outbox entry, or null when there is nothing to send. */
function payloadFor(
  entry: AccountSyncOutboxRow,
  row: Record<string, unknown> | undefined,
  clocks: SyncFieldClocksRow | undefined
): OpPayload | null {
  if (entry.deleted) {
    return clocks?.tombstone
      ? { t: entry.table, id: entry.rowId, k: "delete", at: clocks.tombstone }
      : null
  }
  if (!row || !clocks) return null
  const policy = TABLE_POLICIES[entry.table]
  const f: Record<string, ClockedValue> = {}
  if (entry.table === "settings" && SETTINGS_MERGED_BY_PROPERTY.has(entry.rowId)) {
    // Merged by property: each queued property with its own clock, and the
    // whole-write field as the properties it still stands for.
    const value = row[entry.rowId]
    for (const name of entry.fields) {
      const clock = clocks.fields[name]
      if (!clock) continue
      f[name] = [
        name === SETTINGS_VALUE_FIELD
          ? wholeValueToPush(value, clocks.fields)
          : propertyValueToPush(value, name),
        clock,
      ]
    }
  } else if (entry.table === "settings") {
    const clock = clocks.fields[SETTINGS_VALUE_FIELD]
    if (!clock) return null
    f[SETTINGS_VALUE_FIELD] = [row[entry.rowId] ?? null, clock]
  } else {
    if (!policy.syncsRow(row)) return null
    // Force full synced fields when surviving a delete OR resurrecting a row
    // that previously carried a tombstone (prevents partial skeleton rows).
    const names =
      entry.resend || clocks.tombstone !== undefined
        ? syncedFields(policy).filter((name) => clocks.fields[name])
        : entry.fields
    for (const name of names) {
      const clock = clocks.fields[name]
      if (clock)
        f[name] = [
          entry.table === "messages"
            ? projectRemoteDocumentData(row[name] ?? null, true)
            : (row[name] ?? null),
          clock,
        ]
    }
  }
  if (Object.keys(f).length === 0) return null
  const u =
    clocks.unknown && Object.keys(clocks.unknown).length > 0
      ? projectRemoteDocumentData(clocks.unknown, false)
      : undefined
  return { t: entry.table, id: entry.rowId, k: "upsert", f, ...(u ? { u } : {}) }
}

/**
 * Rows and their clocks, read in one transaction so an op never pairs a value
 * with a clock from before or after it (the pull lane may be applying meanwhile).
 * The binding is checked in it too: settings keys and restored rows keep their
 * ids across accounts, so an entry read for the old binding would otherwise
 * pick up the new one's value.
 */
function readOutgoing(
  binding: SyncBinding,
  entries: AccountSyncOutboxRow[]
): Promise<(Outgoing | null)[]> {
  const { db } = binding
  const stores = [
    ...SYNCED_TABLES.map((table) => db.table(table)),
    db.syncFieldClocks,
    db.adapterInstances,
    db.accountSyncState,
  ]
  return db.transaction("r", stores, async () => {
    await assertBound(binding)
    return readOutgoingIn(db, entries)
  })
}

async function readOutgoingIn(
  db: CogniaDB,
  entries: AccountSyncOutboxRow[]
): Promise<(Outgoing | null)[]> {
  const keys = entries.map((entry) => [entry.table, entry.rowId] as [string, string])
  const clocks = await db.syncFieldClocks.bulkGet(keys)
  let settingsRow: Record<string, unknown> | undefined
  if (entries.some((entry) => entry.table === "settings"))
    settingsRow = (await db.settings.get(SETTINGS_ROW_ID)) as Record<string, unknown> | undefined
  const byTable = new Map<SyncedTableName, string[]>()
  for (const entry of entries) {
    if (entry.table !== "settings" && !entry.deleted) {
      let list = byTable.get(entry.table)
      if (!list) {
        list = []
        byTable.set(entry.table, list)
      }
      list.push(entry.rowId)
    }
  }
  const rows = new Map<string, Record<string, unknown> | undefined>()
  for (const [table, ids] of byTable) {
    const found = (await db.table(table).bulkGet(ids)) as (Record<string, unknown> | undefined)[]
    ids.forEach((id, index) => rows.set(`${table}\u0000${id}`, found[index]))
  }
  const outgoing: (Outgoing | null)[] = []
  for (const [index, entry] of entries.entries()) {
    let row =
      entry.table === "settings" ? settingsRow : rows.get(`${entry.table}\u0000${entry.rowId}`)
    let copiedLegacy = false
    if (entry.table === "messages" && row) {
      const portable = (await personalMessageForCopy(
        db,
        row as unknown as StoredMessage
      )) as unknown as Record<string, unknown>
      copiedLegacy = portable !== row
      row = portable
    }
    const payload = payloadFor(entry, row, clocks[index])
    if (copiedLegacy && payload?.k === "upsert" && row?.metadata && !payload.f.metadata) {
      const clock = maxHlc(Object.values(payload.f).map(([, at]) => at))
      if (clock) payload.f.metadata = [row.metadata, clock]
    }
    outgoing.push(payload ? { entry, payload } : null)
  }
  return outgoing
}

function opClock(payload: OpPayload): { ms: number; c: number } {
  const newest =
    payload.k === "delete" ? payload.at : maxHlc(Object.values(payload.f).map(([, hlc]) => hlc))!
  const parsed = parseHlc(newest)!
  return { ms: parsed.ms, c: parsed.c }
}

async function encryptWithCachedKey(
  aesKey: CryptoKey,
  spaceId: string,
  header: OpHeader,
  plaintext: Uint8Array
): Promise<{ nonce: string; ct: string }> {
  const nonce = randomBytes(12)
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: buffer(nonce), additionalData: buffer(opAad(spaceId, header)) },
    aesKey,
    buffer(pad(plaintext))
  )
  return { nonce: toBase64Url(nonce), ct: toBase64Url(new Uint8Array(encrypted)) }
}

async function sealAll(
  deps: PushDeps,
  outgoing: Outgoing[],
  firstSeq: number
): Promise<{ ops: Op[]; sent: Outgoing[]; tooLarge: Outgoing[] }> {
  const key = deps.chain.get(deps.epoch)
  if (!key) throw new Error(`no key for the current epoch ${deps.epoch}`)
  const subkey = await opKey(key, deps.spaceId)
  const aesKey = await crypto.subtle.importKey("raw", buffer(subkey), "AES-GCM", false, ["encrypt"])
  const ops: Op[] = []
  const sent: Outgoing[] = []
  const tooLarge: Outgoing[] = []
  let bytes = 0
  for (const item of outgoing) {
    if (ops.length >= MAX_OPS_PER_PUSH) break
    const plaintext = utf8(JSON.stringify(item.payload))
    if (plaintext.length > MAX_OP_PLAINTEXT_BYTES) {
      tooLarge.push(item)
      continue
    }
    const header: OpHeader = {
      deviceId: deps.device.deviceId,
      deviceSeq: firstSeq + ops.length,
      hlc: opClock(item.payload),
      epoch: deps.epoch,
      schemaVer: SYNC_SCHEMA_VERSION,
      cls: TABLE_POLICIES[item.entry.table].cls === "settings" ? ("s" as const) : ("c" as const),
    }
    const { nonce, ct } = await encryptWithCachedKey(aesKey, deps.spaceId, header, plaintext)
    const size = ct.length + OP_ENVELOPE_BYTES
    if (ops.length > 0 && bytes + size > MAX_PUSH_BYTES) break
    bytes += size
    ops.push(await signOp(deps.device.sign.privateKey, deps.spaceId, { ...header, nonce, ct }))
    sent.push(item)
  }
  return { ops, sent, tooLarge }
}

/** Moves only the device sequence: the pull lane may have moved `serverSeq` meanwhile. */
export async function storeDeviceSeq(binding: SyncBinding, deviceSeq: number): Promise<void> {
  const { db, spaceId } = binding
  await db.transaction("rw", db.accountSyncState, async () => {
    await assertBound(binding)
    const cursor = await readCursor(db, spaceId)
    await db.accountSyncState.put({ ...cursor, deviceSeq })
  })
}

/**
 * Removes outbox entries a push covered, unless they changed meanwhile, and
 * records the sequence the server acknowledged them under.
 */
async function settle(
  binding: SyncBinding,
  entries: readonly AccountSyncOutboxRow[],
  deviceSeq?: number
): Promise<void> {
  if (entries.length === 0 && deviceSeq === undefined) return
  const { db } = binding
  await db.transaction("rw", [db.accountSyncOutbox, db.accountSyncState], async () => {
    await assertBound(binding)
    if (deviceSeq !== undefined) await storeDeviceSeq(binding, deviceSeq)
    const keys = entries.map((entry) => [entry.table, entry.rowId] as [string, string])
    const current = await db.accountSyncOutbox.bulkGet(keys)
    const done = keys.filter((_, index) => {
      const sent = entries[index]!
      return (
        Boolean(sent.mutationId) &&
        current[index]?.mutationId === sent.mutationId &&
        current[index]?.rev === sent.rev
      )
    })
    await db.accountSyncOutbox.bulkDelete(done)
  })
}

/** Marks oversized outbox entries quarantined unless they changed meanwhile. */
async function quarantine(
  binding: SyncBinding,
  entries: readonly AccountSyncOutboxRow[],
  now: number
): Promise<void> {
  if (entries.length === 0) return
  const { db } = binding
  await db.transaction("rw", [db.accountSyncOutbox, db.accountSyncState], async () => {
    await assertBound(binding)
    const keys = entries.map((entry) => [entry.table, entry.rowId] as [string, string])
    const current = await db.accountSyncOutbox.bulkGet(keys)
    const updated: AccountSyncOutboxRow[] = []
    for (let index = 0; index < entries.length; index++) {
      const sent = entries[index]!
      const held = current[index]
      if (
        held &&
        Boolean(sent.mutationId) &&
        held.mutationId === sent.mutationId &&
        held.rev === sent.rev
      ) {
        updated.push({
          ...held,
          state: "quarantined",
          quarantineReason: "too_large",
          quarantinedAt: now,
        })
      }
    }
    if (updated.length > 0) await db.accountSyncOutbox.bulkPut(updated)
  })
}

/** Pushes the whole outbox. Throws the push's `SyncApiError` (seq gap, stale epoch, removal). */
export async function pushOutbox(deps: PushDeps): Promise<PushResult> {
  const result: PushResult = { pushed: 0, dropped: 0, tooLarge: [] }
  const skipped = new Set<string>()
  const binding: SyncBinding = {
    db: deps.db,
    spaceId: deps.spaceId,
    deviceId: deps.device.deviceId,
    signal: deps.signal,
  }
  for (;;) {
    const stores = [deps.db.accountSyncOutbox, deps.db.accountSyncState]
    const entries = await deps.db.transaction("rw", stores, async () => {
      await assertBound(binding)
      const capture = (await deps.db.accountSyncState.get("capture")) as
        AccountSyncCaptureState | undefined
      const sends = (entry: AccountSyncOutboxRow) =>
        entry.state !== "quarantined" && (!capture || classOn(capture, TABLE_POLICIES[entry.table]))
      // Bound materialization, including when oversized rows (and rows of a
      // class switched off) must be passed over.
      const rows = await deps.db.accountSyncOutbox
        .orderBy("[table+rowId]")
        .filter((entry) => sends(entry) && !skipped.has(`${entry.table}\u0000${entry.rowId}`))
        .limit(OUTBOX_PAGE)
        .toArray()
      // Adopt legacy entries atomically before sending. A later legacy writer
      // dropping the identity cannot accidentally match this push's ACK.
      const adopted = rows.filter((entry) => !entry.mutationId)
      for (const entry of adopted) entry.mutationId = crypto.randomUUID()
      if (adopted.length) await deps.db.accountSyncOutbox.bulkPut(adopted)
      return rows
    })
    if (entries.length === 0) return result
    const read = await readOutgoing(binding, entries)
    const empty = entries.filter((_, index) => read[index] === null)
    await settle(binding, empty)
    result.dropped += empty.length
    const outgoing = read.filter((item): item is Outgoing => item !== null)
    if (outgoing.length === 0) continue
    const cursor = await readCursor(deps.db, deps.spaceId)
    const { ops, sent, tooLarge } = await sealAll(deps, outgoing, cursor.deviceSeq + 1)
    if (tooLarge.length > 0) {
      await quarantine(
        binding,
        tooLarge.map((item) => item.entry),
        Date.now()
      )
      for (const item of tooLarge) {
        skipped.add(`${item.entry.table}\u0000${item.entry.rowId}`)
        result.tooLarge.push(`${item.entry.table}:${item.entry.rowId}`)
      }
    }
    if (ops.length === 0) continue
    assertRunning(deps.signal)
    const answer = await deps.push(ops)
    // The server stores the tail of the batch past its last sequence number.
    const stored =
      answer.firstSeq === null || answer.lastSeq === null
        ? 0
        : Math.min(sent.length, Math.max(0, answer.lastSeq - answer.firstSeq + 1))
    // A stalled acknowledgement leaves the remaining edits for the next round.
    // An advanced deviceSeq, even with no stored ops, lets us re-seal and retry.
    if (stored === 0 && answer.deviceSeq <= cursor.deviceSeq) return result
    await settle(
      binding,
      sent.slice(sent.length - stored).map((item) => item.entry),
      answer.deviceSeq
    )
    result.pushed += stored
  }
}
