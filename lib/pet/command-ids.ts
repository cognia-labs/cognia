// The pet's command ids, alone and dependency-free.
//
// `lib/pet/commands.ts` registers these through the command registry, which
// drags Dexie and the settings store along. The shortcut sheet
// (`components/settings/shortcuts-section.tsx`) only needs the ids to offer
// them as bindable rows, so they live here and both import one list: an id
// offered for binding is always an id that is registered.

/** The window toggle's command id (global hotkey, tray, ⌘K). */
export const PET_WINDOW_COMMAND_ID = "pet.toggle-window"

/**
 * Opens or collapses the pet card and focuses its composer (ADR-0273 §4). The
 * chord the card offers to record; no default chord.
 */
export const PET_CARD_COMMAND_ID = "pet.toggle-card"

/**
 * Opens the pet conversation in the main window (⌘K, the tray's command
 * list). Not offered for a global chord: talking to the pet from anywhere is
 * the card's chord.
 */
export const PET_CONVERSATION_COMMAND_ID = "pet.open-conversation"

/** Keyboard-accessible desktop pet controls, plus do not disturb (ADR-0273 §9). */
export const PET_WINDOW_ACTION_COMMAND_IDS = [
  "pet.toggle-click-through",
  "pet.toggle-dnd",
  "pet.reset-position",
  "pet.move-up",
  "pet.move-down",
  "pet.move-left",
  "pet.move-right",
] as const

export type PetWindowActionCommandId = (typeof PET_WINDOW_ACTION_COMMAND_IDS)[number]
