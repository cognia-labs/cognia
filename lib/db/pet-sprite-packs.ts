import type { IndexableType } from "dexie"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"
import {
  isValidSpritePackId,
  type SpriteV2InstallPayload,
  type SpriteVersionNumber,
} from "@/lib/pet/sprite-v2/import"
import { PET_STATE_ID } from "@cognia/plugin-contract/types/pet/index"
import { captureDatabaseScope, getDb } from "./schema"

/** One installed Codex/ChatGPT-compatible sprite atlas and its manifest metadata. */
export interface PetSpritePackRow {
  /** Stable lowercase manifest id. */
  id: string
  /** Human-facing pack name. */
  displayName: string
  /** Human-facing pack description. */
  description: string
  /** Atlas contract: 1 (9 state rows, 1536×1872) or 2 (plus 2 look rows, 1536×2288). */
  spriteVersionNumber: SpriteVersionNumber
  /** Raw PNG or WebP atlas, validated against `spriteVersionNumber` at import. */
  spritesheet: Blob
  /** Persisted atlas byte count for storage accounting. */
  totalBytes: number
  /** Epoch milliseconds when the pack was installed. */
  createdAt: number
}

export type StoredPetSpritePack = Omit<PetSpritePackRow, "spritesheet"> & {
  spritesheet: Blob | { type: string; bytes: ArrayBuffer }
}

// Private WebKit accepts binary buffers in IndexedDB but rejects Blob writes.
export async function encodePetSpritePack(row: PetSpritePackRow): Promise<StoredPetSpritePack> {
  const { spritesheet, ...info } = row
  return {
    ...info,
    spritesheet: { type: spritesheet.type, bytes: await readBlobAsArrayBuffer(spritesheet) },
  }
}

/** Installed packs, ordered oldest-first. */
export async function listPetSpritePacks(): Promise<Omit<PetSpritePackRow, "spritesheet">[]> {
  const keys = await getDb()
    .petSpritePacks.orderBy("[createdAt+id+displayName+totalBytes+description+spriteVersionNumber]")
    .keys()
  return keys.map((key: IndexableType) => {
    const [createdAt, id, displayName, totalBytes, description, spriteVersionNumber] = key as [
      number,
      string,
      string,
      number,
      string,
      SpriteVersionNumber,
    ]
    return { createdAt, id, displayName, totalBytes, description, spriteVersionNumber }
  })
}

export async function getPetSpritePackInfo(id: string) {
  return (await listPetSpritePacks()).find((pack) => pack.id === id)
}

/** Get one installed pack, or undefined when absent. */
export async function getPetSpritePack(
  id: string,
  db = getDb()
): Promise<PetSpritePackRow | undefined> {
  const row = await db.petSpritePacks.get(id)
  if (!row) return undefined
  const { spritesheet, ...info } = row
  const atlas =
    spritesheet instanceof Blob
      ? spritesheet
      : new Blob([spritesheet.bytes], { type: spritesheet.type })
  return { ...info, spritesheet: atlas }
}

/** Persist one previously validated v2 import without replacing an existing id. */
export async function addPetSpritePack(
  input: SpriteV2InstallPayload,
  createdAt = Date.now()
): Promise<PetSpritePackRow> {
  if (!isValidSpritePackId(input.id)) {
    throw new Error("Invalid pet sprite pack id")
  }
  if (input.spriteVersionNumber !== 1 && input.spriteVersionNumber !== 2) {
    throw new Error("Pet sprite pack spriteVersionNumber must be 1 or 2")
  }
  const db = getDb()
  const scope = captureDatabaseScope()
  const row: PetSpritePackRow = {
    ...input,
    totalBytes: input.spritesheet.size,
    createdAt,
  }
  const stored = await encodePetSpritePack(row)
  scope.assertActive()
  try {
    await db.petSpritePacks.add(stored)
  } catch (error) {
    if (error instanceof Error && error.name === "ConstraintError") {
      throw new Error(`Pet sprite pack '${input.id}' is already installed`)
    }
    throw error
  }
  return row
}

export async function bindCurrentPetSpritePack(characterId: string, packId: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.petState, db.petSpritePacks, db.petCharacterBindings],
    async () => {
      const state = await db.petState.get(PET_STATE_ID)
      if (state?.characterId !== characterId) throw new Error("The current pet character changed")
      if (!(await db.petSpritePacks.where(":id").equals(packId).count())) {
        throw new Error("The installed sprite pack is no longer available")
      }
      const binding = await db.petCharacterBindings.get(characterId)
      await db.petCharacterBindings.put({
        ...binding,
        characterId,
        skin: { skinId: "sprite-v2", packId },
        live2dModelId: undefined,
        updatedAt: new Date().toISOString(),
      })
    }
  )
}

/** Delete one pack. A missing id is intentionally a no-op. */
export async function deletePetSpritePack(id: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.petSpritePacks, db.settings, db.petCharacterBindings],
    async () => {
      const settings = await db.settings.get("singleton")
      if (settings?.petSettings?.activeSpritePackId === id) {
        await db.settings.put({
          ...settings,
          updatedAt: Date.now(),
          petSettings: {
            ...settings.petSettings,
            skinId:
              settings.petSettings.skinId === "sprite-v2" ? "svg" : settings.petSettings.skinId,
            activeSpritePackId: undefined,
          },
        })
      }
      const bindings = await db.petCharacterBindings.toArray()
      // One stamp for every binding this delete rewrites.
      const updatedAt = new Date().toISOString()
      for (const binding of bindings) {
        if (binding.skin?.skinId !== "sprite-v2" || binding.skin.packId !== id) continue
        await db.petCharacterBindings.put({ ...binding, skin: undefined, updatedAt })
      }
      await db.petSpritePacks.delete(id)
    }
  )
  const { invalidatePetSkinAsset } = await import("@/lib/pet/skin-assets")
  invalidatePetSkinAsset({ skinId: "sprite-v2", packId: id })
}

/** Aggregate persisted atlas storage without loading blob payloads elsewhere. */
export async function getPetSpritePackStorageUsage(): Promise<{
  packs: number
  totalBytes: number
}> {
  const rows = await listPetSpritePacks()
  return {
    packs: rows.length,
    totalBytes: rows.reduce((sum, row) => sum + row.totalBytes, 0),
  }
}
