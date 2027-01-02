// The main window's control of the pet card window (ADR-0273 §4, plan WP5).
//
// The native window owns where the card is and whether it floats
// (`src-tauri/src/pet_window/card.rs`); this side owns what is remembered of
// it in `PetSettings.card`: the pin, and where the card last came to rest
// (used when it opens with the figure turned off). Native events carry both
// back: `pet-card://pinned` after the card's pin button, `pet-card://moved`
// whenever the card is placed or dragged, written here after it settles.
//
// Opening the card needs the pet's runtime in the main window (the card is a
// view over it), so opening a card for a switched-off pet switches the pet on,
// the way summoning the figure does.
//
// The card's global shortcut has no default chord (ADR-0273 §4); the card
// offers once to set one, until the person answers or binds a chord.

import {
  DEFAULT_PET_CARD,
  DEFAULT_PET_SETTINGS,
  type PetCardSettings,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"
import { PET_CARD_COMMAND_ID } from "@/lib/pet/command-ids"
import type { PetFigureMessageTarget } from "@/lib/pet/figure/bridge"
import { isTauri } from "@/lib/platform/detect"
import { petSettingsView } from "@/lib/pet/settings"
import { updatePetSettings } from "@/lib/pet/settings-sync"
import { useShortcutStore } from "@/lib/shortcuts/registry"
import type { Chord } from "@/lib/shortcuts/types"
import {
  hidePetCard,
  isPetCardOpen,
  onPetCardMoved,
  onPetCardPinned,
  openPetCard,
  type PetCardPosition,
} from "@/lib/tauri/pet-card-window"

/** A drag reports every step; the spot is written once the card settles. */
export const PET_CARD_POSITION_SETTLE_MS = 500

export interface PetCardWindowDeps {
  settings: () => PetSettings
  update: (updater: (latest: PetSettings) => PetSettings) => Promise<unknown>
  isOpen: () => Promise<boolean>
  open: typeof openPetCard
  hide: () => Promise<boolean>
}

const LIVE_DEPS: PetCardWindowDeps = {
  settings: () => petSettingsView.get()?.petSettings ?? DEFAULT_PET_SETTINGS,
  update: (updater) => updatePetSettings(updater),
  isOpen: isPetCardOpen,
  open: openPetCard,
  hide: hidePetCard,
}

/** The card's remembered state, defaulted. */
export function petCardSettingsOf(settings: PetSettings): PetCardSettings {
  return { ...DEFAULT_PET_CARD, ...settings.card }
}

/** Merge a patch into the latest persisted card record. No-op patches write nothing. */
export function patchPetCardSettings(
  patch: Partial<PetCardSettings>,
  deps: Pick<PetCardWindowDeps, "update"> = LIVE_DEPS
): Promise<unknown> {
  return deps.update((latest) => {
    const card = petCardSettingsOf(latest)
    const next = { ...card, ...patch }
    const same =
      next.pinned === card.pinned &&
      next.shortcutOffered === card.shortcutOffered &&
      samePosition(next.lastPosition, card.lastPosition)
    return same ? latest : { ...latest, card: next }
  })
}

function samePosition(a: PetCardSettings["lastPosition"], b: PetCardSettings["lastPosition"]) {
  if (a === null || b === null) return a === b
  return a.x === b.x && a.y === b.y && a.space === b.space
}

/** The bound chords once the shortcut store re-applied the saved ones, else null. */
function hydratedBindings(): Record<string, Chord> | null {
  const state = useShortcutStore.getState()
  return state.hydrated ? state.bindings : null
}

/**
 * Whether the card should still offer to set its shortcut: not yet answered,
 * and no chord bound to the card's toggle. Before the shortcut store has
 * re-applied the saved chords (early after a launch) it makes no offer, since
 * one may be bound; the next snapshot asks again.
 */
export function petCardShortcutOfferPending(
  deps: {
    settings: () => PetSettings
    bindings: () => Record<string, Chord> | null
  } = { settings: LIVE_DEPS.settings, bindings: hydratedBindings }
): boolean {
  if (petCardSettingsOf(deps.settings()).shortcutOffered) return false
  const bindings = deps.bindings()
  return bindings !== null && !bindings[PET_CARD_COMMAND_ID]
}

export interface OpenPetCardOptions {
  /** Make the card key so its composer takes typing at once. */
  focus?: boolean
  target?: PetFigureMessageTarget
}

let pendingTarget: PetFigureMessageTarget | undefined

export function takePetCardMessageTarget(conversationId: string): string | null {
  const target = pendingTarget
  pendingTarget = undefined
  return target?.conversationId === conversationId ? target.messageId : null
}

/**
 * Open the card, or bring it forward when it shows. Switches a switched-off
 * pet on first: the card has nothing to show without the pet's runtime.
 * Resolves whether the native window took the open (false off Tauri).
 */
export async function openPetCardWindow(
  options: OpenPetCardOptions = {},
  deps: PetCardWindowDeps = LIVE_DEPS
): Promise<boolean> {
  if (!isTauri()) return false
  const settings = deps.settings()
  if (!settings.enabled) {
    await deps.update((latest) => (latest.enabled ? latest : { ...latest, enabled: true }))
  }
  const card = petCardSettingsOf(deps.settings())
  const target = options.target && { ...options.target }
  pendingTarget = target
  let opened = false
  try {
    opened = await deps.open({
      pinned: card.pinned,
      lastPosition: card.lastPosition ? { x: card.lastPosition.x, y: card.lastPosition.y } : null,
      focus: Boolean(options.focus),
    })
    return opened
  } finally {
    if (!opened && pendingTarget === target) pendingTarget = undefined
  }
}

/**
 * Collapse the card when it shows, open it otherwise. Resolves whether it
 * shows afterwards.
 */
export async function togglePetCardWindow(
  options: OpenPetCardOptions = {},
  deps: PetCardWindowDeps = LIVE_DEPS
): Promise<boolean> {
  if (!isTauri()) return false
  if (await deps.isOpen()) {
    pendingTarget = undefined
    await deps.hide()
    return false
  }
  return openPetCardWindow(options, deps)
}

export interface PetCardWindowSyncDeps {
  onMoved: (handler: (position: PetCardPosition) => void) => () => void
  onPinned: (handler: (pinned: boolean) => void) => () => void
  update: PetCardWindowDeps["update"]
  setTimer: (run: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

const LIVE_SYNC_DEPS: PetCardWindowSyncDeps = {
  onMoved: onPetCardMoved,
  onPinned: onPetCardPinned,
  update: LIVE_DEPS.update,
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * Remember what the native card reports: its pin at once, its resting spot
 * once it settles. Returns a disposer that writes a spot still waiting.
 */
export function startPetCardWindowSync(deps: PetCardWindowSyncDeps = LIVE_SYNC_DEPS): () => void {
  let pending: PetCardPosition | null = null
  let timer: unknown = null
  const report = (error: unknown) => console.warn("pet card window state was not saved", error)

  const flush = () => {
    timer = null
    if (!pending) return
    const { x, y } = pending
    pending = null
    void patchPetCardSettings({ lastPosition: { x, y, space: "desktop" } }, deps).catch(report)
  }

  const stopMoved = deps.onMoved((position) => {
    pending = position
    if (timer !== null) deps.clearTimer(timer)
    timer = deps.setTimer(flush, PET_CARD_POSITION_SETTLE_MS)
  })
  const stopPinned = deps.onPinned((pinned) => {
    void patchPetCardSettings({ pinned }, deps).catch(report)
  })

  return () => {
    pendingTarget = undefined
    stopMoved()
    stopPinned()
    if (timer !== null) {
      deps.clearTimer(timer)
      flush()
    }
  }
}
