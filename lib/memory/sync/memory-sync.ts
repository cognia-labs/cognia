import { loggers } from "@cognia/logging"
import { getDb } from "@/lib/db/schema"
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

/**
 * Pull long-term `memories` from the desktop so the mobile companion can show
 * recalled memories offline. Read-mostly mirror — memories are written by the
 * desktop consolidation path; the phone only displays them.
 */
export function syncMemories(
  transport: Transport,
  cursor: SyncCursor,
  deps: {
    loadDek: (profileId: string, keyId: string) => Promise<CryptoKey | null>
  } = {
    loadDek: (profileId, keyId) =>
      ensurePairedMemoryDek(transport, profileId, keyId, undefined, cursor.assertCurrent),
  }
): Promise<SyncOutcome> {
  // Per-session DEK cache keyed by `(profileId, keyId)` avoids re-fetching /
  // re-importing the same AES-GCM key on every row of a multi-row slice.
  const dekCache = new Map<string, CryptoKey | null>()
  const loadCachedDek = async (profileId: string, keyId: string): Promise<CryptoKey | null> => {
    const cacheKey = `${profileId}\u0000${keyId}`
    if (dekCache.has(cacheKey)) return dekCache.get(cacheKey)!
    const loaded = await deps.loadDek(profileId, keyId)
    dekCache.set(cacheKey, loaded)
    return loaded
  }
  return runSyncHandler<EncryptedMemorySyncRowV1>(
    {
      table: "memories",
      getTable: () => getDb().memories as never,
      applyRows: async (rows, assertCurrent) => {
        const memories: Memory[] = []
        const quarantinedMissingDek: string[] = []
        for (const row of rows) {
          const key = await loadCachedDek(row.profileId, row.envelope.keyId)
          assertCurrent()
          if (!key) {
            quarantinedMissingDek.push(row.id)
            continue
          }
          memories.push(await openMemorySyncRowV1(row, key))
        }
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
  const caller = companionCaller(context.callerDeviceId, pairedReader)
  const authorized = await authorizeMemoryRead(caller)

  if (!authorized.ok) {
    const { deletedIds, nextSince } = await readTableSnapshot("memories", since, {
      read: async () => [],
    })
    const existingIds =
      since === 0 ? [] : ((await getDb().memories.toCollection().primaryKeys()) as string[])
    return {
      rows: [],
      deleted_ids: [...new Set([...deletedIds, ...existingIds])],
      next_since: nextSince,
      has_more: false,
    }
  }

  if (since === 0) {
    // The walk below awaits more than this table, so no transaction can hold
    // it. The cut it answers up to is read first: whatever is written or
    // deleted during the walk is stamped after the cut and comes next pull.
    const cut = await readTableSnapshot<Memory>("memories", 0, {
      read: async (db) => {
        const newest = await db.memories.orderBy("updatedAt").last()
        return newest ? [newest] : []
      },
    })
    // Bounded cursor walk from newest to oldest: avoids both loading the entire
    // `memories` table and O(N²) `.offset()` re-traversal across pages.
    const visible: Memory[] = []
    const pageSize = Math.max(coldStartLimit, MEMORY_COLD_START_LIMIT)
    const seenIds = new Set<string>()
    let cursorUpdatedAt: number | undefined
    while (visible.length < coldStartLimit) {
      const page = await (
        cursorUpdatedAt === undefined
          ? getDb().memories.orderBy("updatedAt")
          : getDb().memories.where("updatedAt").belowOrEqual(cursorUpdatedAt)
      )
        .reverse()
        .limit(pageSize)
        .toArray()
      if (page.length === 0) break
      const fresh = page.filter((row) => {
        if (seenIds.has(row.id)) return false
        seenIds.add(row.id)
        return true
      })
      const namespaceAllowed = fresh.filter((row) => authorized.read.isAuthorized(row))
      if (namespaceAllowed.length > 0) {
        const pageVisible = await filterPairedMemories(namespaceAllowed, pairedReader)
        for (const row of pageVisible) {
          visible.push(row)
          if (visible.length >= coldStartLimit) break
        }
      }
      if (visible.length >= coldStartLimit || page.length < pageSize) break
      const oldestUpdatedAt = page[page.length - 1]!.updatedAt
      if (cursorUpdatedAt !== undefined && oldestUpdatedAt >= cursorUpdatedAt) {
        // Entire page shared one timestamp; process any remaining tied rows and
        // advance strictly below `oldestUpdatedAt`.
        const tied = (
          await getDb().memories.where("updatedAt").equals(oldestUpdatedAt).toArray()
        ).filter((row) => {
          if (seenIds.has(row.id)) return false
          seenIds.add(row.id)
          return true
        })
        const tiedAllowed = tied.filter((row) => authorized.read.isAuthorized(row))
        if (tiedAllowed.length > 0) {
          const tiedVisible = await filterPairedMemories(tiedAllowed, pairedReader)
          for (const row of tiedVisible) {
            visible.push(row)
            if (visible.length >= coldStartLimit) break
          }
        }
        if (visible.length >= coldStartLimit) break
        const nextOlder = await getDb()
          .memories.where("updatedAt")
          .below(oldestUpdatedAt)
          .reverse()
          .limit(1)
          .toArray()
        if (nextOlder.length === 0) break
        cursorUpdatedAt = nextOlder[0]!.updatedAt
      } else {
        cursorUpdatedAt = oldestUpdatedAt
      }
    }
    const sent = new Set(visible.map((row) => row.id))
    return {
      rows: await encryptMemories(visible, deps),
      deleted_ids: cut.deletedIds.filter((id) => !sent.has(id)),
      next_since: cut.nextSince,
      has_more: false,
    }
  }

  const {
    rows: changed,
    deletedIds,
    nextSince,
  } = await readTableSnapshot<Memory>("memories", since, {
    read: (db) => db.memories.where("updatedAt").above(since).toArray(),
  })
  const namespaceAllowed = changed.filter((row) => authorized.read.isAuthorized(row))
  const visible =
    namespaceAllowed.length > 0 ? await filterPairedMemories(namespaceAllowed, pairedReader) : []
  const visibleIds = new Set(visible.map((row) => row.id))
  const withheldIds = new Set<string>()
  for (const row of changed) {
    if (!visibleIds.has(row.id)) withheldIds.add(row.id)
  }
  // If `principalGrants` narrows this device's namespaces OR this caller is a
  // paired member, also purge older rows that became unauthorized or privately
  // marked without bumping `row.updatedAt` (e.g. owner -> member demotion or
  // late personal marking of a source message).
  if (authorized.caller.namespaces !== undefined || pairedReader === "member") {
    const allRows = await getDb().memories.toArray()
    const namespaceAllowedAll = allRows.filter((row) => authorized.read.isAuthorized(row))
    const visibleAllIds =
      namespaceAllowedAll.length > 0
        ? new Set(
            (await filterPairedMemories(namespaceAllowedAll, pairedReader)).map((row) => row.id)
          )
        : new Set<string>()
    for (const row of allRows) {
      if (!visibleAllIds.has(row.id) && !visibleIds.has(row.id)) {
        withheldIds.add(row.id)
      }
    }
  }

  return {
    rows: await encryptMemories(visible, deps),
    deleted_ids: [...new Set([...deletedIds, ...withheldIds])].filter((id) => !visibleIds.has(id)),
    next_since: nextSince,
    has_more: false,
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
