"use client"

import { usePathname } from "next/navigation"
import { SettingsLoadFailedBanner } from "@/components/error/settings-load-failed-banner"
import { FullMessagesGate } from "@/components/providers/full-messages-gate"
import { LightweightLocaleGate } from "@/components/providers/lightweight-locale-gate"
import { PublicDocumentLocaleGate } from "@/components/providers/public-document-locale-gate"
import { SettingsHydrator } from "@/components/providers/settings-hydrator"
import { SettingsSyncProvider } from "@/components/providers/settings-sync-provider"
import { isPetWindowRoute } from "@/components/runtime/lightweight-route-shell"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  GlobalErrorCaptureInitializer,
  RuntimeInitializerBoundary,
} from "@/components/runtime/runtime-initializer-boundary"

/**
 * Both the window layout and the main frame's fallback render this shell.
 * Pet windows receive their presentation from the main window. Hydrating
 * settings without the active account would open the legacy database.
 */
export function LightweightProviders({ children }: { children: React.ReactNode }) {
  const petWindow = isPetWindowRoute(usePathname())
  const content = (
    <FullMessagesGate fallback={null}>
      <TooltipProvider>
        {children}
        {!petWindow && (
          <RuntimeInitializerBoundary name="lightweight-settings-banner">
            <SettingsLoadFailedBanner />
          </RuntimeInitializerBoundary>
        )}
        <RuntimeInitializerBoundary name="lightweight-toaster">
          <Toaster />
        </RuntimeInitializerBoundary>
      </TooltipProvider>
    </FullMessagesGate>
  )
  if (petWindow) {
    return (
      <PublicDocumentLocaleGate>
        <GlobalErrorCaptureInitializer />
        {content}
      </PublicDocumentLocaleGate>
    )
  }
  return (
    <LightweightLocaleGate>
      <GlobalErrorCaptureInitializer />
      <SettingsHydrator />
      <SettingsSyncProvider>{content}</SettingsSyncProvider>
    </LightweightLocaleGate>
  )
}
