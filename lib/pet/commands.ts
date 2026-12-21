// Cognia-native commands for the pet subsystem, reachable through the unified
// command registry (`lib/plugin/commands/registry.ts`) — the single dispatch
// surface a global hotkey (`lib/shortcuts/`), the tray (`lib/tray/defaults.ts`
// quick actions), and any future command palette entry can all invoke without
// duplicating the window, click-through and do-not-disturb logic per call site.

import { registerCommand } from "@/lib/plugin/commands/registry"
import {
  PET_CARD_COMMAND_ID,
  PET_CONVERSATION_COMMAND_ID,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
  type PetWindowActionCommandId,
} from "@/lib/pet/command-ids"
import { togglePetCardWindow } from "@/lib/pet/card/window"
import { requestPetConversation } from "@/lib/pet/open-conversation"
import {
  closePetWindow,
  getPetWindowPosition,
  getPetWorkArea,
  isPetWindowOpen,
  openPetWindow,
  setPetClickThrough,
  setPetWindowPosition,
} from "@/lib/tauri/pet-window"
import {
  overlayWindowSize,
  resolveCssToDesktopScale,
  resolveGroundTop,
  onScreenBoundsX,
} from "@/lib/pet/overlay-geometry"
import { isTauri } from "@/lib/platform/detect"
import { isMacOs } from "@/lib/platform/os"
import { petSettingsView } from "@/lib/pet/settings"
import { updateDesktopPetSettings, updatePetSettings } from "@/lib/pet/settings-sync"
import { togglePetDnd } from "@/lib/pet/set-dnd"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
} from "@cognia/plugin-contract/types/pet/index"

export {
  PET_CARD_COMMAND_ID,
  PET_CONVERSATION_COMMAND_ID,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
  type PetWindowActionCommandId,
}

/**
 * Open/close the desktop-pet overlay window, persisting the flip into
 * `PetSettings.desktopPet.enabled`. Always re-queries the live OS window
 * state via `isPetWindowOpen()` rather than trusting caller-tracked state, so
 * it's safe to invoke from a context with no cached "is it open" flag (a
 * hotkey or the tray). Returns the resulting open state; off Tauri (or on
 * IPC failure) it's a safe no-op that returns `false`.
 *
 * Opening is a summon and switches the pet on (see
 * {@link openDesktopPetWindow}); closing only hides the window and never
 * switches the pet off, which stays the master switch's job.
 */
export async function toggleDesktopPetWindow(): Promise<boolean> {
  if (!isTauri()) return false

  if (await isPetWindowOpen()) {
    await hideDesktopPetWindow()
    return false
  }
  return openDesktopPetWindow()
}

/**
 * Put the desktop pet away: close the overlay window and persist
 * `PetSettings.desktopPet.enabled = false`, so it stays away after a restart.
 *
 * The one meaning every "put away" control shares (Settings, the title bar,
 * the figure's own menu, the hotkey and the tray all reach it, directly or via
 * {@link toggleDesktopPetWindow}). Never switches the pet itself off: that
 * stays the master switch's job. Safe from any pet window; off Tauri it is a
 * no-op.
 */
export async function hideDesktopPetWindow(): Promise<void> {
  if (!isTauri()) return
  // Route through `updateDesktopPetSettings` (not `updatePetSettings`) so the
  // figure's own window delegates the patch to the main window instead of
  // throwing "Pet preferences must be saved by the main window". Persist
  // before closing so the figure's teardown cannot interrupt the request;
  // still close if the settings channel is unavailable.
  try {
    await updateDesktopPetSettings(() => ({ enabled: false }), DEFAULT_PET_DESKTOP_OVERLAY)
  } catch {
    // Best-effort: never leave the overlay trapped on screen; the native
    // `pet://state-changed` event still reconciles main-window preferences.
  }
  await closePetWindow()
}

/**
 * Summon the overlay: switch the pet on, open the window, persist the intent.
 * Idempotent.
 *
 * Split out of {@link toggleDesktopPetWindow} so every caller that wants the
 * pet on screen (the hotkey, the tray, ⌘K, the settings switch, the agent's
 * `pet_show`) shares one open-and-persist path instead of drifting apart.
 * Already-open is a success, not a toggle: asking for the pet twice should
 * leave it visible. Off Tauri, or when the window fails to open, it is a safe
 * no-op that returns `false`.
 *
 * A summon switches the pet on (ADR-0273). With `PetSettings.enabled` off,
 * `PetMount` never starts the figure bridge, so a summoned window would show
 * nothing at all: an invisible always-on-top window. The writes are ordered
 * on purpose:
 *
 * 1. Probe the native window, then switch the pet on. Hold the window intent
 *    false while creating a new window so the default-on figure reconcile
 *    cannot compete with this summon. Keep an existing window's intent true
 *    so switching the pet on never hides it.
 * 2. Open the window.
 * 3. Persist both flags against the persisted record. `saveSettings`
 *    replaces `petSettings` whole, and the native `pet://state-changed` echo
 *    that step 2 triggers writes too, so spreading the snapshot taken at the
 *    top could switch the pet straight back off. `updatePetSettings` re-reads
 *    under a cross-window lock, which also keeps the overlay's own position
 *    write from being lost.
 */
export async function openDesktopPetWindow(): Promise<boolean> {
  if (!isTauri()) return false
  const initial = petSettingsView.get()?.petSettings ?? DEFAULT_PET_SETTINGS
  const desktop = initial.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
  const alreadyOpen = await isPetWindowOpen()

  if (!initial.enabled) {
    await updatePetSettings((latest) =>
      latest.enabled
        ? latest
        : {
            ...latest,
            enabled: true,
            desktopPet: {
              ...(latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY),
              enabled: alreadyOpen,
            },
          }
    )
  }

  if (!alreadyOpen) {
    const opened = await openPetWindow({
      ...overlayWindowSize(desktop.size),
      x: desktop.position?.x,
      y: desktop.position?.y,
      positionSpace: desktop.position?.space,
      clickThrough: desktop.clickThrough,
    })
    // Persisting `desktopPet.enabled` for a window that never appeared would
    // have the cold-start reconcile retry it on every launch.
    if (!opened) return false
  }

  await updatePetSettings((latest) => ({
    ...latest,
    enabled: true,
    desktopPet: { ...(latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY), enabled: true },
  }))
  return true
}

/**
 * Registers the desktop-pet window toggle. Kept separate from the window
 * actions because its handler is self-contained (reads settings, flips the OS
 * window) and does NOT depend on the pet runtime being mounted. It must stay
 * registered whenever the main desktop window is up — even when the pet
 * subsystem is currently disabled — so a global hotkey or the tray toggle the
 * user reaches for actually summons the pet (switching it on) instead of being
 * reserved at the OS level yet dispatching to nothing.
 */
export function registerPetWindowCommand(opts: { title?: string } = {}): () => void {
  return registerCommand({
    id: PET_WINDOW_COMMAND_ID,
    // Localized by the React caller; the English literal is the fallback for a
    // caller with no translator. The title is user-visible in the tray's "All
    // Commands" submenu and the keybinding sheet.
    title: opts.title ?? "Toggle desktop pet",
    category: "Pet",
    pluginId: null,
    handler: () => toggleDesktopPetWindow(),
  })
}

/**
 * Registers "Talk to the pet": asks the main window to open the pet
 * conversation (`PetMount` takes the request), creating it, or sending the
 * person to pick a pet first. Works with the pet switched off: the pet's
 * conversation does not depend on its figure.
 */
export function registerPetConversationCommand(opts: { title?: string } = {}): () => void {
  return registerCommand({
    id: PET_CONVERSATION_COMMAND_ID,
    title: opts.title ?? "Talk to the pet",
    category: "Pet",
    pluginId: null,
    handler: () => requestPetConversation(),
  })
}

/**
 * Registers the pet card's toggle: opens the card with its composer focused,
 * or collapses it. Like the window toggle it works with the pet switched off
 * (opening the card switches the pet on), so a bound chord never dispatches
 * to nothing.
 */
export function registerPetCardCommand(opts: { title?: string } = {}): () => void {
  return registerCommand({
    id: PET_CARD_COMMAND_ID,
    title: opts.title ?? "Open or collapse the pet card",
    category: "Pet",
    pluginId: null,
    handler: () => togglePetCardWindow({ focus: true }),
  })
}

/**
 * Keyboard equivalent for toggling overlay click-through: updates the
 * persisted preference and reconciles the live overlay window when open.
 */
export async function toggleDesktopPetClickThrough(): Promise<boolean> {
  if (!isTauri()) return false
  let nextClickThrough = false
  await updatePetSettings((latest) => {
    const desktop = latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
    nextClickThrough = !desktop.clickThrough
    return {
      ...latest,
      desktopPet: { ...desktop, clickThrough: nextClickThrough },
    }
  })
  if (await isPetWindowOpen()) {
    await setPetClickThrough(nextClickThrough)
  }
  return nextClickThrough
}

/**
 * Keyboard equivalent for moving the pet back home: clears any saved
 * custom coordinate and parks an open overlay on the monitor's default
 * bottom-right ground spot.
 */
export async function resetDesktopPetPosition(): Promise<boolean> {
  if (!isTauri()) return false
  const desktop = petSettingsView.get()?.petSettings?.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
  await updatePetSettings((latest) => ({
    ...latest,
    desktopPet: { ...(latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY), position: null },
  }))
  if (await isPetWindowOpen()) {
    const workArea = await getPetWorkArea()
    if (workArea) {
      const scale = resolveCssToDesktopScale(
        workArea.scaleFactor,
        typeof window !== "undefined" ? window.devicePixelRatio : 1,
        isMacOs()
      )
      const size = overlayWindowSize(desktop.size)
      const x = onScreenBoundsX(workArea, size.width * scale).maxX
      const y = resolveGroundTop(workArea, size.height * scale)
      await setPetWindowPosition(x, y)
    }
  }
  return true
}

/**
 * Start a default-length do not disturb, or end the running one (ADR-0273 §9).
 * Returns whether it covers now afterwards. A switched-off pet takes it too,
 * so switching the pet back on does not interrupt the person.
 */
export async function toggleDesktopPetDnd(): Promise<boolean> {
  const result = await togglePetDnd()
  return result.ok && result.dndUntil !== null
}

/** Default CSS-pixel nudge step for global keyboard move commands. */
export const PET_KEYBOARD_MOVE_STEP_CSS = 32

/**
 * Keyboard-accessible directional nudge for the non-activating desktop pet
 * overlay. Works via global shortcuts or command palette even when the
 * figure intentionally refuses OS focus (ADR-0273), clamps inside the
 * current work area and persists the resting position.
 */
export async function moveDesktopPetBy(dxCss: number, dyCss: number): Promise<boolean> {
  if (!isTauri()) return false
  if (!(await isPetWindowOpen())) return false
  const desktop = petSettingsView.get()?.petSettings?.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
  const [pos, workArea] = await Promise.all([getPetWindowPosition(), getPetWorkArea()])
  if (!pos) return false
  const scale = resolveCssToDesktopScale(
    workArea?.scaleFactor,
    typeof window !== "undefined" ? window.devicePixelRatio : 1,
    isMacOs()
  )
  let nextX = Math.round(pos.x + dxCss * scale)
  let nextY = Math.round(pos.y + dyCss * scale)
  if (workArea) {
    const size = overlayWindowSize(desktop.size)
    const { minX, maxX } = onScreenBoundsX(workArea, size.width * scale)
    const minY = workArea.y
    const maxY = Math.max(minY, resolveGroundTop(workArea, size.height * scale))
    nextX = Math.min(maxX, Math.max(minX, nextX))
    nextY = Math.min(maxY, Math.max(minY, nextY))
  }
  const moved = await setPetWindowPosition(nextX, nextY)
  if (!moved) return false
  await updateDesktopPetSettings(
    () => ({ position: { x: nextX, y: nextY, space: "desktop" } }),
    DEFAULT_PET_DESKTOP_OVERLAY
  )
  return true
}

export interface RegisterPetWindowActionCommandsOptions {
  titles?: Partial<Record<PetWindowActionCommandId, string>>
}

const WINDOW_ACTION_COMMANDS: ReadonlyArray<{
  id: PetWindowActionCommandId
  title: string
  handler: () => Promise<boolean>
}> = [
  {
    id: "pet.toggle-click-through",
    title: "Toggle pet click-through",
    handler: toggleDesktopPetClickThrough,
  },
  { id: "pet.toggle-dnd", title: "Toggle pet do not disturb", handler: toggleDesktopPetDnd },
  {
    id: "pet.reset-position",
    title: "Reset desktop pet position",
    handler: resetDesktopPetPosition,
  },
  {
    id: "pet.move-up",
    title: "Move desktop pet up",
    handler: () => moveDesktopPetBy(0, -PET_KEYBOARD_MOVE_STEP_CSS),
  },
  {
    id: "pet.move-down",
    title: "Move desktop pet down",
    handler: () => moveDesktopPetBy(0, PET_KEYBOARD_MOVE_STEP_CSS),
  },
  {
    id: "pet.move-left",
    title: "Move desktop pet left",
    handler: () => moveDesktopPetBy(-PET_KEYBOARD_MOVE_STEP_CSS, 0),
  },
  {
    id: "pet.move-right",
    title: "Move desktop pet right",
    handler: () => moveDesktopPetBy(PET_KEYBOARD_MOVE_STEP_CSS, 0),
  },
]

export function registerPetWindowActionCommands(
  opts: RegisterPetWindowActionCommandsOptions = {}
): () => void {
  const disposers = WINDOW_ACTION_COMMANDS.map(({ id, title, handler }) =>
    registerCommand({
      id,
      title: opts.titles?.[id] ?? title,
      category: "Pet",
      pluginId: null,
      handler,
    })
  )
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/**
 * Convenience: register all pet commands (window toggle, the card, the
 * conversation, window actions) at once. Returns a single bulk-unregister
 * handle.
 */
export function registerPetCommands(
  opts: {
    windowTitle?: string
    cardTitle?: string
    conversationTitle?: string
    windowActionTitles?: Partial<Record<PetWindowActionCommandId, string>>
  } = {}
): () => void {
  const disposeWindow = registerPetWindowCommand({ title: opts.windowTitle })
  const disposeCard = registerPetCardCommand({ title: opts.cardTitle })
  const disposeConversation = registerPetConversationCommand({ title: opts.conversationTitle })
  const disposeWindowActions = registerPetWindowActionCommands({
    titles: opts.windowActionTitles,
  })
  return () => {
    disposeWindow()
    disposeCard()
    disposeConversation()
    disposeWindowActions()
  }
}
