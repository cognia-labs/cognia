"use client"

import { loadedComponent } from "@/components/shared/loaded-component"
import { usePlatform } from "@/hooks/use-platform"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { usesCompactShell } from "@/lib/shell/compact-shell"
import { RouteBodyLoading } from "./route-body-loading"

// Platform shells are mutually exclusive at runtime but static imports made
// Turbopack compile both multi-thousand-module graphs for `/`. Keep the
// hydration snapshot lightweight, then request only the active shell. Each
// shows the workspace boot step while its chunk loads (route-body-loading.tsx).
const AppShellMobile = loadedComponent(
  typeof window !== "undefined" &&
    (() => import("@/components/app-shell-mobile").then((module) => module.AppShellMobile)),
  RouteBodyLoading
)
const DesktopChatWorkspace = loadedComponent(
  typeof window !== "undefined" &&
    (() =>
      import("@/components/desktop/desktop-chat-workspace").then(
        (module) => module.DesktopChatWorkspace
      )),
  RouteBodyLoading
)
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
