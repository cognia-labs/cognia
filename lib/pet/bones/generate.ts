// Deterministic "Bones" generation: a stable account id → a full appearance.
// The order of rng() draws is fixed and load-bearing (changing it reshuffles
// everyone's pet), so treat this sequence as an interface. See `prng.ts`.

import type {
  PetBodyType,
  PetBones,
  PetEyes,
  PetHat,
  PetPalette,
  PetRarity,
} from "@cognia/plugin-contract/types/pet/index"
import { ALL_PET_SPECIES } from "@/lib/pet/skins/species-traits"
import { pick, seededRng } from "./prng"

/** Salt binding the pet to "this app, this era" — never change it. */
export const PET_BONES_SALT = "cognia-pet-2026"

const EYES: PetEyes[] = ["dot", "sleepy", "wide", "wink", "star", "spiral"]
const BODY_TYPES: PetBodyType[] = ["round", "tall", "wide"]

/** Rarity cumulative weights (common→legendary): 60 / 25 / 10 / 4 / 1 %. */
const RARITY_TABLE: { rarity: PetRarity; cumulative: number; stars: number }[] = [
  { rarity: "common", cumulative: 0.6, stars: 1 },
  { rarity: "uncommon", cumulative: 0.85, stars: 2 },
  { rarity: "rare", cumulative: 0.95, stars: 3 },
  { rarity: "epic", cumulative: 0.99, stars: 4 },
  { rarity: "legendary", cumulative: 1.0, stars: 5 },
]

/** Hats available at each rarity (higher tiers unlock fancier hats). */
const HATS_BY_RARITY: Record<PetRarity, PetHat[]> = {
  common: ["none", "none", "beanie"],
  uncommon: ["none", "none", "beanie", "propeller"],
  rare: ["none", "beanie", "propeller", "tophat"],
  epic: ["none", "beanie", "propeller", "tophat", "wizard", "halo"],
  legendary: ["none", "crown", "tophat", "wizard", "halo", "tinyduck"],
}

function rollRarity(roll: number): (typeof RARITY_TABLE)[number] {
  for (const entry of RARITY_TABLE) {
    if (roll < entry.cumulative) return entry
  }
  return RARITY_TABLE[RARITY_TABLE.length - 1]
}

export function paletteFromHue(hue: number): PetPalette {
  return {
    primary: `oklch(0.82 0.13 ${hue})`,
    secondary: `oklch(0.93 0.06 ${hue})`,
    accent: `oklch(0.6 0.17 ${(hue + 28) % 360})`,
  }
}

/** Generate the full deterministic appearance for an account identifier. */
export function generateBones(accountId: string): PetBones {
  const rng = seededRng(PET_BONES_SALT, accountId)

  const species = pick(rng, ALL_PET_SPECIES)
  const rarityEntry = rollRarity(rng())
  const eyes = pick(rng, EYES)
  const shiny = rng() < 0.01
  const hat = pick(rng, HATS_BY_RARITY[rarityEntry.rarity])
  const bodyType = pick(rng, BODY_TYPES)
  const hue = Math.floor(rng() * 360)
  // Nurture stats were the last draws; dropping them (ADR-0273) leaves every
  // draw above, and so everyone's look, unchanged.

  return {
    species,
    rarity: rarityEntry.rarity,
    stars: rarityEntry.stars,
    eyes,
    hat,
    shiny,
    bodyType,
    palette: paletteFromHue(hue),
  }
}
