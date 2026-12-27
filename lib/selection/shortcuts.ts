import type { Chord } from "@/lib/shortcuts/types"

/**
 * The selection toolbar's own chords and what they are bound to until the user
 * changes them: two that open the toolbar and one per built-in action.
 *
 * Mirrors `SELECTION_SHORTCUT_DEFAULTS` in
 * `src-tauri/src/selection_toolbar/mod.rs`, which binds them only while the
 * toolbar is running and leaves a chord the user re-bound alone (ADR-0093 §8).
 * The Shortcuts page and the toolbar's action manager both edit these ids.
 */
export const SELECTION_SHORTCUT_DEFAULTS = [
  { id: "selection.showToolbar", chord: "alt+shift+space", labelKey: "selectionShowToolbar" },
  {
    id: "selection.captureClipboard",
    chord: "alt+shift+c",
    labelKey: "selectionCaptureClipboard",
  },
  { id: "selection.copy", chord: "alt+shift+1", labelKey: "selectionCopy" },
  { id: "selection.explain", chord: "alt+shift+2", labelKey: "selectionExplain" },
  { id: "selection.translate", chord: "alt+shift+3", labelKey: "selectionTranslate" },
  { id: "selection.ask", chord: "alt+shift+4", labelKey: "selectionAsk" },
  { id: "selection.remember", chord: "alt+shift+5", labelKey: "selectionRemember" },
  { id: "selection.speak", chord: "alt+shift+6", labelKey: "selectionSpeak" },
] as const satisfies ReadonlyArray<{ id: string; chord: Chord; labelKey: string }>

/** The chord `shortcutId` has until the user changes it, if it has one. */
export function defaultSelectionChord(shortcutId: string): Chord | undefined {
  return SELECTION_SHORTCUT_DEFAULTS.find((entry) => entry.id === shortcutId)?.chord
}

/** Chords that open the toolbar rather than run an action in it. */
export const SELECTION_ACTIVATION_SHORTCUT_IDS: readonly string[] = [
  "selection.showToolbar",
  "selection.captureClipboard",
]

const CONFIGURED_ACTION_PREFIX = "selection.action:"

/** The shortcut id for an action that has no chord of its own. */
export function configuredActionShortcutId(actionId: string): string {
  return `${CONFIGURED_ACTION_PREFIX}${actionId}`
}

/** The action id behind a {@link configuredActionShortcutId}, or undefined. */
export function configuredShortcutActionId(shortcutId: string): string | undefined {
  return shortcutId.startsWith(CONFIGURED_ACTION_PREFIX)
    ? shortcutId.slice(CONFIGURED_ACTION_PREFIX.length)
    : undefined
}
