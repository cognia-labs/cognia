"use client"

/**
 * Whether the shell draws its own title bar: always on Tauri, where it is the
 * window frame, and on the web only when the user turned it on. Mirrors the
 * mount decision in `components/desktop/desktop-app-shell.tsx`.
 */

import { usePlatform } from "@/hooks/use-platform"
import { useUIStore } from "@/stores/ui/ui-store"

export function useShellHasTitleBar(): boolean {
  const platform = usePlatform()
  const webTitleBarEnabled = useUIStore((s) => s.webTitleBarEnabled)
  return platform === "tauri" || (platform === "web" && webTitleBarEnabled)
}
