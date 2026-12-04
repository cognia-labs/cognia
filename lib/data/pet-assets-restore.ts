// The restore side of the pet's appearance files (ADR-0058 D20), shared by the
// buffered package restore (`apply-package.ts`) and the streaming restore
// (`read-stream-package.ts`). The files' shapes and validators are the pet's,
// reached through the `pet-assets-backup` port; this file only accounts for
// what the port did in the restore's summary.
//
// Pet files are written outside the main restore transaction: their bytes are
// verified by SHA-256 first, which cannot run inside an IndexedDB transaction.
// Live2D files can land before their model rows (a stream defers the pet
// rows to its end), so once the rows are in, files whose model did not land
// are removed. Finally the receipt lists every appearance asset the pet
// references that this device still lacks, with re-import as the recovery.

import { loadPort } from "@/lib/modules/ports"
import { BackupSourceCollector, type SessionAssetSourceChunk } from "./session-assets-backup"
import type { MissingPetAsset, PetAssetsBackupPort } from "@/types/modules/ports/pet-assets-backup"
import type { BackupPayloadV3, ImportMergeStrategy, ImportSummary } from "./types"

/** What one restore did with pet files so far. */
export interface PetAppearanceRestoreState {
  /** The backup carried pet appearance data (models, files, bindings, the skin setting). */
  carried: boolean
  writtenModelFileIds: string[]
  failed: MissingPetAsset[]
}

export function emptyPetAppearanceRestore(): PetAppearanceRestoreState {
  return { carried: false, writtenModelFileIds: [], failed: [] }
}

/** Whether a payload (or a slice of one) carries pet appearance data. */
export function carriesPetAppearance(
  payload: Pick<BackupPayloadV3, "petModels" | "petAssets" | "petCharacterBindings" | "settings">
): boolean {
  return Boolean(
    payload.petModels?.length ||
    payload.petAssets?.length ||
    payload.petCharacterBindings?.length ||
    payload.settings?.petSettings
  )
}

function add(target: Record<string, number>, part: Record<string, number>): void {
  for (const [table, value] of Object.entries(part)) target[table] = (target[table] ?? 0) + value
}

/**
 * A collector for `petAssetChunks`. Each asset carries all of its own bytes,
 * so two assets with an identical file (the same texture in two models)
 * repeat its chunks; the repeat is skipped rather than refused.
 */
export function newPetAssetSourceCollector(): BackupSourceCollector {
  return new BackupSourceCollector({ repeatedSources: "skip" })
}

/**
 * Decode a package's inline `petAssetChunks`. A malformed chunk leaves the
 * bytes out (their descriptors then report `bytes-incomplete`) rather than
 * failing a restore whose rows already committed.
 */
export function collectPetAssetSources(
  chunks: readonly SessionAssetSourceChunk[] | undefined
): ReadonlyMap<string, Blob> {
  if (!chunks?.length) return new Map()
  try {
    const collector = newPetAssetSourceCollector()
    for (const chunk of chunks) collector.append(chunk)
    return collector.finish()
  } catch {
    return new Map()
  }
}

/** The port, or null where no module provides it (then pet files are skipped). */
export function loadPetAssetsBackupPort(): Promise<PetAssetsBackupPort | null> {
  return loadPort("pet-assets-backup")
}

/** Restore one batch of descriptors whose bytes are in `sources`. */
export async function restorePetAssetBatch(args: {
  port: PetAssetsBackupPort
  rows: readonly unknown[]
  sources: ReadonlyMap<string, Blob>
  mergeStrategy: ImportMergeStrategy
  summary: ImportSummary
  state: PetAppearanceRestoreState
}): Promise<void> {
  if (args.rows.length === 0) return
  args.state.carried = true
  const result = await args.port.restore({
    rows: args.rows,
    sources: args.sources,
    mergeStrategy: args.mergeStrategy,
  })
  add(args.summary.added, result.added)
  add(args.summary.overwritten, result.overwritten)
  add(args.summary.skipped, result.skipped)
  args.state.writtenModelFileIds.push(...result.writtenModelFileIds)
  args.state.failed.push(...result.failed)
}

/**
 * Once every pet row has landed: drop Live2D files whose model did not land,
 * then report what the pet still lacks. A failure here never fails a restore
 * that already committed; the receipt simply says less.
 */
export async function finishPetAppearanceRestore(args: {
  port: PetAssetsBackupPort
  summary: ImportSummary
  state: PetAppearanceRestoreState
}): Promise<void> {
  const { port, summary, state } = args
  if (!state.carried) return
  await port.pruneOrphanModelFiles(state.writtenModelFileIds).catch(() => 0)
  const missing = await port.findMissing(state.failed).catch(() => [] as MissingPetAsset[])
  if (missing.length > 0) summary.missingPetAssets = missing
}
