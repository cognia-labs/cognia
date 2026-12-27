/**
 * A synchronous settings read for code that re-checks a switch while a call is
 * in flight (ADR-0188 AUTH-07, B2).
 *
 * A window (`SettingsHydrator`) and a brain (the `routing-runtime` entry in
 * `lib/headless/runtimes/initializers.ts`) keep the settings store loaded and
 * live, so a user who switches a surface off mid-call is seen by the next
 * re-check. A process that loads neither, such as a one-off CLI command, falls
 * back to the snapshot the request read when it started: reading the empty store
 * instead would refuse every call as "switched off".
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { useSettingsStore } from "@/stores/settings/settings-store"

export function liveSettingsReader(
  snapshot: AppSettings | null | undefined
): () => AppSettings | undefined {
  return () => {
    const state = useSettingsStore.getState()
    return (state.loaded ? state.settings : snapshot) ?? undefined
  }
}
