"use client"

import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"

import { isTauri } from "@/lib/tauri"
import { SHORTCUT_LIST_COMMAND } from "@/lib/shortcuts/ipc"
import {
  readRegionPickerCapabilities,
  UNSUPPORTED_CAPABILITIES,
  type RegionPickError,
  type RegionPickerCapabilities,
} from "@/lib/tauri/region-picker"
import type { PluginQuickActionResult } from "@cognia/plugin-contract/types/plugin/index"
import type { SelectionHostActionDescriptor } from "@/lib/selection/action-layout"

export const SELECTION_TOOLBAR_LABEL = "selection-toolbar"
export const SELECTION_CANDIDATE_EVENT = "selection://candidate"
export const SELECTION_DISMISS_EVENT = "selection://dismiss"
export const SELECTION_STAGE_EVENT = "selection://stage"
export const SELECTION_SHORTCUT_EVENT = "selection://shortcut"
/**
 * Escape pressed while the toolbar held focus. Only sent when a focus-taking
 * sub-panel is open — otherwise Rust dismisses the toolbar directly.
 */
export const SELECTION_ESCAPE_EVENT = "selection://escape"
/** Main window → toolbar: an `awaits_result` action has settled. */
export const SELECTION_RESULT_EVENT = "selection://result"
/** Main window → toolbar: speech playback ticked or ended. */
export const SELECTION_SPEECH_EVENT = "selection://speech"
/** Toolbar → main window: stop the playback this request started. */
export const SELECTION_SPEECH_STOP_EVENT = "selection://speech-stop"
export const SELECTION_TOOLBAR_MODE_PREF = "selectionToolbar.mode"
/** The last mode that was not `off`, so switching the toolbar back on restores it. */
export const SELECTION_TOOLBAR_ACTIVE_MODE_PREF = "selectionToolbar.activeMode"
export const SELECTION_TOOLBAR_DISABLED_APPS_PREF = "selectionToolbar.disabledApps"
export const SELECTION_TOOLBAR_DISABLED_SITES_PREF = "selectionToolbar.disabledSites"
export const SELECTION_ACTION_LAYOUT_PREF = "selectionToolbar.actionLayout.v1"
export const SELECTION_DIRECT_REPLACE_ALLOWLIST_PREF = "selectionToolbar.directReplaceAllowlist.v1"
export const SELECTION_ACTION_CATALOG_EVENT = "selection://action-catalog"
export const SELECTION_ACTION_REQUEST_EVENT = "selection://action-request"
export const SELECTION_ACTION_RESULT_EVENT = "selection://action-result"
export const SELECTION_OPEN_RESULT_EVENT = "selection://open-result"
export const SELECTION_OPEN_RESULT_ACK_EVENT = "selection://open-result-ack"
export const SELECTION_ACTION_CANCEL_EVENT = "selection://action-cancel"
export const SELECTION_CONSENT_EVENT = "selection://consent"
export const SELECTION_CONSENT_RESPONSE_EVENT = "selection://consent-response"
export const SELECTION_ACTION_CATALOG_REQUEST_EVENT = "selection://action-catalog-request"
export const SELECTION_HANDOFF_EVENT = "selection://handoff"
/** Main window → toolbar: it has taken the request, or can no longer undo it. */
export const SELECTION_ACCEPTED_EVENT = "selection://accepted"
/** Native → main window: a shortcut asked for the selection and there was none to read. */
export const SELECTION_CAPTURE_FAILED_EVENT = "selection://capture-failed"
/** How long the main window works on a request before it reports a timeout. */
export const SELECTION_REQUEST_TIMEOUT_MS = 60_000
/** How long the toolbar waits for the main window to say it has a request. */
export const SELECTION_DELIVERY_TIMEOUT_MS = 8_000
/** Extra time for the main window's own timeout report to arrive first. */
export const SELECTION_REPLY_GRACE_MS = 5_000
/** How often playback reports in, so the toolbar notices when it stops hearing. */
export const SELECTION_SPEECH_HEARTBEAT_MS = 5_000
/** Host action: show what Remember just wrote. */
export const SELECTION_OPEN_MEMORY_ACTION_ID = "cognia:open-memory"

/**
 * Where the selected text came from, and therefore how much to trust it.
 *
 * `ocr` is a distinct variant rather than a flag beside the others because it
 * is a different trust level and it travels: this text can be handed to a
 * model or written into long-term memory, and both want to know that
 * recognition errors are ordinary here in a way they never are for text the
 * user selected in a real text control.
 */
export type SelectionOrigin = "accessibility" | "clipboard" | "ocr"

/**
 * Transparent breathing room reserved on every side of the capsule.
 *
 * The native window is `shadow(false)` and the page is `overflow: hidden`, so
 * anything painted outside the window box is simply cut — which is why the old
 * fixed 360x44 window amputated the capsule's `shadow-xl`. The window is now
 * measured as `content + 2 * SELECTION_SHADOW_PAD`, and Rust hit-tests the
 * content rects so this margin does not become a dead zone.
 */
export const SELECTION_SHADOW_PAD = 20

export interface SelectionAnchorRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ExternalSelectionCandidate {
  /** One-shot action requested with the initial native capture. Overlay only. */
  activationShortcut?: string
  id: string
  text: string
  sourceApp: string
  sourceTitle?: string
  origin: SelectionOrigin
  anchorRect?: SelectionAnchorRect
  capturedAt: number
  truncated: boolean
  /**
   * AX subrole of the element the text came from, e.g. `AXSecureTextField`.
   *
   * Drives behaviour only, and is never rendered: `AXTextArea` in a tooltip
   * would be developer output leaking into product copy, and it would mint a
   * dozen untranslatable strings. See `isActionSuppressed`.
   */
  sourceSubrole?: string
  /** Document URL when the source app exposes one (browsers). */
  sourceUrl?: string
  /** Whether the native source control reported an editable text range. */
  editable: boolean
  /** Replacement path proved available when the candidate was captured. */
  replaceCapability: "none" | "paste"
}

/**
 * Mirrors the Rust `SelectionToolbarAction` enum. The payloads carried by the
 * contextual actions are UX hints, not authority: Rust re-parses the URL and
 * refuses any scheme but http/https, builds the `mailto:` itself, and encodes
 * the search query against its own engine table. A renderer-side classifier is
 * a filter, never a security boundary.
 */
export type SelectionToolbarAction =
  | { kind: "copy" }
  | { kind: "explain" }
  | { kind: "translate"; targetLocale: string }
  | { kind: "ask" }
  | { kind: "remember" }
  | { kind: "speak" }
  | { kind: "openLink"; url: string }
  | { kind: "composeEmail"; address: string }
  // No query: Rust already owns the live candidate, so echoing its text back
  // would just be a second copy to keep in sync.
  | { kind: "searchWeb"; engine: string }
  | { kind: "convertUnit" }

export interface SelectionLiveStagePayload {
  candidateId: string
  action: SelectionToolbarAction
  /** Minted by the toolbar for this action; every reply carries it back. */
  requestId: string
}

/** Why the toolbar is going away — drives whether the exit is animated. */
export type SelectionDismissReason = "interrupted" | "idle" | "completed"

export interface SelectionDismissPayload {
  reason: SelectionDismissReason
}

/** Which side of the selection the toolbar landed on. */
export type SelectionToolbarPlacement = "above" | "below"

export interface SelectionToolbarGeometry {
  placement: SelectionToolbarPlacement
}

export interface SelectionShortcutPayload {
  shortcutId: string
  candidateId: string
}

/** `replaced`: an older memory no longer holds and this one took its place. */
export type SelectionRememberOutcome = "added" | "updated" | "replaced" | "unchanged" | "conflict"

export interface SelectionAcceptedPayload {
  candidateId: string
  requestId: string
  /** `committed` means it can no longer be cancelled, only waited for. */
  phase: "received" | "committed"
}

/** Why an activation the user asked for has nothing to show. */
export type SelectionCaptureFailure =
  "permission" | "unsupported" | "blocked" | "secure" | "noText" | "sourceChanged" | "unreadable"

export interface SelectionCaptureFailedPayload {
  source: "selection" | "clipboard"
  reason: SelectionCaptureFailure
}

/** Outcome of a built-in `holds_toolbar` handoff, reported back by the main window. */
export interface SelectionResultPayload {
  candidateId: string
  requestId: string
  ok: boolean
  /** Structured outcome when `ok` is true for `remember`. */
  outcome?: SelectionRememberOutcome
  /**
   * Present when `ok` is false: a memory policy code such as `"pii_blocked"`,
   * `"disabled"` or `"policy_denied"`, a {@link SelectionHandoffFailure},
   * `"stale"` or `"timeout"`.
   */
  reason?: string
}

export type SelectionSpeechErrorCode = "disabled" | "piiBlocked" | "noKey" | "failed"

export interface SelectionSpeechPayload {
  candidateId: string
  requestId: string
  playing: boolean
  /** 0-1, or undefined when the provider reports no duration. */
  progress?: number
  /** Present when `playing` is false due to a failure or disabled speech. */
  errorCode?: SelectionSpeechErrorCode
}

/**
 * Every plugin action currently on offer. The toolbar keeps it between
 * selections and decides itself which ones fit the text, so its buttons are
 * complete the moment it appears.
 */
export interface SelectionActionCatalogPayload {
  revision: string
  actions: SelectionHostActionDescriptor[]
}

export interface SelectionActionCatalogRequest {
  /** The revision the toolbar already holds; the same one is not sent again. */
  revision: string | null
}

export interface SelectionActionRequestPayload {
  requestId: string
  candidateId: string
  actionId: string
}

export interface SelectionActionExecutionPayload extends SelectionActionRequestPayload {
  ok: boolean
  result?: Exclude<PluginQuickActionResult, void>
  attribution?: string
  output?: SelectionHostActionDescriptor["output"]
  directReplaceAllowed?: boolean
  error?:
    | "stale"
    | "permissionDenied"
    | "invalidResult"
    | "piiBlocked"
    | "noModel"
    | "noOutput"
    | "tooLong"
    | "timeout"
    | "unavailable"
    | "failed"
}

/** Why text did not reach the chat: the window, or the conversation, was not there. */
export type SelectionHandoffFailure = "windowUnavailable" | "destinationUnavailable"

export interface SelectionOpenResultPayload {
  candidateId: string
  requestId: string
  resultRequestId: string
  variantIndex: number
}

export interface SelectionConsentPayload {
  candidateId: string
  actionRequestId: string
  promptId: string
  pluginId: string
  /** The plugin's own name, as the user knows it. */
  pluginName: string
  actionTitle: string
  output: SelectionHostActionDescriptor["output"]
}

/** One selection shortcut the native registry could not bind or release. */
export interface SelectionShortcutFailure {
  id: string
  chord: string
  error: string
}

/** Which app the last selection came from, and whether a rule kept it out. */
export interface SelectionSourceReport {
  app: string
  /** Whether the app exposed a website address, so website rules can apply to it. */
  siteAvailable: boolean
  /** Why the selection was not offered: a built-in rule, one of the user's, or a password field. */
  blockedBy?: "builtin" | "app" | "site" | "secure"
}

/** The last native step that failed, kept so a toolbar that never appeared has a cause. */
export type SelectionToolbarFailure =
  | { stage: "capture"; reason: SelectionCaptureFailure; at: number }
  | { stage: "resize" | "reveal"; reason: string; at: number }

export interface SelectionToolbarStatus {
  /** Whether this operating system can run the toolbar at all. */
  supported: boolean
  /** Whether capture is live right now, whatever mode was saved. */
  running: boolean
  /** Whether selections are noticed without a shortcut. `unavailable` leaves only shortcuts. */
  selectionEvents: "ok" | "unavailable" | "off"
  /** Capture has stopped but the toolbar window is not reclaimed yet. */
  cleanupPending: boolean
  failedShortcuts: SelectionShortcutFailure[]
  lastSource?: SelectionSourceReport
  lastFailure?: SelectionToolbarFailure
  hasCandidate: boolean
  mode: "off" | "automatic" | "manual"
  accessibility: SelectionPermissionProbeState
  inputMonitoring: SelectionPermissionProbeState
  screenRecording: SelectionPermissionProbeState
  uia: SelectionPermissionProbeState
  ocrAvailable: boolean
  shortcutActivationActive: boolean
  /**
   * Whether this build carries selection replacement at all. False in every
   * shipped build today, so settings labels the per-action Direct Replace
   * control inert rather than offering a switch that can never take effect.
   */
  replaceAvailable: boolean
}

export type SelectionPermissionProbeState = "ok" | "missing" | "notApplicable" | "unknown"

const STOPPED_STATUS: SelectionToolbarStatus = {
  supported: false,
  running: false,
  selectionEvents: "off",
  cleanupPending: false,
  failedShortcuts: [],
  hasCandidate: false,
  mode: "off",
  accessibility: "unknown",
  inputMonitoring: "unknown",
  screenRecording: "unknown",
  uia: "unknown",
  ocrAvailable: false,
  shortcutActivationActive: false,
  replaceAvailable: false,
}

export interface SelectionToolbarStartOptions {
  mode: "automatic" | "manual"
  disabledApps: string[]
  disabledSites: string[]
}

/**
 * Every command invoked from the **overlay** window, as opposed to the main
 * window's start/stop/status calls.
 *
 * The overlay runs under its own least-privilege capability
 * (`src-tauri/capabilities/selection-toolbar.json`), and the generated
 * all-commands grant does not reach it — that one hangs off `default`, which is
 * scoped `windows: ["main"]`. A command missing from
 * `permissions/selection-toolbar-app-commands.toml` still compiles and is
 * rejected at runtime with "Command not found", which is how the
 * content-hugging resize shipped with the toolbar permanently invisible.
 *
 * The wrappers below invoke *through* this map, and a Rust test
 * (`every_command_the_overlay_invokes_is_granted_to_its_window`) asserts the
 * TOML lists exactly these — so neither a missing grant nor an over-grant can
 * drift in unnoticed.
 */
export const OVERLAY_COMMANDS = {
  currentCandidate: "selection_toolbar_current_candidate",
  actionResult: "selection_toolbar_action_result",
  control: "selection_toolbar_control",
  execute: "selection_toolbar_execute",
  finish: "selection_toolbar_finish",
  resize: "selection_toolbar_resize",
  reveal: "selection_toolbar_reveal",
  setInteractive: "selection_toolbar_set_interactive",
  setKeepAlive: "selection_toolbar_set_keep_alive",
  listShortcuts: SHORTCUT_LIST_COMMAND,
  replace: "selection_toolbar_replace",
  undo: "selection_toolbar_undo",
  copyResult: "selection_toolbar_copy_result",
  // "Capture region" (`lib/tauri/region-picker.ts`): the toolbar may ask what
  // the picker can do and start it, nothing more — cancelling and reading the
  // result are the main window's.
  regionPickerCapabilities: "region_picker_capabilities",
  regionPickerStart: "region_picker_start",
} as const

export async function startSelectionToolbar(
  args: SelectionToolbarStartOptions
): Promise<SelectionToolbarStatus> {
  if (!isTauri()) return STOPPED_STATUS
  return invoke<SelectionToolbarStatus>("selection_toolbar_start", { args })
}

export async function stopSelectionToolbar(): Promise<SelectionToolbarStatus> {
  if (!isTauri()) return STOPPED_STATUS
  return invoke<SelectionToolbarStatus>("selection_toolbar_stop")
}

export async function getSelectionToolbarStatus(): Promise<SelectionToolbarStatus> {
  if (!isTauri()) return STOPPED_STATUS
  return invoke<SelectionToolbarStatus>("selection_toolbar_status")
}

export async function getCurrentSelectionCandidate(): Promise<ExternalSelectionCandidate | null> {
  if (!isTauri()) return null
  return invoke<ExternalSelectionCandidate | null>(OVERLAY_COMMANDS.currentCandidate)
}

export async function captureClipboardSelection(): Promise<ExternalSelectionCandidate | null> {
  if (!isTauri()) return null
  return invoke<ExternalSelectionCandidate | null>("selection_toolbar_capture_clipboard")
}

export interface SelectionReplacementResult {
  replaced: boolean
  reason?: "notEditable" | "stale" | "selectionChanged" | "sourceUnavailable" | "rolloutDisabled"
  undoExpiresAt?: number
}

export async function replaceCurrentSelection(
  candidateId: string,
  text: string
): Promise<SelectionReplacementResult> {
  if (!isTauri()) return { replaced: false, reason: "sourceUnavailable" }
  return invoke<SelectionReplacementResult>(OVERLAY_COMMANDS.replace, {
    candidateId,
    text,
  })
}

export async function undoSelectionReplacement(candidateId: string): Promise<boolean> {
  if (!isTauri()) return false
  return invoke<boolean>(OVERLAY_COMMANDS.undo, { candidateId })
}

export async function copySelectionActionResult(candidateId: string, text: string): Promise<void> {
  if (!isTauri()) {
    await navigator.clipboard?.writeText(text)
    return
  }
  await invoke(OVERLAY_COMMANDS.copyResult, { candidateId, text })
}

export async function repairSelectionToolbarPermission(
  permission: "accessibility" | "inputMonitoring" | "screenRecording"
): Promise<void> {
  if (!isTauri()) return
  await invoke("selection_toolbar_open_permission_settings", { permission })
}

/** Send a toolbar control through the native caller-bound route. */
export async function sendSelectionControl(eventName: string, payload: object): Promise<void> {
  if (!isTauri()) return
  await invoke(OVERLAY_COMMANDS.control, { eventName, payload })
}

/**
 * Mark a candidate as entering/leaving an admitted main-window handoff so the
 * OS `FocusChanged` event fired by `showMainWindow` does not prematurely
 * dismiss the candidate before post-reveal validation (#11).
 */
export async function setSelectionMainHandoff(candidateId: string, active: boolean): Promise<void> {
  await sendSelectionControl(SELECTION_HANDOFF_EVENT, { candidateId, active })
}

/** Only a native one-shot reply authorizes handling a control notification. */
export function listenSelectionControl<T>(
  eventName: string,
  handler: (event: { payload: T }) => void
) {
  return listen<string>(eventName, ({ payload: token }) => {
    if (typeof token !== "string" || token.length !== 36) return
    void invoke<T | null>(OVERLAY_COMMANDS.control, { eventName, token })
      .then((payload) => {
        if (payload !== null) return handler({ payload })
      })
      .catch(() => {})
  })
}

export async function selectionActionResult(
  candidateId: string,
  requestId: string,
  result?: SelectionActionExecutionPayload
): Promise<SelectionActionExecutionPayload | null> {
  if (!isTauri()) return null
  return invoke(OVERLAY_COMMANDS.actionResult, { candidateId, requestId, result })
}

/**
 * What the desktop region picker can do, asked from the toolbar window.
 * {@link UNSUPPORTED_CAPABILITIES} on Linux, the web and on any failure: the
 * "Capture region" button hides then.
 */
export async function getRegionPickerCapabilitiesFromToolbar(): Promise<RegionPickerCapabilities> {
  if (!isTauri()) return UNSUPPORTED_CAPABILITIES
  try {
    return readRegionPickerCapabilities(
      await invoke<unknown>(OVERLAY_COMMANDS.regionPickerCapabilities)
    )
  } catch {
    return UNSUPPORTED_CAPABILITIES
  }
}

/**
 * Open the region picker from the toolbar. The host dismisses the toolbar and
 * pauses selection candidates before it freezes the display. Rejects with a
 * {@link RegionPickError} (`asRegionPickError`).
 */
export async function startRegionPickerFromToolbar(): Promise<string> {
  if (!isTauri()) throw { code: "unsupported" } satisfies RegionPickError
  return invoke<string>(OVERLAY_COMMANDS.regionPickerStart, { source: "selectionToolbar" })
}

export async function executeSelectionToolbarAction(
  candidateId: string,
  action: SelectionToolbarAction,
  requestId: string
): Promise<void> {
  if (!isTauri()) return
  await invoke(OVERLAY_COMMANDS.execute, { candidateId, action, requestId })
}

export async function revealSelectionToolbar(candidateId: string): Promise<void> {
  if (!isTauri()) return
  await invoke(OVERLAY_COMMANDS.reveal, { candidateId })
}

export async function setSelectionToolbarInteractive(
  candidateId: string,
  interactive: boolean
): Promise<void> {
  if (!isTauri()) return
  await invoke(OVERLAY_COMMANDS.setInteractive, { candidateId, interactive })
}

/**
 * Size the native window to the measured content and re-anchor it.
 *
 * `width`/`height` are the whole window box (content + `SELECTION_SHADOW_PAD`
 * on each side) and `hitRects` are the opaque rects inside it — the capsule,
 * plus the language list while it is open. Rust hit-tests against those, so the
 * padding is not a dead zone *and* a click in the open list is not mistaken for
 * a click away. Returns the placement actually used, which can flip to `below`
 * once the real height is known.
 */
export async function resizeSelectionToolbar(
  candidateId: string,
  width: number,
  height: number,
  hitRects: SelectionAnchorRect[]
): Promise<SelectionToolbarGeometry> {
  if (!isTauri()) return { placement: "above" }
  return invoke<SelectionToolbarGeometry>(OVERLAY_COMMANDS.resize, {
    candidateId,
    width,
    height,
    hitRects,
  })
}

/** Freeze (or resume) the idle countdown — pointer hover, pending, speaking. */
export async function setSelectionToolbarKeepAlive(
  candidateId: string,
  keepAlive: boolean
): Promise<void> {
  if (!isTauri()) return
  await invoke(OVERLAY_COMMANDS.setKeepAlive, { candidateId, keepAlive })
}

/** Report that a remember/speak action has settled, releasing the toolbar. */
export async function finishSelectionToolbar(candidateId: string): Promise<void> {
  if (!isTauri()) return
  await invoke(OVERLAY_COMMANDS.finish, { candidateId })
}

/**
 * Current chord for every bound shortcut, as `id → chord`.
 *
 * Read straight from Rust rather than through `useShortcutStore`: the toolbar
 * renders in an overlay window that deliberately mounts only the minimal shell
 * (`components/runtime/lightweight-route-shell.tsx`), so the app-wide stores are not
 * hydrated there. The capsule shows whatever the user has actually bound, which
 * is why this is a live read and not the hard-coded defaults. Skipping the store
 * is not a reason to skip `lib/shortcuts/` — the command and its shape live
 * there, in `ipc.ts`.
 */
export { getGlobalShortcutChords as listShortcutChords } from "@/lib/shortcuts/ipc"
