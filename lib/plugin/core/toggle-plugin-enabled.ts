/**
 * The single enable/disable path for the `/plugins` panel.
 *
 * # The gap this closes
 *
 * Every toggle in the panel — library row, card grid, detail header, batch bar
 * — used to call `setPluginEnabled` from `lib/db/plugins`, which writes the
 * Dexie `enabled` column and stops. Nothing subscribed to that column to drive
 * the manager, so flipping the switch never ran `activate()`, never registered
 * contributions, and never fired `onEnable`. The plugin's row said "enabled"
 * while its runtime had never started.
 *
 * That also silently disabled the existing loading UI: no code path ever wrote
 * `enabling` / `loading` to the Dexie row, so `PluginStatusPill`'s loading
 * branch and the `isLoading` derivation duplicated across three components
 * were unreachable from the panel.
 *
 * So the Dexie write is now a *consequence* of the manager transition rather
 * than a substitute for it — which is also what makes the seven-phase
 * activation progress observable from the surface the user actually clicks.
 */

import { loggers } from "@cognia/logging"

import { ensurePluginRuntimeReady } from "./bootstrap"
import { getPluginManager } from "./manager"

export interface TogglePluginResult {
  ok: boolean
  /** Present when the transition failed; already human-readable. */
  error?: string
  /** True when enabling succeeded in intent but the runtime parked in `waiting` for a service provider. */
  waitingForService?: boolean
}

/**
 * Enable or disable a plugin through the manager.
 *
 * On failure the Dexie flag is restored to its previous value, so an optimistic
 * switch snaps back instead of lying about a runtime that never started. The
 * manager's own rollback (contributions unregistered, status set to `error`,
 * `PLUGIN_ENABLE_FAILED_EVENT` dispatched) has already run by then — this only
 * reconciles the flag the panel renders from.
 */
export async function togglePluginEnabled(
  pluginId: string,
  next: boolean,
  reason = "manual"
): Promise<TogglePluginResult> {
  try {
    await ensurePluginRuntimeReady()
    const manager = getPluginManager()
    await manager.setPluginIntent(pluginId, next ? "enabled" : "disabled", reason)
    if (next) {
      const lifecycle = await manager.getPluginLifecycleState?.(pluginId)
      if (lifecycle?.actual === "waiting") {
        return { ok: true, waitingForService: true }
      }
    }
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    loggers.plugin.warn(`[plugin:${pluginId}] toggle to ${next} failed`, { error: message })
    return { ok: false, error: message }
  }
}
