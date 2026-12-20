// The `pet-assets-backup` capability port (ADR-0058, ADR-0001; ADR-0250
// §14): the desktop pet's appearance files in a stream backup. The `pet`
// module provides it; the backup writer and restorer (`lib/data/`, kernel)
// ask through it because the files' shapes and validators are the pet's. With
// no provider, a backup carries no pet files and a restore reports none.
//
// The data shapes it moves live in `@/types/pet/assets-backup`, because the
// backup package (`lib/data/types.ts`, part of the plugin contract) names them.

import type {
  MissingPetAsset,
  PetAssetBackupRecord,
  PetAssetRestoreResult,
} from "@cognia/plugin-contract/types/pet/assets-backup"

export type {
  MissingPetAsset,
  PetAssetBackupRecord,
  PetAssetBackupRow,
  PetAssetBlobRef,
  PetAssetKind,
  PetAssetRestoreResult,
} from "@cognia/plugin-contract/types/pet/assets-backup"

export interface PetAssetsBackupPort {
  /** Descriptors and their chunks, each asset's chunks right after its descriptor. */
  exportRecords(options: { chunkBytes: number }): AsyncIterable<PetAssetBackupRecord>
  /** The content hashes a descriptor's bytes are named by, or null for a malformed row. */
  blobHashes(row: unknown): string[] | null
  /**
   * Write descriptors whose bytes are in `sources` (content hash → bytes) on
   * the active account database, under the restore's merge strategy. Never
   * throws for a bad row: it lands in `failed`.
   */
  restore(input: {
    rows: readonly unknown[]
    sources: ReadonlyMap<string, Blob>
    mergeStrategy: "overwrite" | "skip" | "duplicate"
  }): Promise<PetAssetRestoreResult>
  /** Delete Live2D files among `fileIds` whose model row did not land. Returns how many. */
  pruneOrphanModelFiles(fileIds: readonly string[]): Promise<number>
  /**
   * Appearance assets the pet references on this device but does not have,
   * plus those of `failed` (descriptors a restore could not write) that are
   * still absent, keeping their failure reason.
   */
  findMissing(failed: readonly MissingPetAsset[]): Promise<MissingPetAsset[]>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "pet-assets-backup": PetAssetsBackupPort
  }
}
