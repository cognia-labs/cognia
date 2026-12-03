"use client"

/**
 * The share viewer's shell for a reader with no open account (ADR-0037, "The
 * anonymous visitor").
 *
 * `AccountGate` renders this in place of its first-run and unlock screens on
 * `/share/view`, which is how a link opened in a fresh browser on the public
 * deployment shows the share instead of "Create local account". It wraps the
 * page in the providers the viewer actually reads and nothing else:
 *
 *   - next-intl and the theme come from above the gate (`LocaleGate`,
 *     `ThemeProvider`), so they are already there.
 *   - `TooltipProvider` and `Toaster`, because the payload renderers (Markdown
 *     code blocks, A2UI components) use tooltips and toasts.
 *
 * What it leaves out is the point. No `SettingsHydrator`, no plugin runtime, no
 * Dexie: there is no account database to read, and with none selected
 * `getDb()` would open the legacy one and create it in the visitor's browser.
 * The page itself is the public viewer (`ShareView` with the public source),
 * which reads from the build-time share endpoint and never the settings row.
 */

import type { ReactNode } from "react"

import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"

export function ShareGuestShell({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider>
      <div data-testid="share-guest-shell" className="contents">
        {children}
      </div>
      <Toaster />
    </TooltipProvider>
  )
}

export default ShareGuestShell
