// Deterministic appearance ("Bones") of the built-in SVG pet. Bones are
// recomputed from a stable account identifier on every load and never
// persisted, so the look is the one mined from your account; a Character's
// binding may restyle it (`PetCosmeticOverride`). See `lib/pet/bones/generate.ts`.

/** The 18 fixed species. A closed set keeps rarity probabilities balanced. */
export type PetSpecies =
  | "duck"
  | "cat"
  | "rabbit"
  | "owl"
  | "penguin"
  | "turtle"
  | "fox"
  | "dragon"
  | "axolotl"
  | "blob"
  | "cactus"
  | "mushroom"
  | "capybara"
  | "robot"
  | "ghost"
  | "octopus"
  | "snail"
  | "chonk"

/** Rarity tiers, ordered from most to least common. */
export type PetRarity = "common" | "uncommon" | "rare" | "epic" | "legendary"

/** Eye shapes — drive both the resting look and the blink frames. */
export type PetEyes = "dot" | "sleepy" | "wide" | "wink" | "star" | "spiral"

/** Cosmetic hats. `tinyduck` is legendary-only; `none` is the common default. */
export type PetHat =
  "none" | "crown" | "tophat" | "propeller" | "halo" | "wizard" | "beanie" | "tinyduck"

/** Body silhouette — affects the skeleton proportions. */
export type PetBodyType = "round" | "tall" | "wide"

/** Resolved colour palette (oklch strings, theme-aware where possible). */
export interface PetPalette {
  primary: string
  secondary: string
  accent: string
}

/** The full deterministic appearance bundle. */
export interface PetBones {
  species: PetSpecies
  rarity: PetRarity
  /** Star count 1–5, derived from rarity; precomputed for the stat card. */
  stars: number
  eyes: PetEyes
  hat: PetHat
  /** Independent 1 % roll — adds a rainbow shimmer + sparkle VFX. */
  shiny: boolean
  bodyType: PetBodyType
  palette: PetPalette
}

/**
 * User-chosen cosmetic overrides applied over the generated bones at render
 * time. Restyling only: species, rarity, stars and shiny come from the account
 * seed and stay as generated.
 */
export type PetCosmeticOverride = Partial<Pick<PetBones, "palette" | "hat" | "eyes" | "bodyType">>
