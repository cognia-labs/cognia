// Cognia-native commands for the pet subsystem, reachable through the unified
// command registry (`lib/plugin/commands/registry.ts`) — the single dispatch
// surface a global hotkey (`lib/shortcuts/`), the tray (`lib/tray/defaults.ts`
// quick actions), and any future command palette entry can all invoke without
// duplicating the toggle/feed/play/pet logic per call site.

import { registerCommand } from "@/lib/plugin/commands/registry"
import {
  PET_INTERACTION_COMMAND_IDS,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
  type PetInteractionCommandId,
  type PetWindowActionCommandId,
} from "@/lib/pet/command-ids"
import {
  requestPetInteraction,
  type PetAccessResult,
  type PetInteractionKind,
  type PetRefusal,
} from "@/lib/pet/access/gate"
import {
  closePetWindow,
  getPetWindowPosition,
  getPetWorkArea,
  isPetWindowOpen,
  openPetPopup,
  openPetWindow,
  setPetClickThrough,
  setPetWindowPosition,
} from "@/lib/tauri/pet-window"
import {
  overlayWindowSize,
  petBoxScreenRect,
  resolveCssToDesktopScale,
  resolveGroundTop,
  walkBoundsX,
} from "@/lib/pet/overlay-geometry"
import { POPUP_INITIAL_HEIGHT, POPUP_INITIAL_WIDTH } from "@/lib/pet/popup-geometry"
import { isTauri } from "@/lib/platform/detect"
import { isMacOs } from "@/lib/platform/os"
import { petSettingsView } from "@/lib/pet/settings"
import { updateDesktopPetSettings, updatePetSettings } from "@/lib/pet/settings-sync"
import { broadcastPetReposition } from "@/lib/pet/events/cross-window-bridge"
import { togglePetFocus } from "@/lib/pet/focus/set-focus"
import { DEFAULT_PET_DESKTOP_OVERLAY, DEFAULT_PET_SETTINGS } from "@/types/pet"

export {
  PET_INTERACTION_COMMAND_IDS,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
  type PetInteractionCommandId,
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
 * The one meaning every "put away" control shares (the console header, the
 * title bar, the popup, the hotkey and the tray all reach it, directly or via
 * {@link toggleDesktopPetWindow}). The popup's button used to close the window
 * without persisting, so the pet came back on the next launch while every
 * other control kept it away. Never switches the pet itself off: that stays
 * the master switch's job. Safe from any pet window; off Tauri it is a no-op.
 */
export async function hideDesktopPetWindow(): Promise<void> {
  if (!isTauri()) return
  // Route through `updateDesktopPetSettings` (not `updatePetSettings`) so
  // secondary windows (`pet-popup` / `pet`) delegate the patch to the main
  // window instead of throwing "Pet preferences must be saved by the main
  // window" (F52). Persist before closing so popup hide/teardown cannot
  // interrupt the request; still close if the settings channel is unavailable.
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
 * A summon switches the pet on (ADR-0058 D9). The overlay owns no controller:
 * with `PetSettings.enabled` off, `PetMount` never starts the event bus, the
 * main-window bridge or the profile, so the summoned window ignored every
 * click, and on a never-hatched install it rendered nothing at all, an
 * invisible always-on-top window. The writes are ordered on purpose:
 *
 * 1. Probe the native window, then switch the pet on. Hold the window intent
 *    false while creating a new window so the default-on overlay reconcile
 *    cannot compete with this summon. Keep an existing window's intent true
 *    so enabling its controller never hides it.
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
 * Registers the desktop-pet window toggle. Kept separate from the interaction
 * commands because its handler is self-contained (reads settings, flips the OS
 * window) and does NOT depend on the in-app widget being mounted. It must stay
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

interface InteractionCommand {
  id: PetInteractionCommandId
  title: string
  kind: PetInteractionKind
}

/**
 * The nurture commands, one row per interaction the gate accepts.
 *
 * `talked` is deliberately absent: it is owned by the speak pipeline, which
 * runs a model call and owns every `talked` bubble, so a command that emitted
 * it would fire a second one.
 */
const INTERACTION_COMMANDS: readonly InteractionCommand[] = [
  { id: "pet.feed", title: "Feed the pet", kind: "fed" },
  { id: "pet.play", title: "Play with the pet", kind: "played" },
  { id: "pet.pet", title: "Pet the pet", kind: "petted" },
  { id: "pet.sleep", title: "Put the pet to sleep", kind: "slept" },
  { id: "pet.clean", title: "Clean the pet", kind: "cleaned" },
  { id: "pet.treat", title: "Give the pet a treat", kind: "treated" },
] as const satisfies readonly InteractionCommand[]

export interface RegisterPetInteractionCommandsOptions {
  /** Localized titles by command id; each falls back to its English literal. */
  titles?: Partial<Record<PetInteractionCommandId, string>>
  /**
   * Called when the access gate refuses an interaction. The commands are
   * registered on the main desktop window even while the pet is off, so a
   * bound global chord still answers; this is where the caller makes that
   * answer visible.
   */
  onRefused?: (kind: PetInteractionKind, refusal: PetRefusal) => void
}

/**
 * Registers the nurture commands. These drive the pet through the access gate,
 * so they only act while the pet is available (see
 * `lib/pet/access/availability.ts`); otherwise the refusal goes to
 * `onRefused` instead of vanishing.
 */
export function registerPetInteractionCommands(
  opts: RegisterPetInteractionCommandsOptions = {}
): () => void {
  const disposers = INTERACTION_COMMANDS.map(({ id, title, kind }) =>
    registerCommand({
      id,
      title: opts.titles?.[id] ?? title,
      category: "Pet",
      pluginId: null,
      // Through the access gate rather than straight onto the bus. This is the
      // path a global hotkey and the tray reach, and before the gate it was
      // the one with no checks at all: availability, the kind whitelist and
      // the burst bucket all start here now, and the controller's per-kind
      // cooldown finishes the job downstream.
      handler: async (): Promise<PetAccessResult> => {
        const result = await requestPetInteraction({ kind: "user" }, kind)
        if (!result.ok) opts.onRefused?.(kind, result.refusal)
        return result
      },
    })
  )
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/**
 * Keyboard equivalent for right-clicking the pet: opens the desktop pet popup
 * anchored to the overlay's current screen rect (F11). Summons the overlay if
 * it is currently hidden so the popup always has an anchor.
 */
export async function openDesktopPetPopup(): Promise<boolean> {
  if (!isTauri()) return false
  if (!(await isPetWindowOpen())) {
    const opened = await openDesktopPetWindow()
    if (!opened) return false
  }
  const desktop = petSettingsView.get()?.petSettings?.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
  const [pos, workArea] = await Promise.all([getPetWindowPosition(), getPetWorkArea()])
  const scale = resolveCssToDesktopScale(
    workArea?.scaleFactor,
    typeof window !== "undefined" ? window.devicePixelRatio : 1,
    isMacOs()
  )
  const fallbackPos = workArea
    ? {
        x: walkBoundsX(workArea, overlayWindowSize(desktop.size).width * scale).maxX,
        y: resolveGroundTop(workArea, overlayWindowSize(desktop.size).height * scale),
      }
    : { x: 0, y: 0 }
  const anchor = petBoxScreenRect(pos ?? fallbackPos, desktop.size, scale)
  return openPetPopup({
    width: POPUP_INITIAL_WIDTH,
    height: POPUP_INITIAL_HEIGHT,
    anchor,
  })
}

/**
 * Keyboard equivalent for toggling overlay click-through (F11): updates the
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
 * Keyboard equivalent for moving the pet back home (F11): clears any saved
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
      const x = walkBoundsX(workArea, size.width * scale).maxX
      const y = resolveGroundTop(workArea, size.height * scale)
      await setPetWindowPosition(x, y)
      broadcastPetReposition(x, y)
    }
  }
  return true
}

/**
 * Start a default-length focus session, or end the running one (ADR-0058 D18).
 * Returns whether the pet is focusing afterwards; a switched-off pet is
 * already quiet, so this does nothing then.
 */
export async function toggleDesktopPetFocus(): Promise<boolean> {
  if (petSettingsView.get()?.petSettings?.enabled === false) return false
  const result = await togglePetFocus()
  return result.ok && result.focusUntil !== null
}

/** Default CSS-pixel nudge step for global keyboard move commands (F56). */
export const PET_KEYBOARD_MOVE_STEP_CSS = 32

/**
 * Keyboard-accessible directional nudge for the non-activating desktop pet
 * overlay (F56). Works via global shortcuts or command palette even when the
 * overlay intentionally refuses OS focus (ADR-0058 D12), clamps inside the
 * current work area, persists the resting position, and syncs the overlay's
 * locomotion engine so its next wander tick starts from the moved spot.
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
    const { minX, maxX } = walkBoundsX(workArea, size.width * scale)
    const minY = workArea.y
    const maxY = Math.max(minY, resolveGroundTop(workArea, size.height * scale))
    nextX = Math.min(maxX, Math.max(minX, nextX))
    nextY = Math.min(maxY, Math.max(minY, nextY))
  }
  const moved = await setPetWindowPosition(nextX, nextY)
  if (!moved) return false
  broadcastPetReposition(nextX, nextY)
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
  { id: "pet.open-popup", title: "Open pet quick menu", handler: openDesktopPetPopup },
  {
    id: "pet.toggle-click-through",
    title: "Toggle pet click-through",
    handler: toggleDesktopPetClickThrough,
  },
  { id: "pet.toggle-focus", title: "Toggle pet focus", handler: toggleDesktopPetFocus },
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
 * Convenience: register all pet commands (window toggle + window actions +
 * interactions) at once. Returns a single bulk-unregister handle.
 */
export function registerPetCommands(
  opts: {
    windowTitle?: string
    windowActionTitles?: Partial<Record<PetWindowActionCommandId, string>>
  } & RegisterPetInteractionCommandsOptions = {}
): () => void {
  const { windowTitle, windowActionTitles, ...interactionOpts } = opts
  const disposeWindow = registerPetWindowCommand({ title: windowTitle })
  const disposeWindowActions = registerPetWindowActionCommands({ titles: windowActionTitles })
  const disposeInteractions = registerPetInteractionCommands(interactionOpts)
  return () => {
    disposeWindow()
    disposeWindowActions()
    disposeInteractions()
  }
}
