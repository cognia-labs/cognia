// The pet figure's right-click menu (ADR-0273 §4): a native menu, not a window,
// so it never needs room on screen, focus tricks or a blur-to-close handler.
// It holds what the figure itself can do: open the pet card, start or end do
// not disturb, put the pet away, and open Settings → Pet in the main window.
//
// The item list is built by a pure function so it is testable without Tauri;
// `showPetFigureMenu` hands it to `@tauri-apps/api/menu` and pops it up at the
// cursor. The pet window's capability already allows the menu commands
// (`core:default` includes `core:menu:default`).

import { loggers } from "@cognia/logging"
import { isTauri } from "@/lib/platform/detect"
import { PET_DND_PRESETS, type PetDndPresetKey } from "@/lib/pet/dnd"

const log = loggers.native.child("pet-figure-menu")

export interface PetFigureMenuLabels {
  /** Opens the pet card. */
  card: string
  /** The do-not-disturb submenu. */
  dnd: string
  /** Ends a running do not disturb. */
  dndEnd: string
  /** One label per preset length. */
  dndPresets: Readonly<Record<PetDndPresetKey, string>>
  /** Closes the figure (the pet stays on). */
  hide: string
  /** Opens Settings → Pet in the main window. */
  settings: string
}

export interface PetFigureMenuActions {
  interact?: { label: string; choices: { id: string; text: string; action: () => void }[] }
  openCard: () => void
  startDnd: (durationMs: number) => void
  endDnd: () => void
  hide: () => void
  openSettings: () => void
}

/** The shapes `Menu.new({ items })` takes, narrowed to what this menu uses. */
export type PetFigureMenuItem =
  | { id: string; text: string; action: () => void }
  | { id: string; text: string; items: PetFigureMenuItem[] }
  | { item: "Separator" }

export function buildPetFigureMenuItems(
  dndActive: boolean,
  labels: PetFigureMenuLabels,
  actions: PetFigureMenuActions
): PetFigureMenuItem[] {
  const dnd: PetFigureMenuItem = dndActive
    ? { id: "pet.dnd.end", text: labels.dndEnd, action: actions.endDnd }
    : {
        id: "pet.dnd",
        text: labels.dnd,
        items: PET_DND_PRESETS.map((preset) => ({
          id: `pet.dnd.${preset.key}`,
          text: labels.dndPresets[preset.key],
          action: () => actions.startDnd(preset.ms),
        })),
      }
  const gestures: PetFigureMenuItem[] = []
  if (actions.interact?.choices.length) {
    gestures.push({
      id: "pet.interact",
      text: actions.interact.label,
      items: actions.interact.choices.map(({ id, ...item }) => ({
        ...item,
        id: `pet.interact.${id}`,
      })),
    })
  }
  return [
    { id: "pet.card", text: labels.card, action: actions.openCard },
    ...gestures,
    { item: "Separator" },
    dnd,
    { item: "Separator" },
    { id: "pet.hide", text: labels.hide, action: actions.hide },
    { id: "pet.settings", text: labels.settings, action: actions.openSettings },
  ]
}

/** The menu still open from the last right-click, released before the next. */
let openMenu: { close(): Promise<void> } | null = null

/**
 * Pop the menu up at the cursor. Resolves whether it was shown; off Tauri, or
 * when the native menu cannot be built, it shows nothing and says so.
 */
export async function showPetFigureMenu(
  dndActive: boolean,
  labels: PetFigureMenuLabels,
  actions: PetFigureMenuActions
): Promise<boolean> {
  if (!isTauri()) return false
  try {
    const { Menu } = await import("@tauri-apps/api/menu")
    const previous = openMenu
    openMenu = null
    if (previous) void previous.close().catch(() => undefined)
    const menu = await Menu.new({ items: buildPetFigureMenuItems(dndActive, labels, actions) })
    openMenu = menu
    await menu.popup()
    return true
  } catch (error) {
    log.warn("the pet figure's menu could not be shown", { error })
    return false
  }
}
