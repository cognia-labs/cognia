/**
 * The settings a Router + Fusion gate check reads, on whichever host this is
 * (ADR-0188).
 *
 * A window (`SettingsHydrator`) and a brain (the `routing-runtime` entry in
 * `lib/headless/runtimes/initializers.ts`) keep `useSettingsStore` loaded. Other
 * Node processes, and a brain that is still starting, have an empty store, and a
 * gate reading it would find every switch "off" even after the account turned
 * one on.
 *
 * So the store wins when it is loaded (it is the live copy, including edits a
 * save has not flushed), and otherwise the account's settings row is read from
 * Dexie — the same row the store would have loaded. A read that fails answers
 * `null`, which the gate reads as off: an unreadable switch never turns
 * Router + Fusion on.
 *
 * Both dependencies are imported lazily so this module stays as light as the
 * rest of the gate.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { createLogger } from "@cognia/logging"

const routerFusionLog = createLogger("router-fusion")

export async function currentRouterFusionGateSettings(): Promise<AppSettings | null> {
  const { useSettingsStore } = await import("@/stores/settings/settings-store")
  const state = useSettingsStore.getState()
  if (state.loaded) return state.settings ?? null
  try {
    const { getSettings } = await import("@/lib/db/settings")
    return await getSettings()
  } catch (error) {
    routerFusionLog.warn("settings unreadable; treating every surface as off", { error })
    return null
  }
}
