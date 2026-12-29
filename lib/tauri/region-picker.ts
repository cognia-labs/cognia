"use client"

/**
 * Bridge to the desktop region picker (`src-tauri/src/capture/region_picker.rs`
 * over `cognia_automation::automation::region_pick`).
 *
 * Three windows talk to it, each through its own least-privilege surface:
 *
 * - the **overlay** (`region-picker`) draws the frozen display and asks what is
 *   under the pointer. Its commands are {@link OVERLAY_COMMANDS}; a Rust test
 *   holds `permissions/region-picker-app-commands.toml` equal to that table.
 * - the **selection toolbar** only starts a session; its two commands go
 *   through the toolbar's own `OVERLAY_COMMANDS` (`lib/tauri/selection-toolbar.ts`).
 * - **main** starts, cancels and takes results ({@link MAIN_COMMANDS}).
 *
 * Rejections are a {@link RegionPickError} object with a fixed `code`, never a
 * message to show: the caller maps the code to a translated sentence.
 */

import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"

import { isTauri } from "@/lib/tauri"
import type { DesktopElementReference } from "@cognia/plugin-contract/types/artifact/index"

/** To the overlay: a session started, or moved to another display. */
export const REGION_PICKER_SESSION_EVENT = "region-picker://session"
/** To the overlay and main: the session is over. */
export const REGION_PICKER_ENDED_EVENT = "region-picker://ended"
/** To main: a confirmed selection is waiting to be taken. */
export const REGION_PICKER_RESULT_EVENT = "region-picker://result"
/** To main: the area framed for a background window. Nothing is left to take. */
export const REGION_PICKER_AREA_EVENT = "region-picker://area"
/** To `main` and the selection toolbar: the Settings switches changed. */
export const REGION_PICKER_CAPABILITIES_EVENT = "region-picker://capabilities"

/** Where the picker was opened from. */
export type RegionPickSource = "selectionToolbar" | "composer" | "shortcut" | "windowArea"
export type RegionPickPermission = "screenRecording" | "accessibility"
export type RegionPickPermissionState = "granted" | "missing" | "notRequired"

export type RegionPickError =
  | { code: "busy" }
  | { code: "unsupported" }
  | { code: "permissionRequired"; permission: RegionPickPermission }
  | { code: "captureFailed"; message: string }
  | { code: "targetChanged" }
  | { code: "tooLarge" }
  | { code: "stale" }
  | { code: "noTarget" }
  | { code: "selectionTooSmall" }
  | { code: "forbidden" }
  /** The platform has a picker, but it is switched off in Settings. */
  | { code: "disabled" }
  /** A switch change could not be saved; nothing changed. */
  | { code: "preferencesFailed"; message: string }

export type RegionPickErrorCode = RegionPickError["code"]

const ERROR_CODES: ReadonlySet<string> = new Set<RegionPickErrorCode>([
  "busy",
  "unsupported",
  "permissionRequired",
  "captureFailed",
  "targetChanged",
  "tooLarge",
  "stale",
  "noTarget",
  "selectionTooSmall",
  "forbidden",
  "disabled",
  "preferencesFailed",
])

/**
 * Refusals after which the overlay stays up so the user can adjust and try
 * again. Mirrors `PickError::keeps_session`; every other refusal has already
 * ended the session on the host.
 */
const SESSION_KEEPING_CODES: ReadonlySet<RegionPickErrorCode> = new Set<RegionPickErrorCode>([
  "targetChanged",
  "tooLarge",
  "noTarget",
  "selectionTooSmall",
  "busy",
])

export function regionPickErrorKeepsSession(code: RegionPickErrorCode): boolean {
  return SESSION_KEEPING_CODES.has(code)
}

/** The picker's refusal inside an `invoke` rejection, or `null` for anything else. */
export function asRegionPickError(error: unknown): RegionPickError | null {
  if (typeof error !== "object" || error === null) return null
  const code = (error as { code?: unknown }).code
  return typeof code === "string" && ERROR_CODES.has(code) ? (error as RegionPickError) : null
}

/** The two Settings rollback switches for the region picker. */
export interface RegionPickerSwitches {
  /** The picker itself: screenshots, window snapping, free rectangles. */
  enabled: boolean
  /** Snapping to individual controls and adding them as references. */
  elementSnap: boolean
}

/** The person's own choices; an absent switch follows the platform default. */
export interface RegionPickerPreferences {
  enabled?: boolean
  elementSnap?: boolean
}

/**
 * The switches as Settings shows them. Each platform ships them off until it
 * passes native acceptance on real hardware; `defaults` says what an unset
 * switch follows here.
 */
export interface RegionPickerRollout extends RegionPickerSwitches {
  defaults: RegionPickerSwitches
  preferences: RegionPickerPreferences
}

/**
 * What this desktop offers. Entry points show only when `supported`: the
 * platform has a picker and its switch is on.
 *
 * `platformSupported: false` on headless Linux and every non-Tauri runtime
 * (web, Capacitor, remote host). Every entry point hides on it, and the
 * Settings switches are not shown, since they could not open anything.
 */
export interface RegionPickerCapabilities {
  supported: boolean
  platform: string
  platformSupported: boolean
  screenRecording: RegionPickPermissionState
  accessibility: RegionPickPermissionState
  /**
   * Snapping to individual controls right now: the picker and its
   * control-snapping switch are on, and (macOS) the accessibility permission
   * is granted. Window snapping and free selection work without it.
   */
  elementSnap: boolean
  rollout: RegionPickerRollout
}

const SWITCHES_OFF: RegionPickerSwitches = { enabled: false, elementSnap: false }

export const UNSUPPORTED_CAPABILITIES: RegionPickerCapabilities = {
  supported: false,
  platform: "web",
  platformSupported: false,
  screenRecording: "notRequired",
  accessibility: "notRequired",
  elementSnap: false,
  rollout: { ...SWITCHES_OFF, defaults: SWITCHES_OFF, preferences: {} },
}

function readSwitches(value: unknown): RegionPickerSwitches | null {
  if (typeof value !== "object" || value === null) return null
  const raw = value as Record<string, unknown>
  if (typeof raw.enabled !== "boolean" || typeof raw.elementSnap !== "boolean") return null
  return { enabled: raw.enabled, elementSnap: raw.elementSnap }
}

function readPreferences(value: unknown): RegionPickerPreferences | null {
  if (typeof value !== "object" || value === null) return null
  const raw = value as Record<string, unknown>
  const preferences: RegionPickerPreferences = {}
  for (const key of ["enabled", "elementSnap"] as const) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== "boolean") return null
    preferences[key] = raw[key]
  }
  return preferences
}

function readRollout(value: unknown): RegionPickerRollout | null {
  const switches = readSwitches(value)
  if (!switches) return null
  const raw = value as Record<string, unknown>
  const defaults = readSwitches(raw.defaults)
  const preferences = readPreferences(raw.preferences)
  if (!defaults || !preferences) return null
  return { ...switches, defaults, preferences }
}

const PERMISSION_STATES: ReadonlySet<string> = new Set(["granted", "missing", "notRequired"])

/**
 * The capability answer as the host sent it, or {@link UNSUPPORTED_CAPABILITIES}
 * when it is not one: an entry point must never appear on a malformed reply.
 */
export function readRegionPickerCapabilities(value: unknown): RegionPickerCapabilities {
  if (typeof value !== "object" || value === null) return UNSUPPORTED_CAPABILITIES
  const raw = value as Record<string, unknown>
  const rollout = readRollout(raw.rollout)
  if (
    typeof raw.supported !== "boolean" ||
    typeof raw.platform !== "string" ||
    typeof raw.platformSupported !== "boolean" ||
    typeof raw.elementSnap !== "boolean" ||
    typeof raw.screenRecording !== "string" ||
    !PERMISSION_STATES.has(raw.screenRecording) ||
    typeof raw.accessibility !== "string" ||
    !PERMISSION_STATES.has(raw.accessibility) ||
    !rollout
  ) {
    return UNSUPPORTED_CAPABILITIES
  }
  return {
    // Never more than the platform has, whatever a reply claims.
    supported: raw.supported && raw.platformSupported,
    platform: raw.platform,
    platformSupported: raw.platformSupported,
    screenRecording: raw.screenRecording as RegionPickPermissionState,
    accessibility: raw.accessibility as RegionPickPermissionState,
    elementSnap: raw.elementSnap && raw.supported && raw.platformSupported,
    rollout,
  }
}

export interface CssRect {
  x: number
  y: number
  width: number
  height: number
}

export interface CssPoint {
  x: number
  y: number
}

export interface RegionPickerDisplay {
  id: string
  /** The overlay's viewport, in its CSS pixels. */
  cssWidth: number
  cssHeight: number
  /** The frozen frame's size. */
  pixelWidth: number
  pixelHeight: number
  /** Where the display sits on the desktop, in desktop units (integers). */
  desktopBounds: CssRect
  cssPerDesktopUnit: number
}

export interface RegionPickerWindowView {
  id: string
  rect: CssRect
  /** `false` for Cognia's own windows: they block the snap but are never a target. */
  selectable: boolean
  appName: string | null
}

export interface RegionPickerSessionView {
  sessionId: string
  displayGeneration: number
  source: RegionPickSource
  display: RegionPickerDisplay
  /** Front-most first. */
  windows: RegionPickerWindowView[]
  elementSnap: boolean
  frameMime: string
}

export type RegionPickerHoverReply =
  | {
      kind: "element"
      seq: number
      displayGeneration: number
      rect: CssRect
      role: string | null
      name: string | null
      appName: string | null
    }
  | {
      kind: "window"
      seq: number
      displayGeneration: number
      rect: CssRect
      appName: string | null
    }
  | { kind: "none"; seq: number; displayGeneration: number }
  | { kind: "superseded"; seq: number }
  | { kind: "stale"; seq: number }

/** `area` is what a `windowArea` session asks for, and no other one may. */
export type RegionPickerConfirmAction = "image" | "elementRef" | "area"
export type RegionPickerConfirmTarget = "element" | "window"

export interface RegionPickerConfirmRequest {
  sessionId: string
  displayGeneration: number
  action: RegionPickerConfirmAction
  rect: CssRect
  anchor?: CssPoint
  target?: RegionPickerConfirmTarget
  expected?: CssRect
}

export interface RegionPickerPixelRect {
  x: number
  y: number
  width: number
  height: number
}

/** A rectangle in desktop units. */
export interface RegionPickerDesktopRect {
  x: number
  y: number
  width: number
  height: number
}

/** Where an area was framed, and the window under it as it was frozen. */
export interface WindowAreaPick {
  sessionId: string
  area: RegionPickerDesktopRect
  processId: number
  window: RegionPickerDesktopRect
}

/** A confirmed selection, before its image is taken. */
export interface RegionPickerResultMeta {
  resultId: string
  sessionId: string
  source: RegionPickSource
  mime: string
  width: number
  height: number
  byteLength: number
  displayId: string
  rect: RegionPickerPixelRect
  element?: DesktopElementReference
  capturedAt: number
}

export type RegionPickerEndReason =
  | "completed"
  | "cancelled"
  | "failed"
  | "killSwitch"
  | "accountChanged"
  | "displayChanged"
  | "focusLost"
  | "timedOut"
  /** The picker was switched off in Settings while the session ran. */
  | "disabled"

export interface RegionPickerEndedNotice {
  sessionId: string | null
  source: RegionPickSource
  reason: RegionPickerEndReason
  error: RegionPickError | null
}

export interface RegionPickerResultNotice {
  resultId: string
  source: RegionPickSource
}

/**
 * Every command the overlay window invokes. `capture::region_picker`'s tests
 * hold `src-tauri/permissions/region-picker-app-commands.toml` equal to this
 * table: a missing grant would be "Command not found" at runtime, an extra
 * one a wider window than it needs.
 */
export const OVERLAY_COMMANDS = {
  session: "region_picker_session",
  frame: "region_picker_frame",
  overlayReady: "region_picker_overlay_ready",
  hitTest: "region_picker_hit_test",
  followCursor: "region_picker_follow_cursor",
  confirm: "region_picker_confirm",
  cancel: "region_picker_cancel",
  release: "region_picker_release",
} as const

/** What the main window invokes (it holds the generated all-commands grant). */
export const MAIN_COMMANDS = {
  capabilities: "region_picker_capabilities",
  setPreferences: "region_picker_set_preferences",
  start: "region_picker_start",
  cancel: "region_picker_cancel",
  pendingResults: "region_picker_pending_results",
  result: "region_picker_result",
  takeResult: "region_picker_take_result",
} as const

/* ── Any window ───────────────────────────────────────────────────────── */

export async function getRegionPickerCapabilities(): Promise<RegionPickerCapabilities> {
  if (!isTauri()) return UNSUPPORTED_CAPABILITIES
  try {
    return readRegionPickerCapabilities(await invoke<unknown>(MAIN_COMMANDS.capabilities))
  } catch {
    return UNSUPPORTED_CAPABILITIES
  }
}

/**
 * This window's own listeners. A switch saved here is passed to them from the
 * command's reply as well as from the host's event, so the window that
 * changed the switch never waits on (or misses) the broadcast. Hearing the
 * same answer twice is harmless.
 */
const localCapabilityListeners = new Set<(capabilities: RegionPickerCapabilities) => void>()

/**
 * Hear the Settings switches change, in `main` and the selection toolbar, so
 * entry points appear and disappear without a reload. Outside Tauri there is
 * no host event to hear.
 */
export async function listenRegionPickerCapabilities(
  handler: (capabilities: RegionPickerCapabilities) => void
): Promise<UnlistenFn> {
  localCapabilityListeners.add(handler)
  if (!isTauri()) return () => void localCapabilityListeners.delete(handler)
  const stop = await listen<unknown>(REGION_PICKER_CAPABILITIES_EVENT, (event) =>
    handler(readRegionPickerCapabilities(event.payload))
  )
  return () => {
    localCapabilityListeners.delete(handler)
    stop()
  }
}

/* ── Main window ──────────────────────────────────────────────────────── */

/**
 * Save the Settings switches. An absent switch follows the platform default.
 * Resolves to the capabilities now in force; rejects with
 * `preferencesFailed` when the choice could not be saved, in which case
 * nothing changed.
 */
export async function setRegionPickerPreferences(
  preferences: RegionPickerPreferences
): Promise<RegionPickerCapabilities> {
  const capabilities = readRegionPickerCapabilities(
    await invoke<unknown>(MAIN_COMMANDS.setPreferences, { preferences })
  )
  for (const listener of localCapabilityListeners) listener(capabilities)
  return capabilities
}

/** Open the picker from the main window. Resolves to the session id. */
export async function startRegionPicker(
  source: Extract<RegionPickSource, "composer" | "shortcut">
): Promise<string> {
  if (!isTauri()) throw { code: "unsupported" } satisfies RegionPickError
  return invoke<string>(MAIN_COMMANDS.start, { source })
}

/**
 * Have the person frame an area on a window. Resolves to `null` when they did
 * not; `RegionCaptureInitializer` says why where there is something to say.
 */
export async function pickWindowArea(): Promise<WindowAreaPick | null> {
  if (!isTauri()) return null
  // Either notice may arrive before the start has answered with its id.
  const heard = new Map<string, WindowAreaPick | null>()
  let started: string | undefined
  let settle: (pick: WindowAreaPick | null) => void = () => {}
  const picked = new Promise<WindowAreaPick | null>((resolve) => {
    settle = resolve
  })
  const hear = (sessionId: string | null, pick: WindowAreaPick | null) => {
    if (sessionId === null) return
    heard.set(sessionId, pick)
    if (sessionId === started) settle(pick)
  }
  const stops = await Promise.all([
    listen<WindowAreaPick>(REGION_PICKER_AREA_EVENT, ({ payload }) =>
      hear(payload.sessionId, payload)
    ),
    listenRegionPickerEnded(({ sessionId, reason }) => {
      if (reason !== "completed") hear(sessionId, null)
    }),
  ])
  try {
    started = await invoke<string>(MAIN_COMMANDS.start, { source: "windowArea" })
    return heard.has(started) ? (heard.get(started) ?? null) : await picked
  } catch {
    return null
  } finally {
    for (const stop of stops) stop()
  }
}

export async function cancelRegionPicker(sessionId: string): Promise<void> {
  if (!isTauri()) return
  await invoke(MAIN_COMMANDS.cancel, { sessionId })
}

export async function pendingRegionPickerResults(): Promise<RegionPickerResultMeta[]> {
  if (!isTauri()) return []
  return invoke<RegionPickerResultMeta[]>(MAIN_COMMANDS.pendingResults)
}

export async function getRegionPickerResult(resultId: string): Promise<RegionPickerResultMeta> {
  return invoke<RegionPickerResultMeta>(MAIN_COMMANDS.result, { resultId })
}

/** The image bytes. Once: the result is gone afterwards. */
export async function takeRegionPickerResult(resultId: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>(MAIN_COMMANDS.takeResult, { resultId })
}

export function listenRegionPickerResult(
  handler: (notice: RegionPickerResultNotice) => void
): Promise<UnlistenFn> {
  return listen<RegionPickerResultNotice>(REGION_PICKER_RESULT_EVENT, (event) =>
    handler(event.payload)
  )
}

export function listenRegionPickerEnded(
  handler: (notice: RegionPickerEndedNotice) => void
): Promise<UnlistenFn> {
  return listen<RegionPickerEndedNotice>(REGION_PICKER_ENDED_EVENT, (event) =>
    handler(event.payload)
  )
}

/* ── Overlay window ───────────────────────────────────────────────────── */

export function listenRegionPickerSession(
  handler: (view: RegionPickerSessionView) => void
): Promise<UnlistenFn> {
  return listen<RegionPickerSessionView>(REGION_PICKER_SESSION_EVENT, (event) =>
    handler(event.payload)
  )
}

export async function getRegionPickerSession(): Promise<RegionPickerSessionView | null> {
  return invoke<RegionPickerSessionView | null>(OVERLAY_COMMANDS.session)
}

export async function fetchRegionPickerFrame(
  sessionId: string,
  displayGeneration: number
): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>(OVERLAY_COMMANDS.frame, { sessionId, displayGeneration })
}

export async function regionPickerOverlayReady(
  sessionId: string,
  displayGeneration: number
): Promise<void> {
  await invoke(OVERLAY_COMMANDS.overlayReady, { sessionId, displayGeneration })
}

export async function regionPickerHitTest(
  sessionId: string,
  displayGeneration: number,
  seq: number,
  point: CssPoint
): Promise<RegionPickerHoverReply> {
  return invoke<RegionPickerHoverReply>(OVERLAY_COMMANDS.hitTest, {
    sessionId,
    displayGeneration,
    seq,
    x: point.x,
    y: point.y,
  })
}

export async function regionPickerFollowCursor(
  sessionId: string
): Promise<RegionPickerSessionView | null> {
  return invoke<RegionPickerSessionView | null>(OVERLAY_COMMANDS.followCursor, { sessionId })
}

export async function confirmRegionPicker(request: RegionPickerConfirmRequest): Promise<void> {
  await invoke(OVERLAY_COMMANDS.confirm, { request })
}

export async function cancelRegionPickerFromOverlay(sessionId: string): Promise<void> {
  await invoke(OVERLAY_COMMANDS.cancel, { sessionId })
}

export async function releaseRegionPicker(sessionId: string): Promise<void> {
  await invoke(OVERLAY_COMMANDS.release, { sessionId })
}
