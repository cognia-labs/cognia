"use client"

import { SettingsLoadFailedBanner } from "@/components/error/settings-load-failed-banner"
import { FullMessagesGate } from "@/components/providers/full-messages-gate"
import { LightweightLocaleGate } from "@/components/providers/lightweight-locale-gate"
import { SettingsHydrator } from "@/components/providers/settings-hydrator"
import { SettingsSyncProvider } from "@/components/providers/settings-sync-provider"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  GlobalErrorCaptureInitializer,
  RuntimeInitializerBoundary,
} from "@/components/runtime/runtime-initializer-boundary"

/**
 * The window layout and the main frame's lightweight fallback share these
 * providers. SettingsHydrator loads the store even when no account gate runs.
 * Keep the window transparent until the route's messages are available.
 */
export function LightweightProviders({ children }: { children: React.ReactNode }) {
  return (
    <LightweightLocaleGate>
      <GlobalErrorCaptureInitializer />
      <SettingsHydrator />
      <SettingsSyncProvider>
        <FullMessagesGate fallback={null}>
          <TooltipProvider>
            {children}
            <RuntimeInitializerBoundary name="lightweight-settings-banner">
              <SettingsLoadFailedBanner />
            </RuntimeInitializerBoundary>
            <RuntimeInitializerBoundary name="lightweight-toaster">
              <Toaster />
            </RuntimeInitializerBoundary>
          </TooltipProvider>
        </FullMessagesGate>
      </SettingsSyncProvider>
    </LightweightLocaleGate>
  )
}
