import { port } from "./port"
import {
  exportPetAssetRecords,
  findMissingPetAssets,
  petAssetBlobHashes,
  pruneOrphanPetModelFiles,
  restorePetAssetRows,
} from "./assets-backup"
import module from "../module"

describe("pet-assets-backup port", () => {
  it("is the pet's appearance-file backup, one function per operation", () => {
    expect(port).toEqual({
      exportRecords: exportPetAssetRecords,
      blobHashes: petAssetBlobHashes,
      restore: restorePetAssetRows,
      pruneOrphanModelFiles: pruneOrphanPetModelFiles,
      findMissing: findMissingPetAssets,
    })
  })

  it("is what the pet module provides under the port's id", async () => {
    const provided = module.provides?.find((entry) => entry.port === "pet-assets-backup")
    expect(provided).toBeDefined()
    expect((await provided!.load()).port).toBe(port)
  })
})
