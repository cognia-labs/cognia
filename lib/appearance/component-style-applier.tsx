"use client"

import { useEffect, useSyncExternalStore } from "react"
import { useSettingsStore } from "@/stores/settings"
import type { ComponentStyles } from "@cognia/plugin-contract/types/appearance/index"
import { resolveComponentStyleCss } from "./component-style-css"

const STYLE_ELEMENT_ID = "cognia-component-styles"

/**
 * What the settings page is showing instead of what is stored: a slider that is
 * still being dragged, or the components as they come while comparing. Held in
 * memory only, so a reload always brings back the user's own look.
 */
let preview: ComponentStyles | null = null
const listeners = new Set<() => void>()

export function previewComponentStyles(next: ComponentStyles | null): void {
  if (next === preview) return
  preview = next
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The component styles in effect: the preview while there is one, else the setting. */
export function useComponentStylesInEffect(): ComponentStyles | undefined {
  const stored = useSettingsStore((s) => s.settings?.componentStyles)
  const shown = useSyncExternalStore(
    subscribe,
    () => preview,
    () => null
  )
  return shown ?? stored
}

/**
 * Create, update or remove the one `<style>` tag with the component rules. It
 * goes at the end of `<head>`, after the framework's own sheet.
 */
export function applyComponentStyleCss(css: string): void {
  if (typeof document === "undefined") return
  const existing = document.getElementById(STYLE_ELEMENT_ID)
  if (css.trim().length === 0) {
    existing?.remove()
    return
  }
  let tag = existing
  if (!tag) {
    tag = document.createElement("style")
    tag.id = STYLE_ELEMENT_ID
    document.head.appendChild(tag)
  }
  if (tag.textContent !== css) tag.textContent = css
}

/** Mounted at the root layout. Keeps the sheet in step with the setting. Renders nothing. */
export function ComponentStyleApplier(): null {
  const styles = useComponentStylesInEffect()

  useEffect(() => {
    applyComponentStyleCss(resolveComponentStyleCss(styles))
  }, [styles])
  // Apart from the effect above, so a change swaps the rules instead of
  // dropping them for a frame.
  useEffect(() => () => applyComponentStyleCss(""), [])

  return null
}

/** Exposed for tests. */
export const __INTERNALS__ = { STYLE_ELEMENT_ID }
