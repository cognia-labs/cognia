"use client"

import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react"
import { NextIntlClientProvider } from "next-intl"
import { ThemeProvider } from "next-themes"
import { LightweightRouteShell } from "@/components/runtime/lightweight-route-shell"
import { PageLoading } from "@/components/ui/loading-states"
import { defaultLocale } from "@/i18n/config"
import { defaultMessages } from "@/i18n/messages"

// AccountGate cannot leave this phase until the browser reads the local
// registry. Secondary windows have no workspace boot screen.
export function AccountLoading() {
  return (
    <LightweightRouteShell lightweightShell={null}>
      <NextIntlClientProvider locale={defaultLocale} messages={defaultMessages} timeZone="UTC">
        <PageLoading variant="workspace" milestone="accounts" allowReload />
      </NextIntlClientProvider>
    </LightweightRouteShell>
  )
}

// Start fetching the frame when the browser entry runs, before hydration.
// The server and initial hydration still agree on the account loading screen.
function prepareBrowserFrame() {
  // Keep the import inside this branch so Webpack can omit it from SSR.
  if (typeof window !== "undefined") {
    const frame = import("./app-frame").then(({ AppFrame }) => ({ default: AppFrame }))
    // React observes the original rejection through lazy, even if a chunk
    // failed before hydration attached its handlers.
    void frame.catch(() => {})
    return lazy(() => frame)
  }
  return null
}

const BrowserFrame = prepareBrowserFrame()

const subscribe = () => () => {}
const client = () => true
const server = () => false

export function AppFrame({ children }: { children: ReactNode }) {
  const mounted = useSyncExternalStore(subscribe, client, server)
  // Keep the theme script mounted across the hand-off. next-themes
  // reuses this provider when AppRuntime mounts its own ThemeProvider.
  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
      scriptProps={{ suppressHydrationWarning: true }}
    >
      {mounted && BrowserFrame ? (
        <Suspense fallback={<AccountLoading />}>
          <BrowserFrame>{children}</BrowserFrame>
        </Suspense>
      ) : (
        <AccountLoading />
      )}
    </ThemeProvider>
  )
}
