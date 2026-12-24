// A message the pet starts on its own (ADR-0273 §9). It is an ordinary turn of
// the pet conversation whose user row an automation wrote; that row carries
// this marker in `metadata.petPush` and is drawn as a grey label instead of
// the prompt it holds.

export type PetPushKind = "greeting-morning" | "greeting-evening" | "brief" | "offer" | "reminder"

export interface PetPushMarker {
  kind: PetPushKind
  /** The watched (`brief`) or offered (`offer`) topic. */
  topic?: string
}

/** Where an offered topic stands. `full`: not answered, and the list has no room for it. */
export type PetTopicStanding = "open" | "watching" | "declined" | "full"
