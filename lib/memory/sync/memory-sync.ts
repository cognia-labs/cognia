import { loggers } from "@cognia/logging"
import { sha256Hex } from "@cognia/rag/retrieval-profile"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { reapplyQueuedMemoryCommands } from "@/lib/memory/api/mirror-memory"
import type { Transport } from "@/lib/tauri/transport-types"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import {
  createProfileDekStore,
  ProfileDekProtocolError,
  type ProfileDekHandle,
} from "@/lib/rag/profile-dek-store"

import { readTableSnapshot } from "@/lib/sync/delta"
import { runSyncHandler } from "@/lib/sync/handlers/base"
import {
  createMemorySyncRowV1,
  MEMORY_SYNC_PROFILE_ID,
  openMemorySyncRowV1,
  type EncryptedMemorySyncRowV1,
} from "@/lib/sync/memory-content-protocol"
import type { SyncCursor, SyncDelta, SyncOutcome, SyncServeContext } from "@/lib/sync/types"

interface ProfileDekPairingResponseV1 {
  protocolVersion: 1
  profileId: string
  keyId: string
  rawKey: string
}

export const MOBILE_MEMORY_CACHE_LIMIT = 1_000

export async function pruneMobileMemoryCache(limit = MOBILE_MEMORY_CACHE_LIMIT): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Memory cache limit must be positive")
  const table = getDb().memories
  if ((await table.count()) <= limit) return 0
  const rows = await table.toArray()
  if (rows.length <= limit) return 0
  rows.sort(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) ||
      right.lastAccessedAt - left.lastAccessedAt ||
      right.updatedAt - left.updatedAt ||
      left.id.localeCompare(right.id)
  )
  const deleteIds = rows.slice(limit).map((row) => row.id)
  await table.bulkDelete(deleteIds)
  return deleteIds.length
}

function decodeBase64(value: string): Uint8Array {
  if (typeof atob === "function") {
    const binary = atob(value)
    return Uint8Array.from(binary, (character) => character.charCodeAt(0))
  }
  return new Uint8Array(Buffer.from(value, "base64"))
}

export async function ensurePairedMemoryDek(
  transport: Transport,
  profileId: string,
  keyId: string,
  store: Pick<
    ReturnType<typeof createProfileDekStore>,
    "load" | "importPaired"
  > = createProfileDekStore(),
  assertCurrent: () => void = () => {}
): Promise<CryptoKey> {
  assertCurrent()
  const existing = await store.load(profileId, keyId)
  assertCurrent()
  if (existing) return existing.key
  const response = await transport.call<ProfileDekPairingResponseV1>(
    "retrieval_profile_dek_export",
    { profileId, contentProtocolVersion: 1 }
  )
  if (
    response.protocolVersion !== 1 ||
    response.profileId !== profileId ||
    response.keyId !== keyId
  ) {
    throw new ProfileDekProtocolError()
  }
  assertCurrent()
  const rawKey = decodeBase64(response.rawKey)
  try {
    await store.importPaired(profileId, keyId, rawKey, {
      authenticated: true,
      protocolVersion: response.protocolVersion,
    })
  } finally {
    rawKey.fill(0)
  }
  const imported = await store.load(profileId, keyId)
  if (!imported) throw new ProfileDekProtocolError()
  return imported.key
}

type LoadDek = (profileId: string, keyId: string) => Promise<CryptoKey | null>

function cachedDekLoader(loadDek: LoadDek): LoadDek {
  const keys = new Map<string, CryptoKey | null>()
  return async (profileId, keyId) => {
    const cacheKey = `${profileId}\u0000${keyId}`
    if (!keys.has(cacheKey)) keys.set(cacheKey, await loadDek(profileId, keyId))
    return keys.get(cacheKey)!
  }
}

async function openMemoryRows(
  rows: readonly EncryptedMemorySyncRowV1[],
  loadDek: LoadDek,
  assertCurrent: () => void
): Promise<{ memories: Memory[]; missingDek: string[] }> {
  const memories: Memory[] = []
  const missingDek: string[] = []
  for (const row of rows) {
    const key = await loadDek(row.profileId, row.envelope.keyId)
    assertCurrent()
    if (key) memories.push(await openMemorySyncRowV1(row, key))
    else missingDek.push(row.id)
  }
  return { memories, missingDek }
}

/**
 * Put the host's own version of the memories a refused command named into the
 * mirror. Edits to them that are still queued are applied again on top: the
 * host has not answered those yet.
 *
 * Returns false when nothing could be read from `current` (an older host sends
 * none), so the caller falls back to pulling the table again.
 */
export async function applyCurrentMemories(
  current: unknown,
  loadDek: LoadDek = async (profileId, keyId) =>
    (await createProfileDekStore().load(profileId, keyId))?.key ?? null
): Promise<boolean> {
  const { rows, gone } = (current ?? {}) as Partial<CurrentMemories>
  if (!Array.isArray(rows) || !Array.isArray(gone) || rows.length + gone.length === 0) return false
  const scope = captureDatabaseScope()
  const { memories, missingDek } = await openMemoryRows(rows, cachedDekLoader(loadDek), () =>
    scope.assertActive()
  )
  if (missingDek.length > 0) return false
  scope.assertActive()
  const db = getDb()
  await db.transaction("rw", db.memories, async () => {
    await db.memories.bulkPut(memories)
    await db.memories.bulkDelete(gone)
  })
  await reapplyQueuedMemoryCommands(
    memories.map((memory) => memory.id),
    scope
  )
  return true
}

/**
 * Pull long-term `memories` from the desktop so the mobile companion can show
 * recalled memories offline. Read-mostly mirror — memories are written by the
 * desktop consolidation path; the phone only displays them.
 */
export function syncMemories(
  transport: Transport,
  cursor: SyncCursor,
  deps: {
    loadDek: LoadDek
  } = {
    loadDek: (profileId, keyId) =>
      ensurePairedMemoryDek(transport, profileId, keyId, undefined, cursor.assertCurrent),
  }
): Promise<SyncOutcome> {
  // Per-session DEK cache keyed by `(profileId, keyId)` avoids re-fetching /
  // re-importing the same AES-GCM key on every row of a multi-row slice.
  const loadCachedDek = cachedDekLoader(deps.loadDek)
  return runSyncHandler<EncryptedMemorySyncRowV1>(
    {
      table: "memories",
      getTable: () => getDb().memories as never,
      applyRows: async (rows, assertCurrent) => {
        const { memories, missingDek: quarantinedMissingDek } = await openMemoryRows(
          rows,
          loadCachedDek,
          assertCurrent
        )
        // Fail closed if the entire slice lacked any readable DEK (unpaired/locked);
        // isolate individual rows carrying an unknown rotated keyId when sibling rows succeed.
        if (memories.length === 0 && quarantinedMissingDek.length > 0) {
          throw new ProfileDekProtocolError()
        }
        if (quarantinedMissingDek.length > 0) {
          loggers.sync.warn("[memory-sync] quarantined rows missing profile DEK", {
            count: quarantinedMissingDek.length,
            sampleIds: quarantinedMissingDek.slice(0, 5),
          })
        }
        assertCurrent()
        if (memories.length > 0) {
          await getDb().memories.bulkPut(memories)
          await reapplyQueuedMemoryCommands(memories.map((memory) => memory.id))
        }
        assertCurrent()
        await pruneMobileMemoryCache()
      },
    },
    transport,
    cursor
  )
}

// ── Host-side reader ─────────────────────────────────────────────────────────

/** How many memories a paired client's first pull carries, newest first. */
export const MEMORY_COLD_START_LIMIT = 500

/**
 * What the host's memory reader takes through `SyncServeContext.deps`; tests
 * inject the DEK and the cold-start limit, production passes neither.
 */
export interface MemorySyncServeDeps {
  getMemoryDek?: () => Promise<ProfileDekHandle>
  memoryColdStartLimit?: number
}

/** Who is asking, and what of this host's memory they may read right now. */
async function authorizePairedRead(context: SyncServeContext) {
  const pairedReader: "owner" | "member" =
    context.pairedReader === undefined
      ? "owner"
      : context.pairedReader === "owner"
        ? "owner"
        : "member"
  const [{ companionCaller }, { authorizeMemoryRead }, { filterPairedMemories }] =
    await Promise.all([
      import("@/lib/memory/api/caller"),
      import("@/lib/memory/api/read-memory"),
      import("@/lib/memory/runtime/build-deps"),
    ])
  const authorized = await authorizeMemoryRead(
    companionCaller(context.callerDeviceId, pairedReader)
  )
  const filterReadable = async (rows: Memory[]): Promise<Memory[]> => {
    if (!authorized.ok) return []
    const allowed = rows.filter((row) => authorized.read.isAuthorized(row))
    return allowed.length > 0 ? filterPairedMemories(allowed, pairedReader) : []
  }
  return { pairedReader, authorized, filterReadable }
}

type PairedRead = Awaited<ReturnType<typeof authorizePairedRead>>

/**
 * What this device may see, as one opaque value.
 *
 * Row timestamps say which memories changed, not which became visible: turning
 * a temporary mode off, or widening a device's namespaces, changes no row. The
 * client hands this value back with its next pull, and a different one means
 * its mirror was built for another view.
 */
async function visibilityToken({ authorized, pairedReader }: PairedRead): Promise<string> {
  if (!authorized.ok) return "none"
  const { namespaces } = authorized.caller
  const { readableScopes, isolatedProjectId } = authorized.read.policy
  return sha256Hex(
    JSON.stringify([
      pairedReader,
      [...readableScopes].sort(),
      isolatedProjectId ?? null,
      namespaces
        ? Object.entries(namespaces)
            .map(([kind, ids]) => [kind, ids ? [...ids].sort() : null])
            .sort(([left], [right]) => String(left).localeCompare(String(right)))
        : null,
    ])
  )
}

/**
 * The newest memories this device may see. A bounded walk from newest to
 * oldest: it neither loads the whole table nor re-traverses it per page.
 */
async function readNewestReadable(limit: number, read: PairedRead): Promise<Memory[]> {
  const visible: Memory[] = []
  const pageSize = Math.max(limit, MEMORY_COLD_START_LIMIT)
  const seenIds = new Set<string>()
  const take = async (page: Memory[]) => {
    const fresh = page.filter((row) => !seenIds.has(row.id))
    for (const row of fresh) seenIds.add(row.id)
    visible.push(...(await read.filterReadable(fresh)).slice(0, limit - visible.length))
  }
  let cursorUpdatedAt: number | undefined
  while (visible.length < limit) {
    const page = await (
      cursorUpdatedAt === undefined
        ? getDb().memories.orderBy("updatedAt")
        : getDb().memories.where("updatedAt").belowOrEqual(cursorUpdatedAt)
    )
      .reverse()
      .limit(pageSize)
      .toArray()
    if (page.length === 0) break
    await take(page)
    if (visible.length >= limit || page.length < pageSize) break
    const oldestUpdatedAt = page[page.length - 1]!.updatedAt
    if (cursorUpdatedAt === undefined || oldestUpdatedAt < cursorUpdatedAt) {
      cursorUpdatedAt = oldestUpdatedAt
      continue
    }
    // The whole page shared one timestamp: take the remaining tied rows and
    // step strictly below it.
    await take(await getDb().memories.where("updatedAt").equals(oldestUpdatedAt).toArray())
    if (visible.length >= limit) break
    const older = await getDb()
      .memories.where("updatedAt")
      .below(oldestUpdatedAt)
      .reverse()
      .limit(1)
      .toArray()
    if (older.length === 0) break
    cursorUpdatedAt = older[0]!.updatedAt
  }
  return visible
}

/**
 * The memories a paired client pulls, encrypted under the shared memory DEK
 * (retrieval content protocol v1, which the host checks before it gets here).
 *
 * Enforces both the device's `principalGrants` (`companion:<deviceId>`) and the
 * Host-stamped `pairedReader` audience (`ADR-0243` phase 2B-2). When `pairedReader`
 * is omitted on direct test calls, defaults to `"owner"` only if omitted at the
 * TS helper boundary; `desktop-sync-source` and Rust `PairedReaderTransport`
 * always stamp `"owner"` or `"member"` explicitly (unknown roles fail closed as
 * `"member"`). Rows withheld or revoked after an earlier pull are emitted in
 * `deleted_ids` so incremental sync purges stale local mirrors.
 *
 * `next_cursor` names the view the answer was made for ({@link visibilityToken}).
 * A client whose mirror was built for another view, or cannot say for which,
 * gets the newest readable rows again beside its delta, and the ids of every
 * row it may no longer hold.
 */
export async function readMemoriesDelta(
  since: number,
  context: SyncServeContext
): Promise<SyncDelta<unknown>> {
  const deps = context.deps as MemorySyncServeDeps
  const coldStartLimit = deps.memoryColdStartLimit ?? MEMORY_COLD_START_LIMIT
  if (!Number.isInteger(coldStartLimit) || coldStartLimit < 1) {
    throw new Error("Memory cold-start limit must be positive")
  }
  const read = await authorizePairedRead(context)
  const view = await visibilityToken(read)
  const firstPull = since === 0
  const viewChanged = !firstPull && context.cursor !== view

  if (!read.authorized.ok) {
    const { deletedIds, nextSince } = await readTableSnapshot("memories", since, {
      read: async () => [],
    })
    const heldIds = viewChanged
      ? ((await getDb().memories.toCollection().primaryKeys()) as string[])
      : []
    return {
      rows: [],
      deleted_ids: [...new Set([...deletedIds, ...heldIds])],
      next_since: nextSince,
      next_cursor: view,
      has_more: false,
    }
  }

  // The walk and the visibility checks below await more than this table, so no
  // transaction can hold them. The cut the answer reaches up to is read first:
  // whatever is written or deleted meanwhile is stamped after it and comes with
  // the next pull.
  const cut = await readTableSnapshot<Memory>("memories", since, {
    read: async (db) => {
      if (!firstPull) return db.memories.where("updatedAt").above(since).toArray()
      const newest = await db.memories.orderBy("updatedAt").last()
      return newest ? [newest] : []
    },
  })
  const sent = new Map<string, Memory>()
  const withheldIds = new Set<string>()
  if (!firstPull) {
    for (const row of await read.filterReadable(cut.rows)) sent.set(row.id, row)
    for (const row of cut.rows) if (!sent.has(row.id)) withheldIds.add(row.id)
    // A source message marked personal after the fact hides a memory from a
    // member without stamping it, so a member's older rows are checked each time.
    if (viewChanged || read.pairedReader === "member") {
      const all = await getDb().memories.toArray()
      const readable = new Set((await read.filterReadable(all)).map((row) => row.id))
      for (const row of all) if (!readable.has(row.id)) withheldIds.add(row.id)
    }
  }
  if (firstPull || viewChanged) {
    for (const row of await readNewestReadable(coldStartLimit, read)) sent.set(row.id, row)
  }

  return {
    rows: await encryptMemories([...sent.values()], deps),
    deleted_ids: [...new Set([...cut.deletedIds, ...withheldIds])].filter((id) => !sent.has(id)),
    next_since: cut.nextSince,
    next_cursor: view,
    has_more: false,
  }
}

/** What the host holds for the memories a refused command named. */
export interface CurrentMemories {
  rows: EncryptedMemorySyncRowV1[]
  /** Deleted, or not this device's to see. Which of the two is not said. */
  gone: string[]
}

/** The current state of `ids` for one paired device, read as its next pull would. */
export async function readCurrentMemories(
  ids: readonly string[],
  context: SyncServeContext
): Promise<CurrentMemories> {
  const wanted = [...new Set(ids)].slice(0, MEMORY_COLD_START_LIMIT)
  const read = await authorizePairedRead(context)
  const stored = (await getDb().memories.bulkGet(wanted)).filter((row) => row !== undefined)
  const readable = await read.filterReadable(stored)
  const readableIds = new Set(readable.map((row) => row.id))
  return {
    rows: await encryptMemories(readable, context.deps as MemorySyncServeDeps),
    gone: wanted.filter((id) => !readableIds.has(id)),
  }
}

async function encryptMemories(
  rows: readonly Memory[],
  deps: MemorySyncServeDeps
): Promise<EncryptedMemorySyncRowV1[]> {
  if (rows.length === 0) return []
  const dek = await (
    deps.getMemoryDek ?? (() => createProfileDekStore().getOrCreate(MEMORY_SYNC_PROFILE_ID))
  )()
  return Promise.all(rows.map((row) => createMemorySyncRowV1(row, dek)))
}
