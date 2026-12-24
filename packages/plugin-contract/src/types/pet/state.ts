// The pet's own record (ADR-0273): state that belongs to this device's pet and
// must not ride a settings sync. One row (`id: "pet"`) in the `petState` table.
// Preferences live in `PetSettings`.

import type { PetStoppedSource } from "./delivery"

export const PET_STATE_ID = "pet" as const

/** The pet's own messages of one local day; a new day starts it over. */
export interface PetPushLedger {
  /** Local calendar day, `YYYY-MM-DD`; empty before the first push. */
  day: string
  /** Interest briefs sent that day. */
  briefs: number
  /** Greeting slots used that day. */
  greeted: PetGreetingSlot[]
  /** Epoch ms of the last greeting, brief or topic offer, of any day. */
  lastPushAt: number | null
  /** Epoch ms the pet last offered a topic to watch, of any day. */
  lastOfferAt: number | null
}

export type PetGreetingSlot = "morning" | "evening"

/** One topic on the watch list. */
export interface PetWatchTopic {
  id: string
  topic: string
  /** Epoch ms. */
  addedAt: number
  /** Epoch ms the topic was last searched; null before the first search. */
  lastResearchedAt: number | null
  /** Pages the person was told of, or that had nothing new; newest last, at most 50. */
  seenUrls: string[]
  /** Their titles, so the same story on another site is not news again. */
  seenTitles?: string[]
}

export interface PetState {
  /** Singleton key. */
  id: typeof PET_STATE_ID
  /**
   * The Character that is the pet, or null before the person picks one. Its
   * skin binding (`petCharacterBindings`) decides how the figure looks.
   */
  characterId: string | null
  /** The pet conversation (a chat session id), or null before the first one. */
  conversationId: string | null
  /** Epoch ms do not disturb ends; null when it is off. */
  dndUntil: number | null
  /** What the pet already said on its own today (ADR-0273 §9). */
  pushLedger: PetPushLedger
  /** Topics the pet watches for the interest brief, oldest first. */
  watchList: PetWatchTopic[]
  /** Topics the pet offered to watch and the person turned down. */
  declinedTopics: string[]
  /** What each source delivered today, by `<kind>:<id>`. */
  deliveryLedger: { day: string; counts: Record<string, number> }
  /** Sources whose deliveries the person stopped. */
  stoppedSources: PetStoppedSource[]
  /** Epoch ms of the last write. */
  updatedAt: number
}
