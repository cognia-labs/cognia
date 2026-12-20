/**
 * Eval dataset + case persistence (Dexie v64).
 *
 * `evalDatasets` holds versioned, capability-scoped collections; `evalCases`
 * holds the per-dataset test items. Mutating a case (add / update / delete)
 * bumps the parent dataset's `version` so a run can pin exactly which dataset
 * snapshot produced a score (the design doc's "version your eval sets" rule).
 *
 * All Dexie access for these two tables lives here so the rest of the app never
 * opens them directly (mirrors `lib/db/agent-traces.ts`).
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { EvalCase, EvalDataset } from "@cognia/plugin-contract/types/eval/eval"
import { getDb, type CogniaDB } from "./schema"
import { deleteRunsForDataset } from "./eval-runs"

function datasetId(): string {
  return "evds_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

function caseId(): string {
  return "evc_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

function assetIds(evalCase: Pick<EvalCase, "contentParts">): Set<string> {
  return new Set(
    (evalCase.contentParts ?? []).flatMap((part) => (part.type === "asset" ? [part.assetId] : []))
  )
}

/** Device-local bytes stay outside backups. Check keys without reading encrypted payloads.
 * A legacy snapshot can hold a different revision of the same case ID. */
export async function casesMissingAssets(db: CogniaDB, rows: EvalCase[]): Promise<Set<EvalCase>> {
  const references = new Map<EvalCase, Set<string>>()
  const requested = new Set<string>()
  for (const row of rows) {
    if (!row.contentParts?.length) continue
    const ids = assetIds(row)
    if (!ids.size) continue
    references.set(row, ids)
    for (const id of ids) requested.add(id)
  }
  const missing = new Set<EvalCase>()
  if (!requested.size) return missing
  const present = new Set(
    await db.evalAssets
      .where("digest")
      .anyOf([...requested])
      .primaryKeys()
  )
  for (const [row, ids] of references) {
    if ([...ids].some((id) => !present.has(id))) missing.add(row)
  }
  return missing
}

export async function reconcileAssetReferences(
  previous: EvalCase[],
  next: EvalCase[],
  db = getDb()
): Promise<void> {
  const deltas = new Map<string, number>()
  for (const evalCase of previous) {
    for (const assetId of assetIds(evalCase)) deltas.set(assetId, (deltas.get(assetId) ?? 0) - 1)
  }
  for (const evalCase of next) {
    for (const assetId of assetIds(evalCase)) deltas.set(assetId, (deltas.get(assetId) ?? 0) + 1)
  }
  for (const [assetId, delta] of deltas) {
    if (delta === 0) continue
    const asset = await db.evalAssets.get(assetId)
    // Older backups could leave a case pointing to device-local bytes that
    // never arrived. Removing that link releases nothing. New links need bytes.
    if (!asset && delta < 0) continue
    if (!asset) throw new Error(`Evaluation asset ${assetId} is unavailable`)
    const referenceCount = asset.referenceCount + delta
    if (referenceCount < 0) {
      throw new Error(`Evaluation asset ${assetId} has an invalid reference count`)
    }
    await db.evalAssets.update(assetId, { referenceCount })
  }
}

export interface CreateDatasetInput {
  name: string
  description?: string
  capability: string
  id?: string
  createdAt?: number
  /** Gate template stamped onto the new dataset (from eval settings defaults). */
  gate?: import("@cognia/eval-core/domain/gate").GateThresholds
}

export async function createDataset(input: CreateDatasetInput): Promise<EvalDataset> {
  const now = input.createdAt ?? Date.now()
  const row: EvalDataset = {
    id: input.id ?? datasetId(),
    name: input.name,
    ...(input.description ? { description: input.description } : {}),
    capability: input.capability,
    version: 1,
    ...(input.gate && Object.keys(input.gate).length > 0 ? { gate: input.gate } : {}),
    createdAt: now,
    updatedAt: now,
  }
  await getDb().evalDatasets.put(row)
  return row
}

export async function getDataset(id: string): Promise<EvalDataset | undefined> {
  if (!id) return undefined
  return getDb().evalDatasets.get(id)
}

export async function listDatasets(): Promise<EvalDataset[]> {
  const rows = await getDb().evalDatasets.toArray()
  rows.sort((a, b) => b.updatedAt - a.updatedAt)
  return rows
}

export async function listDatasetsByCapability(capability: string): Promise<EvalDataset[]> {
  const rows = await getDb().evalDatasets.where("capability").equals(capability).toArray()
  rows.sort((a, b) => b.updatedAt - a.updatedAt)
  return rows
}

export async function updateDataset(
  id: string,
  patch: Partial<Pick<EvalDataset, "name" | "description" | "gate" | "defaultGrading">>
): Promise<EvalDataset | undefined> {
  const db = getDb()
  return db.transaction("rw", db.evalDatasets, async () => {
    const existing = await db.evalDatasets.get(id)
    if (!existing) return undefined
    const next = { ...existing, ...patch, updatedAt: Date.now() }
    await db.evalDatasets.put(next)
    return next
  })
}

/**
 * Delete a dataset and cascade every dependent table so no orphan rows survive:
 * its cases, its runs (which in turn cascade their per-case verdicts via
 * {@link deleteRunsForDataset}), and its immutable version snapshots. All in one
 * transaction — a dataset is the root of the eval object graph, so a partial
 * delete would strand runs/versions the UI can never reach again.
 *
 * `deleteVersionsForDataset` is deliberately NOT imported here: `eval-dataset-versions`
 * already imports from this module, so reusing it would create an import cycle.
 * The one-line `evalDatasetVersions` delete below is the same primitive inlined.
 */
export async function deleteDataset(id: string): Promise<void> {
  if (!id) return
  const db = getDb()
  await db.transaction(
    "rw",
    [
      db.evalDatasets,
      db.evalCases,
      db.evalRuns,
      db.evalRunCaseResults,
      db.evalDatasetVersions,
      db.evalAssets,
    ],
    async () => {
      const cases = await db.evalCases.where("datasetId").equals(id).toArray()
      await reconcileAssetReferences(cases, [], db)
      await db.evalCases.where("datasetId").equals(id).delete()
      await deleteRunsForDataset(id)
      await db.evalDatasetVersions.where("datasetId").equals(id).delete()
      await db.evalDatasets.delete(id)
    }
  )
}

/** Increment the parent dataset's version + updatedAt (case-mutation marker). */
async function bumpDatasetVersion(db: CogniaDB, ds: EvalDataset): Promise<void> {
  await db.evalDatasets.put({ ...ds, version: ds.version + 1, updatedAt: Date.now() })
}

function assertCaseOwner(row: EvalCase | undefined, owner: string) {
  if (row && row.datasetId !== owner) throw new Error(`Case "${row.id}" belongs to another dataset`)
}

export type AddCaseInput = Omit<
  EvalCase,
  "id" | "datasetId" | "capability" | "createdAt" | "updatedAt"
> & {
  id?: string
  /** Defaults to the dataset's capability when omitted. */
  capability?: string
  createdAt?: number
}

export async function addCase(datasetIdValue: string, input: AddCaseInput): Promise<EvalCase> {
  const db = getDb()
  return db.transaction("rw", [db.evalDatasets, db.evalCases, db.evalAssets], async () => {
    const ds = await db.evalDatasets.get(datasetIdValue)
    if (!ds) throw new Error(`addCase: dataset "${datasetIdValue}" not found`)
    const now = input.createdAt ?? Date.now()
    const row: EvalCase = {
      id: input.id ?? caseId(),
      datasetId: datasetIdValue,
      input: input.input,
      capability: input.capability ?? ds.capability,
      source: input.source,
      createdAt: now,
      updatedAt: now,
      ...(input.history ? { history: input.history } : {}),
      ...(input.contentParts ? { contentParts: input.contentParts } : {}),
      ...(input.reference ? { reference: input.reference } : {}),
      ...(input.failureMode ? { failureMode: input.failureMode } : {}),
      ...(input.sourceTraceId ? { sourceTraceId: input.sourceTraceId } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.tags ? { tags: input.tags } : {}),
      ...(input.split ? { split: input.split } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.inputVars ? { inputVars: input.inputVars } : {}),
    }
    const previous = input.id ? await db.evalCases.get(row.id) : undefined
    assertCaseOwner(previous, datasetIdValue)
    await reconcileAssetReferences(previous ? [previous] : [], [row], db)
    await db.evalCases.put(row)
    await bumpDatasetVersion(db, ds)
    return row
  })
}

/**
 * Stable, dataset-scoped id for a case imported from a source that has its own
 * row id. Namespacing by dataset lets two datasets import the same benchmark
 * without colliding, and keeps the id in the PRIMARY KEY so an upsert is a
 * plain `put` — no new compound index, so no Dexie version bump.
 */
export function importedCaseId(datasetIdValue: string, sourceId: string): string {
  // FNV-1a over the dataset id: short, stable, and collision risk is irrelevant
  // because the source id already scopes within a dataset in practice.
  let h = 0x811c9dc5
  for (let i = 0; i < datasetIdValue.length; i++) {
    h ^= datasetIdValue.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `evc_${(h >>> 0).toString(36)}_${sourceId}`
}

export interface BulkAddCasesOptions {
  /**
   * Treat `input.id` as a stable source id: existing rows with the same id are
   * OVERWRITTEN rather than duplicated, so re-importing a test set (e.g. after
   * fixing the field mapping) converges instead of doubling the dataset.
   */
  upsertBySourceId?: boolean
  /** Fired after each chunk lands, for import progress. */
  onProgress?: (written: number, total: number) => void
  /** Aborts between chunks; already-written chunks stay. */
  signal?: AbortSignal
}

export interface BulkAddCasesResult {
  added: number
  updated: number
}

/** Rows per transaction. Large enough to amortize, small enough to stay cancellable. */
const BULK_CHUNK = 200

/**
 * Insert cases in chunks. An uninterrupted import uses one revision.
 *
 * The first successful chunk advances the revision in its own transaction.
 * A later failure still leaves a visible revision for committed changes.
 * Never append to a revision already pinned by a concurrent snapshot reader.
 *
 * Not atomic across chunks by design: a 1300-case import held in one
 * transaction blocks every other Dexie reader for its duration, and a partial
 * import that reports how far it got is more useful than one that silently
 * rolls back. `onProgress` reports what actually landed. The release gate
 * stays closed until the last chunk commits. After cancellation or failure,
 * re-import the same ordered rows and mapping to resume at the first unwritten
 * chunk. This also avoids duplicating rows without stable source IDs.
 */
export async function bulkAddCases(
  datasetIdValue: string,
  inputs: (AddCaseInput & { /** Original owner for a native export only. */ datasetId?: string })[],
  options: BulkAddCasesOptions = {}
): Promise<BulkAddCasesResult> {
  const db = getDb()
  if (!inputs.length) {
    if (!(await db.evalDatasets.get(datasetIdValue)))
      throw new Error(`bulkAddCases: dataset "${datasetIdValue}" not found`)
    return { added: 0, updated: 0 }
  }
  const now = Date.now()
  let added = 0
  let updated = 0
  let written = 0
  let previousVersion: number | undefined
  let verifyPrefix = false

  // Import previews mint fresh timestamps and temporary IDs on every load.
  // Keep a digest and a per-import namespace, never case text or a growing ID list.
  let importId = ""
  if (inputs.length > BULK_CHUNK) {
    const hash = sha256.create()
    hash.update(utf8ToBytes(options.upsertBySourceId ? "upsert" : "append"))
    for (const row of inputs) {
      const id = row.id?.startsWith("evc_imp_") ? undefined : row.id
      hash.update(
        utf8ToBytes(JSON.stringify({ ...row, createdAt: undefined, updatedAt: undefined, id }))
      )
    }
    importId = bytesToHex(hash.digest())
  }

  while (written < inputs.length) {
    if (options.signal?.aborted) break
    await db.transaction(
      "rw",
      [db.evalDatasets, db.evalCases, db.evalAssets, db.evalDatasetVersions],
      async () => {
        const ds = await db.evalDatasets.get(datasetIdValue)
        if (!ds) throw new Error(`bulkAddCases: dataset "${datasetIdValue}" not found`)
        const pending = ds.incompleteImport
        if (pending && pending.id !== importId)
          throw new Error("Incomplete import. Re-import the original source and mapping to resume.")
        if (written && pending?.written !== written)
          throw new Error("Another import resumed this dataset")
        const offset = pending?.written ?? 0
        const slice = inputs.slice(offset, offset + BULK_CHUNK)
        // A fresh invocation or an intervening case edit invalidates the
        // cursor as proof that all earlier rows still exist. Check them once,
        // in the transaction that removes the release barrier.
        if (pending && ds.version !== previousVersion) verifyPrefix = true
        const repair = verifyPrefix && offset + slice.length === inputs.length
        const batch = repair ? inputs : slice
        const rowNamespace = pending?.rowNamespace ?? caseId()
        const committed = new Set(
          repair ? await db.evalCases.where("datasetId").equals(ds.id).primaryKeys() : []
        )
        // Native exports can name a row already owned by this dataset. Table
        // columns and exports from other datasets always use a scoped source ID.
        const localIds = new Set<string>()
        const traces = new Map<string, string>()
        if (options.upsertBySourceId) {
          const candidates = batch.flatMap((input) =>
            input.datasetId === ds.id && input.id ? [input.id] : []
          )
          if (candidates.length)
            for (const row of await db.evalCases.bulkGet(candidates))
              if (row?.datasetId === ds.id) localIds.add(row.id)
          const traceIds = batch.flatMap((input) =>
            input.sourceTraceId ? [input.sourceTraceId] : []
          )
          if (traceIds.length) {
            const existingTraces = await db.evalCases
              .where("sourceTraceId")
              .anyOf(traceIds)
              .toArray()
            for (const row of existingTraces)
              if (row.datasetId === ds.id && row.sourceTraceId)
                traces.set(row.sourceTraceId, row.id)
          }
        }
        const resolveId = (input: (typeof batch)[number], index: number) => {
          // A wizard preview regenerates temporary IDs each time. Keep their
          // persisted identity stable only for the lifetime of this import.
          if (
            inputs.length > BULK_CHUNK &&
            !input.datasetId &&
            !input.sourceTraceId &&
            (!input.id || input.id.startsWith("evc_imp_"))
          ) {
            return rowNamespace + "_" + index
          }
          if (!options.upsertBySourceId) return input.id ?? caseId()
          if (input.datasetId === ds.id && input.id && localIds.has(input.id)) return input.id
          if (input.sourceTraceId)
            return (
              traces.get(input.sourceTraceId) ??
              importedCaseId(ds.id, "trace-" + input.sourceTraceId)
            )
          return input.id ? importedCaseId(ds.id, input.id) : caseId()
        }
        const rows: EvalCase[] = []
        for (const [index, input] of batch.entries()) {
          const id = resolveId(input, repair ? index : offset + index)
          if (repair && index < offset && committed.has(id)) continue
          rows.push({
            id,
            datasetId: datasetIdValue,
            input: input.input,
            capability: input.capability ?? ds.capability,
            source: input.source,
            createdAt: input.createdAt ?? now,
            updatedAt: now,
            ...(input.history ? { history: input.history } : {}),
            ...(input.contentParts ? { contentParts: input.contentParts } : {}),
            ...(input.reference ? { reference: input.reference } : {}),
            ...(input.failureMode ? { failureMode: input.failureMode } : {}),
            ...(input.sourceTraceId ? { sourceTraceId: input.sourceTraceId } : {}),
            ...(input.notes ? { notes: input.notes } : {}),
            ...(input.tags ? { tags: input.tags } : {}),
            ...(input.split ? { split: input.split } : {}),
            ...(input.metadata ? { metadata: input.metadata } : {}),
            ...(input.inputVars ? { inputVars: input.inputVars } : {}),
          })
        }

        // Count repeated source IDs as updates, but reconcile each stored
        // owner once, from the value before this chunk to its final value.
        const byId = new Map<string, EvalCase>()
        for (const row of rows) {
          const first = byId.get(row.id)
          if (first) row.createdAt = first.createdAt
          byId.set(row.id, row)
        }
        const writes = [...byId.values()]
        const existing = await db.evalCases.bulkGet([...byId.keys()])
        updated += rows.length - writes.length
        existing.forEach((previous, index) => {
          if (previous) {
            assertCaseOwner(previous, datasetIdValue)
            const row = writes[index]
            row.createdAt = previous.createdAt
            // History supplies sparse observations. A local native export,
            // by contrast, explicitly replaces the entire saved case.
            if (
              row.sourceTraceId &&
              traces.get(row.sourceTraceId) === row.id &&
              !localIds.has(row.id)
            ) {
              writes[index] = {
                ...previous,
                ...row,
                capability: previous.capability,
                ...(row.reference && { reference: { ...previous.reference, ...row.reference } }),
                ...(row.metadata && { metadata: { ...previous.metadata, ...row.metadata } }),
              }
            }
            updated++
          } else added++
        })
        await reconcileAssetReferences(
          existing.filter((row): row is EvalCase => Boolean(row)),
          writes,
          db
        )
        await db.evalCases.bulkPut(writes)
        written = offset + slice.length
        if (written < inputs.length)
          ds.incompleteImport = { id: importId, total: inputs.length, written, rowNamespace }
        else delete ds.incompleteImport
        if (
          !offset ||
          (await db.evalDatasetVersions
            .where("[datasetId+version]")
            .equals([ds.id, ds.version])
            .first())
        ) {
          await bumpDatasetVersion(db, ds)
          previousVersion = ds.version + 1
        } else {
          await db.evalDatasets.put(ds)
          previousVersion = ds.version
        }
      }
    )

    options.onProgress?.(written, inputs.length)
  }

  return { added, updated }
}

export async function getCase(id: string): Promise<EvalCase | undefined> {
  if (!id) return undefined
  return getDb().evalCases.get(id)
}

export async function listCases(datasetIdValue: string, db = getDb()): Promise<EvalCase[]> {
  if (!datasetIdValue) return []
  const rows = await db.evalCases.where("datasetId").equals(datasetIdValue).toArray()
  rows.sort((a, b) => a.createdAt - b.createdAt)
  return rows
}

export async function updateCase(
  id: string,
  patch: Partial<Omit<EvalCase, "id" | "datasetId" | "createdAt">>
): Promise<EvalCase | undefined> {
  const db = getDb()
  return db.transaction("rw", [db.evalDatasets, db.evalCases, db.evalAssets], async () => {
    const existing = await db.evalCases.get(id)
    if (!existing) return undefined
    const next: EvalCase = { ...existing, ...patch, updatedAt: Date.now() }
    await reconcileAssetReferences([existing], [next], db)
    await db.evalCases.put(next)
    const ds = await db.evalDatasets.get(existing.datasetId)
    if (ds) await bumpDatasetVersion(db, ds)
    return next
  })
}

export async function deleteCase(id: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", [db.evalDatasets, db.evalCases, db.evalAssets], async () => {
    const existing = await db.evalCases.get(id)
    if (!existing) return
    await reconcileAssetReferences([existing], [], db)
    await db.evalCases.delete(id)
    const ds = await db.evalDatasets.get(existing.datasetId)
    if (ds) await bumpDatasetVersion(db, ds)
  })
}
