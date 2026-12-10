import { detectPlatform } from "@/lib/platform/detect"
import { getBehaviorTelemetrySettings } from "@/lib/telemetry/events/settings"
import {
  beginTelemetryAttempt,
  resumeTelemetryAttempt,
  type TelemetryAttemptHandle,
} from "@/lib/telemetry/events/attempt"
import {
  trackEventDelivery,
  type BehaviorEventDeliveryResult,
} from "@/lib/telemetry/events/track-event"
import type { TelemetryEventCatalog } from "@/lib/telemetry/events/catalog"

export type RightPanelSurface = TelemetryEventCatalog["right_panel.attempt.started"]["surface"]
export type RightPanelExposureEntry = TelemetryEventCatalog["right_panel.entry.exposed"]["entry"]
export type RightPanelAttemptEntry = TelemetryEventCatalog["right_panel.attempt.started"]["entry"]
export type RightPanelCategory =
  TelemetryEventCatalog["right_panel.attempt.started"]["panelCategory"]
export type RightPanelPlatform = TelemetryEventCatalog["right_panel.attempt.started"]["platform"]
export type RightPanelLayout = TelemetryEventCatalog["right_panel.attempt.started"]["layout"]
export type RightPanelWarmth = TelemetryEventCatalog["right_panel.attempt.started"]["warmth"]
export type RightPanelAttemptOutcome =
  TelemetryEventCatalog["right_panel.attempt.settled"]["outcome"]
export type RightPanelReasonCode = NonNullable<
  TelemetryEventCatalog["right_panel.attempt.settled"]["reasonCode"]
>
export type RightPanelActionKind =
  TelemetryEventCatalog["right_panel.action.completed"]["actionKind"]
export type RightPanelActionOutcome =
  TelemetryEventCatalog["right_panel.action.completed"]["outcome"]
export type RightPanelConfirmationKind = NonNullable<
  TelemetryEventCatalog["right_panel.action.completed"]["confirmationKind"]
>
export type RightPanelUnavailableReason =
  TelemetryEventCatalog["right_panel.recovery.started"]["unavailableReason"]
export type RightPanelRecoveryKind =
  TelemetryEventCatalog["right_panel.recovery.started"]["recoveryKind"]
export type RightPanelContinuityKind =
  TelemetryEventCatalog["right_panel.continuity.recorded"]["continuityKind"]

const VISIT_ID_SESSION_KEY = "cognia-right-panel-visit-id"
const LAST_ACTION_VISIT_STORAGE_KEY = "cognia-right-panel-last-action-visit"
const PENDING_RECOVERY_INDEX_KEY = "cognia-right-panel-pending-recoveries"
const MAX_VISIT_DEDUPE_ENTRIES = 500
const PENDING_RECOVERY_TTL_MS = 30 * 60 * 1000

function isRightPanelTelemetryConsented(): boolean {
  const settings = getBehaviorTelemetrySettings()
  return settings.enabled && settings.categories.app === true
}

function randomToken(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID().slice(0, 12)}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

let memoryVisitId: string | null = null
/** Latched once per visit so every action in a returning visit reports `returnVisit: true`. */
let returningVisitLatch: boolean | null = null
const completedActionsInCurrentVisit = new Set<string>()
const exposedKeysInCurrentVisit = new Set<string>()
let documentHiddenAt = Number.NEGATIVE_INFINITY
let visibilityListenerAttached = false
const openAttempts = new Set<{ abandon: (flush?: boolean) => void; clearTimer: () => void }>()
let pageHideListenerAttached = false

function perfNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now()
}

function addBounded(set: Set<string>, value: string): void {
  if (set.has(value)) return
  if (set.size >= MAX_VISIT_DEDUPE_ENTRIES) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(value)
}

function ensureLifecycleListeners(): void {
  if (!visibilityListenerAttached && typeof document !== "undefined") {
    visibilityListenerAttached = true
    if (document.visibilityState === "hidden") documentHiddenAt = perfNow()
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") documentHiddenAt = perfNow()
    })
  }
  if (
    !pageHideListenerAttached &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    pageHideListenerAttached = true
    window.addEventListener("pagehide", () => {
      for (const attempt of [...openAttempts]) attempt.abandon(true)
    })
  }
}

export function getRightPanelVisitId(): string {
  if (memoryVisitId) return memoryVisitId
  // Never persist tracking state to sessionStorage while telemetry consent is OFF.
  if (!isRightPanelTelemetryConsented()) {
    return randomToken("rpv")
  }
  if (typeof sessionStorage !== "undefined") {
    try {
      const existing = sessionStorage.getItem(VISIT_ID_SESSION_KEY)
      if (existing) {
        memoryVisitId = existing
        return existing
      }
      const created = randomToken("rpv")
      sessionStorage.setItem(VISIT_ID_SESSION_KEY, created)
      memoryVisitId = created
      return created
    } catch {
      /* ignore storage errors */
    }
  }
  memoryVisitId = randomToken("rpv")
  return memoryVisitId
}

export function detectRightPanelPlatform(): RightPanelPlatform {
  const platform = detectPlatform()
  if (platform === "tauri") return "tauri"
  if (platform === "mobile") {
    return typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)
      ? "capacitor-android"
      : "capacitor-ios"
  }
  return "browser"
}

export function resolveRightPanelLayout(
  mode?: "collapsed" | "narrow" | "wide" | "focus" | null,
  placement?: string | null
): RightPanelLayout {
  if (placement === "mobile-sheet" || placement === "mobile") return "mobile-sheet"
  if (mode === "focus") return "desktop-focus"
  if (mode === "wide") return "desktop-wide"
  return "desktop-narrow"
}

/** Map any first-party or plugin panel identifier to a closed low-cardinality category. */
export function classifyRightPanelCategory(
  panelId?: string | null,
  options?: { isPlugin?: boolean }
): RightPanelCategory {
  if (!panelId) return "other"
  if (
    options?.isPlugin ||
    panelId.startsWith("plugin.") ||
    panelId.startsWith("plugin:") ||
    panelId.includes(":")
  ) {
    return "plugin"
  }
  switch (panelId) {
    case "workspace":
    case "files":
    case "search":
    case "editor":
    case "terminal":
    case "sandbox-desktop":
    case "conversation-files":
      return "workspace"
    case "review":
    case "source-control":
    case "git":
    case "changes":
    case "conversation-changes":
    case "proposal-review":
    case "changelog":
    case "history":
      return "review"
    case "artifact":
    case "artifacts":
    case "preview":
      return "artifact"
    case "browser":
      return "browser"
    case "cloud-document":
    case "document":
      return "document"
    case "sidechat":
    case "session-sidechat":
    case "resource-chat":
    case "ai":
    case "ai-actions":
    case "chat":
      return "sidechat"
    case "metadata":
    case "overview":
    case "project-overview":
    case "sources":
    case "session-sources":
    case "usage":
    case "session-usage":
    case "inspect":
    case "inspector":
    case "outline":
    case "properties":
    case "problems":
    case "run-context":
    case "squad-context":
    case "team-members":
    case "memory":
    case "logs":
      return "overview"
    case "comments":
    case "suggestions":
    case "collaboration":
      return "comments"
    case "runs":
    case "execution":
      return "runs"
    default:
      return "other"
  }
}

export function classifyRightPanelSurface(
  resourceKind?: string | null,
  workbenchInstanceId?: string | null
): RightPanelSurface {
  if (
    resourceKind === "project" ||
    resourceKind === "project-file" ||
    workbenchInstanceId?.includes("project")
  ) {
    return "project-workbench"
  }
  if (resourceKind === "canvas-document" || workbenchInstanceId?.includes("canvas")) {
    return "canvas-workbench"
  }
  if (resourceKind === "workflow" || workbenchInstanceId?.includes("workflow")) {
    return "workflow-workbench"
  }
  return "chat-dock"
}

export interface RightPanelEntryExposureInput {
  surface: RightPanelSurface
  entry: RightPanelExposureEntry
  panelCategory: RightPanelCategory
  layout?: RightPanelLayout
  platform?: RightPanelPlatform
  /** Deduplication key within the current visit so re-renders do not inflate exposure counts. */
  dedupeKey?: string
}

/** Record visible entry exposure separately from explicit open attempts (#12). */
export function recordRightPanelEntryExposure(
  input: RightPanelEntryExposureInput
): Promise<BehaviorEventDeliveryResult> | null {
  // Never populate visit dedupe state or touch storage while consent is OFF;
  // otherwise turning telemetry ON mid-visit would suppress future exposures.
  if (!isRightPanelTelemetryConsented()) return null
  const visitId = getRightPanelVisitId()
  const key = `${visitId}:${input.dedupeKey ?? `${input.surface}:${input.entry}:${input.panelCategory}`}`
  if (exposedKeysInCurrentVisit.has(key)) return null
  addBounded(exposedKeysInCurrentVisit, key)
  return trackEventDelivery("right_panel.entry.exposed", {
    surface: input.surface,
    entry: input.entry,
    panelCategory: input.panelCategory,
    platform: input.platform ?? detectRightPanelPlatform(),
    layout: input.layout ?? "desktop-narrow",
  })
}

export interface RightPanelAttemptInput {
  surface: RightPanelSurface
  entry: RightPanelAttemptEntry
  panelCategory: RightPanelCategory
  layout?: RightPanelLayout
  platform?: RightPanelPlatform
  warmth?: RightPanelWarmth
  /** Optional deadline after which an unsettled attempt settles as `"timeout"`. */
  timeoutMs?: number
}

export interface RightPanelAttemptSettleOptions {
  reasonCode?: RightPanelReasonCode
  staleCacheShown?: boolean
  flushImmediately?: boolean
}

export interface RightPanelAttemptController {
  readonly attemptId: string
  readonly visitId: string
  readonly settled: boolean
  settle: (
    outcome: RightPanelAttemptOutcome,
    options?: RightPanelAttemptSettleOptions
  ) => Promise<BehaviorEventDeliveryResult | null>
  abandon: (flushImmediately?: boolean) => Promise<BehaviorEventDeliveryResult | null>
}

/**
 * Track one end-to-end right-panel open/refresh attempt (#11–#14, #22–#27):
 * - Emits `right_panel.attempt.started` immediately so unsettled attempts stay in the denominator.
 * - Freezes consent and sampling decision at start time via `beginTelemetryAttempt`.
 * - Keyed uniquely per attempt so concurrent split/parallel panels never cancel each other.
 * - Tracks background visibility (including attempts started while hidden) without dropping ready.
 * - Settles once as `"timeout"` on deadline or `"abandoned"` on pagehide/unmount if never settled.
 */
export function beginRightPanelAttempt(input: RightPanelAttemptInput): RightPanelAttemptController {
  ensureLifecycleListeners()
  const telemetryAttempt: TelemetryAttemptHandle = beginTelemetryAttempt("app")
  const visitId = telemetryAttempt.consentedAtStart ? getRightPanelVisitId() : randomToken("rpv")
  const platform = input.platform ?? detectRightPanelPlatform()
  const layout = input.layout ?? "desktop-narrow"
  const warmth = input.warmth ?? "cold"
  const startedPerf = perfNow()
  const hiddenAtStart = typeof document !== "undefined" && document.visibilityState === "hidden"
  let settled = false
  let timeoutId: ReturnType<typeof setTimeout> | null = null

  const clearTimer = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId)
      timeoutId = null
    }
  }

  if (telemetryAttempt.consentedAtStart) {
    void telemetryAttempt.track("right_panel.attempt.started", {
      attemptId: telemetryAttempt.attemptId,
      visitId,
      surface: input.surface,
      entry: input.entry,
      panelCategory: input.panelCategory,
      platform,
      layout,
      warmth,
    })
  }

  const settle = (
    outcome: RightPanelAttemptOutcome,
    options?: RightPanelAttemptSettleOptions
  ): Promise<BehaviorEventDeliveryResult | null> => {
    if (settled) return Promise.resolve(null)
    settled = true
    clearTimer()
    openAttempts.delete(trackedEntry)
    if (!telemetryAttempt.consentedAtStart) {
      return Promise.resolve({ delivered: [], failed: [], skippedReason: "disabled" })
    }
    const durationMs = Math.max(0, Math.round(perfNow() - startedPerf))
    const hiddenDuringAttempt =
      hiddenAtStart ||
      (typeof document !== "undefined" && document.visibilityState === "hidden") ||
      documentHiddenAt >= startedPerf
    return telemetryAttempt.track(
      "right_panel.attempt.settled",
      {
        attemptId: telemetryAttempt.attemptId,
        visitId,
        surface: input.surface,
        entry: input.entry,
        panelCategory: input.panelCategory,
        platform,
        layout,
        warmth,
        outcome,
        ...(options?.reasonCode ? { reasonCode: options.reasonCode } : {}),
        durationMs,
        hiddenDuringAttempt,
        ...(options?.staleCacheShown !== undefined
          ? { staleCacheShown: options.staleCacheShown }
          : {}),
      },
      options?.flushImmediately ? { flushImmediately: true } : undefined
    )
  }

  const abandon = (flushImmediately = false) =>
    settle("abandoned", { reasonCode: "unmounted", flushImmediately })

  const trackedEntry = {
    abandon: (flush?: boolean) => {
      void abandon(flush)
    },
    clearTimer,
  }

  const handle: RightPanelAttemptController = {
    attemptId: telemetryAttempt.attemptId,
    visitId,
    get settled() {
      return settled
    },
    settle,
    abandon,
  }
  openAttempts.add(trackedEntry)

  if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timeoutId = null
      void settle("timeout")
    }, input.timeoutMs)
    ;(timeoutId as { unref?: () => void }).unref?.()
  }

  return handle
}

export interface RightPanelActionInput {
  surface: RightPanelSurface
  panelCategory: RightPanelCategory
  actionKind: RightPanelActionKind
  outcome: RightPanelActionOutcome
  confirmationKind?: RightPanelConfirmationKind
  reasonCode?: RightPanelReasonCode
  layout?: RightPanelLayout
  platform?: RightPanelPlatform
}

function readLastActionVisit(): string | null {
  if (typeof localStorage === "undefined") return null
  try {
    return localStorage.getItem(LAST_ACTION_VISIT_STORAGE_KEY)
  } catch {
    return null
  }
}

function writeLastActionVisit(visitId: string): void {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(LAST_ACTION_VISIT_STORAGE_KEY, visitId)
  } catch {
    /* ignore storage errors */
  }
}

/**
 * Record a real right-panel value action receipt (#15, #16, #17, #21).
 * Distinguishes confirmed writes vs browser download handoff vs cancellations,
 * same-visit repeats (`repeatInVisit`), and prior-visit return (`returnVisit`).
 * Performs zero storage writes while telemetry consent is OFF.
 */
export function recordRightPanelAction(
  input: RightPanelActionInput
): Promise<BehaviorEventDeliveryResult> {
  if (!isRightPanelTelemetryConsented()) {
    return Promise.resolve({ delivered: [], failed: [], skippedReason: "disabled" })
  }
  const visitId = getRightPanelVisitId()
  if (returningVisitLatch === null) {
    const lastVisit = readLastActionVisit()
    returningVisitLatch = Boolean(lastVisit && lastVisit !== visitId)
  }
  const returnVisit = returningVisitLatch
  const repeatKey = `${visitId}:${input.panelCategory}:${input.actionKind}`
  const isSuccess = input.outcome === "succeeded" || input.outcome === "handed-off"
  const repeatInVisit = isSuccess && completedActionsInCurrentVisit.has(repeatKey)
  if (isSuccess) {
    addBounded(completedActionsInCurrentVisit, repeatKey)
    writeLastActionVisit(visitId)
  }
  return trackEventDelivery("right_panel.action.completed", {
    visitId,
    surface: input.surface,
    panelCategory: input.panelCategory,
    actionKind: input.actionKind,
    outcome: input.outcome,
    ...(input.confirmationKind ? { confirmationKind: input.confirmationKind } : {}),
    ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    platform: input.platform ?? detectRightPanelPlatform(),
    layout: input.layout ?? "desktop-narrow",
    repeatInVisit,
    returnVisit,
  })
}

interface PendingRecoveryRecord {
  persistKey: string
  scopeKey: string
  surface: RightPanelSurface
  panelCategory: RightPanelCategory
  unavailableReason: RightPanelUnavailableReason
  recoveryKind: RightPanelRecoveryKind
  platform: RightPanelPlatform
  startedAt: number
}

const pendingRecoveries = new Map<string, PendingRecoveryRecord>()

function recoveryStorageKey(scopeKey: string, panelCategory: RightPanelCategory): string {
  return `${scopeKey}::${panelCategory}`
}

function loadPendingRecoveries(): void {
  const now = Date.now()
  let mutated = false
  for (const [key, record] of pendingRecoveries) {
    if (now - record.startedAt > PENDING_RECOVERY_TTL_MS) {
      pendingRecoveries.delete(key)
      mutated = true
    }
  }
  if (typeof sessionStorage !== "undefined") {
    try {
      const raw = sessionStorage.getItem(PENDING_RECOVERY_INDEX_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, PendingRecoveryRecord>
        for (const [key, value] of Object.entries(parsed)) {
          if (
            typeof value?.startedAt === "number" &&
            now - value.startedAt <= PENDING_RECOVERY_TTL_MS
          ) {
            if (!pendingRecoveries.has(key)) pendingRecoveries.set(key, value)
          } else {
            mutated = true
          }
        }
      }
    } catch {
      mutated = true
    }
  }
  if (mutated && isRightPanelTelemetryConsented()) savePendingRecoveries()
}

function savePendingRecoveries(): void {
  if (typeof sessionStorage === "undefined") return
  try {
    if (pendingRecoveries.size === 0) {
      sessionStorage.removeItem(PENDING_RECOVERY_INDEX_KEY)
      return
    }
    sessionStorage.setItem(
      PENDING_RECOVERY_INDEX_KEY,
      JSON.stringify(Object.fromEntries(pendingRecoveries))
    )
  } catch {
    /* ignore storage errors */
  }
}

export interface RightPanelRecoveryInput {
  scopeKey: string
  surface: RightPanelSurface
  panelCategory: RightPanelCategory
  unavailableReason: RightPanelUnavailableReason
  recoveryKind: RightPanelRecoveryKind
  platform?: RightPanelPlatform
}

/**
 * Record the start of a recovery flow from an unavailable panel (#18).
 * Persists a frozen attempt snapshot so returning to the original task/panel
 * — even after route navigation or reload — emits the matching recovery receipt.
 * Performs zero storage writes while telemetry consent is OFF.
 */
export function beginRightPanelRecovery(input: RightPanelRecoveryInput): string {
  if (!isRightPanelTelemetryConsented()) return ""
  loadPendingRecoveries()
  const key = recoveryStorageKey(input.scopeKey, input.panelCategory)
  // If a prior recovery attempt for the same target is still open, settle it
  // as abandoned before overwriting so denominator counts stay balanced.
  if (pendingRecoveries.has(key)) {
    void completeRightPanelRecovery(input.scopeKey, input.panelCategory, "abandoned")
  }
  const persistKey = `cognia-rp-recovery:${key}`
  const attempt = beginTelemetryAttempt("app", { persistKey })
  const platform = input.platform ?? detectRightPanelPlatform()
  const record: PendingRecoveryRecord = {
    persistKey,
    scopeKey: input.scopeKey,
    surface: input.surface,
    panelCategory: input.panelCategory,
    unavailableReason: input.unavailableReason,
    recoveryKind: input.recoveryKind,
    platform,
    startedAt: attempt.startedAt,
  }
  pendingRecoveries.set(key, record)
  savePendingRecoveries()
  void attempt.track("right_panel.recovery.started", {
    recoveryId: attempt.attemptId,
    surface: input.surface,
    panelCategory: input.panelCategory,
    unavailableReason: input.unavailableReason,
    recoveryKind: input.recoveryKind,
    platform,
  })
  return attempt.attemptId
}

/** Complete a pending recovery when the original target panel becomes available again (#18). */
export function completeRightPanelRecovery(
  scopeKey: string,
  panelCategory: RightPanelCategory,
  outcome: "recovered" | "failed" | "abandoned" = "recovered"
): Promise<BehaviorEventDeliveryResult | null> {
  loadPendingRecoveries()
  const key = recoveryStorageKey(scopeKey, panelCategory)
  const record = pendingRecoveries.get(key)
  if (!record) return Promise.resolve(null)
  pendingRecoveries.delete(key)
  savePendingRecoveries()
  const attempt = resumeTelemetryAttempt(record.persistKey, "app", PENDING_RECOVERY_TTL_MS)
  if (!attempt) return Promise.resolve(null)
  attempt.clearPersisted()
  return attempt.track("right_panel.recovery.settled", {
    recoveryId: attempt.attemptId,
    surface: record.surface,
    panelCategory: record.panelCategory,
    unavailableReason: record.unavailableReason,
    recoveryKind: record.recoveryKind,
    platform: record.platform,
    outcome,
    durationMs: Math.max(0, Date.now() - record.startedAt),
  })
}

export interface RightPanelContinuityInput {
  continuityKind: RightPanelContinuityKind
  surface: RightPanelSurface
  panelCategory: RightPanelCategory
  drawerVisible: boolean
  warmth: RightPanelWarmth
  layout?: RightPanelLayout
  platform?: RightPanelPlatform
}

/** Attribute layout restore, warm/cold continuation, and explicit reopen separately (#20). */
export function recordRightPanelContinuity(
  input: RightPanelContinuityInput
): Promise<BehaviorEventDeliveryResult> {
  if (!isRightPanelTelemetryConsented()) {
    return Promise.resolve({ delivered: [], failed: [], skippedReason: "disabled" })
  }
  return trackEventDelivery("right_panel.continuity.recorded", {
    continuityKind: input.continuityKind,
    surface: input.surface,
    panelCategory: input.panelCategory,
    drawerVisible: input.drawerVisible,
    warmth: input.warmth,
    platform: input.platform ?? detectRightPanelPlatform(),
    layout: input.layout ?? "desktop-narrow",
  })
}

/** Test seam — resets visit caches, active timers, open attempts, and pending recoveries. */
export function __resetRightPanelTelemetryForTests(): void {
  for (const entry of openAttempts) entry.clearTimer()
  openAttempts.clear()
  memoryVisitId = null
  returningVisitLatch = null
  completedActionsInCurrentVisit.clear()
  exposedKeysInCurrentVisit.clear()
  pendingRecoveries.clear()
  documentHiddenAt = Number.NEGATIVE_INFINITY
}
