"use client"

import { useCallback, useRef, useState } from "react"
import { emitTo } from "@tauri-apps/api/event"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import {
  normalizeSelectionActionLayout,
  type SelectionActionLayout,
} from "@/lib/selection/preferences"
import {
  defaultSearchEngine,
  isSearchEngineId,
  SELECTION_SEARCH_ENGINE_PREF,
  type SearchEngineId,
} from "@/lib/selection/search-engines"
import {
  getCurrentSelectionCandidate,
  getRegionPickerCapabilitiesFromToolbar,
  listShortcutChords,
  SELECTION_ACTION_CATALOG_REQUEST_EVENT,
  SELECTION_ACTION_LAYOUT_PREF,
  type ExternalSelectionCandidate,
  type SelectionActionCatalogPayload,
  type SelectionActionCatalogRequest,
  type SelectionShortcutPayload,
} from "@/lib/tauri/selection-toolbar"
import { getPref } from "@/lib/tauri/store"
import {
  initialTargetLocale,
  SELECTION_CONTEXTUAL_ACTIONS_PREF,
  SELECTION_TRANSLATE_LOCALE_PREF,
  TARGET_LOCALES,
  type TargetLocale,
} from "./selection-toolbar-actions"

const MAIN_WINDOW_LABEL = "main"

export interface SelectionToolbarPreferences {
  chords: Record<string, string>
  targetLocale: TargetLocale
  contextualEnabled: boolean
  searchEngine: SearchEngineId
  layout: SelectionActionLayout
}

async function readPreferences(locale: string): Promise<SelectionToolbarPreferences> {
  const [chords, target, contextual, engine, layout] = await Promise.all([
    listShortcutChords().catch(() => ({})),
    getPref<string>(SELECTION_TRANSLATE_LOCALE_PREF),
    getPref<boolean>(SELECTION_CONTEXTUAL_ACTIONS_PREF),
    getPref<string>(SELECTION_SEARCH_ENGINE_PREF),
    getPref<SelectionActionLayout>(SELECTION_ACTION_LAYOUT_PREF),
  ])
  return {
    chords,
    targetLocale: TARGET_LOCALES.find((known) => known === target) ?? initialTargetLocale(locale),
    contextualEnabled: contextual !== false,
    searchEngine: isSearchEngineId(engine) ? engine : defaultSearchEngine(locale),
    layout: normalizeSelectionActionLayout(layout),
  }
}

/**
 * The selection on offer and everything known about it.
 *
 * A candidate arrives together with the user's preferences, so its buttons are
 * right from the first frame. What the rest of the app contributes (plugin
 * actions, the region picker) is kept from one selection to the next, because
 * waiting for it again would move buttons under the pointer.
 */
export function useSelectionCandidate(locale: string) {
  const [current, setCurrent] = useState<{
    candidate: ExternalSelectionCandidate
    preferences: SelectionToolbarPreferences
  } | null>(null)
  const [catalog, setCatalog] = useState<SelectionActionCatalogPayload | null>(null)
  /** Null until the host has answered once. */
  const [regionPicker, setRegionPicker] = useState<boolean | null>(null)
  const [shortcut, setShortcut] = useState<SelectionShortcutPayload | null>(null)
  const shownId = useRef<string | null>(null)
  const dismissals = useRef(0)
  const reads = useRef(Promise.resolve())

  const read = useStableCallback(async (dismissal: number, onReplaced: () => void) => {
    const superseded = () => dismissal !== dismissals.current
    if (superseded()) return
    const [candidate, preferences] = await Promise.all([
      getCurrentSelectionCandidate(),
      readPreferences(locale),
    ])
    if (superseded() || !candidate) return
    if (shownId.current !== candidate.id) {
      shownId.current = candidate.id
      onReplaced()
      // Its own chord may have been announced before this read came back.
      setShortcut((waiting) => (waiting?.candidateId === candidate.id ? waiting : null))
      setCurrent({ candidate, preferences })
      void getRegionPickerCapabilitiesFromToolbar().then(({ supported }) =>
        setRegionPicker(supported)
      )
      const request: SelectionActionCatalogRequest = { revision: catalog?.revision ?? null }
      void emitTo(MAIN_WINDOW_LABEL, SELECTION_ACTION_CATALOG_REQUEST_EVENT, request).catch(
        () => {}
      )
    }
    // Rust hands this over once, with whichever read comes first.
    if (candidate.activationShortcut) {
      setShortcut({ candidateId: candidate.id, shortcutId: candidate.activationShortcut })
    }
  })

  /**
   * Read what is on offer now. Reads queue up, so none can overtake a newer one.
   *
   * @param onReplaced Runs right before another selection takes this one's place.
   */
  const sync = useCallback(
    (onReplaced: () => void) => {
      const dismissal = dismissals.current
      reads.current = reads.current
        .then(() => read(dismissal, onReplaced))
        .catch((error) => console.warn("selection toolbar candidate read failed", error))
    },
    [read]
  )

  const clear = useCallback(() => {
    dismissals.current += 1
    shownId.current = null
    setShortcut(null)
    setCurrent(null)
  }, [])

  return {
    candidate: current?.candidate ?? null,
    preferences: current?.preferences ?? null,
    pluginActions: catalog?.actions ?? null,
    regionPicker,
    /** A chord waiting to be acted on for the selection on offer. */
    shortcut: shortcut && shortcut.candidateId === current?.candidate.id ? shortcut : null,
    sync,
    clear,
    setCatalog,
    setRegionPicker,
    setShortcut,
  }
}
