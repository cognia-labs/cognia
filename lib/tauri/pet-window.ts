"use client"

/**
 * Thin, isTauri-guarded wrappers around the Rust `pet_window` commands that
 * own the transparent desktop-pet overlay window (label "pet"). Each wrapper
 * mirrors the `lib/tauri/positioner.ts` style: early-return a benign value off
 * Tauri, swallow command failures with a warn so a flaky window op can never
 * break the renderer. The Rust side uses `serde rename_all = "camelCase"`, so
 * arguments are passed camelCased.
 */

import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/tauri"
import { OVERLAY_CHROME_H } from "@/lib/pet/overlay-geometry"
import type { PetPositionSpace } from "@cognia/plugin-contract/types/pet/index"
import { safeUnlisten } from "./safe-unlisten"
import { loggers } from "@cognia/logging"

const tauriLog = loggers.native.child("tauri")

// Every screen coordinate below is in DESKTOP UNITS: points on macOS,
// physical pixels on Windows and Linux (Rust `desktop_space`). Logical (CSS)
// sizes convert into them by `PetWorkArea.scaleFactor`.

/** Options for opening the desktop-pet overlay window. */
export interface PetWindowOpts {
  /** Logical window size. */
  width: number
  height: number
  /** Saved top-left, if the user has placed the pet before. */
  x?: number
  y?: number
  /**
   * The space `x` / `y` are in: the saved position's own marker. Absent means
   * a position saved before positions were desktop units, which Rust converts.
   */
  positionSpace?: PetPositionSpace
  clickThrough: boolean
  /**
   * Stay on screen over full-screen apps (`desktopPet.showOverFullscreen`).
   * Absent means hide under them, the default.
   */
  showOverFullscreen?: boolean
}

/** Open (or show + focus, if already open) the desktop-pet overlay window. */
export async function openPetWindow(opts: PetWindowOpts): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("open_pet_window", { opts: { ...opts, topInset: OVERLAY_CHROME_H } })
    return true
  } catch (err) {
    tauriLog.warn("openPetWindow failed", { error: err })
    return false
  }
}

/** Hide the overlay window (toggle off). The window survives for re-show. */
export async function closePetWindow(): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("close_pet_window")
    return true
  } catch (err) {
    tauriLog.warn("closePetWindow failed", { error: err })
    return false
  }
}

/** Destroy the overlay window entirely (settings-disable path). */
export async function destroyPetWindow(): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("destroy_pet_window")
    return true
  } catch (err) {
    tauriLog.warn("destroyPetWindow failed", { error: err })
    return false
  }
}

/**
 * Whether the figure stays over full-screen apps, applied live: macOS changes
 * the panel's collection behavior, Windows changes what its full-screen
 * watcher does. Linux has no full-screen detection, so it changes nothing
 * there.
 */
export async function setPetShowOverFullscreen(show: boolean): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("pet_window_set_show_over_fullscreen", { show })
    return true
  } catch (err) {
    tauriLog.warn("setPetShowOverFullscreen failed", { error: err })
    return false
  }
}

/** Toggle click-through (cursor events ignored) on the overlay window. */
export async function setPetClickThrough(ignore: boolean): Promise<boolean> {
  if (!isTauri()) return false
  try {
    return await invoke<boolean>("pet_window_set_ignore_cursor_events", { ignore })
  } catch (err) {
    tauriLog.warn("setPetClickThrough failed", { error: err })
    return false
  }
}

/** Move the overlay window to a top-left in desktop units. */
export async function setPetWindowPosition(
  x: number,
  y: number,
  positionGeneration: number
): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("pet_window_set_position", { x, y, positionGeneration })
    return true
  } catch (err) {
    tauriLog.warn("setPetWindowPosition failed", { error: err })
    return false
  }
}

export async function resetPetWindowPosition(size: {
  width: number
  height: number
}): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("pet_window_set_position", { home: { ...size, topInset: OVERLAY_CHROME_H } })
    return true
  } catch (err) {
    tauriLog.warn("resetPetWindowPosition failed", { error: err })
    return false
  }
}

/**
 * Resize the open overlay window to a new LOGICAL size. Rust keeps the
 * window's bottom-center fixed (the pet's feet stay put), clamps it inside the
 * monitor's work area, and never reveals a hidden window. A saved frame
 * lets the same calculation run after the window has been destroyed.
 */
export async function setPetWindowSize(
  width: number,
  height: number,
  previous?: { x: number; y: number; width: number; height: number }
): Promise<{ x: number; y: number } | null> {
  if (!isTauri()) return null
  try {
    return await invoke<{ x: number; y: number } | null>("pet_window_set_size", {
      width,
      height,
      previous,
      topInset: OVERLAY_CHROME_H,
    })
  } catch (err) {
    tauriLog.warn("setPetWindowSize failed", { error: err })
    return null
  }
}

export interface PetPositionSample {
  x: number
  y: number
  positionGeneration: number
}

/** Read the active overlay's desktop origin and generation. Closed windows return null. */
export async function getPetWindowPosition(): Promise<PetPositionSample | null> {
  if (!isTauri()) return null
  try {
    return await invoke<PetPositionSample | null>("pet_window_get_position")
  } catch (err) {
    tauriLog.warn("getPetWindowPosition failed", { error: err })
    return null
  }
}

/** Read the global cursor position (desktop units) for local-only gaze tracking. */
export async function getPetCursorPosition(): Promise<{ x: number; y: number } | null> {
  if (!isTauri()) return null
  try {
    return await invoke<{ x: number; y: number }>("pet_window_get_cursor_position")
  } catch (err) {
    tauriLog.warn("getPetCursorPosition failed", { error: err })
    return null
  }
}

/**
 * Work area of the monitor the pet window sits on, in desktop units. Mirrors
 * the Rust `PetWorkArea` DTO. `null` off Tauri / headless.
 */
export interface PetWorkArea {
  x: number
  y: number
  width: number
  height: number
  /**
   * Desktop units per logical (CSS) px on this monitor: 1 on macOS (points),
   * the monitor's scale factor elsewhere.
   */
  scaleFactor: number
}

/** Read the work area of the monitor hosting the overlay window. */
export async function getPetWorkArea(): Promise<PetWorkArea | null> {
  if (!isTauri()) return null
  try {
    return await invoke<PetWorkArea | null>("pet_window_get_work_area", {
      topInset: OVERLAY_CHROME_H,
    })
  } catch (err) {
    tauriLog.warn("getPetWorkArea failed", { error: err })
    return null
  }
}

/**
 * Whether the overlay window is open: it exists and its latest lifecycle is
 * an open. A freshly built window that has not painted yet already counts.
 */
export async function isPetWindowOpen(): Promise<boolean> {
  return (await queryPetWindowOpen()) === true
}

/** A failed probe cannot authorize a preference change for a closed window. */
export async function queryPetWindowOpen(): Promise<boolean | null> {
  if (!isTauri()) return false
  try {
    return await invoke<boolean>("is_pet_window_open")
  } catch (err) {
    tauriLog.warn("isPetWindowOpen failed", { error: err })
    return null
  }
}

// ── Native pet-window events ─────────────────────────────────────────────────
// The Rust side broadcasts window-state changes it initiates itself (tray
// toggle, click-through recovery, suspend/resume, monitor change)
// so renderer state never silently desyncs from native mutations. Each
// subscription returns a disposer; all are no-ops off Tauri.

/** Payload of `pet://state-changed` (mirrors the Rust `PetStateChanged` DTO). */
export interface PetNativeState {
  open: boolean
  clickThrough: boolean | null
}

type Disposer = () => void

/** Shared listen-with-guard helper: returns an inert disposer off Tauri. */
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
    .catch((err) => tauriLog.warn(`subscribe(${event}) failed`, { error: err }))
  return () => {
    disposed = true
    safeUnlisten(unlisten)
    unlisten = null
  }
}

/** Observed native state. Tray recovery reports its outcome separately. */
export function onPetNativeStateChanged(handler: (state: PetNativeState) => void): Disposer {
  return subscribe("pet://state-changed", (payload) => {
    const p = payload as Partial<PetNativeState> | null
    if (
      p &&
      typeof p.open === "boolean" &&
      (typeof p.clickThrough === "boolean" || p.clickThrough === null)
    ) {
      handler({ open: p.open, clickThrough: p.clickThrough })
    }
  })
}

export type PetClickThroughRecovery = "applied" | "rejected" | "absent" | "unconfirmed"

/** The tray requests a persistent opt-out even without a native window. */
export function onPetClickThroughRecovery(
  handler: (outcome: PetClickThroughRecovery) => void
): Disposer {
  return subscribe("pet://click-through-recovery", (payload) => {
    if (
      payload === "applied" ||
      payload === "rejected" ||
      payload === "absent" ||
      payload === "unconfirmed"
    )
      handler(payload)
  })
}

export function onPetPositionReset(handler: () => void): Disposer {
  return subscribe("pet://position-reset", () => handler())
}

/** The sprite window was hidden — pause animation loops (ticker / rAF). */
export function onPetSuspend(handler: () => void): Disposer {
  return subscribe("pet://suspend", () => handler())
}

/** The sprite window is visible again — resume animation loops. */
export function onPetResume(handler: () => void): Disposer {
  return subscribe("pet://resume", () => handler())
}

/**
 * Monitor topology, DPI or the work area changed: the figure re-clamps its
 * window onto the visible desktop.
 */
export function onPetWorkAreaChanged(handler: () => void): Disposer {
  return subscribe("pet://work-area-changed", () => handler())
}
