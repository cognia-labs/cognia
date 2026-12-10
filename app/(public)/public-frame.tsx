"use client"

import { useEffect } from "react"
import { ThemeProvider } from "next-themes"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { FullMessagesGate } from "@/components/providers/full-messages-gate"
import { PublicDocumentLocaleGate } from "@/components/providers/public-document-locale-gate"
import type { RouteMessageScope } from "@/i18n/route-messages"
import { markStartupReactReady } from "@/lib/boot/startup-recovery"

/**
 * What a public document runs in: the theme, the boot locale with the route's
 * own message scope (`i18n/route-messages.ts`), tooltips and toasts. Nothing
 * else: no account, settings, plugin runtime, initializer or app database, so
 * a visitor on the public share or status host downloads none of them and no
 * database is created in their browser. The public entry closure gate
 * (`scripts/gates/check-public-entry-closure.mjs`) holds every file a public
 * route imports to that.
 *
 * Rendered by the `(public)` layout and, on the web, by the root 404.
 */
export function PublicFrame({
  children,
  scope,
}: {
  children: React.ReactNode
  /** Explicit scoped catalog for pages whose pathname is not in ROUTE_SCOPES (e.g. root 404). */
  scope?: RouteMessageScope
}) {
  // Public routes do not mount AccountStoreInitializer, so cancel the inline
  // startup-recovery watchdog once React hydrates this frame.
  useEffect(() => {
    markStartupReactReady()
  }, [])

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
      scriptProps={{ suppressHydrationWarning: true }}
    >
      <PublicDocumentLocaleGate>
        <FullMessagesGate fallback={null} scope={scope}>
          <TooltipProvider>
            {children}
            <Toaster />
          </TooltipProvider>
        </FullMessagesGate>
      </PublicDocumentLocaleGate>
    </ThemeProvider>
  )
}
