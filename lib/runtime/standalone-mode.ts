// Mobile runtime mode — paired (companion → desktop sidecar) vs standalone
// (BYOK, in-webview inference). The mode is a device-local setting chosen during
// onboarding (`AppSettings.mobileRuntimeMode`); `undefined` means "not chosen
// yet" and the mobile onboarding shows the chooser.
//
// `isStandaloneChatMode()` is the hot-path predicate the chat send/stop branches
// read to decide between the standalone engine and the companion transport. It
// is synchronous (reads the in-memory settings store) so it can run inline in
// `use-agent-chat.send`.

import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { restartMobileHostBindings } from "@/lib/companion/mobile-host-binding-lifecycle"
import { getActiveRuntimeTargetContext } from "./runtime-target-context"
import { isStandaloneRuntimeTarget, resolveRuntimeTarget } from "./runtime-target"

export type MobileRuntimeMode = "paired" | "standalone"

/** The chosen mobile runtime mode, or `undefined` when not yet selected. */
export function getMobileRuntimeMode(): MobileRuntimeMode | undefined {
  return useSettingsStore.getState().settings?.mobileRuntimeMode
}

/** The chosen mobile runtime mode for a component, re-rendering when it changes. */
export function useMobileRuntimeMode(): MobileRuntimeMode | undefined {
  return useSettingsStore((state) => state.settings?.mobileRuntimeMode)
}

/** Persist the mobile runtime mode (onboarding chooser / settings toggle). */
export async function setMobileRuntimeMode(mode: MobileRuntimeMode): Promise<void> {
  const accountId = getActiveRuntimeTargetContext()?.accountId
  await useSettingsStore.getState().save({ mobileRuntimeMode: mode })
  if (accountId !== getActiveRuntimeTargetContext()?.accountId) return
  const rebound = restartMobileHostBindings({ accountId, mode })
  // Which Host this phone works with follows from the mode. Whatever is bound to
  // one is bound at boot and binds again on this event; without it the choice
  // only took effect on the next launch.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("cognia:companion-config-changed"))
  }
  await rebound
}

/**
 * True when chat/search/documents should run standalone in the current
 * webview against the user's own provider keys. This includes both the
 * explicit Capacitor standalone mode and an ordinary browser with no
 * Companion target.
 */
export function isStandaloneChatMode(): boolean {
  return isStandaloneRuntimeTarget(
    resolveRuntimeTarget({
      platform: detectPlatform(),
      mobileRuntimeMode: getMobileRuntimeMode(),
      webCompanionConfigured: hasWebCompanionTarget(),
    })
  )
}
