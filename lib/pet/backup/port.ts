// The `pet-assets-backup` port (ADR-0058 D20): the pet's appearance files in
// a stream backup, for the kernel's backup writer and restorer.

import type { PetAssetsBackupPort } from "@/types/modules/ports/pet-assets-backup"
import {
  exportPetAssetRecords,
  findMissingPetAssets,
  petAssetBlobHashes,
  pruneOrphanPetModelFiles,
  restorePetAssetRows,
} from "./assets-backup"

export const port: PetAssetsBackupPort = {
  exportRecords: exportPetAssetRecords,
  blobHashes: petAssetBlobHashes,
  restore: restorePetAssetRows,
  pruneOrphanModelFiles: pruneOrphanPetModelFiles,
  findMissing: findMissingPetAssets,
}
