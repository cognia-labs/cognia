// What the pet figure draws (ADR-0273): the bones seeded from the account and
// the skin the person picked, both overridden by the pet Agent's binding when
// it has one. One resolver for the figure window, the Settings preview and
// the paired phone's remote page, so the three never disagree. Pure.

import type { AppSettings } from "@cognia/agent-config-types"
import {
  DEFAULT_PET_SETTINGS,
  type PetBones,
  type PetCharacterBinding,
  type PetSkinSelection,
} from "@cognia/plugin-contract/types/pet/index"
import { petAccountIdFrom } from "@/lib/pet/bones/account-id"
import { generateBones } from "@/lib/pet/bones/generate"
import { resolveEffectiveBones } from "@/lib/pet/binding/resolve-bones"
import { resolveCharacterSkinSelection } from "@/lib/pet/binding/resolve-skin"

export interface PetFigureLook {
  bones: PetBones
  selection: PetSkinSelection
}

/**
 * The look for these settings and binding, or `null` before the settings name
 * any account to seed the bones from (the main window writes one on start).
 */
export function resolvePetFigureLook(
  settings: Readonly<AppSettings> | null | undefined,
  binding: PetCharacterBinding | null | undefined
): PetFigureLook | null {
  const accountId = petAccountIdFrom(settings as AppSettings | null | undefined)
  if (!accountId) return null
  const pet = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  return {
    bones: resolveEffectiveBones(generateBones(accountId), binding),
    selection: resolveCharacterSkinSelection(pet, binding),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Structural check of bones that crossed a window or a device boundary. */
export function isPetBones(value: unknown): value is PetBones {
  return (
    isRecord(value) &&
    typeof value.species === "string" &&
    typeof value.rarity === "string" &&
    typeof value.stars === "number" &&
    typeof value.eyes === "string" &&
    typeof value.hat === "string" &&
    typeof value.shiny === "boolean" &&
    typeof value.bodyType === "string" &&
    isRecord(value.palette) &&
    typeof value.palette.primary === "string" &&
    typeof value.palette.secondary === "string" &&
    typeof value.palette.accent === "string"
  )
}

const MAX_ASSET_ID = 200

/** A skin selection that crossed a window boundary, or `null` when malformed. */
export function parsePetSkinSelection(value: unknown): PetSkinSelection | null {
  if (!isRecord(value) || typeof value.skinId !== "string") return null
  if (value.skinId === "svg") return { skinId: "svg" }
  if (
    value.skinId === "live2d" &&
    typeof value.modelId === "string" &&
    value.modelId.length <= MAX_ASSET_ID
  ) {
    return { skinId: "live2d", modelId: value.modelId }
  }
  if (
    (value.skinId === "sprite-v2" || value.skinId === "media") &&
    typeof value.packId === "string" &&
    value.packId.length <= MAX_ASSET_ID
  ) {
    return { skinId: value.skinId, packId: value.packId }
  }
  return null
}
