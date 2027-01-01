"use client"

/**
 * The entries a dialog was opened on, as they were at that moment. The list
 * goes on being read under an open dialog; what the person confirms is what
 * the dialog was opened on, so a change made in between is refused by the
 * library instead of being taken along.
 */

import { useState } from "react"

import type { FilesEntry } from "@/lib/files-library/types"

const NONE: readonly FilesEntry[] = []

/** `keys`: the dialog's target, `null` while it is closed. */
export function useEntriesAtOpen(
  keys: readonly string[] | string | null,
  entries: readonly FilesEntry[]
): readonly FilesEntry[] {
  const [held, setHeld] = useState<{ keys: typeof keys; entries: readonly FilesEntry[] }>({
    keys: null,
    entries: NONE,
  })
  if (held.keys === keys) return held.entries
  const wanted = new Set(typeof keys === "string" ? [keys] : keys)
  const next = { keys, entries: keys ? entries.filter((entry) => wanted.has(entry.key)) : NONE }
  // State kept from an earlier render, set while rendering: the new target's
  // entries must be the ones in the list this very render.
  setHeld(next)
  return next.entries
}
