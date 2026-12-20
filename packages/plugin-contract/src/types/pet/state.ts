// The pet's own record (ADR-0273): state that belongs to this device's pet and
// must not ride a settings sync. One row (`id: "pet"`) in the `petState` table.
// Preferences live in `PetSettings`.

export const PET_STATE_ID = "pet" as const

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
  /** Epoch ms of the last write. */
  updatedAt: number
}
