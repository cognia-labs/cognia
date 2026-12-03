import {
  isValidSpritePackId,
  type SpriteAtlasRows,
  type SpriteV2InstallPayload,
  type SpriteVersionNumber,
} from "@/lib/pet/sprite-v2/import"
import { getDb } from "./schema"

/** One installed Codex/ChatGPT-compatible sprite atlas and its manifest metadata. */
export interface PetSpritePackRow {
  /** Stable lowercase manifest id. */
  id: string
  /** Human-facing pack name. */
  displayName: string
  /** Human-facing pack description. */
  description: string
  /** Atlas contract discriminator: 2 (11-row Codex v2) or 1 (9-row ChatGPT web v1). */
  spriteVersionNumber: SpriteVersionNumber
  /** Validated animation row count (11 for 1536×2288, 9 for 1536×1872). Defaults to 11 on legacy v2 rows. */
  atlasRows?: SpriteAtlasRows
  /** Raw PNG or WebP 1536×2288 or 1536×1872 atlas. */
  spritesheet: Blob
  /** Persisted atlas byte count for storage accounting. */
  totalBytes: number
  /** Epoch milliseconds when the pack was installed. */
  createdAt: number
}

/** Resolve the atlas row count for a stored pack (existing rows without `atlasRows` default to 11 for v2, 9 for v1). */
export function resolveSpriteAtlasRows(
  pack: Pick<PetSpritePackRow, "spriteVersionNumber" | "atlasRows"> | undefined
): SpriteAtlasRows {
  if (pack?.atlasRows === 9 || pack?.atlasRows === 11) return pack.atlasRows
  return pack?.spriteVersionNumber === 1 ? 9 : 11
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
  const atlasRows = resolveSpriteAtlasRows(input)
  const row: PetSpritePackRow = {
    ...input,
    atlasRows,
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
  await db.transaction("rw", db.petSpritePacks, db.settings, db.petCharacterBindings, async () => {
    const settings = await db.settings.get("singleton")
    if (settings?.petSettings?.activeSpritePackId === id) {
      await db.settings.put({
        ...settings,
        updatedAt: Date.now(),
        petSettings: {
          ...settings.petSettings,
          skinId: settings.petSettings.skinId === "sprite-v2" ? "svg" : settings.petSettings.skinId,
          activeSpritePackId: undefined,
        },
      })
    }
    const bindings = await db.petCharacterBindings.toArray()
    for (const binding of bindings) {
      if (binding.skin?.skinId !== "sprite-v2" || binding.skin.packId !== id) continue
      await db.petCharacterBindings.put({
        ...binding,
        skin: undefined,
        updatedAt: new Date().toISOString(),
      })
    }
    await db.petSpritePacks.delete(id)
  })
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
