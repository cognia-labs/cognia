"use client"

/**
 * Focus mode belongs to the chat workspace, where the way back is drawn
 * (`components/shell/collapsed-list-controls.tsx`). Leaving for another page,
 * or for Canvas or a plugin view on the home route, ends it, so no other page
 * is left without the navigation rail.
 *
 * Keyed on leaving rather than on being elsewhere: a menu that turns focus on
 * from another page goes to the chat workspace in the same step.
 */

import { useEffect } from "react"

import { useUIStore } from "@/stores/ui/ui-store"

export function useFocusModeScope(onChatRoute: boolean): void {
  const inChatWorkspace = useUIStore(
    (s) => onChatRoute && (s.selectedGuild.kind === "dm" || s.selectedGuild.kind === "team")
  )
  useEffect(() => {
    if (inChatWorkspace) return
    const { focusMode, toggleFocusMode } = useUIStore.getState()
    if (focusMode) toggleFocusMode()
  }, [inChatWorkspace])
}
