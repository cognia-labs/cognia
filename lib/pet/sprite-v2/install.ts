// Install one sprite pet from its files: the one path both the appearance
// settings' file picker and the chat's hatched-pet offer take (ADR-0058 D6,
// D21). The files are untrusted; `validateSpriteV2Import` decides what a pack
// may be, and `addPetSpritePack` stores it.

import {
  addPetSpritePack,
  listPetSpritePacks,
  type PetSpritePackRow,
} from "@/lib/db/pet-sprite-packs"
import { bareSpritesheetManifest, SpriteV2ImportError, validateSpriteV2Import } from "./import"

/** A decoded image's size, read through the browser's image decoder. */
export async function readImageDimensions(image: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(image)
  try {
    return { width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

export interface SpritePackFiles {
  /** `pet.json`'s text, or absent for a bare sheet (read as a v1 pet). */
  manifestText?: string
  spritesheet: File
  /** For a bare sheet: the name when the file name yields none, and its description. */
  sheetLabels: { fallbackName: string; description: string }
  /** Ids already installed; listed from the database when absent. */
  existingIds?: readonly string[]
}

/**
 * Validate and store a sprite pet. Throws `SpriteV2ImportError` for anything
 * the importer refuses (`bad-manifest` for a `pet.json` that is not JSON).
 */
export async function installSpritePack(files: SpritePackFiles): Promise<PetSpritePackRow> {
  const existingIds = files.existingIds ?? (await listPetSpritePacks()).map((pack) => pack.id)
  let manifest: unknown
  if (files.manifestText === undefined) {
    manifest = bareSpritesheetManifest({
      fileName: files.spritesheet.name,
      mimeType: files.spritesheet.type,
      existingIds,
      fallbackName: files.sheetLabels.fallbackName,
      description: files.sheetLabels.description,
    })
  } else {
    try {
      manifest = JSON.parse(files.manifestText) as unknown
    } catch {
      throw new SpriteV2ImportError("bad-manifest", "pet.json is not valid JSON")
    }
  }
  const payload = await validateSpriteV2Import({
    manifest,
    spritesheet: files.spritesheet,
    readImageDimensions,
    existingIds: [...existingIds],
  })
  return addPetSpritePack(payload)
}
