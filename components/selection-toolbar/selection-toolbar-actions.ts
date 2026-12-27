/**
 * The toolbar's action table — one row per button, and the only place the six
 * actions are enumerated on the renderer side.
 *
 * Three things have to agree about these actions: the capsule (icon, label,
 * order), the state machine (does clicking this leave the toolbar on screen?),
 * and the global shortcut registry (which chord fires which button). Keeping
 * them in one table keeps all three in sync. The Rust enum lives in
 * `crates/cognia-automation/src/automation/selection/actions.rs` and the
 * shortcut table lives in `src-tauri/src/selection_toolbar/mod.rs`.
 */

import {
  ArrowRightLeftIcon,
  BrainIcon,
  ClipboardIcon,
  ExternalLinkIcon,
  LanguagesIcon,
  MailIcon,
  MessageCircleQuestionIcon,
  SearchIcon,
  SparklesIcon,
  SquareDashedMousePointerIcon,
  Volume2Icon,
  type LucideIcon,
} from "lucide-react"

import type { PluginSelectionOutput } from "@cognia/plugin-contract/types/plugin/index"
import type { SelectionContentType } from "@/lib/selection/classify-selection"

export const SELECTION_TRANSLATE_LOCALE_PREF = "selectionToolbar.translateLocale"
/**
 * Escape hatch for users who would rather the row never changed shape.
 * Defaults on — the contextual actions are the point of this feature — but a
 * toolbar whose buttons move is a legitimate thing to dislike.
 */
export const SELECTION_CONTEXTUAL_ACTIONS_PREF = "selectionToolbar.contextualActions"

export const TARGET_LOCALES = ["zh-CN", "en", "ja", "ko", "fr", "de", "es"] as const
export type TargetLocale = (typeof TARGET_LOCALES)[number]

export function initialTargetLocale(locale: string): TargetLocale {
  if (locale.toLowerCase().startsWith("zh")) return "zh-CN"
  const language = locale.split("-")[0]
  return TARGET_LOCALES.includes(language as TargetLocale) ? (language as TargetLocale) : "en"
}

/**
 * The six stable actions, plus four that appear only when the selection calls
 * for them. The split matters everywhere below: the six are always candidates
 * and own the `⌥⇧1`–`⌥⇧6` chords, the four never own a chord and never appear
 * unbidden.
 */
export type SelectionActionId =
  | "copy"
  | "explain"
  | "translate"
  | "ask"
  | "remember"
  | "speak"
  | "openLink"
  | "composeEmail"
  | "searchWeb"
  | "convertUnit"

/**
 * What happens to the toolbar after the action is dispatched.
 *
 * - `local`   — Rust does it (clipboard). Show a ✓, then leave.
 * - `handoff` — the main window takes over and comes forward; the user's
 *               attention has moved, so leave immediately.
 * - `await`   — the main window works in the background and reports back. Stay
 *               put: the PII gate *returns* a failure rather than throwing, so
 *               leaving here would make a blocked memory a silent no-op.
 * - `launch`  — hands off to something outside Cognia entirely (the browser,
 *               the mail client). Neither we nor the main window come forward,
 *               and the toolbar leaves at once.
 *
 * - `run`     — the main window runs it and sends back what it produced: a
 *               rewrite or a plugin action. Not one of Rust's own actions.
 *
 * `launch` is why Rust can no longer derive "does the toolbar stay" as
 * `!focuses_main()`: it is the first mode that answers no to both.
 */
export type SelectionActionMode = "local" | "handoff" | "await" | "launch" | "run"

/**
 * Where an action leads, so the user knows before clicking whether something
 * runs now, which model answers, and what is waiting for them afterwards. Keys
 * under `selectionToolbar.destinations`.
 */
export type SelectionActionDestination =
  | "clipboard"
  | "draft"
  | "memory"
  | "speech"
  | "browser"
  | "mail"
  | "screenshot"
  | "utilityModel"
  | "pluginResult"
  | "pluginClipboard"
  | "pluginBackground"

/** What a plugin action's declared output means to the user. */
export function pluginActionDestination(
  output: PluginSelectionOutput | undefined
): SelectionActionDestination {
  if (output === "copy") return "pluginClipboard"
  if (output === "preview" || output === "replace") return "pluginResult"
  return "pluginBackground"
}

export interface SelectionActionDescriptor {
  id: string
  destination: SelectionActionDestination
  icon: LucideIcon
  /** Key under the `selectionToolbar` namespace. */
  labelKey?: SelectionActionId | typeof CAPTURE_REGION_ACTION_ID
  /** Host-resolved label for plugin-contributed actions. */
  label?: string
  /**
   * Matches an id in the Rust `SELECTION_ACTION_SHORTCUTS` table.
   *
   * Absent for contextual actions on purpose. A chord that only works when the
   * selection happens to be a URL is worse than no chord: the user cannot
   * build a habit on it, and it would have to be stolen from a stable action
   * to exist at all.
   */
  shortcutId?: string
  mode: SelectionActionMode
  /** Renders the language split-button next to it. */
  hasLocalePicker?: boolean
  /**
   * Content type that must be present for this action to appear. Absent means
   * generic — always a candidate.
   */
  requires?: SelectionContentType
  /** Lower keeps its button longer when the row is full. `copy` always does. */
  priority: number
  isMore?: boolean
  /** Opens a menu of these instead of running, except from its own button in the row. */
  children?: Array<{ id: string; title: string; selected?: boolean }>
  /** The plugin that contributed this action, by the name the user knows. */
  attribution?: string
  /**
   * Plugin-declared chord, already bound through the plugin shortcut bridge.
   *
   * Separate from `shortcutId` because the two resolve differently: the six
   * stable actions look their chord up in the live registry (the user may have
   * re-bound it), while a plugin ships a literal accelerator with its manifest.
   */
  accelerator?: string
}

export const SELECTION_ACTIONS: readonly SelectionActionDescriptor[] = [
  {
    id: "copy",
    destination: "clipboard",
    icon: ClipboardIcon,
    labelKey: "copy",
    shortcutId: "selection.copy",
    mode: "local",
    priority: 0,
  },
  {
    id: "explain",
    destination: "draft",
    icon: SparklesIcon,
    labelKey: "explain",
    shortcutId: "selection.explain",
    mode: "handoff",
    priority: 1,
  },
  {
    id: "translate",
    destination: "draft",
    icon: LanguagesIcon,
    labelKey: "translate",
    shortcutId: "selection.translate",
    mode: "handoff",
    hasLocalePicker: true,
    priority: 2,
  },
  {
    id: "ask",
    destination: "draft",
    icon: MessageCircleQuestionIcon,
    labelKey: "ask",
    shortcutId: "selection.ask",
    mode: "handoff",
    priority: 3,
  },
  {
    id: "remember",
    destination: "memory",
    icon: BrainIcon,
    labelKey: "remember",
    shortcutId: "selection.remember",
    mode: "await",
    priority: 4,
  },
  {
    id: "speak",
    destination: "speech",
    icon: Volume2Icon,
    labelKey: "speak",
    shortcutId: "selection.speak",
    mode: "await",
    priority: 5,
  },
  // Contextual. No chord, hidden unless the classifier says so.
  {
    id: "openLink",
    destination: "browser",
    icon: ExternalLinkIcon,
    labelKey: "openLink",
    mode: "launch",
    requires: "url",
    priority: 100,
  },
  {
    id: "composeEmail",
    destination: "mail",
    icon: MailIcon,
    labelKey: "composeEmail",
    mode: "launch",
    requires: "email",
    priority: 100,
  },
  {
    id: "searchWeb",
    destination: "browser",
    icon: SearchIcon,
    labelKey: "searchWeb",
    mode: "launch",
    requires: "term",
    priority: 100,
  },
  {
    id: "convertUnit",
    destination: "draft",
    icon: ArrowRightLeftIcon,
    labelKey: "convertUnit",
    mode: "handoff",
    requires: "measurement",
    priority: 100,
  },
] as const

export const CAPTURE_REGION_ACTION_ID = "captureRegion"

/**
 * "Capture region": opens the desktop region picker (the host dismisses the
 * toolbar first, so it is never in the frozen image).
 *
 * Kept out of {@link SELECTION_ACTIONS} on purpose. Those rows act on the
 * selected text and map to the Rust `SelectionToolbarAction` enum; this one
 * ignores the text and calls `region_picker_start`. It joins the built-ins
 * only where the picker is supported (`region_picker_capabilities`) — on
 * unsupported shells it never appears, in the capsule or in Settings. It lands
 * in the More menu by default, after the text actions, and can be pinned.
 */
export const CAPTURE_REGION_ACTION: SelectionActionDescriptor = {
  id: CAPTURE_REGION_ACTION_ID,
  destination: "screenshot",
  icon: SquareDashedMousePointerIcon,
  labelKey: CAPTURE_REGION_ACTION_ID,
  // The app-wide command that opens the same picker, so one binding covers both.
  shortcutId: "chat.captureDesktopRegion",
  mode: "handoff",
  priority: 90,
}

/** The handle at the end of the row that opens everything without a button. */
export const MORE_ACTION_ID = "__more"

/** Cognia's own rewrite, which runs like a plugin action but ships with the app. */
export const REWRITE_ACTION_ID = "cognia:rewrite"

/**
 * AX subrole of a password field.
 *
 * Rust already refuses to read secure fields, so nothing downstream of this
 * constant should ever see one. It exists so the three places that act on that
 * fact name it once instead of spelling the literal out again.
 */
export const SECURE_TEXT_FIELD_SUBROLE = "AXSecureTextField"

/** Whether this candidate came out of a password field. */
export function selectionIsSecure(candidate: { sourceSubrole?: string }): boolean {
  return candidate.sourceSubrole === SECURE_TEXT_FIELD_SUBROLE
}

/**
 * Actions that make no sense for this particular selection, whatever the
 * classifier said.
 *
 * Both rules are about trust, not taste:
 *
 * - A password field's contents must never reach an action at all. Rust
 *   already refuses to read secure fields, so this is defence in depth — but
 *   a password fragment reaching a model is not a failure worth relying on
 *   one layer for.
 * - A URL that came from OCR is the single string most likely to be
 *   misrecognized (`rn` → `m` is a real typosquat vector), and opening it
 *   acts on that mistake immediately. Searching for it cannot hurt, so
 *   `searchWeb` survives as the safe downgrade.
 */
export function isActionSuppressed(
  action: SelectionActionDescriptor,
  candidate: { origin?: string; sourceSubrole?: string }
): boolean {
  if (selectionIsSecure(candidate)) return true
  if (candidate.origin === "ocr") {
    return action.id === "openLink" || action.id === "composeEmail"
  }
  return false
}

/**
 * Every built-in this selection can use, in default display order: the everyday
 * actions, then the ones its content calls for. Which of them get a button and
 * which go to More is `resolveSelectionActionSlots`' decision.
 */
export function resolveAvailableActions(input: {
  types: readonly SelectionContentType[]
  candidate: { origin?: string; sourceSubrole?: string }
  contextualEnabled: boolean
}): readonly SelectionActionDescriptor[] {
  const { types, candidate, contextualEnabled } = input
  return SELECTION_ACTIONS.filter(
    (action) =>
      !isActionSuppressed(action, candidate) &&
      (action.requires === undefined || (contextualEnabled && types.includes(action.requires)))
  )
}

/** An action's claim to a button. Translating is the likeliest wish for foreign text. */
export function slotPriority(
  action: SelectionActionDescriptor,
  types: readonly SelectionContentType[]
): number {
  return action.id === "translate" && types.includes("foreignLanguage") ? 0.5 : action.priority
}

/**
 * Resolve a fired chord to its action.
 *
 * Deliberately searches the WHOLE table, never the visible list: `⌥⇧6` must
 * still read aloud when `speak` sits in More. The chords belong to the six
 * stable ids, not to whatever the capsule happens to be showing — that is the
 * entire point of not giving contextual actions chords.
 *
 * The `shortcutId` guard matters now that it is optional: without it a lookup
 * for `undefined` would match the first contextual row.
 */
export function findActionByShortcutId(
  shortcutId: string | undefined
): SelectionActionDescriptor | undefined {
  if (!shortcutId) return undefined
  return SELECTION_ACTIONS.find((action) => action.shortcutId === shortcutId)
}

export function findAction(id: string): SelectionActionDescriptor | undefined {
  if (id === CAPTURE_REGION_ACTION_ID) return CAPTURE_REGION_ACTION
  return SELECTION_ACTIONS.find((action) => action.id === id)
}
