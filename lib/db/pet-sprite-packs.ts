import {
  isValidSpritePackId,
  type SpriteV2InstallPayload,
  type SpriteVersionNumber,
} from "@/lib/pet/sprite-v2/import"
import { nextPetBindingWriteMs } from "./pet"
import { getDb } from "./schema"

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

/** Installed packs, ordered oldest-first. */
export async function listPetSpritePacks(): Promise<PetSpritePackRow[]> {
  return getDb().petSpritePacks.orderBy("createdAt").toArray()
}

/** Get one installed pack, or undefined when absent. */
export async function getPetSpritePack(id: string): Promise<PetSpritePackRow | undefined> {
  return getDb().petSpritePacks.get(id)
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
  if (await db.petSpritePacks.get(input.id)) {
    throw new Error(`Pet sprite pack '${input.id}' is already installed`)
  }
  const row: PetSpritePackRow = {
    ...input,
    totalBytes: input.spritesheet.size,
    createdAt,
  }
  try {
    await db.petSpritePacks.add(row)
  } catch (error) {
    if (error instanceof Error && error.name === "ConstraintError") {
      throw new Error(`Pet sprite pack '${input.id}' is already installed`)
    }
    throw error
  }
  return row
}

/** Delete one pack. A missing id is intentionally a no-op. */
export async function deletePetSpritePack(id: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.petSpritePacks, db.settings, db.petCharacterBindings, db.syncTombstones],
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
      // One monotonic stamp for every rewritten binding, so a paired phone
      // learns of the cleared skin even after a host clock rollback (F43).
      let updatedAt: string | undefined
      for (const binding of bindings) {
        if (binding.skin?.skinId !== "sprite-v2" || binding.skin.packId !== id) continue
        updatedAt ??= new Date(await nextPetBindingWriteMs(db, Date.now())).toISOString()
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
  const rows = await getDb().petSpritePacks.toArray()
  return {
    packs: rows.length,
    totalBytes: rows.reduce((sum, row) => sum + row.totalBytes, 0),
  }
}
