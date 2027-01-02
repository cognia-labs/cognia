"use client"

import { loadedComponent } from "@/components/shared/loaded-component"
import { usePlatform } from "@/hooks/use-platform"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { isMobileLayout } from "@/hooks/ui/use-mobile"
import { subscribeUnlockProgress } from "@/lib/accounts/unlock-progress"
import { detectPlatform } from "@/lib/platform/detect"
import { usesCompactShell } from "@/lib/shell/compact-shell"
import { RouteBodyLoading } from "./route-body-loading"

// Platform shells are mutually exclusive at runtime but static imports made
// Turbopack compile both multi-thousand-module graphs for `/`. Keep the
// hydration snapshot lightweight, then request only the active shell. Each
// shows the workspace boot step while its chunk loads (route-body-loading.tsx).
const loadCompactShell =
  typeof window !== "undefined" &&
  (() => import("@/components/app-shell-mobile").then((module) => module.AppShellMobile))
const loadDesktopShell =
  typeof window !== "undefined" &&
  (() =>
    import("@/components/desktop/desktop-chat-workspace").then(
      (module) => module.DesktopChatWorkspace
    ))
const AppShellMobile = loadedComponent(loadCompactShell, RouteBodyLoading)
const DesktopChatWorkspace = loadedComponent(loadDesktopShell, RouteBodyLoading)

// The body mounts once the account is open. The page has nothing to do while the
// password is checked, so the shell it will draw is fetched then; sooner would
// hold up the check. A failed fetch is retried when the body mounts.
if (loadCompactShell && loadDesktopShell) {
  const stop = subscribeUnlockProgress(() => {
    stop()
    const compact = usesCompactShell(detectPlatform(), isMobileLayout())
    void (compact ? loadCompactShell() : loadDesktopShell()).catch(() => undefined)
  })
}

/**
 * `/` draws a shell, not only a body: the compact one brings its own navigation
 * and search. So it asks who owns the frame, as `DesktopAppShell` does, not how
 * wide the viewport is — a zoomed-in desktop window keeps the title bar and the
 * rail, and the phone's navigation inside them made two of each.
 */
export default function RouteBody() {
  const compactShell = usesCompactShell(usePlatform(), useCompactLayout())
  return compactShell ? <AppShellMobile /> : <DesktopChatWorkspace />
}
