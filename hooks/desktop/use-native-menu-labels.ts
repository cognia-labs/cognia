"use client"

import { useEffect } from "react"
import { useTranslations } from "next-intl"
import { loggers } from "@cognia/logging"

import { NATIVE_MENU_LABEL_KEYS, NATIVE_MENU_LABELS_EVENT } from "@/lib/desktop/native-menu-labels"
import { isMainAppWindow } from "@/lib/platform/window-role"
import { isTauri } from "@/lib/tauri"

/**
 * Keeps the native menu in the app's language: sends its text on mount and on
 * every language change. The main window alone does; the app has one menu.
 */
export function useNativeMenuLabels(): void {
  // Root-scoped: a module's Go destination has its label in its own namespace.
  const t = useTranslations()
  useEffect(() => {
    if (!isTauri() || !isMainAppWindow()) return
    const labels = Object.fromEntries(
      Object.entries(NATIVE_MENU_LABEL_KEYS).map(([id, key]) => [id, t(key)])
    )
    void (async () => {
      try {
        const { emit } = await import("@tauri-apps/api/event")
        await emit(NATIVE_MENU_LABELS_EVENT, labels)
      } catch (err) {
        loggers.ui.warn("native menu labels not sent", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })()
  }, [t])
}
