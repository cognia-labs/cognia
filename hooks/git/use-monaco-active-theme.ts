"use client"

/**
 * useMonacoActiveTheme — shared Monaco theming for the Source Control editors
 * (DiffViewer, BlameView). Registers the `cognia-active` Monaco theme from the
 * live appearance palette so editors paint with the user's chosen colors
 * instead of stock VS Code, and re-syncs
 * whenever the palette or light/dark mode changes while an editor is mounted.
 *
 * Extracted from `diff-viewer.tsx` so the plain (non-diff) blame editor reuses
 * the exact same theming path — a single source of truth for the editor look.
 */

import { useCallback, useEffect, useRef } from "react"
import {
  COGNIA_ACTIVE_THEME_ID,
  syncCogniaActiveTheme,
} from "@/lib/canvas/themes/cognia-active-theme"
import { resolveAppPalette } from "@/lib/appearance/resolve-app-palette"
import { useActiveTheme } from "@/lib/appearance/use-active-theme"

type MonacoModule = typeof import("monaco-editor")

export interface UseMonacoActiveThemeResult {
  /** The theme id to pass as the editor `theme` prop. */
  themeId: string
  /** Define + activate the cognia-active theme on a Monaco namespace. */
  applyActiveTheme: (monaco: MonacoModule) => void
  /**
   * Call from the editor `onMount`: stores the live Monaco instance (so the
   * hook can re-sync on palette/mode change) and applies the theme immediately.
   */
  registerMonaco: (monaco: MonacoModule) => void
}

export function useMonacoActiveTheme(): UseMonacoActiveThemeResult {
  const activeTheme = useActiveTheme()
  const monacoRef = useRef<MonacoModule | null>(null)

  const applyActiveTheme = useCallback(
    (monaco: MonacoModule) => {
      if (!activeTheme.mode) return
      const { colors, variant } = resolveAppPalette({
        ...activeTheme,
        resolvedTheme: activeTheme.mode,
      })
      syncCogniaActiveTheme(
        monaco as unknown as Parameters<typeof syncCogniaActiveTheme>[0],
        colors,
        variant
      )
      // Re-apply explicitly so an already-mounted editor follows a light/dark
      // toggle (defineTheme only refreshes when cognia-active is the active
      // theme, which isn't guaranteed if the static `theme` prop was applied
      // before the theme existed).
      monaco.editor.setTheme(COGNIA_ACTIVE_THEME_ID)
    },
    [activeTheme]
  )

  const registerMonaco = useCallback(
    (monaco: MonacoModule) => {
      monacoRef.current = monaco
      applyActiveTheme(monaco)
    },
    [applyActiveTheme]
  )

  // Re-sync whenever the palette or light/dark mode changes while mounted.
  useEffect(() => {
    if (monacoRef.current) applyActiveTheme(monacoRef.current)
  }, [applyActiveTheme])

  return { themeId: COGNIA_ACTIVE_THEME_ID, applyActiveTheme, registerMonaco }
}
