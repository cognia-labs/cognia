"use client"

/**
 * The one place Squad editing surfaces read the app settings: the provider
 * catalog, routing aliases and app default model that decide what a member
 * or the Squad default will run on. The member dialog, the pair field and
 * the Squad execution settings share it instead of each reaching into the
 * settings store.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { useSettingsStore } from "@/stores/settings"

/** The current settings snapshot, `null` before the first load. */
export function useSquadAppSettings(): Readonly<AppSettings> | null {
  return useSettingsStore((state) => state.settings)
}
