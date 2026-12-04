// Dexie CRUD for the pet subsystem (v67). Dexie is the source of truth for the
// profile, per-character bindings, the activity ledger, and achievement unlocks;
// the React layer reads these reactively via `useLiveQuery`. Modeled on the
// small data-module pattern in `lib/db/shared-links.ts`.
//
// Needs decay is NOT applied here — this module stores/returns raw rows. Lazy
// decay is a pure function (`lib/pet/needs/decay.ts`) applied at the read site so
// storage stays a faithful record of the last settled values.

import type { Character } from "@cognia/agent-config-types"
import { activeDatabaseName, getDb } from "./schema"
import { publishSyncInvalidate } from "@/lib/sync/host-invalidate"
import { latestTombstoneAtInDb, recordTombstones } from "./tombstones"
import {
  assertPetScopeCurrent,
  bumpPetGeneration,
  capturePetScope,
  enqueuePetWork,
  notifyPetResetCompleted,
  type PetScopeToken,
} from "./pet-scope"
import type {
  PetAchievementRecord,
  PetActivityRow,
  PetCharacterBinding,
  PetInventoryRow,
  PetProfile,
} from "@/types/pet"

/** Newest-N kept in the ledger; older rows are pruned (never silently — see prune). */
export const PET_ACTIVITY_CAP = 2000

const GLOBAL_ID = "global" as const

function parseIsoMs(value: string | undefined): number {
  if (!value) return 0
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : 0
}

/**
 * Keep host-side sync timestamps strictly monotonic across wall-clock
 * rollbacks and same-millisecond writes (F43). When no existing watermark
 * (`floors`) is >= `candidateMs`, returns `candidateMs` unchanged.
 */
export function nextMonotonicPetMs(candidateMs: number, ...floors: number[]): number {
  let maxFloor = 0
  for (const floor of floors) {
    if (Number.isFinite(floor) && floor > maxFloor) maxFloor = floor
  }
  const base = Number.isFinite(candidateMs) ? candidateMs : Date.now()
  return maxFloor > 0 && base <= maxFloor ? maxFloor + 1 : base
}

// ── Profile ────────────────────────────────────────────────────────────────

export async function getPetProfile(): Promise<PetProfile | undefined> {
  return getDb().petProfile.get(GLOBAL_ID)
}

/** Insert or replace the singleton profile. */
export async function upsertPetProfile(profile: PetProfile): Promise<PetProfile> {
  await getDb().petProfile.put(profile)
  return profile
}

/** Shallow-merge a patch into the stored profile inside a read-write transaction.
 *  Returns the merged row, or undefined if no profile exists yet. */
export async function patchPetProfile(
  patch: Partial<PetProfile>,
  now = Date.now(),
  opts: { scope?: PetScopeToken } = {}
): Promise<PetProfile | undefined> {
  if (opts.scope) assertPetScopeCurrent(opts.scope)
  const db = getDb()
  return db.transaction("rw", db.petProfile, db.syncTombstones, async () => {
    if (opts.scope) assertPetScopeCurrent(opts.scope)
    const cur = await db.petProfile.get(GLOBAL_ID)
    if (!cur) return undefined
    const tombstoneFloor = await latestTombstoneAtInDb(db, "petProfile")
    const writeMs = nextMonotonicPetMs(now, parseIsoMs(cur.updatedAt), tombstoneFloor)
    const next: PetProfile = {
      ...cur,
      ...patch,
      id: GLOBAL_ID,
      updatedAt: new Date(writeMs).toISOString(),
    }
    await db.petProfile.put(next)
    return next
  })
}

// ── Activity ledger ──────────────────────────────────────────────────────────

/** Append one ledger entry, then prune to the newest `PET_ACTIVITY_CAP` rows atomically. */
export async function appendPetActivity(entry: Omit<PetActivityRow, "id">): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.petActivityLog, async () => {
    const id = (await db.petActivityLog.add(entry as PetActivityRow)) as number
    const count = await db.petActivityLog.count()
    if (count > PET_ACTIVITY_CAP) {
      const overflow = count - PET_ACTIVITY_CAP
      const oldest = await db.petActivityLog.orderBy("ts").limit(overflow).primaryKeys()
      if (oldest.length > 0) await db.petActivityLog.bulkDelete(oldest as number[])
    }
    return id
  })
}

/** Drop ledger rows beyond the cap (oldest first). Returns the number removed. */
export async function prunePetActivity(cap = PET_ACTIVITY_CAP): Promise<number> {
  const db = getDb()
  const count = await db.petActivityLog.count()
  if (count <= cap) return 0
  const overflow = count - cap
  const oldest = await db.petActivityLog.orderBy("ts").limit(overflow).primaryKeys()
  if (oldest.length > 0) await db.petActivityLog.bulkDelete(oldest as number[])
  return oldest.length
}

/** Newest-first slice of the ledger. */
export async function listPetActivity(limit = 100): Promise<PetActivityRow[]> {
  return getDb().petActivityLog.orderBy("ts").reverse().limit(limit).toArray()
}

/**
 * One page of the ledger, newest first by append order, strictly older than
 * `beforeId` (the id of the last row the caller already has). Without
 * `beforeId` it is the newest page. Paging by the auto-increment key instead
 * of an offset keeps a page stable while new rows keep arriving at the head.
 */
export async function listPetActivityPage(
  beforeId: number | undefined,
  limit: number
): Promise<PetActivityRow[]> {
  const table = getDb().petActivityLog
  const range = beforeId === undefined ? table.toCollection() : table.where(":id").below(beforeId)
  return range.reverse().limit(Math.max(0, limit)).toArray()
}

/**
 * Every ledger row from `fromId` up, newest first. The journal pins its live
 * head here once older pages are loaded, so a row arriving at the head cannot
 * push another one out of the head page and into the gap above the older ones.
 */
export async function listPetActivitySince(fromId: number): Promise<PetActivityRow[]> {
  return getDb().petActivityLog.where(":id").aboveOrEqual(fromId).reverse().toArray()
}

/** Tally activity counts by kind across the (capped) ledger window. */
export async function getPetActivityCounters(): Promise<Record<string, number>> {
  const rows = await getDb().petActivityLog.toArray()
  const counters: Record<string, number> = {}
  for (const row of rows) counters[row.kind] = (counters[row.kind] ?? 0) + 1
  return counters
}

// ── Character bindings ───────────────────────────────────────────────────────

export async function getPetBinding(characterId: string): Promise<PetCharacterBinding | undefined> {
  return getDb().petCharacterBindings.get(characterId)
}

/**
 * The `updatedAt` (epoch ms) a binding written now must carry: later than every
 * live binding and every binding tombstone, so a paired phone's cursor never
 * skips the write after a host clock rollback (F43). Every binding writer calls
 * this inside its own transaction, which must cover `petCharacterBindings` and
 * `syncTombstones`.
 */
export async function nextPetBindingWriteMs(
  db: ReturnType<typeof getDb>,
  candidateMs: number
): Promise<number> {
  const [existing, tombstoneFloor] = await Promise.all([
    db.petCharacterBindings.toArray(),
    latestTombstoneAtInDb(db, "petCharacterBindings"),
  ])
  const maxRowMs = existing.reduce((max, row) => Math.max(max, parseIsoMs(row.updatedAt)), 0)
  return nextMonotonicPetMs(candidateMs, maxRowMs, tombstoneFloor)
}

export async function upsertPetBinding(binding: PetCharacterBinding): Promise<PetCharacterBinding> {
  const db = getDb()
  return db.transaction("rw", db.petCharacterBindings, db.syncTombstones, async () => {
    const candidateMs = parseIsoMs(binding.updatedAt)
    const writeMs = await nextPetBindingWriteMs(db, candidateMs > 0 ? candidateMs : Date.now())
    const next =
      candidateMs > 0 && writeMs === candidateMs
        ? binding
        : { ...binding, updatedAt: new Date(writeMs).toISOString() }
    await db.petCharacterBindings.put(next)
    return next
  })
}

export async function deletePetBinding(characterId: string, now = Date.now()): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.petCharacterBindings, db.syncTombstones, async () => {
    const at = await nextPetBindingWriteMs(db, now)
    await db.petCharacterBindings.delete(characterId)
    // A paired phone mirrors bindings (companion sync); without the tombstone a
    // removed binding would stay on the phone indefinitely.
    await recordTombstones("petCharacterBindings", [characterId], at, undefined, db)
  })
}

export async function listPetBindings(): Promise<PetCharacterBinding[]> {
  return getDb().petCharacterBindings.orderBy("updatedAt").reverse().toArray()
}

export interface PetBindingsWithCharacters {
  /** Every character a session can bind, each showing its effective profile. */
  characters: Character[]
  bindings: PetCharacterBinding[]
}

/**
 * What the console's binding tab lists: the characters and their bindings in
 * one read, so the tab renders one loading state instead of two.
 *
 * Characters come through `listResolvedCharacters`, not the raw table: that
 * includes pack characters (a session can carry one, so `usePet` can bind
 * one) and resolves a variant's effective name. Imported lazily so the many
 * pet callers of this module do not load the character and pack registries.
 */
export async function listPetBindingsWithCharacters(): Promise<PetBindingsWithCharacters> {
  const { listResolvedCharacters } = await import("./characters")
  const [characters, bindings] = await Promise.all([listResolvedCharacters(), listPetBindings()])
  return { characters, bindings }
}

// ── Achievements ─────────────────────────────────────────────────────────────

export async function listPetAchievements(): Promise<PetAchievementRecord[]> {
  return getDb().petAchievements.orderBy("unlockedAt").toArray()
}

/** Record an unlock (idempotent — first write wins on the unlock time). */
export async function recordPetAchievement(id: string, now = Date.now()): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.petAchievements, db.syncTombstones, async () => {
    const existing = await db.petAchievements.get(id)
    if (existing) return false
    const [latestRow, tombstoneFloor] = await Promise.all([
      db.petAchievements.orderBy("unlockedAt").last(),
      latestTombstoneAtInDb(db, "petAchievements"),
    ])
    const unlockedAt = nextMonotonicPetMs(now, latestRow?.unlockedAt ?? 0, tombstoneFloor)
    await db.petAchievements.put({ id, unlockedAt })
    return true
  })
}

// ── Inventory (v94) ──────────────────────────────────────────────────────────

export async function listPetInventory(): Promise<PetInventoryRow[]> {
  return getDb().petInventory.toArray()
}

export async function getPetInventoryItem(id: string): Promise<PetInventoryRow | undefined> {
  return getDb().petInventory.get(id)
}

/** Add `qty` of an item (creates the row when first acquired). */
export async function addPetInventory(
  id: string,
  qty: number,
  now = Date.now(),
  opts: { scope?: PetScopeToken } = {}
): Promise<PetInventoryRow> {
  if (opts.scope) assertPetScopeCurrent(opts.scope)
  const db = getDb()
  return db.transaction("rw", db.petInventory, db.syncTombstones, async () => {
    if (opts.scope) assertPetScopeCurrent(opts.scope)
    const [all, tombstoneFloor] = await Promise.all([
      db.petInventory.toArray(),
      latestTombstoneAtInDb(db, "petInventory"),
    ])
    const cur = all.find((row) => row.id === id)
    const maxRowMs = all.reduce((max, row) => Math.max(max, Number(row.updatedAt ?? 0)), 0)
    const updatedAt = nextMonotonicPetMs(now, maxRowMs, tombstoneFloor)
    const next: PetInventoryRow = cur
      ? { ...cur, qty: cur.qty + qty, updatedAt }
      : { id, qty, acquiredAt: now, updatedAt }
    await db.petInventory.put(next)
    return next
  })
}

/** Decrement `qty`; the row is deleted at 0. False when not owned in quantity. */
export async function decrementPetInventory(
  id: string,
  qty = 1,
  now = Date.now(),
  opts: { scope?: PetScopeToken } = {}
): Promise<boolean> {
  if (opts.scope) assertPetScopeCurrent(opts.scope)
  const db = getDb()
  return db.transaction("rw", db.petInventory, db.syncTombstones, async () => {
    if (opts.scope) assertPetScopeCurrent(opts.scope)
    const [all, tombstoneFloor] = await Promise.all([
      db.petInventory.toArray(),
      latestTombstoneAtInDb(db, "petInventory"),
    ])
    const cur = all.find((row) => row.id === id)
    if (!cur || cur.qty < qty) return false
    const maxRowMs = all.reduce((max, row) => Math.max(max, Number(row.updatedAt ?? 0)), 0)
    const at = nextMonotonicPetMs(now, maxRowMs, tombstoneFloor)
    if (cur.qty === qty) {
      await db.petInventory.delete(id)
      // Using the last one removes the row, which the mirror only learns from
      // a tombstone; otherwise the phone keeps showing an item that is gone.
      await recordTombstones("petInventory", [id], at, undefined, db)
    } else {
      await db.petInventory.put({ ...cur, qty: cur.qty - qty, updatedAt: at })
    }
    return true
  })
}

// ── Reset ────────────────────────────────────────────────────────────────────

/**
 * Wipe all pet data (used by the settings "reset" action).
 *
 * Bumps the pet & conversation generations BEFORE entering `enqueuePetWork` so
 * any already-running controller write, hatch, or chat turn aborts before
 * touching storage (F19, F20), then clears every pet table and records sync
 * tombstones atomically inside one Dexie transaction before notifying mounted
 * runtimes to seed a fresh egg (F21).
 */
export async function resetPet(now = Date.now()): Promise<void> {
  const dbName = activeDatabaseName()
  bumpPetGeneration(dbName)
  const resetScope = capturePetScope()

  await enqueuePetWork(async () => {
    assertPetScopeCurrent(resetScope)
    const db = getDb()
    await db.transaction(
      "rw",
      [
        db.petProfile,
        db.petCharacterBindings,
        db.petActivityLog,
        db.petAchievements,
        db.petConversationV2,
        db.petInventory,
        db.syncTombstones,
      ],
      async () => {
        assertPetScopeCurrent(resetScope)
        // Collected before the clear: `Table.clear()` fires no Dexie hooks, so
        // neither the tombstones nor the sync invalidation below would happen on
        // their own, and a paired phone would keep mirroring the old pet.
        const [
          profile,
          achievements,
          inventory,
          bindings,
          profileTombstoneFloor,
          achievementsTombstoneFloor,
          inventoryTombstoneFloor,
          bindingsTombstoneFloor,
        ] = await Promise.all([
          db.petProfile.get(GLOBAL_ID),
          db.petAchievements.toArray(),
          db.petInventory.toArray(),
          db.petCharacterBindings.toArray(),
          latestTombstoneAtInDb(db, "petProfile"),
          latestTombstoneAtInDb(db, "petAchievements"),
          latestTombstoneAtInDb(db, "petInventory"),
          latestTombstoneAtInDb(db, "petCharacterBindings"),
        ])
        const achievementIds = achievements.map((row) => String(row.id))
        const inventoryIds = inventory.map((row) => String(row.id))
        const bindingIds = bindings.map((row) => String(row.characterId))

        const profileAt = nextMonotonicPetMs(
          now,
          parseIsoMs(profile?.updatedAt),
          profileTombstoneFloor
        )
        const achievementsAt = nextMonotonicPetMs(
          now,
          achievements.reduce((max, row) => Math.max(max, Number(row.unlockedAt ?? 0)), 0),
          achievementsTombstoneFloor
        )
        const inventoryAt = nextMonotonicPetMs(
          now,
          inventory.reduce((max, row) => Math.max(max, Number(row.updatedAt ?? 0)), 0),
          inventoryTombstoneFloor
        )
        const bindingsAt = nextMonotonicPetMs(
          now,
          bindings.reduce((max, row) => Math.max(max, parseIsoMs(row.updatedAt)), 0),
          bindingsTombstoneFloor
        )

        await Promise.all([
          db.petProfile.clear(),
          db.petCharacterBindings.clear(),
          db.petActivityLog.clear(),
          db.petAchievements.clear(),
          db.petConversationV2.clear(),
          db.petInventory.clear(),
        ])
        await Promise.all([
          recordTombstones("petProfile", ["global"], profileAt, undefined, db),
          recordTombstones("petAchievements", achievementIds, achievementsAt, undefined, db),
          recordTombstones("petInventory", inventoryIds, inventoryAt, undefined, db),
          recordTombstones("petCharacterBindings", bindingIds, bindingsAt, undefined, db),
        ])
      }
    )
  })

  // The activity log needs no tombstones: the phone drops its copy when the
  // profile tombstone (or a new profile generation) arrives.
  for (const table of [
    "petProfile",
    "petAchievements",
    "petInventory",
    "petCharacterBindings",
    "petActivityLog",
  ] as const) {
    publishSyncInvalidate(table)
  }

  notifyPetResetCompleted(dbName)
}
