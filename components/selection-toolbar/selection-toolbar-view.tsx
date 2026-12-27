"use client"

/**
 * Root of the selection-toolbar overlay window: decides what is on offer for
 * the current selection and what a press, a chord or a key does with it.
 *
 * What the selection is comes from `useSelectionCandidate`, what was asked for
 * and how it went from `useSelectionToolbarRequests`, and the native window
 * follows `useSelectionToolbarGeometry`. The main window does the work: this one
 * is a least-privilege shell.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AnimatePresence, useReducedMotion } from "motion/react"
import { useLocale, useTranslations } from "next-intl"
import { MoreHorizontalIcon, PuzzleIcon, WandSparklesIcon } from "lucide-react"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { resolveLucideIcon } from "@/lib/icons/lucide-catalog"
import {
  isSelectionActionEnabled,
  pluginActionIsEligible,
  resolveSelectionActionSlots,
} from "@/lib/selection/action-layout"
import { classifySelection, type SelectionClassification } from "@/lib/selection/classify-selection"
import {
  configuredShortcutActionId,
  SELECTION_ACTIVATION_SHORTCUT_IDS,
} from "@/lib/selection/shortcuts"
import { isTauri } from "@/lib/tauri"
import { isMacPlatform } from "@/lib/tauri/os"
import { asRegionPickError } from "@/lib/tauri/region-picker"
import {
  executeSelectionToolbarAction,
  replaceCurrentSelection,
  SELECTION_ACTION_REQUEST_EVENT,
  SELECTION_DELIVERY_TIMEOUT_MS,
  SELECTION_OPEN_MEMORY_ACTION_ID,
  SELECTION_SHADOW_PAD,
  sendSelectionControl,
  setSelectionToolbarInteractive,
  setSelectionToolbarKeepAlive,
  startRegionPickerFromToolbar,
  undoSelectionReplacement,
  type SelectionActionRequestPayload,
  type SelectionToolbarAction,
} from "@/lib/tauri/selection-toolbar"
import { cn } from "@/lib/utils"
import type { EnhanceMode } from "@/lib/chat/completion/enhance"
import {
  CAPTURE_REGION_ACTION,
  CAPTURE_REGION_ACTION_ID,
  findActionByShortcutId,
  MORE_ACTION_ID,
  pluginActionDestination,
  resolveAvailableActions,
  REWRITE_ACTION_ID,
  selectionIsSecure,
  slotPriority,
  TARGET_LOCALES,
  type SelectionActionDescriptor,
  type SelectionActionId,
  type TargetLocale,
} from "./selection-toolbar-actions"
import { SelectionConsentCard } from "./selection-consent-card"
import { SelectionResultPanel, type SelectionReplaceUnavailable } from "./selection-result-panel"
import { SelectionToolbarCapsule, type SelectionToolbarMenu } from "./selection-toolbar-capsule"
import { useSelectionCandidate } from "./use-selection-candidate"
import { useSelectionToolbarEvents } from "./use-selection-toolbar-events"
import { useSelectionToolbarGeometry } from "./use-selection-toolbar-geometry"
import {
  COPY_RESULT_ACTION_ID,
  OPEN_RESULT_ACTION_ID,
  useSelectionToolbarRequests,
} from "./use-selection-toolbar-requests"

/**
 * The rewrite styles, named here so this window does not load the model code
 * behind them. A test holds the list equal to `ENHANCE_MODES`.
 */
export const REWRITE_MODES = [
  "improve",
  "concise",
  "detailed",
  "technical",
  "simpler",
  "variants",
] as const satisfies readonly EnhanceMode[]

/** One Escape can arrive twice: from the page and from Rust's key hook. */
const SAME_ESCAPE_MS = 100

const TRANSLATE_CHILD_PREFIX = "translate:"
const NO_ACTIONS: readonly SelectionActionDescriptor[] = []

/**
 * Build the wire action for a button. The contextual ones carry what the
 * classifier found, and Rust checks it again. Null when that is missing, which
 * beats guessing a URL to open.
 */
function toAction(
  id: SelectionActionId,
  targetLocale: string,
  classification: SelectionClassification,
  searchEngine: string
): SelectionToolbarAction | null {
  switch (id) {
    case "translate":
      return { kind: "translate", targetLocale }
    case "openLink":
      return classification.url ? { kind: "openLink", url: classification.url } : null
    case "composeEmail":
      return classification.email ? { kind: "composeEmail", address: classification.email } : null
    case "searchWeb":
      return { kind: "searchWeb", engine: searchEngine }
    default:
      return { kind: id }
  }
}

/** The main window leads to System Settings; this one only says where to look. */
function explainRegionPick(error: unknown): string {
  const code = asRegionPickError(error)?.code
  if (code === "permissionRequired") return "errors.captureRegionPermission"
  return code === "busy" ? "errors.captureRegionBusy" : "errors.generic"
}

export function SelectionToolbarView() {
  const t = useTranslations("selectionToolbar")
  const locale = useLocale()
  const reduceMotion = useReducedMotion() ?? false
  const isMac = useMemo(() => isMacPlatform(), [])

  const [menu, setMenu] = useState<SelectionToolbarMenu | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const [engaged, setEngaged] = useState(false)
  /** The user summoned the toolbar and works it from the keyboard. */
  const [keyboard, setKeyboard] = useState(false)
  const [variantIndex, setVariantIndex] = useState(0)
  const [replacement, setReplacement] = useState<{
    undo: boolean
    unavailable?: SelectionReplaceUnavailable
  }>({ undo: false })
  /** The buttons as they were when this selection's toolbar appeared. */
  const [shownRow, setShownRow] = useState<{
    candidateId: string
    actions: readonly SelectionActionDescriptor[]
  } | null>(null)

  const selection = useSelectionCandidate(locale)
  const { candidate, preferences, pluginActions, regionPicker, shortcut } = selection
  const requests = useSelectionToolbarRequests(candidate)
  const { phase, consent, generated } = requests

  const resetView = useStableCallback(() => {
    requests.reset()
    setMenu(null)
    setHovered(null)
    setEngaged(false)
    setKeyboard(false)
    setVariantIndex(0)
    setReplacement({ undo: false })
  })

  // Everything the text says about itself, worked out once per selection.
  const facts = useMemo(
    () => ({
      classification: classifySelection(candidate?.text ?? "", { uiLocale: locale }),
      chars: Array.from(candidate?.text ?? "").length,
    }),
    [candidate?.text, locale]
  )
  const { classification, chars } = facts

  /** Every action this selection can use, in default display order. */
  const available = useMemo<readonly SelectionActionDescriptor[]>(() => {
    // Rust refuses to read a password field. Should one arrive anyway, nothing
    // is offered for it, whoever contributed the action.
    if (!candidate || !preferences || selectionIsSecure(candidate)) return NO_ACTIONS
    const { types } = classification
    return [
      ...resolveAvailableActions({
        types,
        candidate,
        contextualEnabled: preferences.contextualEnabled,
      }).map((action) =>
        action.hasLocalePicker
          ? {
              ...action,
              children: TARGET_LOCALES.map((target) => ({
                id: `${TRANSLATE_CHILD_PREFIX}${target}`,
                title: t(`languages.${target}`),
                selected: target === preferences.targetLocale,
              })),
            }
          : action
      ),
      ...(regionPicker ? [CAPTURE_REGION_ACTION] : []),
      {
        id: REWRITE_ACTION_ID,
        icon: WandSparklesIcon,
        label: t("rewrite.title"),
        destination: "utilityModel" as const,
        mode: "run" as const,
        priority: 50,
        children: REWRITE_MODES.map((mode) => ({
          id: `${REWRITE_ACTION_ID}:${mode}`,
          title: t(`rewrite.modes.${mode}`),
        })),
      },
      ...(pluginActions ?? [])
        .filter((action) =>
          pluginActionIsEligible(action, {
            origin: candidate.origin,
            contentTypes: types,
            chars,
          })
        )
        .map((action) => ({
          id: action.id,
          // The names a manifest may declare are the ones this catalog draws.
          icon: resolveLucideIcon(action.icon) ?? PuzzleIcon,
          label: action.title,
          destination: pluginActionDestination(action.output),
          mode: "run" as const,
          priority: 50,
          attribution: action.attribution,
          accelerator: action.accelerator,
        })),
    ]
  }, [candidate, chars, classification, pluginActions, preferences, regionPicker, t])

  const { row, overflow } = useMemo(() => {
    if (!candidate || !preferences) return { row: NO_ACTIONS, overflow: NO_ACTIONS }
    const { layout } = preferences
    const enabled = available.filter((action) => isSelectionActionEnabled(layout, action.id))
    // Once the user can aim at a button it stays where it is. Whatever turns up
    // later goes to More, or waits for the next selection if there is none.
    let row = shownRow?.candidateId === candidate.id ? shownRow.actions : null
    if (!row) {
      const slots = resolveSelectionActionSlots({
        actions: enabled.map((action) => ({
          id: action.id,
          priority: slotPriority(action, classification.types),
          contextual: action.requires !== undefined,
        })),
        layout,
      })
      row = slots.primaryIds.flatMap((id) => enabled.find((action) => action.id === id) ?? [])
      if (slots.overflowIds.length > 0) {
        row = [
          ...row,
          {
            id: MORE_ACTION_ID,
            icon: MoreHorizontalIcon,
            label: t("more"),
            destination: "draft",
            mode: "local",
            priority: 0,
            isMore: true,
          },
        ]
      }
    }
    const inRow = new Set(row.map((action) => action.id))
    return {
      row,
      overflow: inRow.has(MORE_ACTION_ID)
        ? enabled.filter((action) => !inRow.has(action.id))
        : NO_ACTIONS,
    }
  }, [available, candidate, classification.types, preferences, shownRow, t])

  const candidateId = candidate?.id ?? null
  const geometry = useSelectionToolbarGeometry(candidateId, () => {
    if (candidateId) setShownRow({ candidateId, actions: row })
  })

  const variants =
    generated?.result.kind === "variants"
      ? generated.result.variants
      : generated
        ? [generated.result.text]
        : []
  const shownVariant = variants[variantIndex] ?? ""
  const canReplace = Boolean(
    candidate &&
    generated?.output === "replace" &&
    candidate.origin === "accessibility" &&
    candidate.editable &&
    candidate.replaceCapability === "paste" &&
    !candidate.truncated
  )
  const replaceUnavailable: SelectionReplaceUnavailable | undefined =
    replacement.unavailable ??
    (!candidate || generated?.output !== "replace" || canReplace
      ? undefined
      : candidate.origin !== "accessibility"
        ? candidate.origin
        : candidate.editable
          ? "rolloutDisabled"
          : "notEditable")

  /** Have the main window run something that is not one of Rust's own actions. */
  const runInApp = useStableCallback((actionId: string) => {
    if (!candidate) return
    requests.start(actionId, (requestId) =>
      sendSelectionControl(SELECTION_ACTION_REQUEST_EVENT, {
        requestId,
        candidateId: candidate.id,
        actionId,
      } satisfies SelectionActionRequestPayload)
    )
  })

  const run = useStableCallback((id: string) => {
    if (!candidate || !preferences || phase.kind === "pending") return
    // The user is looking at a result. A chord made for the original would act
    // on text they cannot see, so only the one that fits the result is taken.
    if (generated) {
      if (id === "copy") requests.copyResult(shownVariant)
      else requests.showNotice(id, "result.shortcutsPaused")
      return
    }
    const action = available.find(
      (entry) => entry.id === id || entry.children?.some((child) => child.id === id)
    )
    if (!action) {
      requests.showError(
        id,
        id === CAPTURE_REGION_ACTION_ID
          ? "errors.captureRegionUnavailable"
          : "errors.notForSelection"
      )
      return
    }
    // Turning an action off turns off everything that starts it.
    if (!isSelectionActionEnabled(preferences.layout, action.id)) return
    if (action.id === id && action.children && !action.hasLocalePicker) {
      setMenu({ parentId: id, nested: false })
      return
    }
    setMenu(null)
    if (id === CAPTURE_REGION_ACTION_ID) {
      // The host dismisses this toolbar before it freezes the display.
      return requests.start(id, startRegionPickerFromToolbar, { explain: explainRegionPick })
    }
    if (action.mode === "run") return runInApp(id)
    const target = id.startsWith(TRANSLATE_CHILD_PREFIX)
      ? id.slice(TRANSLATE_CHILD_PREFIX.length)
      : preferences.targetLocale
    const wire = toAction(
      action.id as SelectionActionId,
      target,
      classification,
      preferences.searchEngine
    )
    if (!wire) return requests.showError(id, "errors.notForSelection")
    requests.start(
      id,
      (requestId) => executeSelectionToolbarAction(candidate.id, wire, requestId),
      // The host has done these itself; the main window answers for the others.
      {
        onSent:
          action.mode === "local"
            ? () => requests.finishLocal(id)
            : action.mode === "launch"
              ? () => requests.finish(candidate.id)
              : undefined,
      }
    )
  })

  const replaceWith = useStableCallback((text: string) => {
    if (!candidate) return
    replaceCurrentSelection(candidate.id, text).then(
      ({ replaced, reason, undoExpiresAt }) =>
        setReplacement(
          replaced
            ? { undo: Boolean(undoExpiresAt) }
            : {
                undo: false,
                unavailable:
                  reason === "stale" || reason === "selectionChanged"
                    ? "stale"
                    : reason === "rolloutDisabled"
                      ? "rolloutDisabled"
                      : "notEditable",
              }
        ),
      () => requests.showError(REWRITE_ACTION_ID, "errors.generic")
    )
  })

  const undoReplacement = () => {
    if (!candidate) return
    const failed = () => requests.showError(REWRITE_ACTION_ID, "errors.generic")
    undoSelectionReplacement(candidate.id).then(
      (undone) => (undone ? setReplacement({ undo: false }) : failed()),
      failed
    )
  }

  const directText =
    generated?.directReplaceAllowed && canReplace && generated.result.kind === "text"
      ? generated.result.text
      : null
  useEffect(() => {
    if (directText !== null) replaceWith(directText)
  }, [directText, replaceWith])

  const closeResult = () => {
    requests.closeResult()
    setVariantIndex(0)
    setReplacement({ undo: false })
  }

  /** Close whatever is on top: a menu, then what is running, then a result, then the toolbar. */
  const lastEscape = useRef(-Infinity)
  const escape = useStableCallback(() => {
    if (!candidate) return
    const now = performance.now()
    if (now - lastEscape.current < SAME_ESCAPE_MS) return
    lastEscape.current = now
    if (menu) setMenu(null)
    else if (requests.cancel()) return
    else if (generated) closeResult()
    else requests.finish(candidate.id)
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      escape()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [escape])

  const chordAction = shortcut
    ? (configuredShortcutActionId(shortcut.shortcutId) ??
      findActionByShortcutId(shortcut.shortcutId)?.id)
    : undefined
  // Not knowing yet whether an action exists is not the same as it not existing.
  const chordWaits =
    chordAction === CAPTURE_REGION_ACTION_ID
      ? regionPicker === null
      : chordAction !== undefined &&
        pluginActions === null &&
        !available.some((action) => action.id === chordAction)
  const { setShortcut } = selection
  const takeShortcut = useStableCallback((undelivered: boolean) => {
    if (!shortcut) return
    setShortcut(null)
    if (SELECTION_ACTIVATION_SHORTCUT_IDS.includes(shortcut.shortcutId)) setKeyboard(true)
    else if (chordAction && undelivered) requests.showError(chordAction, "errors.undelivered")
    else if (chordAction) run(chordAction)
  })
  useEffect(() => {
    if (!shortcut) return
    const timer = setTimeout(
      () => takeShortcut(chordWaits),
      chordWaits ? SELECTION_DELIVERY_TIMEOUT_MS : 0
    )
    return () => clearTimeout(timer)
  }, [chordWaits, shortcut, takeShortcut])

  useSelectionToolbarEvents({
    onListening: () => selection.sync(resetView),
    onCandidate: () => selection.sync(resetView),
    onDismiss: () => {
      selection.clear()
      resetView()
    },
    onEscape: escape,
    onShortcut: setShortcut,
    onCatalog: selection.setCatalog,
    onRegionPicker: selection.setRegionPicker,
    ...requests.handlers,
  })

  useEffect(() => {
    if (!isTauri()) return
    document.documentElement.setAttribute("data-selection-toolbar", "true")
    return () => document.documentElement.removeAttribute("data-selection-toolbar")
  }, [])

  // Hold the idle countdown while the user is on the toolbar or something is
  // still going on in it.
  const inUse = engaged || keyboard || menu !== null || phase.kind !== "idle" || generated !== null
  useEffect(() => {
    if (candidateId) void setSelectionToolbarKeepAlive(candidateId, inUse).catch(() => {})
  }, [candidateId, inUse])

  // Take the keyboard only for something the user opened or summoned, and only
  // once the window is there to have it. Appearing never does.
  const wantsKeyboard =
    geometry.shown && (keyboard || menu !== null || consent !== null || generated !== null)
  useEffect(() => {
    if (candidateId) void setSelectionToolbarInteractive(candidateId, wantsKeyboard).catch(() => {})
  }, [candidateId, wantsKeyboard])

  const onEngage = (next: boolean) => {
    setEngaged(next)
    requests.setEngaged(next)
  }

  const describe = useCallback(
    (action: SelectionActionDescriptor) =>
      action.id === "searchWeb" && preferences
        ? t("destinations.search", { engine: t(`engines.${preferences.searchEngine}`) })
        : t(`destinations.${action.destination}`),
    [preferences, t]
  )

  return (
    <div
      className={cn(
        "flex h-screen w-screen select-none justify-center",
        // Rust pins the window edge nearest the selection, so the content
        // keeps to that edge and stays still while the window grows.
        geometry.placement === "above" ? "items-end" : "items-start"
      )}
      style={{ padding: SELECTION_SHADOW_PAD }}
      data-testid="selection-toolbar"
      title={
        candidate
          ? candidate.sourceTitle
            ? `${candidate.sourceApp} · ${candidate.sourceTitle}`
            : candidate.sourceApp
          : undefined
      }
    >
      <div
        className="contents"
        onPointerEnter={() => onEngage(true)}
        onPointerLeave={() => onEngage(false)}
      >
        <AnimatePresence onExitComplete={geometry.remeasure}>
          {/* No buttons means no toolbar: an empty pill promises something to click. */}
          {!candidate || !preferences || (!generated && row.length === 0) ? null : consent ? (
            <SelectionConsentCard
              key="consent"
              geometry={geometry}
              consent={consent}
              candidate={candidate}
              chars={chars}
              onAnswer={requests.answerConsent}
            />
          ) : generated ? (
            <SelectionResultPanel
              key="result"
              geometry={geometry}
              candidate={candidate}
              variants={variants}
              variantIndex={variantIndex}
              onVariantChange={setVariantIndex}
              attribution={generated.attribution ?? t("cogniaAttribution")}
              canReplace={canReplace}
              replaceUnavailable={replaceUnavailable}
              undoAvailable={replacement.undo}
              notice={
                phase.kind === "error"
                  ? { tone: "error", message: phase.reason }
                  : phase.kind === "status"
                    ? { tone: "status", message: phase.message }
                    : generated.copyHeldBack
                      ? { tone: "status", message: t("result.copyHeldBack") }
                      : undefined
              }
              copied={phase.kind === "ok" && phase.action === COPY_RESULT_ACTION_ID}
              opening={phase.kind === "pending" && phase.action === OPEN_RESULT_ACTION_ID}
              onCopy={() => requests.copyResult(shownVariant)}
              onOpen={() => requests.openResult(variantIndex)}
              onReplace={() => replaceWith(shownVariant)}
              onCancel={() => {
                // While it is opening this stops that and keeps the result.
                if (!requests.cancel()) closeResult()
              }}
              onUndo={undoReplacement}
            />
          ) : (
            <SelectionToolbarCapsule
              key="capsule"
              geometry={geometry}
              source={candidate}
              actions={row}
              overflowActions={overflow}
              describe={describe}
              phase={phase}
              menu={menu}
              onMenuChange={setMenu}
              hovered={hovered}
              onHoverChange={setHovered}
              onAction={run}
              onCancel={requests.cancel}
              onRetry={() => {
                if (phase.kind !== "error") return
                if (phase.action === SELECTION_OPEN_MEMORY_ACTION_ID) runInApp(phase.action)
                else run(phase.action)
              }}
              onOpenMemory={() => runInApp(SELECTION_OPEN_MEMORY_ACTION_ID)}
              onStopSpeech={requests.stopSpeech}
              chords={preferences.chords}
              isMac={isMac}
              targetLocale={preferences.targetLocale as TargetLocale}
              keyboard={keyboard && geometry.shown}
              reduceMotion={reduceMotion}
            />
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}

export default SelectionToolbarView
