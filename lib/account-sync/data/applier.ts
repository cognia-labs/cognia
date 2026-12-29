/**
 * Applying pulled ops (protocol §9).
 *
 * Each batch is checked and opened first (signatures, origin, decryption are
 * WebCrypto awaits, which would let an IndexedDB transaction commit), then
 * written in one transaction the capture middleware ignores: the winning
 * fields, the clocks, the cursor and this device's clock catching up.
 *
 * - This device's own ops are skipped (already applied when written), except
 *   those another life of this database pushed (`unsettledSeq`).
 * - An op from a newer sync schema, or under an epoch key this device does not
 *   hold yet, is parked in the inbox as received and replayed later.
 * - Fields this build does not know are kept with the row's clocks and sent
 *   back untouched on its next write; `local` fields are never applied.
 * - Ops of a class this device switched off are passed over.
 */

import {
  mergePersonalMarks,
  preservePersonalMarkMetadata,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"
import {
  OpError,
  buffer,
  fromBase64Url,
  fromUtf8,
  mergeDelete,
  mergeSettingProperties,
  mergeUpsert,
  opAad,
  opKey,
  parseOp,
  parseOpPayload,
  receiveHlc,
  unpad,
  type ClockedValue,
  type FoldedRegistry,
  type HlcTime,
  type Op,
  type OpPayload,
  type RowClocks,
} from "@cognia/sync-protocol"

import type { EpochKeyChain } from "@/lib/account-sync/crypto"
import {
  markMessagesDirty,
  markMessagesRemoved,
  scheduleSearchIndexDrain,
} from "@/lib/chat/search/indexer"
import { removeMessageProjections, searchProjectionStores } from "@/lib/db/chat-search-text"
import { activeDatabaseName, type CogniaDB } from "@/lib/db/schema"
import { recordTombstones } from "@/lib/db/tombstones"
import type { SyncableTable } from "@/lib/sync/types"

import { assertBound, assertCursorAt, cursorOf } from "./binding"
import { SETTINGS_VALUE_FIELD, classOn, markRemoteTransaction } from "./capture-middleware"
import type { OpOriginChecker } from "./op-origin"
import { payloadClock } from "./pusher"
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
  AccountSyncInboxRow,
  AccountSyncOriginState,
  AccountSyncOutboxRow,
  SyncFieldClocksRow,
  SyncedTableName,
} from "./types"

export class OpIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OpIntegrityError"
  }
}

export interface ApplyDeps {
  db: CogniaDB
  spaceId: string
  /** This device. */
  deviceId: string
  registry: FoldedRegistry
  chain: EpochKeyChain
  origin: OpOriginChecker
  now: () => number
  /** Aborted when the engine this work belongs to stops (`binding.ts`). */
  signal?: AbortSignal
  /** Called with the tables a batch wrote to, once its transaction committed. */
  onApplied?: (tables: ReadonlySet<SyncedTableName>) => void
}

export interface ApplyResult {
  applied: number
  parked: number
  /** Tables something was written to (callers refresh what depends on them). */
  tables: Set<SyncedTableName>
}

export interface PulledBatch {
  firstSeq: number
  lastSeq: number
  ops: unknown[]
}

type Prepared =
  | { kind: "skip"; serverSeq: number }
  | { kind: "park"; serverSeq: number; op: Op; reason: AccountSyncInboxRow["reason"] }
  | { kind: "apply"; serverSeq: number; op: Op; payload: OpPayload }
  | SnapshotStateItem

/** One payload of a snapshot: the upsert or delete that would rebuild a row (`snapshot-format.ts`). */
interface SnapshotStateItem {
  kind: "state"
  payload: OpPayload
}

/**
 * Minimum identity fields required before a remote upsert may resurrect a row
 * that already carries a tombstone (prevents partial-field skeleton rows).
 */
const REQUIRED_RESURRECTION_FIELDS: Partial<Record<SyncedTableName, readonly string[]>> = {
  sessions: ["title"],
  messages: ["sessionId", "role", "parts"],
  characters: ["name"],
  skills: ["name"],
  memories: ["text"],
  projects: ["name"],
  sessionFolders: ["name"],
  promptPresets: ["name", "content"],
  promptOverrides: ["promptId", "scope"],
  chatTemplates: ["name", "body"],
}

function canResurrectRow(table: SyncedTableName, fields: Record<string, unknown>): boolean {
  const required = REQUIRED_RESURRECTION_FIELDS[table]
  if (!required) return true
  return required.every((field) => fields[field] !== undefined && fields[field] !== null)
}

async function opDecryptKey(
  cache: Map<number, Promise<CryptoKey>>,
  epoch: number,
  epochKey: Uint8Array,
  spaceId: string
): Promise<CryptoKey> {
  let pending = cache.get(epoch)
  if (!pending) {
    pending = (async () => {
      const raw = await opKey(epochKey, spaceId)
      return crypto.subtle.importKey("raw", buffer(raw), "AES-GCM", false, ["decrypt"])
    })()
    cache.set(epoch, pending)
  }
  return pending
}

async function decryptWithCachedKey(
  aesKey: CryptoKey,
  spaceId: string,
  op: Op
): Promise<OpPayload> {
  let plaintext: Uint8Array
  try {
    const decrypted = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: buffer(fromBase64Url(op.nonce)),
        additionalData: buffer(opAad(spaceId, op)),
      },
      aesKey,
      buffer(fromBase64Url(op.ct))
    )
    plaintext = unpad(new Uint8Array(decrypted))
  } catch {
    throw new OpError("the op does not decrypt")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fromUtf8(plaintext))
  } catch {
    throw new OpError("the op payload is not JSON")
  }
  return parseOpPayload(parsed)
}

/** Whether this database wrote `op`: this device's, and settled here when it was pushed. */
function wroteHere(deps: ApplyDeps, op: Op, cursor: AccountSyncCursorState): boolean {
  return (
    op.deviceId === deps.deviceId &&
    op.deviceSeq <= cursor.deviceSeq &&
    op.deviceSeq > (cursor.unsettledSeq ?? 0)
  )
}

async function prepare(
  deps: ApplyDeps,
  op: Op,
  serverSeq: number,
  keyCache: Map<number, Promise<CryptoKey>>
): Promise<Prepared> {
  if (op.schemaVer > SYNC_SCHEMA_VERSION) return { kind: "park", serverSeq, op, reason: "schema" }
  const key = deps.chain.get(op.epoch)
  if (op.epoch > deps.registry.state.epoch || !key)
    return { kind: "park", serverSeq, op, reason: "key" }
  await deps.origin.check(op)
  let payload: OpPayload
  try {
    const aesKey = await opDecryptKey(keyCache, op.epoch, key, deps.spaceId)
    payload = await decryptWithCachedKey(aesKey, deps.spaceId, op)
  } catch (error) {
    if (error instanceof OpError)
      throw new OpIntegrityError(`op ${op.deviceId}/${op.deviceSeq}: ${error.message}`)
    throw error
  }
  // Same schema version, unknown table: nothing this build can do with it.
  if (!isSyncedTable(payload.t)) return { kind: "skip", serverSeq }
  return { kind: "apply", serverSeq, op, payload }
}

function rowWith(base: Record<string, unknown>, fields: Record<string, unknown>) {
  const next = { ...base }
  for (const [name, value] of Object.entries(fields)) {
    if (value === null || value === undefined) delete next[name]
    else
      Object.defineProperty(next, name, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
  }
  return next
}

/** Unknown fields merged per field by clock; true if anything changed. */
function mergeUnknown(
  held: SyncFieldClocksRow["unknown"],
  incoming: Record<string, ClockedValue>
): { unknown: SyncFieldClocksRow["unknown"]; changed: boolean } {
  const unknown: Record<string, ClockedValue> = Object.assign(Object.create(null), held)
  let changed = false
  for (const [name, entry] of Object.entries(incoming)) {
    const current = unknown[name]
    if (current && entry[1] <= current[1]) continue
    unknown[name] = entry
    changed = true
  }
  return { unknown, changed }
}

function compositeKey(table: SyncedTableName, rowId: string): string {
  return `${table}\u0000${rowId}`
}

function parseCompositeKey(key: string): [SyncedTableName, string] {
  const sep = key.indexOf("\u0000")
  return [key.slice(0, sep) as SyncedTableName, key.slice(sep + 1)]
}

interface WriteOptions {
  /** Moves the pull cursor here. */
  cursorSeq?: number
  /** Where the cursor must still be for {@link cursorSeq} to follow on from it. */
  cursorFrom?: number
  fromInbox?: readonly number[]
}

/** Writes one batch, adds it to `result`, and announces what it changed once committed. */
async function write(
  deps: ApplyDeps,
  prepared: readonly Prepared[],
  options: WriteOptions,
  result: ApplyResult
): Promise<void> {
  const batch: ApplyResult = { applied: 0, parked: 0, tables: new Set() }
  const messages = new MessageIndexChanges()
  await writeBatch(deps, prepared, options, batch, messages)
  messages.queue(deps.db)
  result.applied += batch.applied
  result.parked += batch.parked
  for (const table of batch.tables) result.tables.add(table)
  if (batch.tables.size > 0) deps.onApplied?.(batch.tables)
}

/**
 * The messages one commit wrote or deleted, for this window's search index
 * (these writes bypass the message store, which queues its own). A deletion's
 * stored projections already went in the commit; this drops it from what is
 * loaded, and queues new text to be projected.
 */
export class MessageIndexChanges {
  private readonly removed = new Set<string>()
  private readonly written = new Map<string, string>()

  remove(ids: Iterable<string>): void {
    for (const id of ids) {
      this.removed.add(id)
      this.written.delete(id)
    }
  }

  write(rows: readonly Record<string, unknown>[]): void {
    for (const row of rows) this.written.set(String(row.id), String(row.sessionId))
  }

  /** Call once the transaction committed. The index follows the open database only. */
  queue(db: CogniaDB): void {
    if (activeDatabaseName() !== db.name) return
    if (this.removed.size > 0) markMessagesRemoved([...this.removed])
    const bySession = new Map<string, string[]>()
    for (const [id, sessionId] of this.written) {
      const ids = bySession.get(sessionId)
      if (ids) ids.push(id)
      else bySession.set(sessionId, [id])
    }
    for (const [sessionId, ids] of bySession) markMessagesDirty(sessionId, ids)
    // A removal does not arm the index's own drain.
    if (this.removed.size > 0 && typeof window !== "undefined") scheduleSearchIndexDrain()
  }
}

/** Tables whose deletes paired phones learn about through `syncTombstones`. */
export const COMPANION_TOMBSTONE_TABLES: ReadonlySet<string> = new Set([
  "sessions",
  "messages",
  "characters",
  "skills",
  "memories",
  "projects",
  "sessionFolders",
  "chatTemplates",
])

/** Every store a merge reads or writes; a caller's transaction must cover them all. */
export function mergeStores(db: CogniaDB) {
  return [
    ...SYNCED_TABLES.map((table) => db.table(table)),
    db.syncFieldClocks,
    db.accountSyncOutbox,
    db.accountSyncState,
    db.accountSyncInbox,
    db.syncTombstones,
    ...searchProjectionStores(db),
  ]
}

async function writeBatch(
  deps: ApplyDeps,
  prepared: readonly Prepared[],
  options: WriteOptions,
  result: ApplyResult,
  messages: MessageIndexChanges
): Promise<void> {
  await deps.db.transaction("rw", mergeStores(deps.db), async (tx) => {
    markRemoteTransaction(tx.idbtrans)
    await assertBound(deps)
    if (options.cursorFrom !== undefined)
      await assertCursorAt(deps.db, deps.spaceId, options.cursorFrom)
    await mergeInTransaction(deps, prepared, options, result, messages)
  })
}

/**
 * Merges payloads of a snapshot into this device's rows, field by field,
 * exactly as the ops that carried them would merge (protocol §8, §9).
 * Runs inside the caller's transaction, which must cover {@link mergeStores}
 * and be marked remote.
 */
export async function mergeSnapshotPayloads(
  deps: Pick<ApplyDeps, "db" | "spaceId" | "now">,
  payloads: readonly OpPayload[],
  result: ApplyResult,
  messages: MessageIndexChanges
): Promise<void> {
  const items = payloads
    .filter((payload) => isSyncedTable(payload.t))
    .map((payload) => ({ kind: "state" as const, payload }))
  await mergeInTransaction(deps, items, {}, result, messages)
}

async function mergeInTransaction(
  deps: Pick<ApplyDeps, "db" | "spaceId" | "now">,
  prepared: readonly Prepared[],
  options: WriteOptions,
  result: ApplyResult,
  messages: MessageIndexChanges
): Promise<void> {
  const { db } = deps
  const capture = (await db.accountSyncState.get("capture")) as AccountSyncCaptureState | undefined
  let clock: HlcTime | null = capture?.hlc ?? null
  const now = deps.now()

  const inboxToPut: AccountSyncInboxRow[] = []
  const activeOps: Extract<Prepared, { kind: "apply" | "state" }>[] = []
  const idsByTable = new Map<SyncedTableName, Set<string>>()
  const clockKeySet = new Map<string, [SyncedTableName, string]>()
  const epochByDevice = new Map<string, number>()
  let hasSettingsOps = false

  for (const item of prepared) {
    if (item.kind === "park") {
      inboxToPut.push({
        serverSeq: item.serverSeq,
        op: item.op,
        reason: item.reason,
        receivedAt: now,
      })
      result.parked++
      continue
    }
    if (item.kind === "skip") continue
    if (item.kind === "apply") {
      const prevEpoch = epochByDevice.get(item.op.deviceId) ?? 0
      if (item.op.epoch > prevEpoch) epochByDevice.set(item.op.deviceId, item.op.epoch)
    }
    // A class switched off on this device is neither sent nor taken; turning
    // it back on seeds it and pulls the account again (`engine.setClasses`).
    const table = item.payload.t as SyncedTableName
    if (capture && !classOn(capture, TABLE_POLICIES[table])) continue
    activeOps.push(item)
    clockKeySet.set(compositeKey(table, item.payload.id), [table, item.payload.id])
    if (table === "settings") {
      hasSettingsOps = true
    } else {
      let ids = idsByTable.get(table)
      if (!ids) {
        ids = new Set()
        idsByTable.set(table, ids)
      }
      ids.add(item.payload.id)
    }
  }

  // Read one encrypted table at a time (sequentially): each read holds the
  // transaction open with `Dexie.waitFor` while decrypting, and concurrent
  // holds in one transaction deadlock `encrypted-content-middleware.ts`.
  let settingsRow: Record<string, unknown> | undefined
  if (hasSettingsOps) {
    settingsRow = ((await db.settings.get(SETTINGS_ROW_ID)) ?? {
      id: SETTINGS_ROW_ID,
    }) as Record<string, unknown>
  }
  const rowsByTable = new Map<SyncedTableName, Map<string, Record<string, unknown> | undefined>>()
  for (const [table, idSet] of idsByTable) {
    const ids = [...idSet]
    const fetched = (await db.table(table).bulkGet(ids)) as (Record<string, unknown> | undefined)[]
    const map = new Map<string, Record<string, unknown> | undefined>()
    for (let i = 0; i < ids.length; i++) map.set(ids[i]!, fetched[i])
    rowsByTable.set(table, map)
  }

  const clockKeys = [...clockKeySet.values()]
  const clocksMap = new Map<string, SyncFieldClocksRow | undefined>()
  if (clockKeys.length > 0) {
    const fetchedClocks = (await db.syncFieldClocks.bulkGet(clockKeys)) as (
      SyncFieldClocksRow | undefined
    )[]
    for (let i = 0; i < clockKeys.length; i++) {
      const [table, rowId] = clockKeys[i]!
      clocksMap.set(compositeKey(table, rowId), fetchedClocks[i])
    }
  }

  // Pure synchronous CRDT merge across the entire batch.
  const dirtyRows = new Map<SyncedTableName, Set<string>>()
  const deletedRows = new Map<SyncedTableName, Set<string>>()
  const dirtyClocks = new Map<string, SyncFieldClocksRow>()
  const outboxDeletes = new Set<string>()
  const resendTargets = new Set<string>()
  const tombstones = new Map<SyncedTableName, Set<string>>()
  let settingsDirty = false

  const markRowDirty = (table: SyncedTableName, rowId: string) => {
    deletedRows.get(table)?.delete(rowId)
    tombstones.get(table)?.delete(rowId)
    let set = dirtyRows.get(table)
    if (!set) {
      set = new Set()
      dirtyRows.set(table, set)
    }
    set.add(rowId)
  }
  const markRowDeleted = (table: SyncedTableName, rowId: string) => {
    dirtyRows.get(table)?.delete(rowId)
    let set = deletedRows.get(table)
    if (!set) {
      set = new Set()
      deletedRows.set(table, set)
    }
    set.add(rowId)
  }

  for (const item of activeOps) {
    const { payload } = item
    const table = payload.t as SyncedTableName
    const ck = compositeKey(table, payload.id)
    let wrote = false

    if (table === "settings") {
      if (payload.k === "upsert" && SYNCED_SETTINGS_KEYS.has(payload.id) && settingsRow) {
        const held = clocksMap.get(ck)
        if (SETTINGS_MERGED_BY_PROPERTY.has(payload.id)) {
          const merged = mergeSettingProperties(settingsRow[payload.id], held, payload.f)
          if (merged.kind === "write") {
            // `updatedAt` moves so the companion data plane re-sends the row to paired phones.
            settingsRow = rowWith(
              { ...settingsRow, updatedAt: now },
              { [payload.id]: merged.value }
            )
            const nextClock: SyncFieldClocksRow = {
              ...merged.clocks,
              table: "settings",
              rowId: payload.id,
            }
            clocksMap.set(ck, nextClock)
            dirtyClocks.set(ck, nextClock)
            settingsDirty = true
            wrote = true
          }
        } else {
          const entry = payload.f[SETTINGS_VALUE_FIELD]
          if (entry) {
            const merged = mergeUpsert(true, held, { [SETTINGS_VALUE_FIELD]: entry })
            if (merged.kind === "write") {
              settingsRow = rowWith({ ...settingsRow, updatedAt: now }, { [payload.id]: entry[0] })
              const nextClock: SyncFieldClocksRow = {
                ...merged.clocks,
                table: "settings",
                rowId: payload.id,
              }
              clocksMap.set(ck, nextClock)
              dirtyClocks.set(ck, nextClock)
              settingsDirty = true
              wrote = true
            }
          }
        }
      }
    } else {
      const policy = TABLE_POLICIES[table]
      const tableRows = rowsByTable.get(table)!
      const row = tableRows.get(payload.id)
      const held = clocksMap.get(ck)
      const clocks: RowClocks | undefined = held

      if (payload.k === "delete") {
        const merged = mergeDelete(row !== undefined, clocks, payload.at)
        if (merged.kind === "survive") {
          const nextClock: SyncFieldClocksRow = {
            ...held,
            ...merged.clocks,
            table,
            rowId: payload.id,
          }
          clocksMap.set(ck, nextClock)
          dirtyClocks.set(ck, nextClock)
          outboxDeletes.delete(ck)
          resendTargets.add(ck)
        } else if (merged.kind === "delete") {
          if (row !== undefined) {
            tableRows.set(payload.id, undefined)
            markRowDeleted(table, payload.id)
            wrote = true
          }
          if (COMPANION_TOMBSTONE_TABLES.has(table)) {
            const ids = tombstones.get(table)
            if (ids) ids.add(payload.id)
            else tombstones.set(table, new Set([payload.id]))
          }
          const nextClock: SyncFieldClocksRow = {
            table,
            rowId: payload.id,
            ...merged.clocks,
          }
          clocksMap.set(ck, nextClock)
          dirtyClocks.set(ck, nextClock)
          resendTargets.delete(ck)
          outboxDeletes.add(ck)
        }
      } else {
        const known: Record<string, ClockedValue> = Object.create(null)
        const unknownIn: Record<string, ClockedValue> = Object.create(null)
        for (const [name, entry] of [
          ...Object.entries(payload.u ?? {}),
          ...Object.entries(payload.f),
        ]) {
          const kind = Object.hasOwn(policy.fields, name) ? policy.fields[name] : undefined
          if (typeof kind === "number") known[name] = entry
          else if (kind === undefined) unknownIn[name] = entry
        }
        const merged = mergeUpsert(row !== undefined, clocks, known)
        // Skeleton-row guard (protocol §9 / Q4): never resurrect a tombstoned
        // row from an incomplete partial upsert; wait for a complete resend.
        const blockedSkeleton =
          merged.kind === "write" &&
          merged.created &&
          clocks?.tombstone !== undefined &&
          !canResurrectRow(table, merged.fields)

        if (!blockedSkeleton) {
          const { unknown, changed } = mergeUnknown(held?.unknown, unknownIn)
          const next =
            merged.kind === "write"
              ? rowWith(
                  merged.created
                    ? table === "projects"
                      ? {
                          id: payload.id,
                          roots: [],
                          knowledgeBase: [],
                          sessionIds: [],
                          sessionCount: 0,
                          messageCount: 0,
                          lastAccessedAt: new Date(now),
                        }
                      : { id: payload.id }
                    : row!,
                  merged.fields
                )
              : row
          let joinedMarks = false
          if (table === "messages" && next) {
            const winner = next.metadata as Record<string, unknown> | undefined
            const incoming = known.metadata?.[0] as Record<string, unknown> | undefined
            const marks = mergePersonalMarks(
              winner?.personalMarks as PersonalMarkV1[] | undefined,
              incoming?.personalMarks as PersonalMarkV1[] | undefined
            )
            const metadata = preservePersonalMarkMetadata(
              marks.length ? { ...winner, personalMarks: marks } : winner,
              row?.metadata as Record<string, unknown> | undefined,
              { rowExists: row !== undefined }
            )
            joinedMarks = JSON.stringify(metadata) !== JSON.stringify(winner)
            next.metadata = metadata
          }
          if (next && (merged.kind === "write" || joinedMarks)) {
            tableRows.set(payload.id, next)
            markRowDirty(table, payload.id)
            wrote = true
          }
          if (merged.kind === "write" || changed || joinedMarks) {
            const base = merged.kind === "write" ? merged.clocks : (clocks ?? { fields: {} })
            const nextClock: SyncFieldClocksRow = {
              ...base,
              table,
              rowId: payload.id,
              ...(unknown && Object.keys(unknown).length > 0 ? { unknown } : {}),
            }
            clocksMap.set(ck, nextClock)
            dirtyClocks.set(ck, nextClock)
            if (joinedMarks) {
              outboxDeletes.delete(ck)
              resendTargets.add(ck)
            }
          }
        }
      }
    }

    if (wrote) result.tables.add(table)
    result.applied++
    clock = receiveHlc(clock, item.kind === "apply" ? item.op.hlc : payloadClock(payload), now)
  }

  // Sequential grouped writes per table (strictly one encrypted table hold at a time).
  for (const [table, ids] of tombstones) {
    await recordTombstones(table as SyncableTable, [...ids], now, undefined, db)
  }
  for (const [table, ids] of deletedRows) {
    if (ids.size === 0) continue
    await db.table(table).bulkDelete([...ids])
    if (table === "messages") {
      await removeMessageProjections(db, [...ids])
      messages.remove(ids)
    }
  }
  for (const [table, ids] of dirtyRows) {
    if (ids.size === 0) continue
    const tableRows = rowsByTable.get(table)!
    const toPut: Record<string, unknown>[] = []
    for (const id of ids) {
      const value = tableRows.get(id)
      if (value) toPut.push(value)
    }
    if (toPut.length > 0) await db.table(table).bulkPut(toPut)
    if (table === "messages") messages.write(toPut)
  }
  if (settingsDirty && settingsRow) {
    await db.settings.put(settingsRow as never)
  }
  if (dirtyClocks.size > 0) {
    await db.syncFieldClocks.bulkPut([...dirtyClocks.values()])
  }
  if (outboxDeletes.size > 0) {
    await db.accountSyncOutbox.bulkDelete([...outboxDeletes].map(parseCompositeKey))
  }
  if (resendTargets.size > 0) {
    const resendKeys = [...resendTargets].map(parseCompositeKey)
    const existingOutbox = await db.accountSyncOutbox.bulkGet(resendKeys)
    const resendRows: AccountSyncOutboxRow[] = resendKeys.map(([table, rowId], index) => {
      const queued = existingOutbox[index]
      return {
        table,
        rowId,
        fields: queued && !queued.deleted ? queued.fields : [],
        deleted: false,
        resend: true,
        mutationId: crypto.randomUUID(),
        rev: (queued?.rev ?? 0) + 1,
        since: queued?.since ?? now,
        state: "pending",
      }
    })
    await db.accountSyncOutbox.bulkPut(resendRows)
  }
  if (inboxToPut.length > 0) {
    await db.accountSyncInbox.bulkPut(inboxToPut)
  }
  if (options.fromInbox?.length) {
    await db.accountSyncInbox.bulkDelete([...options.fromInbox])
  }

  const stateRows: (AccountSyncCaptureState | AccountSyncCursorState | AccountSyncOriginState)[] =
    []
  if (capture && clock) stateRows.push({ ...capture, hlc: clock })
  if (options.cursorSeq !== undefined) {
    stateRows.push({ ...(await cursorOf(db, deps.spaceId)), serverSeq: options.cursorSeq })
  }
  if (epochByDevice.size > 0) {
    const storedOrigin = (await db.accountSyncState.get("origin")) as
      AccountSyncOriginState | undefined
    const mergedEpochs: Record<string, number> =
      storedOrigin?.spaceId === deps.spaceId ? { ...storedOrigin.lastEpochByDevice } : {}
    let originChanged = storedOrigin?.spaceId !== deps.spaceId
    for (const [deviceId, epoch] of epochByDevice) {
      if ((mergedEpochs[deviceId] ?? 0) < epoch) {
        mergedEpochs[deviceId] = epoch
        originChanged = true
      }
    }
    if (originChanged) {
      stateRows.push({
        id: "origin",
        spaceId: deps.spaceId,
        lastEpochByDevice: mergedEpochs,
      })
    }
  }
  if (stateRows.length > 0) {
    await db.accountSyncState.bulkPut(stateRows)
  }
}

/**
 * Applies pulled batches in order and moves the cursor past each. `pulledFrom`
 * is the cursor they were pulled at; a batch that no longer follows on from the
 * stored cursor is refused with `CursorMovedError`.
 */
export async function applyBatches(
  deps: ApplyDeps,
  batches: readonly PulledBatch[],
  pulledFrom?: number
): Promise<ApplyResult> {
  const result: ApplyResult = { applied: 0, parked: 0, tables: new Set() }
  const keyCache = new Map<number, Promise<CryptoKey>>()
  let cursorFrom = pulledFrom
  // The push lane only raises the sequence: an op it settles meanwhile is
  // merged instead of skipped, which changes nothing.
  const cursor = await cursorOf(deps.db, deps.spaceId)
  for (const batch of batches) {
    const prepared: Prepared[] = []
    for (let index = 0; index < batch.ops.length; index++) {
      let op: Op
      try {
        op = parseOp(batch.ops[index])
      } catch (error) {
        if (error instanceof OpError)
          throw new OpIntegrityError(`malformed op at ${batch.firstSeq + index}`)
        throw error
      }
      const serverSeq = batch.firstSeq + index
      prepared.push(
        wroteHere(deps, op, cursor)
          ? { kind: "skip", serverSeq }
          : await prepare(deps, op, serverSeq, keyCache)
      )
    }
    await write(
      deps,
      prepared,
      { cursorSeq: batch.lastSeq, ...(cursorFrom === undefined ? {} : { cursorFrom }) },
      result
    )
    if (cursorFrom !== undefined) cursorFrom = batch.lastSeq
  }
  return result
}

/** Applies every parked op this device can apply now (a newer key chain, a newer build). */
export async function replayInbox(deps: ApplyDeps): Promise<ApplyResult> {
  const result: ApplyResult = { applied: 0, parked: 0, tables: new Set() }
  const inbox = deps.db.accountSyncInbox
  const keyCache = new Map<number, Promise<CryptoKey>>()
  const pageSize = 250
  let after = 0
  for (;;) {
    // Each schema's sequence is ordered. Merge at most one page of keys per
    // supported schema before decoding, preserving the global server order.
    const keys = await Promise.all(
      Array.from({ length: SYNC_SCHEMA_VERSION }, (_, i) =>
        inbox
          .where("[op.schemaVer+serverSeq]")
          .between([i + 1, after], [i + 1, Infinity], false, true)
          .limit(pageSize)
          .primaryKeys()
      )
    )
    const page = keys
      .flat()
      .sort((a, b) => a - b)
      .slice(0, pageSize)
    if (!page.length) break
    const ready: Prepared[] = []
    const done: number[] = []
    for (const row of await inbox.bulkGet(page)) {
      if (!row) continue
      const prepared = await prepare(deps, row.op, row.serverSeq, keyCache)
      if (prepared.kind === "park") continue
      ready.push(prepared)
      done.push(row.serverSeq)
    }
    if (done.length > 0) await write(deps, ready, { fromInbox: done }, result)
    if (page.length < pageSize) break
    after = page[page.length - 1]
  }
  return result
}

/** Parked ops, by reason (the sync section says why changes are waiting). */
export async function parkedCounts(db: CogniaDB): Promise<{ schema: number; key: number }> {
  const [schema, key] = await Promise.all([
    db.accountSyncInbox.where("reason").equals("schema").count(),
    db.accountSyncInbox.where("reason").equals("key").count(),
  ])
  return { schema, key }
}
