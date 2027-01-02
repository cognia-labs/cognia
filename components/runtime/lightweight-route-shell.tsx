"use client"

import { ThemeProvider } from "next-themes"
import { usePathname } from "next/navigation"
import { WINDOW_ROUTE_PREFIXES } from "@/lib/platform/window-routes"

/**
 * Application routes that must not boot the authenticated application runtime.
 *
 * Secondary windows mount their own providers under app/(window). Also
 * recognize their URLs when the native 404 fallback loads the app frame.
 */
const LIGHTWEIGHT_ROUTE_PREFIXES = [
  ...WINDOW_ROUTE_PREFIXES,
  // Throwaway UI prototypes must boot without the account/runtime stack.
  "/prototype",
] as const

/**
 * Lightweight only under `NEXT_PUBLIC_E2E=1`.
 *
 * The plugin-UI surface harness mounts built-in plugins on a bare page, so it
 * must skip the same boot the overlay routes do — but it is a test fixture, not
 * a route the shipped app has, and it stays outside the list above so a
 * production build cannot reach it.
 */
const E2E_LIGHTWEIGHT_ROUTE_PREFIXES = ["/e2e/plugin-ui-surfaces"] as const

function lightweightRoutePrefixes(): readonly string[] {
  return process.env.NEXT_PUBLIC_E2E === "1"
    ? [...LIGHTWEIGHT_ROUTE_PREFIXES, ...E2E_LIGHTWEIGHT_ROUTE_PREFIXES]
    : LIGHTWEIGHT_ROUTE_PREFIXES
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  return (
    pathname === prefix ||
    pathname === `${prefix}.html` ||
    pathname === `${prefix}/` ||
    pathname.startsWith(`${prefix}/`)
  )
}

export function isLightweightRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  return lightweightRoutePrefixes().some((prefix) => matchesPrefix(pathname, prefix))
}

export function isPetWindowRoute(pathname: string | null | undefined): boolean {
  return (
    !!pathname && (matchesPrefix(pathname, "/pet-overlay") || matchesPrefix(pathname, "/pet-card"))
  )
}

/** Keep the same theme script on the main and secondary window entries. */
export function RuntimeThemeProvider({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
      scriptProps={{ suppressHydrationWarning: true }}
    >
      {children}
    </ThemeProvider>
  )
}

export function LightweightRouteShell({
  lightweightShell,
  children,
}: {
  lightweightShell: React.ReactNode
  children: React.ReactNode
}) {
  const pathname = usePathname()
  return <>{isLightweightRoute(pathname) ? lightweightShell : children}</>
}
