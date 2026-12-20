// One answer to "may the pet subsystem act in this webview, right now?".
//
// The React mount, the command handlers, the agent tool, the slash command and
// the plugin API all ask it, so they never disagree. The predicate is pure and
// framework-free on purpose: only one of those callers is a component.

import type { Platform } from "@/lib/platform/detect"
import { detectPlatform } from "@/lib/platform/detect"
import { getWindowRole, isSecondaryOverlayRole, type WindowRole } from "@/lib/platform/window-role"

/**
 * Why the pet may not act here.
 *
 * - `unsupported-host`: web and Capacitor mobile. The pet belongs to the
 *   native desktop shell; these hosts must not mount its runtime, even when
 *   synced settings still have the pet enabled.
 * - `secondary-window`: the pet figure's least-privilege window or another
 *   secondary overlay. These render presentation only; the runtime lives
 *   solely in the main window, the one that holds the account database.
 * - `disabled`: the user turned the pet off in Settings.
 */
export type PetUnavailableReason = "unsupported-host" | "secondary-window" | "disabled"

export type PetAvailability =
  { available: true } | { available: false; reason: PetUnavailableReason }

export interface PetAvailabilityInput {
  /** `PetSettings.enabled`. */
  enabled: boolean
  /** Which window this webview is. */
  role: WindowRole
  /** Runtime platform of this webview. */
  platform: Platform
}

const AVAILABLE: PetAvailability = { available: true }

/**
 * Pure availability decision.
 *
 * Structural reasons are reported before the setting: "you are in the overlay
 * window" and "this is not the desktop app" stay true no matter what the user toggles,
 * so surfacing them first gives a caller the reason it can actually act on
 * rather than one that would still be wrong after flipping the switch.
 */
export function resolvePetAvailability(input: PetAvailabilityInput): PetAvailability {
  if (input.platform !== "tauri") return { available: false, reason: "unsupported-host" }
  if (isSecondaryOverlayRole(input.role)) return { available: false, reason: "secondary-window" }
  if (!input.enabled) return { available: false, reason: "disabled" }
  return AVAILABLE
}

/** Convenience boolean for call sites that do not render the reason. */
export function isPetAvailable(input: PetAvailabilityInput): boolean {
  return resolvePetAvailability(input).available
}

/**
 * Live variant for non-React callers (command handlers, agent tools, the
 * access gate). Reads the window role and platform from the environment. The
 * caller still supplies `enabled` because the settings store is its own
 * concern, and injecting it keeps this module free of a store import.
 */
export function resolveLivePetAvailability(
  enabled: boolean,
  deps: { role?: WindowRole; platform?: Platform } = {}
): PetAvailability {
  return resolvePetAvailability({
    enabled,
    role: deps.role ?? getWindowRole(),
    platform: deps.platform ?? detectPlatform(),
  })
}
