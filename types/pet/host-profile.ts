// Host-side fields on the pet profile row that are NOT part of the plugin
// contract (`@cognia/plugin-contract`'s `PetProfile`, hashed into the authoring
// kit). They are pet bookkeeping the host and its paired mirrors read: the row
// is stored and synced whole, so a mirror sees them like any other field,
// while a plugin reading the profile simply never names them.

import type { PetProfile } from "@cognia/plugin-contract/types/pet/profile"

/**
 * One span during which the pet's care stands still (ADR-0058): needs do
 * not decay, the unwell timer does not run, and the calendar days it touches
 * never break the daily-care streak. ISO timestamps, `from` < `until`.
 */
export interface PetCarePauseWindow {
  from: string
  until: string
}

/**
 * A timed presentation pause (ADR-0058): until `focusUntil` the pet shows
 * no ambient bubbles, says nothing aloud, plays no sounds and keeps still,
 * while attention prompts still appear. ISO timestamp; absent, null or in the
 * past = not focusing.
 */
export interface PetProfileHostFields {
  /**
   * Care pauses that can still affect a computation: every window ending after
   * the oldest time a reader settles from (needs' `lastTickAt`, the unwell
   * timer, the streak's last day). Pruned on each pause write. Set only on the
   * desktop host; a paired mirror receives it with the row and is read-only.
   */
  carePauses?: PetCarePauseWindow[]
  focusUntil?: string | null
}

/** The profile row as the host stores and syncs it. */
export type HostPetProfile = PetProfile & PetProfileHostFields
