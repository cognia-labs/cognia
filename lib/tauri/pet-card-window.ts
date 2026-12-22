"use client"

/**
 * Thin, isTauri-guarded wrappers around the Rust commands and events of the
 * pet card window (label "pet-card", `src-tauri/src/pet_window/card.rs`,
 * ADR-0273 §4–§6). Its first-paint reveal is the platform's
 * (`revealPetCard` in `lib/tauri/overlay-windows.ts`). Like `lib/tauri/pet-window.ts`, each wrapper returns a
 * benign value off Tauri and turns a failed command into a warning, so a
 * flaky window op never breaks the renderer. Rust uses `rename_all =
 * "camelCase"`, so arguments go camelCased.
 *
 * Positions are in DESKTOP UNITS: points on macOS, physical pixels elsewhere.
 */

import { invoke } from "@tauri-apps/api/core"
import { loggers } from "@cognia/logging"
import { isTauri } from "@/lib/platform/detect"
import { safeUnlisten } from "./safe-unlisten"

const tauriLog = loggers.native.child("pet-card-window")

/** A top-left in desktop units. */
export interface PetCardPosition {
  x: number
  y: number
}

/** What opening the card takes (mirrors the Rust `PetCardOpts`). */
export interface PetCardOpenOptions {
  pinned: boolean
  /** Where the card was last, used when the figure is closed. */
  lastPosition?: PetCardPosition | null
  /** Make the card key so its composer takes typing at once. */
  focus?: boolean
}

/**
 * The card's material by platform (ADR-0273 §6): Liquid Glass on macOS 26,
 * `HudWindow` on macOS 15 and earlier, Mica on Windows 11, and an opaque card
 * on Windows 10, Linux, or when the system asks to reduce transparency.
 */
export type PetCardMaterial = "liquidGlass" | "hudWindow" | "mica" | "opaque"

export interface PetCardAppearance {
  material: PetCardMaterial
  reduceTransparency: boolean
}

export interface PetCardWindowState {
  pinned: boolean
  appearance: PetCardAppearance
}

const MATERIALS: readonly PetCardMaterial[] = ["liquidGlass", "hudWindow", "mica", "opaque"]

/** The opaque card: what a renderer draws before (or without) the native answer. */
export const OPAQUE_PET_CARD_APPEARANCE: PetCardAppearance = Object.freeze({
  material: "opaque",
  reduceTransparency: false,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** Strict decode of a native appearance payload. */
export function decodePetCardAppearance(raw: unknown): PetCardAppearance | null {
  if (!isRecord(raw)) return null
  const { material, reduceTransparency } = raw
  if (typeof material !== "string" || !(MATERIALS as readonly string[]).includes(material)) {
    return null
  }
  if (typeof reduceTransparency !== "boolean") return null
  return { material: material as PetCardMaterial, reduceTransparency }
}

function decodePosition(raw: unknown): PetCardPosition | null {
  if (!isRecord(raw)) return null
  const { x, y } = raw
  if (typeof x !== "number" || typeof y !== "number") return null
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x, y }
}

async function run(command: string, args?: Record<string, unknown>): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke(command, args)
    return true
  } catch (error) {
    tauriLog.warn(`${command} failed`, { error })
    return false
  }
}

/** Open the card beside the figure (or where it was last), or bring it forward. */
export function openPetCard(options: PetCardOpenOptions): Promise<boolean> {
  const lastPosition = options.lastPosition ? decodePosition(options.lastPosition) : null
  return run("open_pet_card", {
    opts: {
      pinned: options.pinned,
      ...(lastPosition ? { lastPosition } : {}),
      focus: Boolean(options.focus),
    },
  })
}

/** Collapse the card: hidden, its draft and scroll position kept. */
export function hidePetCard(): Promise<boolean> {
  return run("hide_pet_card")
}

/** Pin or unpin the card. Rust answers with `pet-card://pinned`. */
export function setPetCardPinned(pinned: boolean): Promise<boolean> {
  return run("set_pet_card_pinned", { pinned })
}

/** Destroy the card (the pet switched off, the account locked). */
export function destroyPetCard(): Promise<boolean> {
  return run("destroy_pet_card")
}

/** Whether the card is showing now. False off Tauri or on failure. */
export async function isPetCardOpen(): Promise<boolean> {
  if (!isTauri()) return false
  try {
    return (await invoke<boolean>("is_pet_card_open")) === true
  } catch (error) {
    tauriLog.warn("is_pet_card_open failed", { error })
    return false
  }
}

export type PetCardScreenshot =
  { ok: true; file: File } | { ok: false; reason: "permission" | "failed" }

/** A picture of the card's display without the card or the figure in it. */
export async function capturePetCardScreen(): Promise<PetCardScreenshot> {
  if (!isTauri()) return { ok: false, reason: "failed" }
  try {
    const bytes = await invoke<ArrayBuffer>("capture_pet_card_screen")
    const now = new Date()
    const stamp = now.toISOString().slice(0, 19).replace("T", "_").replaceAll(":", "-")
    return {
      ok: true,
      file: new File([bytes], `screenshot-${stamp}.png`, {
        type: "image/png",
        lastModified: now.getTime(),
      }),
    }
  } catch (error) {
    if (error === "permission") return { ok: false, reason: "permission" }
    tauriLog.warn("capture_pet_card_screen failed", { error })
    return { ok: false, reason: "failed" }
  }
}

/** The card's pin and material, or null off Tauri or on failure. */
export async function getPetCardWindowState(): Promise<PetCardWindowState | null> {
  if (!isTauri()) return null
  try {
    const raw = await invoke<unknown>("pet_card_window_state")
    if (!isRecord(raw) || typeof raw.pinned !== "boolean") return null
    const appearance = decodePetCardAppearance(raw.appearance)
    return appearance ? { pinned: raw.pinned, appearance } : null
  } catch (error) {
    tauriLog.warn("pet_card_window_state failed", { error })
    return null
  }
}

type Disposer = () => void

function subscribe(event: string, handler: (payload: unknown) => void): Disposer {
  if (!isTauri()) return () => {}
  let disposed = false
  let unlisten: (() => void) | null = null
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen(event, (e) => handler(e.payload)))
    .then((off) => {
      if (disposed) safeUnlisten(off)
      else unlisten = off
    })
    .catch((error) => tauriLog.warn(`subscribe(${event}) failed`, { error }))
  return () => {
    disposed = true
    safeUnlisten(unlisten)
    unlisten = null
  }
}

/** The card showed (`true`) or collapsed (`false`). */
export function onPetCardVisibility(handler: (open: boolean) => void): Disposer {
  return subscribe("pet-card://visibility", (payload) => {
    if (isRecord(payload) && typeof payload.open === "boolean") handler(payload.open)
  })
}

/** The card came to rest at a new top-left (desktop units). */
export function onPetCardMoved(handler: (position: PetCardPosition) => void): Disposer {
  return subscribe("pet-card://moved", (payload) => {
    const position = decodePosition(payload)
    if (position) handler(position)
  })
}

/** The card's pin changed. */
export function onPetCardPinned(handler: (pinned: boolean) => void): Disposer {
  return subscribe("pet-card://pinned", (payload) => {
    if (isRecord(payload) && typeof payload.pinned === "boolean") handler(payload.pinned)
  })
}

/** The card's material changed (sent to the card window only). */
export function onPetCardAppearance(handler: (appearance: PetCardAppearance) => void): Disposer {
  return subscribe("pet-card://appearance", (payload) => {
    const appearance = decodePetCardAppearance(payload)
    if (appearance) handler(appearance)
  })
}
