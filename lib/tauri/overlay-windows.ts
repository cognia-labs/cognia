/**
 * Native show and reveal commands for the desktop app's windows: bring the main
 * window back, and reveal a transparent overlay (the pet figure, the pet card,
 * the fleet island) once its first frame has painted.
 *
 * Shared by every secondary window, so they sit in the foundation layer
 * beside `lib/platform/window-role.ts` rather than in one feature's wrapper
 * (ADR-0250 §14). Same house style as the other `lib/tauri/*` wrappers: a
 * benign value off Tauri, and a rejected command is logged and swallowed.
 */

import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/tauri"
import { loggers } from "@cognia/logging"

const tauriLog = loggers.native.child("tauri")

/**
 * Reveal the pet figure after its first paint, on every platform. Rust checks
 * the window's open generation first, so a close that landed between the open
 * and the first frame wins over the reveal, and it records the figure's first
 * paint.
 */
export async function revealPetWindow(focus = false): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("reveal_pet_window", { focus })
    return true
  } catch (err) {
    tauriLog.warn("revealPetWindow failed", { error: err })
    return false
  }
}

/**
 * Reveal the pet card after its first paint, on every platform. Like the
 * figure, Rust checks the open generation first and records the first paint;
 * whether the card takes focus was decided when it was opened.
 */
export async function revealPetCard(): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("reveal_pet_card")
    return true
  } catch (err) {
    tauriLog.warn("revealPetCard failed", { error: err })
    return false
  }
}

/**
 * Reveal the fleet island overlay after its first paint. Mirrors
 * `revealPetWindow` but for the `"island"` window; on macOS it orders the
 * island NSPanel front without activating Cognia.
 */
export async function revealIslandWindow(focus = false): Promise<boolean> {
  if (!isTauri()) return false
  try {
    await invoke("reveal_island_window", { focus })
    return true
  } catch (err) {
    tauriLog.warn("revealIslandWindow failed", { error: err })
    return false
  }
}

/** Bring the main app window back to the foreground (overlay "show main"). */
export async function showMainWindow(options?: { checked: true }): Promise<boolean> {
  if (!isTauri()) return false
  try {
    if (options?.checked) await invoke("show_main_window", { checked: true })
    else await invoke("show_main_window")
    return true
  } catch (err) {
    tauriLog.warn("showMainWindow failed", { error: err })
    return false
  }
}
