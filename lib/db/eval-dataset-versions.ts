/**
 * Eval dataset version snapshots (Dexie v69).
 *
 * Approach A: freeze the current case set into an immutable row keyed by an
 * order-independent content hash so runs pin to an exact snapshot and
 * comparison stays apples-to-apples after later case edits. All Dexie access
 * for the table lives here (mirrors `lib/db/eval-datasets.ts`).
 *
 * Snapshots store case IDS, not copies. Storing copies meant every
 * edit-then-run cycle on a thousand-case benchmark wrote about half a megabyte
 * of duplicated case text into IndexedDB. Rows written before that change keep
 * their `cases` array and are still readable.
 */

import type { EvalDatasetVersion } from "@cognia/eval-core/domain/version"
import type { EvalCase } from "@cognia/plugin-contract/types/eval/eval"
import { getDb } from "./schema"
import { listCases, reconcileAssetReferences } from "./eval-datasets"

function versionId(): string {
  return "evdv_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

/**
 * Order-independent FNV-1a hash over normalized case JSON. Timestamps are
 * zeroed so a snapshot's identity depends on case content, not when rows were
 * written.
 */
export function hashCases(cases: EvalCase[]): string {
  const norm = cases
    .map((c) => JSON.stringify({ ...c, createdAt: 0, updatedAt: 0 }))
    .sort()
    .join("")
  let h = 0x811c9dc5
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

/**
 * Freeze the dataset's current cases into a version snapshot. Idempotent within
 * a dataset version: if a snapshot with the same content hash already exists
 * for the current `version`, it is returned instead of creating a duplicate.
 */
export async function snapshotVersion(datasetId: string): Promise<EvalDatasetVersion> {
  return (await freezeDataset(datasetId)).version
}

/** One transaction pins the dataset gate, case content and version for the executor. */
export async function freezeDataset(datasetId: string) {
  const db = getDb()
  return db.transaction("rw", [db.evalDatasets, db.evalCases, db.evalDatasetVersions], async () => {
    const ds = await db.evalDatasets.get(datasetId)
    if (!ds) throw new Error(`snapshotVersion: dataset "${datasetId}" not found`)
    const cases = await listCases(datasetId, db)
    const casesHash = hashCases(cases)
    const existing = await db.evalDatasetVersions
      .where("[datasetId+version]")
      .equals([datasetId, ds.version])
      .toArray()
    const dup = existing.find((v) => v.casesHash === casesHash)
    if (dup?.caseDigests) return { dataset: ds, cases, version: dup }
    const row: EvalDatasetVersion = {
      ...dup,
      id: dup?.id ?? versionId(),
      datasetId,
      version: ds.version,
      // Ids, not full copies — see the type's docblock. The hash still pins the
      // CONTENT, so an edit that leaves the id set unchanged still yields a new
      // snapshot.
      caseIds: cases.map((c) => c.id),
      caseDigests: Object.fromEntries(cases.map((c) => [c.id, hashCases([c])])),
      casesHash,
      createdAt: dup?.createdAt ?? Date.now(),
    }
    await db.evalDatasetVersions.put(row)
    return { dataset: ds, cases, version: row }
  })
}

export async function getVersion(id: string): Promise<EvalDatasetVersion | undefined> {
  if (!id) return undefined
  return getDb().evalDatasetVersions.get(id)
}

export async function listVersions(datasetId: string): Promise<EvalDatasetVersion[]> {
  if (!datasetId) return []
  const rows = await getDb().evalDatasetVersions.where("datasetId").equals(datasetId).toArray()
  rows.sort((a, b) => b.createdAt - a.createdAt)
  return rows
}

/**
 * Restore the dataset's case set to a snapshot.
 *
 * Deletes cases the snapshot did not contain and re-adds any the snapshot kept
 * a full copy of (legacy rows only — id-only snapshots cannot resurrect a
 * deleted case, which `planRestore` reports as `missing`). One transaction,
 * one version bump, so a restore is a single dataset version like any other
 * edit rather than N of them.
 *
 * Returns what actually happened; callers show it rather than assuming the
 * snapshot was reproduced exactly.
 */
export async function restoreVersion(
  versionId: string
): Promise<{ deleted: number; readded: number }> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.evalDatasetVersions, db.evalDatasets, db.evalCases, db.evalAssets],
    async () => {
      const version = await db.evalDatasetVersions.get(versionId)
      if (!version) throw new Error(`restoreVersion: version "${versionId}" not found`)
      const ds = await db.evalDatasets.get(version.datasetId)
      if (!ds) throw new Error(`restoreVersion: dataset "${version.datasetId}" not found`)
      const copies = version.cases ?? []
      const snapshotIds = new Set(version.caseIds ?? copies.map((c) => c.id))
      const current = await db.evalCases.where("datasetId").equals(ds.id).toArray()
      const stale = current.filter((c) => !snapshotIds.has(c.id))
      const present = new Set(current.map((c) => c.id))
      const missing = copies
        .filter((c) => !present.has(c.id))
        .map((c) => ({ ...c, datasetId: ds.id }))
      if (stale.length || missing.length) {
        await reconcileAssetReferences(stale, missing, db)
        if (stale.length) await db.evalCases.bulkDelete(stale.map((c) => c.id))
        // A legacy id may now belong to another dataset. A primary-key
        // conflict must abort the entire restore, including attachment counts.
        if (missing.length) await db.evalCases.bulkAdd(missing)
        await db.evalDatasets.put({ ...ds, version: ds.version + 1, updatedAt: Date.now() })
      }
      return { deleted: stale.length, readded: missing.length }
    }
  )
}

/** Set or clear a human tag on a version (e.g. "prod"). */
export async function tagVersion(id: string, tag: string): Promise<void> {
  const v = await getVersion(id)
  if (!v) return
  const next: EvalDatasetVersion = { ...v, ...(tag ? { tag } : {}) }
  if (!tag) delete next.tag
  await getDb().evalDatasetVersions.put(next)
}

export async function deleteVersionsForDataset(datasetId: string): Promise<void> {
  if (!datasetId) return
  await getDb().evalDatasetVersions.where("datasetId").equals(datasetId).delete()
}
