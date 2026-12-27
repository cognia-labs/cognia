"use client"

import { useEffect } from "react"
import { listen } from "@tauri-apps/api/event"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { isTauri } from "@/lib/tauri"
import { listenRegionPickerCapabilities } from "@/lib/tauri/region-picker"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import {
  listenSelectionControl,
  SELECTION_ACCEPTED_EVENT,
  SELECTION_ACTION_CATALOG_EVENT,
  SELECTION_ACTION_RESULT_EVENT,
  SELECTION_CANDIDATE_EVENT,
  SELECTION_CONSENT_EVENT,
  SELECTION_DISMISS_EVENT,
  SELECTION_ESCAPE_EVENT,
  SELECTION_OPEN_RESULT_ACK_EVENT,
  SELECTION_RESULT_EVENT,
  SELECTION_SHORTCUT_EVENT,
  SELECTION_SPEECH_EVENT,
  type SelectionAcceptedPayload,
  type SelectionActionCatalogPayload,
  type SelectionActionExecutionPayload,
  type SelectionConsentPayload,
  type SelectionResultPayload,
  type SelectionShortcutPayload,
  type SelectionSpeechPayload,
} from "@/lib/tauri/selection-toolbar"

const RETRY_MS = 500
const MAX_RETRY_MS = 30_000

type Unlisten = () => void | Promise<void>

export interface SelectionToolbarEventHandlers {
  /** Everything below is listening, so nothing said from now on is missed. */
  onListening: () => void
  onCandidate: () => void
  onDismiss: () => void
  onEscape: () => void
  onShortcut: (payload: SelectionShortcutPayload) => void
  onCatalog: (payload: SelectionActionCatalogPayload) => void
  onRegionPicker: (supported: boolean) => void
  onAccepted: (payload: SelectionAcceptedPayload) => void
  onConsent: (payload: SelectionConsentPayload) => void
  onResult: (payload: SelectionResultPayload) => void
  onExecution: (payload: SelectionActionExecutionPayload & { stored?: boolean }) => void
  onOpened: (payload: SelectionResultPayload) => void
  onSpeech: (payload: SelectionSpeechPayload) => void
}

/**
 * Everything the toolbar window hears, attached together for as long as the
 * window exists. One listener that fails to attach would leave a button that
 * never gets its answer, so all of them are attached again until they hold.
 */
export function useSelectionToolbarEvents(handlers: SelectionToolbarEventHandlers): void {
  const dispatch = useStableCallback(
    (name: keyof SelectionToolbarEventHandlers, payload: unknown) =>
      (handlers[name] as (payload: unknown) => void)(payload)
  )
  const attach = useStableCallback((track: (unlisten: Unlisten) => void, live: () => boolean) => {
    // Bound to a name, not to today's handler: these outlive any one render.
    const on =
      <K extends keyof SelectionToolbarEventHandlers>(name: K) =>
      (event?: { payload: unknown }) => {
        if (live()) dispatch(name, event?.payload)
      }
    return Promise.all([
      listen(SELECTION_CANDIDATE_EVENT, on("onCandidate")).then(track),
      listen(SELECTION_DISMISS_EVENT, on("onDismiss")).then(track),
      listen(SELECTION_ESCAPE_EVENT, on("onEscape")).then(track),
      listenRegionPickerCapabilities(({ supported }) =>
        on("onRegionPicker")({ payload: supported })
      ).then(track),
      listenSelectionControl(SELECTION_SHORTCUT_EVENT, on("onShortcut")).then(track),
      listenSelectionControl(SELECTION_ACTION_CATALOG_EVENT, on("onCatalog")).then(track),
      listenSelectionControl(SELECTION_ACCEPTED_EVENT, on("onAccepted")).then(track),
      listenSelectionControl(SELECTION_CONSENT_EVENT, on("onConsent")).then(track),
      listenSelectionControl(SELECTION_RESULT_EVENT, on("onResult")).then(track),
      listenSelectionControl(SELECTION_ACTION_RESULT_EVENT, on("onExecution")).then(track),
      listenSelectionControl(SELECTION_OPEN_RESULT_ACK_EVENT, on("onOpened")).then(track),
      listenSelectionControl(SELECTION_SPEECH_EVENT, on("onSpeech")).then(track),
    ])
  })

  useEffect(() => {
    if (!isTauri()) return
    let alive = true
    let retry: ReturnType<typeof setTimeout> | undefined
    let attached: Unlisten[] = []
    const run = (delay: number) => {
      // Listeners of an attempt that failed half way go before the next one.
      const batch: Unlisten[] = []
      let current = true
      attached = batch
      const live = () => alive && current
      void attach((unlisten) => {
        if (live()) batch.push(unlisten)
        else safeUnlisten(unlisten)
      }, live).then(
        () => {
          if (live()) dispatch("onListening", undefined)
        },
        (error) => {
          current = false
          batch.splice(0).forEach(safeUnlisten)
          if (!alive) return
          console.warn("selection toolbar listeners failed", error)
          retry = setTimeout(() => run(Math.min(delay * 2, MAX_RETRY_MS)), delay)
        }
      )
    }
    run(RETRY_MS)
    return () => {
      alive = false
      clearTimeout(retry)
      attached.splice(0).forEach(safeUnlisten)
    }
  }, [attach, dispatch])
}
