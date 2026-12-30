/**
 * CRUD layer for the `twins` Dexie table (schema v29).
 *
 * The Twin row is the multi-twin container — characters bind to a twin via
 * `Character.twinId`, and every twin* table (sources / chunks / profile /
 * drafts / jobs) filters by the same id. Decoupling the registry from
 * Character lets one twin power several characters and lets the user
 * rename / archive / delete a twin from a single place.
 *
 * Cascade-delete semantics live in `deleteTwin` — it wipes every twin* row
 * and (best-effort) detaches any Character that still references the id.
 * The remote vector store is the caller's responsibility because deletion
 * needs the current vector backend config; see the Twin Selector UI for
 * the wiring.
 */

import type { Twin, TwinEmbeddingIndexRecord } from "@cognia/plugin-contract/types/twin/index"
import {
  collectReleasedTwinSourceOriginals,
  releaseTwinSourceOriginalRefs,
} from "./twin-source-originals"
import { captureDatabaseScope, getDb } from "./schema"
import { recordTombstones } from "./tombstones"

function newId(): string {
  return "twn_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

export type TwinInput = Omit<Twin, "id" | "createdAt" | "updatedAt"> &
  Partial<Pick<Twin, "id" | "createdAt" | "updatedAt">>

export async function createTwin(draft: TwinInput): Promise<Twin> {
  const now = Date.now()
  const row: Twin = {
    id: draft.id ?? newId(),
    name: draft.name,
    color: draft.color,
    description: draft.description,
    createdAt: draft.createdAt ?? now,
    updatedAt: draft.updatedAt ?? now,
    archived: draft.archived,
  }
  await getDb().twins.add(row)
  return row
}

export async function getTwin(id: string): Promise<Twin | undefined> {
  return getDb().twins.get(id)
}

export async function listTwins(opts: { includeArchived?: boolean } = {}): Promise<Twin[]> {
  const rows = await getDb().twins.orderBy("updatedAt").reverse().toArray()
  if (opts.includeArchived) return rows
  return rows.filter((t) => !t.archived)
}

/** Convenience for `useLiveQuery` — same shape, returns array directly. */
export function observeTwins(opts: { includeArchived?: boolean } = {}): Promise<Twin[]> {
  return listTwins(opts)
}

export async function renameTwin(id: string, name: string): Promise<Twin | undefined> {
  const trimmed = name.trim()
  if (!trimmed) throw new Error("renameTwin: name must be non-empty")
  return updateTwin(id, { name: trimmed })
}

export async function updateTwin(
  id: string,
  patch: Partial<Omit<Twin, "id" | "createdAt">>,
  reviewed?: Pick<Twin, "createdAt" | "updatedAt">
): Promise<Twin | undefined> {
  const scope = captureDatabaseScope()
  const db = getDb()
  return db.transaction("rw", db.twins, async () => {
    const row = await db.twins.get(id)
    if (!row) return
    if (reviewed && (row.createdAt !== reviewed.createdAt || row.updatedAt !== reviewed.updatedAt))
      return
    scope.assertActive()
    const next = { ...row, ...patch, updatedAt: Math.max(Date.now(), row.updatedAt + 1) }
    await db.twins.put(next)
    scope.assertActive()
    return next
  })
}

export async function archiveTwin(id: string, archived = true): Promise<Twin | undefined> {
  return updateTwin(id, { archived })
}

/**
 * Clone the twin metadata row. Sources / chunks / profile / drafts / jobs
 * are NOT copied — those live in their own tables and are cheap to
 * recreate via re-ingest. UI should warn the user that the clone starts
 * empty so they re-upload (or M1's "Re-parse" path handles it).
 *
 * Returns the new Twin row.
 */
export async function cloneTwin(sourceId: string, newName: string): Promise<Twin> {
  const source = await getTwin(sourceId)
  if (!source) throw new Error(`cloneTwin: source twin ${sourceId} not found`)
  return createTwin({
    name: newName.trim() || `${source.name} (copy)`,
    color: source.color,
    description: source.description,
    // The index record does not travel: the clone starts with no chunks.
  })
}

/** Record what built the twin's current vector index (written by ingest). */
export async function setTwinEmbeddingIndex(
  id: string,
  record: TwinEmbeddingIndexRecord
): Promise<Twin | undefined> {
  return updateTwin(id, { embeddingIndex: record })
}

export interface ResetTwinEmbeddingIndexResult {
  /** Local chunk rows removed. */
  chunks: number
  /** Sources reset to `pending` — the set a rebuild re-ingests. */
  sourceIds: string[]
  /** Style samples whose cached embedding was dropped. */
  styleEmbeddingsCleared: number
}

/**
 * Local half of a twin index rebuild, in one Dexie transaction: drop every
 * chunk row, reset each live source to `pending`, drop cached style-sample
 * embeddings (they were produced by the old model and the lazy backfill
 * re-embeds them with the current one), and clear `embeddingIndex`. The remote
 * vector collection is the caller's job (`rebuildTwinIndex` in
 * `lib/twin/lifecycle.ts`).
 */
export async function resetTwinEmbeddingIndex(id: string): Promise<ResetTwinEmbeddingIndexResult> {
  const db = getDb()
  const result: ResetTwinEmbeddingIndexResult = {
    chunks: 0,
    sourceIds: [],
    styleEmbeddingsCleared: 0,
  }
  await db.transaction(
    "rw",
    [db.twins, db.twinChunks, db.twinSources, db.twinProfile],
    async () => {
      result.chunks = await db.twinChunks.where("twinId").equals(id).delete()
      const sources = await db.twinSources.where("twinId").equals(id).toArray()
      for (const source of sources) {
        if (source.status === "deleted") continue
        await db.twinSources.update(source.id, (row) => {
          row.status = "pending"
          row.chunkCount = 0
          delete row.errorMessage
          delete row.parsedAt
        })
        result.sourceIds.push(source.id)
      }
      const profile = await db.twinProfile.where("twinId").equals(id).first()
      if (profile) {
        let cleared = 0
        const styleSamples = profile.styleSamples.map((sample) => {
          if (!Array.isArray(sample.embedding)) return sample
          cleared += 1
          const { embedding: _dropped, ...rest } = sample
          return rest
        })
        if (cleared > 0) {
          await db.twinProfile.put({ ...profile, styleSamples, updatedAt: Date.now() })
          result.styleEmbeddingsCleared = cleared
        }
      }
      await db.twins.update(id, (row) => {
        const target = row as Twin
        delete target.embeddingIndex
        target.updatedAt = Date.now()
      })
    }
  )
  return result
}

/**
 * Hard-delete a twin and every twin* row that references it. The remote
 * vector store is NOT touched here — caller must drop those entries via
 * the active store client (see `components/twin/twin-selector.tsx`).
 *
 * Returns counts so the UI can render a useful confirmation toast.
 */
export interface DeleteTwinResult {
  sources: number
  chunks: number
  drafts: number
  jobs: number
  profileDeleted: boolean
  detachedCharacterIds: string[]
}

export async function deleteTwin(
  id: string,
  options: { skipExternalCleanup?: boolean } = {}
): Promise<DeleteTwinResult> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const result: DeleteTwinResult = {
    sources: 0,
    chunks: 0,
    drafts: 0,
    jobs: 0,
    profileDeleted: false,
    detachedCharacterIds: [],
  }
  await db.transaction(
    "rw",
    [
      db.twins,
      db.twinSources,
      db.twinChunks,
      db.twinProfile,
      db.twinDrafts,
      db.twinJobs,
      db.characters,
      db.syncTombstones,
      db.messageMediaRefs,
      db.messageMedia,
    ],
    async () => {
      result.chunks = await db.twinChunks.where("twinId").equals(id).delete()
      const sourceIds = (await db.twinSources.where("twinId").equals(id).primaryKeys()) as string[]
      scope.assertActive()
      const releasedOriginals = await releaseTwinSourceOriginalRefs(sourceIds, db)
      result.sources = await db.twinSources.where("twinId").equals(id).delete()
      // Read the draft ids before dropping them: `twins` and `twinDrafts` are
      // companion-synced, and without a tombstone a paired phone keeps a
      // deleted Twin in its selector and its drafts in the review queue
      // forever, because a pull only ever carries rows that still exist.
      const draftIds = (await db.twinDrafts.where("twinId").equals(id).primaryKeys()) as string[]
      const profile = await db.twinProfile.where("twinId").equals(id).first()
      const at = Date.now()
      await recordTombstones("twins", [id], at, undefined, db)
      await recordTombstones("twinDrafts", draftIds, at, undefined, db)
      await recordTombstones("twinProfile", profile ? [profile.id] : [], at, undefined, db)
      result.drafts = await db.twinDrafts.where("twinId").equals(id).delete()
      result.jobs = await db.twinJobs.where("twinId").equals(id).delete()
      if (profile) {
        await db.twinProfile.delete(profile.id)
        result.profileDeleted = true
      }
      // Detach any character that still references this id so it doesn't
      // dangle with a stale twinId pointing at a now-missing row. We scan
      // in memory because `characters.twinId` is not indexed (the field
      // was bolted on after the table existed for two schema versions).
      const characters = await db.characters.toArray()
      for (const character of characters) {
        if (character.twinId !== id) continue
        await db.characters.update(character.id, (obj) => {
          const o = obj as unknown as Record<string, unknown>
          delete o.twinId
          delete o.twinSettings
        })
        result.detachedCharacterIds.push(character.id)
      }
      await db.twins.delete(id)
      await collectReleasedTwinSourceOriginals(releasedOriginals, db)
      scope.assertActive()
    }
  )
  if (options.skipExternalCleanup || !scope.isActive()) return result

  // Resources that live OUTSIDE the twin Dexie DB can't be part of the
  // transaction above, so clean them up after it commits. Both are best-effort
  // — a failure here must not turn a successful row delete into an error.
  //
  //  • Scheduler cron tasks: otherwise `twin::<id>::ingest|distill` keep firing
  //    and enqueueing jobs for a now-missing twin. `syncTwinCronToScheduler`
  //    with `undefined` removes both task rows.
  //  • Remote vector collection: otherwise every vector for the twin is
  //    orphaned in the remote store with nothing referencing it.
  try {
    const { syncTwinCronToScheduler } = await import("@/lib/twin/cron/cron-bridge")
    if (!scope.isActive()) return result
    await syncTwinCronToScheduler(id, undefined)
  } catch (err) {
    console.warn(`deleteTwin: failed to remove scheduler cron tasks for ${id}`, err)
  }
  try {
    const { dropTwinVectorCollection } = await import("@/lib/twin/ingest/persist")
    if (!scope.isActive()) return result
    await dropTwinVectorCollection(id)
  } catch (err) {
    console.warn(`deleteTwin: failed to drop remote vector collection for ${id}`, err)
  }

  return result
}

/**
 * Migration helper — discovers every distinct `twinId` referenced by an
 * existing twin* row and ensures a `twins` row exists for each. Used by
 * the v29 upgrade hook (and by tests) so users with twins created before
 * the registry table land in a coherent state.
 */
export async function backfillTwinRegistryFromUsage(): Promise<Twin[]> {
  const db = getDb()
  const existing = new Set((await db.twins.toArray()).map((t) => t.id))
  const seen = new Set<string>()
  for (const source of await db.twinSources.toArray()) seen.add(source.twinId)
  for (const chunk of await db.twinChunks.toArray()) seen.add(chunk.twinId)
  for (const profile of await db.twinProfile.toArray()) seen.add(profile.twinId)
  for (const draft of await db.twinDrafts.toArray()) seen.add(draft.twinId)
  for (const job of await db.twinJobs.toArray()) seen.add(job.twinId)
  for (const character of await db.characters.toArray()) {
    if (character.twinId) seen.add(character.twinId)
  }
  // Build a twinId → first-character lookup in memory because the
  // `characters` table does not have `twinId` indexed.
  const charactersByTwin = new Map<string, { name?: string }>()
  for (const character of await db.characters.toArray()) {
    if (character.twinId && !charactersByTwin.has(character.twinId)) {
      charactersByTwin.set(character.twinId, character)
    }
  }
  const created: Twin[] = []
  const now = Date.now()
  for (const id of seen) {
    if (!id || existing.has(id)) continue
    const character = charactersByTwin.get(id)
    const row: Twin = {
      id,
      name: character?.name || id,
      createdAt: now,
      updatedAt: now,
    }
    await db.twins.add(row)
    created.push(row)
  }
  return created
}
