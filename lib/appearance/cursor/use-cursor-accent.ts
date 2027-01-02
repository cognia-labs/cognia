"use client"

// The live theme accent, for the cursor's `"accent"` color mode.
//
// Reading `getComputedStyle(html).--primary` would look simpler but is wrong
// here: the value is written by `CustomThemeApplier` in an effect, so a read
// during the same commit sees the *previous* theme, and nothing re-runs when it
// changes. Resolving from the same store inputs the applier itself consumes
// gives a value that is correct on the first render after a theme switch.

import { resolveAppPalette } from "../resolve-app-palette"
import { useActiveTheme } from "../use-active-theme"

/**
 * The resolved `primary` color of the active theme, or `undefined` while
 * next-themes is still deciding light vs dark (callers fall back to the pack
 * palette for that one frame rather than flashing a wrong-hue cursor).
 */
export function useCursorAccentColor(): string | undefined {
  const theme = useActiveTheme()
  if (!theme.mode) return undefined
  return resolveAppPalette({ ...theme, resolvedTheme: theme.mode }).colors.primary
}
