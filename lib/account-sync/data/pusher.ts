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
  type HlcTime,
  type Op,
  type OpHeader,
  type OpPayload,
} from "@cognia/sync-protocol"

import type { DeviceKeys, EpochKeyChain } from "@/lib/account-sync/crypto"
import type { PushView } from "@/lib/account-sync/sync-api"
import type { CogniaDB } from "@/lib/db/schema"

import { assertBound, assertRunning, cursorOf, type SyncBinding } from "./binding"
import { SETTINGS_VALUE_FIELD, classOn } from "./capture-middleware"
import { propertyValueToPush, wholeValueToPush } from "./settings-properties"
import {
  SETTINGS_MERGED_BY_PROPERTY,
  SETTINGS_ROW_ID,
  SYNCED_TABLES,
  TABLE_POLICIES,
  rowSchemaVersion,
  syncedFields,
  tableSchemaVersion,
} from "./tables"
import type {
  AccountSyncCaptureState,
  AccountSyncOutboxRow,
  SyncFieldClocksRow,
  SyncedTableName,
} from "./types"

/** Rough JSON size of an op on the wire beyond its ciphertext. */
const OP_ENVELOPE_BYTES = 400
/** Outbox rows read per round. */
const OUTBOX_PAGE = 512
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

/** One row's op payload, and the lowest sync schema that reads it (`rowSchemaVersion`). */
export interface RowPayload {
  payload: OpPayload
  schemaVer: number
}

interface Outgoing extends RowPayload {
  entry: AccountSyncOutboxRow
}

/** What to read a row's payload for: the fields queued, or with `resend` all of them. */
export type PayloadRequest = Pick<
  AccountSyncOutboxRow,
  "table" | "rowId" | "fields" | "deleted" | "resend"
>

/** The op payload for one row, or null when there is nothing to send. */
function payloadFor(
  entry: PayloadRequest,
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

function payloadSchemaVersion(
  { table, rowId, deleted }: PayloadRequest,
  clocks: SyncFieldClocksRow | undefined
): number {
  if (deleted) return tableSchemaVersion(table)
  return rowSchemaVersion(table, rowId, [
    ...Object.keys(clocks?.fields ?? {}),
    ...Object.keys(clocks?.unknown ?? {}),
  ])
}

/** The stores {@link readPayloads} reads; a caller's transaction must cover them all. */
export function payloadStores(db: CogniaDB) {
  return [
    ...SYNCED_TABLES.map((table) => db.table(table)),
    db.syncFieldClocks,
    db.adapterInstances,
    db.accountSyncState,
  ]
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
  return db.transaction("r", payloadStores(db), async () => {
    await assertBound(binding)
    const payloads = await readPayloads(db, entries)
    return entries.map((entry, index) => {
      const payload = payloads[index]
      return payload ? { entry, ...payload } : null
    })
  })
}

/**
 * The payloads that carry these rows as they are now, null where there is
 * nothing to carry. Runs inside the caller's transaction
 * ({@link payloadStores}).
 */
export async function readPayloads(
  db: CogniaDB,
  entries: readonly PayloadRequest[]
): Promise<(RowPayload | null)[]> {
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
  const payloads: (RowPayload | null)[] = []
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
    payloads.push(payload && { payload, schemaVer: payloadSchemaVersion(entry, clocks[index]) })
  }
  return payloads
}

/** The newest clock a payload carries. */
export function payloadClock(payload: OpPayload): HlcTime {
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
      hlc: payloadClock(item.payload),
      epoch: deps.epoch,
      schemaVer: item.schemaVer,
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

/**
 * Moves only the device sequence: the pull lane may have moved `serverSeq`
 * meanwhile. `storedBefore` is how many of this device's ops the server held
 * before the push that was answered; any past the sequence this database knew
 * were not settled by it (`unsettledSeq`).
 */
export async function storeDeviceSeq(
  binding: SyncBinding,
  deviceSeq: number,
  storedBefore = 0
): Promise<void> {
  const { db, spaceId } = binding
  await db.transaction("rw", db.accountSyncState, async () => {
    await assertBound(binding)
    const cursor = await cursorOf(db, spaceId)
    await db.accountSyncState.put({
      ...cursor,
      deviceSeq,
      ...(storedBefore > cursor.deviceSeq ? { unsettledSeq: storedBefore } : {}),
    })
  })
}

/**
 * Removes outbox entries a push covered, unless they changed meanwhile, and
 * records the sequence the server acknowledged them under.
 */
async function settle(
  binding: SyncBinding,
  entries: readonly AccountSyncOutboxRow[],
  answered?: { deviceSeq: number; storedBefore: number }
): Promise<void> {
  if (entries.length === 0 && answered === undefined) return
  const { db } = binding
  await db.transaction("rw", [db.accountSyncOutbox, db.accountSyncState], async () => {
    await assertBound(binding)
    if (answered) await storeDeviceSeq(binding, answered.deviceSeq, answered.storedBefore)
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
    const cursor = await cursorOf(deps.db, deps.spaceId)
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
      { deviceSeq: answer.deviceSeq, storedBefore: answer.deviceSeq - stored }
    )
    result.pushed += stored
  }
}
