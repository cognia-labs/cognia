"use client"

/**
 * Thin startup shell for the unified global search / command palette (ADR-0129).
 *
 * Mounted unconditionally by both the desktop and mobile shells solely to keep
 * `app.commandPalette.toggle` (⌘K) and `onCommandPaletteRequest` awake on
 * every route. The ~2,400-file search engine, action dispatchers, and cmdk UI
 * (`global-search-dialog-content.tsx`) stay behind `next/dynamic` until the
 * user actually opens search for the first time.
 */

import dynamic from "next/dynamic"
import { useCallback, useEffect, useRef, useState } from "react"
import type { PointerEvent as ReactPointerEvent } from "react"

import { useAppShortcut } from "@/hooks/shortcuts/use-app-shortcut"
import type { GlobalSearchHost } from "@/hooks/global-search/use-global-search-actions"
import type { GlobalSearchScope } from "@/lib/global-search/types"
import { onCommandPaletteRequest } from "@/lib/shell/command-palette-request"

const GlobalSearchDialogContent = dynamic(
  () => import("./global-search-dialog-content").then((m) => m.GlobalSearchDialogContent),
  { ssr: false }
)

/**
 * How the user last drove the list. `touch` suppresses the active-row styling;
 * `null` means "nothing yet", which falls back to the primary pointer type.
 */
export type GlobalSearchInputMode = "touch" | "mouse" | "keyboard"

/** Keys cmdk moves its highlight on (arrows, Home/End, and its vim chords). */
const NAVIGATION_KEYS = new Set(["ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"])
const VIM_NAVIGATION_KEYS = new Set(["n", "p", "j", "k"])

/** Whether a keydown is one cmdk treats as moving the active row. */
export function isListNavigationKey(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
}): boolean {
  if (NAVIGATION_KEYS.has(event.key)) return true
  return event.ctrlKey && !event.metaKey && !event.altKey && VIM_NAVIGATION_KEYS.has(event.key)
}

/**
 * Capture-phase `pointermove` filter for the result list: a pointer that is not
 * a mouse (a finger, a pen) never reaches cmdk's per-row `onPointerMove`, so a
 * scroll gesture cannot move the highlight. React honours `stopPropagation()`
 * in the capture phase, so the row handlers below never run for it.
 */
export function stopTouchPointerSelection(event: ReactPointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") event.stopPropagation()
}

export interface GlobalSearchDialogProps {
  /** Shell-specific effects (settings routing, mobile picker / drawer). */
  host: GlobalSearchHost
  /** Controlled open state — omit to let the dialog own it. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

interface PendingSeed {
  id: number
  query?: string
  scope?: GlobalSearchScope
  source: string
}

export function GlobalSearchDialog({
  host,
  open: controlledOpen,
  onOpenChange,
}: GlobalSearchDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const [mounted, setMounted] = useState(Boolean(open))
  const [pendingSeed, setPendingSeed] = useState<PendingSeed | null>(null)
  const seedCounterRef = useRef(0)

  if (open && !mounted) {
    setMounted(true)
  }

  const setOpen = useCallback(
    (next: boolean) => {
      if (next) setMounted(true)
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange]
  )

  const triggerOpen = useCallback(
    (detail: { query?: string; scope?: GlobalSearchScope }, source: string) => {
      seedCounterRef.current += 1
      setPendingSeed({
        id: seedCounterRef.current,
        query: detail.query,
        scope: detail.scope,
        source,
      })
      setOpen(true)
    },
    [setOpen]
  )

  // Programmatic requests: title-bar pill, native menu, rail "search everywhere",
  // settings shell — one seam for all of them.
  useEffect(
    () => onCommandPaletteRequest((detail) => triggerOpen(detail, "request")),
    [triggerOpen]
  )

  // The rebindable ⌘/Ctrl+K. Fires while typing in the composer too.
  useAppShortcut(
    "app.commandPalette.toggle",
    () => {
      if (open) setOpen(false)
      else triggerOpen({}, "shortcut")
    },
    { allowInEditable: true, preventDefault: true }
  )

  if (!mounted) return null

  return (
    <GlobalSearchDialogContent
      host={host}
      open={open}
      onOpenChange={setOpen}
      pendingSeed={pendingSeed}
      isControlled={controlledOpen !== undefined}
    />
  )
}
