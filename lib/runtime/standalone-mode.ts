// Mobile runtime mode — paired (companion → desktop sidecar) vs standalone
// (BYOK, in-webview inference). The mode is a device-local setting chosen during
// onboarding (`AppSettings.mobileRuntimeMode`); `undefined` means "not chosen
// yet" and the mobile onboarding shows the chooser.
//
// `isStandaloneChatMode()` is the hot-path predicate the chat send/stop branches
// read to decide between the standalone engine and the companion transport. It
// is synchronous (reads the in-memory settings store) so it can run inline in
// `use-agent-chat.send`.

import { restartMobileHostBindings } from "@/lib/companion/mobile-host-binding-lifecycle"
import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { setRuntimeSnapshot } from "./runtime-snapshot-store"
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
  await useSettingsStore.getState().save({ mobileRuntimeMode: mode })
  if (mode === "standalone") {
    setRuntimeSnapshot({
      target: { id: "mobile-standalone", kind: "standalone", platform: "mobile" },
      vaultState: "unavailable",
      connectionState: "offline",
    })
  }
  // What a paired phone listens to and what a phone on its own does are bound
  // at boot. Without this the choice only took effect on the next launch. The
  // bindings report their own failures, and the choice does not wait for a Host.
  void restartMobileHostBindings().catch(() => undefined)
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
