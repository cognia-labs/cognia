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
import type { DesktopElementReference } from "@/types/artifact"

/** To the overlay: a session started, or moved to another display. */
export const REGION_PICKER_SESSION_EVENT = "region-picker://session"
/** To the overlay and main: the session is over. */
export const REGION_PICKER_ENDED_EVENT = "region-picker://ended"
/** To main: a confirmed selection is waiting to be taken. */
export const REGION_PICKER_RESULT_EVENT = "region-picker://result"

/** Where the picker was opened from. */
export type RegionPickSource = "selectionToolbar" | "composer" | "shortcut"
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

/**
 * What this desktop can do. `supported: false` on Linux and every non-Tauri
 * runtime: the picker is intentionally dormant there (plan D2), and every entry
 * point hides on it.
 */
export interface RegionPickerCapabilities {
  supported: boolean
  platform: string
  screenRecording: RegionPickPermissionState
  accessibility: RegionPickPermissionState
  /**
   * Snapping to individual controls (needs the accessibility permission on
   * macOS). Window snapping and free selection work without it.
   */
  elementSnap: boolean
}

export const UNSUPPORTED_CAPABILITIES: RegionPickerCapabilities = {
  supported: false,
  platform: "web",
  screenRecording: "notRequired",
  accessibility: "notRequired",
  elementSnap: false,
}

const PERMISSION_STATES: ReadonlySet<string> = new Set(["granted", "missing", "notRequired"])

/**
 * The capability answer as the host sent it, or {@link UNSUPPORTED_CAPABILITIES}
 * when it is not one: an entry point must never appear on a malformed reply.
 */
export function readRegionPickerCapabilities(value: unknown): RegionPickerCapabilities {
  if (typeof value !== "object" || value === null) return UNSUPPORTED_CAPABILITIES
  const raw = value as Record<string, unknown>
  if (
    typeof raw.supported !== "boolean" ||
    typeof raw.platform !== "string" ||
    typeof raw.elementSnap !== "boolean" ||
    typeof raw.screenRecording !== "string" ||
    !PERMISSION_STATES.has(raw.screenRecording) ||
    typeof raw.accessibility !== "string" ||
    !PERMISSION_STATES.has(raw.accessibility)
  ) {
    return UNSUPPORTED_CAPABILITIES
  }
  return {
    supported: raw.supported,
    platform: raw.platform,
    screenRecording: raw.screenRecording as RegionPickPermissionState,
    accessibility: raw.accessibility as RegionPickPermissionState,
    elementSnap: raw.elementSnap,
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

export type RegionPickerConfirmAction = "image" | "elementRef"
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

/* ── Main window ──────────────────────────────────────────────────────── */

/** Open the picker from the main window. Resolves to the session id. */
export async function startRegionPicker(
  source: Extract<RegionPickSource, "composer" | "shortcut">
): Promise<string> {
  if (!isTauri()) throw { code: "unsupported" } satisfies RegionPickError
  return invoke<string>(MAIN_COMMANDS.start, { source })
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
