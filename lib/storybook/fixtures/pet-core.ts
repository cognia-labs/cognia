// Storybook-only fixture builder for the core pet appearance shape ("Bones").
// Bones are a deterministic value object, so a realistic literal is enough to
// drive every presentational pet skin story without pulling in the bones
// generator or the Dexie-backed `usePet` hook. The soul/needs/profile/view
// fixtures went with the nurture game (ADR-0273): the pet speaks as its
// Character now, and has no stats, mood or condition left to fixture.
import type { PetBones } from "@cognia/plugin-contract/types/pet/index"

/** A vivid, fully-specified appearance. Override any field for variant stories. */
export function makePetBones(over: Partial<PetBones> = {}): PetBones {
  return {
    species: "cat",
    rarity: "legendary",
    stars: 5,
    eyes: "star",
    hat: "crown",
    shiny: true,
    bodyType: "round",
    palette: { primary: "#6d5ae0", secondary: "#b6a8ff", accent: "#ffd24a" },
    ...over,
  }
}
