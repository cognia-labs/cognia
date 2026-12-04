// The `pet-assets-backup` capability port (ADR-0058 D20, ADR-0001; ADR-0250
// §14): the desktop pet's appearance files in a stream backup. The `pet`
// module provides it; the backup writer and restorer (`lib/data/`, kernel)
// ask through it because the files' shapes and validators are the pet's. With
// no provider, a backup carries no pet files and a restore reports none.
//
// What travels: every Live2D model file (`petModelFiles`; the model rows ride
// the portable `petModels` table), every Sprite atlas (`petSpritePacks`) and
// every Media Pack (`petMediaPacks`). Each is one descriptor row in the
// `petAssets` section, followed by its bytes as content-hashed base64 chunks
// in the `petAssetChunks` binary section, the same chunk shape as the session
// assets' (`SessionAssetSourceChunk`).

import type { SessionAssetSourceChunk } from "@cognia/plugin-contract/lib/data/session-assets-backup"

/** One file's bytes, named by SHA-256 so the restore can verify them. */
export interface PetAssetBlobRef {
  contentHash: string
  size: number
  mime: string
}

export type PetAssetBackupRow =
  | {
      kind: "live2dFile"
      /** `${modelId}:${path}`, the file row's primary key. */
      id: string
      modelId: string
      path: string
      blob: PetAssetBlobRef
    }
  | {
      kind: "spritePack"
      id: string
      displayName: string
      description: string
      spriteVersionNumber: 1 | 2
      createdAt: number
      blob: PetAssetBlobRef
    }
  | {
      kind: "mediaPack"
      id: string
      displayName: string
      /** The pack's manifest as installed; validated again on restore. */
      manifest: unknown
      totalBytes: number
      createdAt: number
      entries: Array<{ path: string; blob: PetAssetBlobRef }>
    }

export type PetAssetBackupRecord =
  | { section: "petAssets"; rows: PetAssetBackupRow[] }
  | { section: "petAssetChunks"; rows: SessionAssetSourceChunk[] }

/** The kinds of appearance asset a restore can find missing. */
export type PetAssetKind = "live2d" | "spritePack" | "mediaPack"

/**
 * An appearance asset this device lacks after a restore, and why:
 * `not-in-backup` — something references it (a Live2D model row, the skin
 * setting, a character binding) but the backup carried no bytes for it, as
 * with a backup made before these files travelled or a v3 package;
 * `bytes-incomplete` — the backup named it but its bytes were missing or did
 * not match their hash; `invalid` — its bytes arrived but do not form a valid
 * asset. Re-importing it (Settings → Pet → Appearance) is the recovery.
 */
export interface MissingPetAsset {
  kind: PetAssetKind
  id: string
  /** Its display name, when one is known. */
  name?: string
  /** For a Live2D model, the file that could not be restored, when one is named. */
  path?: string
  reason: "not-in-backup" | "bytes-incomplete" | "invalid"
}

export interface PetAssetRestoreResult {
  added: Record<string, number>
  overwritten: Record<string, number>
  skipped: Record<string, number>
  /** Descriptors that could not be restored. */
  failed: MissingPetAsset[]
  /** Live2D file ids written, for the orphan prune once the model rows land. */
  writtenModelFileIds: string[]
}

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
