"use client"

import { useAppShortcut } from "@/hooks/shortcuts/use-app-shortcut"
import { stepZoom } from "@/lib/desktop/zoom-control"

/**
 * Registers the rebindable VS Code-style webview-zoom shortcuts:
 *   • zoom.in    Ctrl/Cmd + =   (also Shift +, folded to `=` by parseKeyEvent)
 *   • zoom.out   Ctrl/Cmd + -   (also Shift _)
 *   • zoom.reset Ctrl/Cmd + 0
 *
 * The window listener, `platform.tauri` gate, and plugin notify are owned by the
 * single dispatcher (descriptors carry `when: "platform.tauri"`). Zoom fires even
 * while a field is focused (`allowInEditable`), matching the pre-migration
 * behavior. The level itself is `lib/desktop/zoom-control.ts`'s.
 */
export function ZoomShortcuts() {
  const options = { preventDefault: true, allowInEditable: true }
  useAppShortcut("zoom.in", () => void stepZoom("in"), options)
  useAppShortcut("zoom.out", () => void stepZoom("out"), options)
  useAppShortcut("zoom.reset", () => void stepZoom("reset"), options)
  return null
}

export default ZoomShortcuts
