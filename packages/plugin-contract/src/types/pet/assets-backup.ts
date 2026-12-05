// The desktop pet's appearance files in a stream backup (ADR-0058 D20,
// ADR-0001): the data shapes the backup package carries and a restore reports.
// The `pet-assets-backup` port (`types/modules/ports/pet-assets-backup.ts`)
// moves them; they live here because `BackupPackageV3` names them, and the
// plugin contract's declarations may not name a host path.
//
// What travels: every Live2D model file (`petModelFiles`; the model rows ride
// the portable `petModels` table), every Sprite atlas (`petSpritePacks`) and
// every Media Pack (`petMediaPacks`). Each is one descriptor row in the
// `petAssets` section, followed by its bytes as content-hashed base64 chunks
// in the `petAssetChunks` binary section, the same chunk shape as the session
// assets' (`SessionAssetSourceChunk`).

import type { SessionAssetSourceChunk } from "../../lib/data/session-assets-backup"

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
