import { APP_VERSION } from "@/lib/app-version"
import { nanoid } from "nanoid"
import { detectPlatform } from "@/lib/platform/detect"
import { toReportableRoute } from "@/lib/telemetry/reportable-route"
import {
  BEHAVIOR_TELEMETRY_STORAGE_KEY,
  subscribeBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"
import type { BehaviorEventDeliveryResult } from "@/lib/telemetry/events/track-event"

/** The metrics Next's `useReportWebVitals` actually subscribes to. */
export const WEB_VITAL_NAMES = ["LCP", "INP", "CLS", "FCP", "TTFB"] as const
export type WebVitalName = (typeof WEB_VITAL_NAMES)[number]
/**
 * Next reports these again for each in-app navigation (`reportSoftNavs`) where
 * the browser exposes soft navigations; TTFB belongs to the page load only.
 */
export const SOFT_NAVIGATION_VITALS: readonly WebVitalName[] = ["LCP", "INP", "CLS", "FCP"]
/** In-app navigations kept on screen, newest navigation first. */
export const SOFT_VISIT_LIMIT = 5
/**
 * Visit identities retained independently from the 5-item UI list (audit UI04).
 * Prevents a late CLS/INP callback for an older navigation from minting a
 * second `visitId` for the same measurement.
 */
export const SOFT_VISIT_IDENTITY_LIMIT = 256
export const WEB_VITALS_STORAGE_KEY = "cognia-web-vitals-v1"

/**
 * `hard`: a network page load.
 * `bfcache`: a Back/Forward Cache restore (synthetic 0 ms TTFB is not a network load; audit UI14).
 * `soft`: one browser-recognized in-app soft navigation.
 */
export type WebVitalNavigationKind = "hard" | "bfcache" | "soft"

export type WebVitalInteractionPhase = "input-delay" | "processing" | "presentation"

export type WebVitalDeliveryStatus =
  | "pending"
  | "delivered"
  | "local-only"
  | "partial-failure"
  | "failed"
  | "sampled-out"
  | "disabled"
  | "no-destinations"

export interface WebVitalDeliveryReceipt {
  status: WebVitalDeliveryStatus
  delivered: string[]
  failed: string[]
  updatedAt: number
}

export interface WebVitalsSettings {
  enabled: boolean
  reporting: boolean
  metrics: Record<WebVitalName, boolean>
}

export interface WebVitalRecord {
  name: WebVitalName
  id: string
  value: number
  delta: number
  rating: "good" | "needs-improvement" | "poor"
  navigationType: string
  navigationKind: WebVitalNavigationKind
  /** One visit (page load, BFCache restore, or one in-app navigation); generated here, never the browser's id. */
  visitId: string
  route: string
  runtime: string
  appVersion: string
  observedAt: number
  /** Safe dominant phase enum for slow INP samples (audit UI08); never DOM/user content. */
  interactionPhase?: WebVitalInteractionPhase
}

/** One in-app navigation's measurements, apart from the page load's. */
export interface WebVitalSoftVisit {
  visitId: string
  /** The route the navigation landed on, captured when it was first measured. */
  route: string
  metrics: Partial<Record<WebVitalName, WebVitalRecord>>
}

export interface WebVitalVisitSummary {
  visitId: string
  revision: number
  route: string
  navigationType: string
  navigationKind: WebVitalNavigationKind
  runtime: string
  appVersion: string
  softNavigationSupported: boolean
  supportedMetrics: string
  measuredMetrics: string
  lcpMs?: number
  inpMs?: number
  cls?: number
  fcpMs?: number
  ttfbMs?: number
}

export interface WebVitalsSnapshot {
  settings: WebVitalsSettings
  /** The page load (or BFCache restore)'s measurements. */
  metrics: Partial<Record<WebVitalName, WebVitalRecord>>
  /** Whether the top section currently reflects a network load or a BFCache restore (audit UI14). */
  pageLoadKind: "hard" | "bfcache"
  /** Per-metric last delivery outcome for the page-load visit (audit UI06). */
  delivery: Partial<Record<WebVitalName, WebVitalDeliveryReceipt>>
  /** In-app navigations ordered by navigation time (newest first), at most `SOFT_VISIT_LIMIT`. */
  softNavigations: WebVitalSoftVisit[]
  supported: WebVitalName[] | null
  /** Whether this browser reports soft navigations; `null` before connecting. */
  softNavigationSupported: boolean | null
  started: boolean
  error: boolean
  persistenceError: boolean
}

type WebVitalReportResult = boolean | BehaviorEventDeliveryResult

interface Dependencies {
  storage?: Pick<Storage, "getItem" | "setItem">
  supportedEntryTypes?: () => readonly string[]
  supportsInteractionId?: () => boolean
  supportsSoftNavigations?: (entryTypes: readonly string[]) => boolean
  context?: () => Pick<WebVitalRecord, "route" | "runtime" | "appVersion">
  report?: (
    metric: WebVitalRecord,
    options: { signal: AbortSignal }
  ) => Promise<WebVitalReportResult>
  reportVisit?: (
    summary: WebVitalVisitSummary,
    options: { signal: AbortSignal }
  ) => Promise<WebVitalReportResult>
  now?: () => number
  perfNow?: () => number
  visitId?: () => string
}

const DEFAULT_SETTINGS: WebVitalsSettings = {
  enabled: false,
  reporting: false,
  metrics: { LCP: true, INP: true, CLS: true, FCP: true, TTFB: true },
}
const SERVER_SNAPSHOT: WebVitalsSnapshot = {
  settings: DEFAULT_SETTINGS,
  metrics: {},
  pageLoadKind: "hard",
  delivery: {},
  softNavigations: [],
  supported: null,
  softNavigationSupported: null,
  started: false,
  error: false,
  persistenceError: false,
}
const ENTRY_TYPES: Record<WebVitalName, string> = {
  LCP: "largest-contentful-paint",
  INP: "event",
  CLS: "layout-shift",
  FCP: "paint",
  TTFB: "navigation",
}
const SOFT_NAVIGATION_TYPE = "soft-navigation"
const BFCACHE_NAVIGATION_TYPE = "back-forward-cache"
const NAVIGATION_TYPES = new Set([
  "navigate",
  "reload",
  "back-forward",
  BFCACHE_NAVIGATION_TYPE,
  "prerender",
  "restore",
  SOFT_NAVIGATION_TYPE,
])
const BROWSER_NAVIGATION_ID = /^[A-Za-z0-9_.:-]{1,128}$/

/** Mirrors the bundled library's own check before it reports soft navigations. */
function browserSupportsSoftNavigations(entryTypes: readonly string[]): boolean {
  const softNavigation = (globalThis as { PerformanceSoftNavigation?: { prototype?: object } })
    .PerformanceSoftNavigation
  return (
    entryTypes.includes(SOFT_NAVIGATION_TYPE) &&
    typeof (softNavigation?.prototype as { getLargestInteractionContentfulPaint?: unknown })
      ?.getLargestInteractionContentfulPaint === "function"
  )
}

/** The route a soft navigation landed on; its URL never leaves this function. */
function softNavigationRoute(url: unknown): string {
  if (typeof url !== "string") return "other"
  try {
    return toReportableRoute(new URL(url, "http://localhost").pathname)
  } catch {
    return "other"
  }
}

/** Canonical identity, navigation ordering, revision and dedupe state of one visit. */
interface VisitState {
  visitId: string
  order: number
  navigationStartTime: number | null
  route: string
  navigationType: string
  navigationKind: WebVitalNavigationKind
  revision: number
  lastReportedRevision: number
  cleared: boolean
  /** Visible metrics shown in the local panel (affected by Clear and per-metric toggles). */
  metrics: Partial<Record<WebVitalName, WebVitalRecord>>
  /** Canonical metrics for `app.web_vital_visit` so Clear never truncates backend revisions. */
  reportedMetrics: Partial<Record<WebVitalName, WebVitalRecord>>
  fingerprints: Map<WebVitalName, string>
  metricIds: Map<WebVitalName, string>
}

function settingsEqual(a: WebVitalsSettings, b: WebVitalsSettings): boolean {
  if (a.enabled !== b.enabled || a.reporting !== b.reporting) return false
  for (const name of WEB_VITAL_NAMES) {
    if (a.metrics[name] !== b.metrics[name]) return false
  }
  return true
}

function settingsFrom(value: unknown): WebVitalsSettings {
  const source = value && typeof value === "object" ? (value as Partial<WebVitalsSettings>) : {}
  return {
    enabled: source.enabled === true,
    reporting: source.reporting === true,
    metrics: Object.fromEntries(
      WEB_VITAL_NAMES.map((name) => [
        name,
        typeof source.metrics?.[name] === "boolean"
          ? source.metrics[name]
          : DEFAULT_SETTINGS.metrics[name],
      ])
    ) as Record<WebVitalName, boolean>,
  }
}

function documentContext(): Pick<WebVitalRecord, "route" | "runtime" | "appVersion"> {
  const platform = detectPlatform()
  return {
    route:
      typeof window === "undefined" || typeof window.location?.pathname !== "string"
        ? "other"
        : window.location.pathname,
    runtime:
      platform === "mobile"
        ? /android/i.test(navigator.userAgent)
          ? "capacitor-android"
          : "capacitor-ios"
        : platform === "web"
          ? "browser"
          : platform,
    appVersion: APP_VERSION,
  }
}

function clsRating(value: number): WebVitalRecord["rating"] {
  if (value <= 0.1) return "good"
  if (value <= 0.25) return "needs-improvement"
  return "poor"
}

function extractEntries(raw: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!Array.isArray(raw.entries)) return []
  return raw.entries.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object"
  )
}

/**
 * Compute CLS over only those `layout-shift` entries that occurred during
 * active collection windows (not before `enabledSincePerfMs` and not inside
 * any paused interval; audit UI13). Uses the standard 1s-gap / 5s-cap session
 * window rule so fresh post-resume windows are never distorted by an earlier
 * session window's score. Returns `null` when entries carry no shift timings.
 */
function computeActiveWindowCls(
  entries: readonly Record<string, unknown>[],
  enabledSincePerfMs: number,
  pausedRanges: readonly { start: number; end: number }[]
): number | null {
  const shifts: Array<{ startTime: number; value: number }> = []
  for (const entry of entries) {
    if (typeof entry.startTime !== "number" || !Number.isFinite(entry.startTime)) continue
    if (typeof entry.value !== "number" || !Number.isFinite(entry.value) || entry.value < 0)
      continue
    if (entry.hadRecentInput === true) continue
    shifts.push({ startTime: entry.startTime, value: entry.value })
  }
  if (shifts.length === 0) return null
  const inActiveWindow = shifts
    .filter((shift) => {
      if (shift.startTime < enabledSincePerfMs) return false
      return !pausedRanges.some(
        (range) => shift.startTime >= range.start && shift.startTime <= range.end
      )
    })
    .sort((a, b) => a.startTime - b.startTime)
  let maxSessionValue = 0
  let sessionValue = 0
  let sessionStart = -1
  let prevStart = -1
  for (const shift of inActiveWindow) {
    if (
      sessionStart >= 0 &&
      shift.startTime - prevStart < 1000 &&
      shift.startTime - sessionStart < 5000
    ) {
      sessionValue += shift.value
    } else {
      sessionStart = shift.startTime
      sessionValue = shift.value
    }
    prevStart = shift.startTime
    if (sessionValue > maxSessionValue) maxSessionValue = sessionValue
  }
  return Number(maxSessionValue.toFixed(6))
}

/** Extract safe dominant INP sub-phase enum when rating is non-good (audit UI08). */
function extractSlowInpPhase(raw: Record<string, unknown>): WebVitalInteractionPhase | undefined {
  if (raw.name !== "INP" || raw.rating === "good") return undefined
  let worst: { duration: number; phase: WebVitalInteractionPhase } | null = null
  for (const entry of extractEntries(raw)) {
    const start = entry.startTime
    const procStart = entry.processingStart
    const procEnd = entry.processingEnd
    const duration = entry.duration
    if (
      typeof start !== "number" ||
      typeof procStart !== "number" ||
      typeof procEnd !== "number" ||
      typeof duration !== "number" ||
      !Number.isFinite(start) ||
      !Number.isFinite(procStart) ||
      !Number.isFinite(procEnd) ||
      !Number.isFinite(duration) ||
      procStart < start ||
      procEnd < procStart
    ) {
      continue
    }
    const inputDelay = procStart - start
    const processing = procEnd - procStart
    const presentation = Math.max(0, start + duration - procEnd)
    const phase: WebVitalInteractionPhase =
      presentation >= processing && presentation >= inputDelay
        ? "presentation"
        : processing >= inputDelay
          ? "processing"
          : "input-delay"
    if (!worst || duration > worst.duration) {
      worst = { duration, phase }
    }
  }
  return worst?.phase
}

function normalizeDeliveryReceipt(
  result: WebVitalReportResult,
  updatedAt: number
): WebVitalDeliveryReceipt {
  if (typeof result === "boolean") {
    return {
      status: result ? "delivered" : "failed",
      delivered: result ? ["reported"] : [],
      failed: result ? [] : ["reported"],
      updatedAt,
    }
  }
  const { delivered, failed, skippedReason } = result
  if (skippedReason === "sampled-out") {
    return { status: "sampled-out", delivered, failed, updatedAt }
  }
  if (skippedReason === "disabled" || skippedReason === "category-disabled") {
    return { status: "disabled", delivered, failed, updatedAt }
  }
  if (skippedReason === "no-destinations") {
    return { status: "no-destinations", delivered, failed, updatedAt }
  }
  // Never let a local Dexie write mask a failed remote OTLP / PostHog delivery (audit UI06).
  if (failed.length > 0) {
    return {
      status: delivered.length > 0 ? "partial-failure" : "failed",
      delivered,
      failed,
      updatedAt,
    }
  }
  if (delivered.length > 0) {
    const onlyLocal = delivered.every((id) => id === "local")
    return {
      status: onlyLocal ? "local-only" : "delivered",
      delivered,
      failed,
      updatedAt,
    }
  }
  return { status: "failed", delivered, failed, updatedAt }
}

/**
 * A document summary, not interval samples: one record per metric for the
 * page load (or BFCache restore), and the same for each of the last
 * `SOFT_VISIT_LIMIT` in-app navigations, kept apart so a slow navigation never
 * folds into the page load (audit A07, UI04, UI06, UI13, UI14, UI15).
 */
export class WebVitalsStore {
  private snapshot: WebVitalsSnapshot = SERVER_SNAPSHOT
  private listeners = new Set<() => void>()
  private connections = 0
  private context: Pick<WebVitalRecord, "route" | "runtime" | "appVersion"> | null = null
  private hardVisit: VisitState | null = null
  /**
   * Keyed by browser `navigationId`, independent of the 5-item UI slice so late
   * CLS/INP callbacks keep the visit's original `visitId` (audit UI04/UI15).
   */
  private softVisits = new Map<string, VisitState>()
  private visitOrder = 0
  private sends = new Map<WebVitalName, AbortController>()
  private deliverySeq = new Map<WebVitalName, number>()
  private visitSendController: AbortController | null = null
  private unsubscribeConsent: (() => void) | null = null
  /** Collection epoch boundary (audit UI13): cuts paused & pre-enable windows. */
  private enabledSincePerfMs: number | null = null
  private pausedAtPerfMs: number | null = null
  private pausedRanges: Array<{ start: number; end: number }> = []
  private hasBeenEnabledBefore = false
  private preEnableSoftNavIds = new Set<string>()
  private requireSoftNavigationTime = false
  private lastObservedCls = new Map<string, number>()
  private clsBaseline = new Map<string, number>()

  constructor(private readonly dependencies: Dependencies = {}) {}

  getSnapshot = (): WebVitalsSnapshot => this.snapshot
  getServerSnapshot = (): WebVitalsSnapshot => SERVER_SNAPSHOT
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  connect = (): (() => void) => {
    this.connections++
    if (this.connections === 1) {
      const firstConnect = this.context === null
      this.context ??= (this.dependencies.context ?? documentContext)()
      this.loadSettings(firstConnect)
      const types =
        this.dependencies.supportedEntryTypes?.() ??
        (typeof PerformanceObserver === "undefined"
          ? []
          : (PerformanceObserver.supportedEntryTypes ?? []))
      const interactionId =
        this.dependencies.supportsInteractionId?.() ??
        (typeof PerformanceEventTiming !== "undefined" &&
          "interactionId" in PerformanceEventTiming.prototype)
      this.publish({
        supported: WEB_VITAL_NAMES.filter(
          (name) => types.includes(ENTRY_TYPES[name]) && (name !== "INP" || interactionId)
        ),
        softNavigationSupported: (
          this.dependencies.supportsSoftNavigations ?? browserSupportsSoftNavigations
        )(types),
      })
      this.unsubscribeConsent = subscribeBehaviorTelemetrySettings(this.onConsentChange)
      if (typeof window !== "undefined") {
        window.addEventListener("storage", this.onStorage)
        // The bundled library also uses capture and emits restored TTFB
        // synchronously. Reset the visit and refresh consent before that runs.
        window.addEventListener("pageshow", this.onPageShow, true)
        window.addEventListener("pagehide", this.onPageHide)
      }
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", this.onVisibilityChange)
      }
    }
    return () => {
      this.connections--
      if (this.connections === 0) {
        if (typeof window !== "undefined") {
          window.removeEventListener("storage", this.onStorage)
          window.removeEventListener("pageshow", this.onPageShow, true)
          window.removeEventListener("pagehide", this.onPageHide)
        }
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", this.onVisibilityChange)
        }
        this.unsubscribeConsent?.()
        this.unsubscribeConsent = null
        this.cancelReports()
      }
    }
  }

  private storage(): Pick<Storage, "getItem" | "setItem"> | undefined {
    try {
      return (
        this.dependencies.storage ??
        (typeof window !== "undefined" ? window.localStorage : undefined)
      )
    } catch {
      // Accessing the property itself can throw in a restricted browsing context.
      return undefined
    }
  }

  private perfNow(): number {
    if (this.dependencies.perfNow) return this.dependencies.perfNow()
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : 0
  }

  private readSettingsFromStorage(): WebVitalsSettings | null {
    const storage = this.storage()
    if (!storage) return null
    try {
      return settingsFrom(JSON.parse(storage.getItem(WEB_VITALS_STORAGE_KEY) ?? "null"))
    } catch {
      return settingsFrom(null)
    }
  }

  private loadSettings(firstConnect = false): void {
    this.applySettings(this.readSettingsFromStorage() ?? settingsFrom(null), firstConnect)
  }

  private onConsentChange = (): void => {
    this.cancelReports()
    const forget = (visit: VisitState) => {
      visit.reportedMetrics = {}
      visit.lastReportedRevision = 0
    }
    if (this.hardVisit) forget(this.hardVisit)
    this.softVisits.forEach(forget)
  }

  private onStorage = (event: StorageEvent): void => {
    if (event.key === BEHAVIOR_TELEMETRY_STORAGE_KEY || event.key === null) this.onConsentChange()
    if (event.key === WEB_VITALS_STORAGE_KEY || event.key === null) this.loadSettings()
  }

  private onVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      this.flushDirtyVisitSummaries()
    }
  }

  private onPageHide = (): void => {
    this.flushDirtyVisitSummaries()
  }

  private onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted) return
    this.cancelReports()
    // Re-read cross-tab consent synchronously on BFCache restore before any
    // restored vital callback can fire (audit UI13).
    this.loadSettings()
    this.hardVisit = null
    this.softVisits.clear()
    this.preEnableSoftNavIds.clear()
    this.requireSoftNavigationTime = false
    this.lastObservedCls.clear()
    this.clsBaseline.clear()
    this.pausedRanges = []
    this.pausedAtPerfMs = null
    this.context = (this.dependencies.context ?? documentContext)()
    this.publish({ metrics: {}, pageLoadKind: "bfcache", delivery: {}, softNavigations: [] })
  }

  updateSettings = (patch: Partial<WebVitalsSettings>): void => {
    const settings = settingsFrom({ ...this.snapshot.settings, ...patch })
    // Always apply an opt-out even when persistent storage is unavailable.
    // The session still works; a new document fails closed when it cannot read.
    let persistenceError = false
    try {
      const storage = this.storage()
      if (!storage) persistenceError = true
      else storage.setItem(WEB_VITALS_STORAGE_KEY, JSON.stringify(settings))
    } catch {
      persistenceError = true
    }
    this.publish({ persistenceError })
    this.applySettings(settings)
  }

  private applySettings(settings: WebVitalsSettings, firstConnect = false): void {
    const previous = this.snapshot.settings
    const nowPerf = this.perfNow()
    if (!previous.enabled && settings.enabled) {
      if (this.pausedAtPerfMs !== null && nowPerf >= this.pausedAtPerfMs) {
        this.pausedRanges.push({ start: this.pausedAtPerfMs, end: nowPerf })
        if (this.pausedRanges.length > 64) this.pausedRanges.shift()
      }
      this.pausedAtPerfMs = null
      // Persisted opt-in covers buffered initial observations before hydration.
      this.enabledSincePerfMs = firstConnect ? 0 : nowPerf
      if (this.hasBeenEnabledBefore) {
        this.clsBaseline = new Map(this.lastObservedCls)
        this.hardVisit = null
        this.softVisits.clear()
      } else {
        for (const [key, value] of this.lastObservedCls) {
          this.clsBaseline.set(key, value)
        }
      }
      this.hasBeenEnabledBefore = true
    } else if (previous.enabled && !settings.enabled) {
      for (const key of this.softVisits.keys()) this.excludeSoftNavigation(key)
      this.pausedAtPerfMs = nowPerf
      this.enabledSincePerfMs = null
      this.clsBaseline = new Map(this.lastObservedCls)
    }

    const kept = (metrics: Partial<Record<WebVitalName, WebVitalRecord>>) =>
      Object.fromEntries(
        Object.entries(metrics).filter(
          ([name]) => settings.enabled && settings.metrics[name as WebVitalName]
        )
      ) as Partial<Record<WebVitalName, WebVitalRecord>>

    const nextDelivery = { ...this.snapshot.delivery }
    for (const name of WEB_VITAL_NAMES) {
      if (!settings.enabled || !settings.reporting || !settings.metrics[name]) {
        this.sends.get(name)?.abort()
        this.sends.delete(name)
        delete nextDelivery[name]
      }
    }
    const disabledMetric = WEB_VITAL_NAMES.some(
      (name) => previous.metrics[name] && !settings.metrics[name]
    )
    if (!settings.enabled || !settings.reporting || disabledMetric) {
      this.visitSendController?.abort()
      this.visitSendController = null
    }
    const filterVisit = (visit: VisitState) => {
      visit.metrics = kept(visit.metrics)
      visit.reportedMetrics = settings.reporting ? kept(visit.reportedMetrics) : {}
      if (!settings.enabled || !settings.reporting) visit.lastReportedRevision = 0
    }
    this.softVisits.forEach(filterVisit)
    if (this.hardVisit) filterVisit(this.hardVisit)

    this.publish({
      settings,
      metrics: kept(this.snapshot.metrics),
      delivery: nextDelivery,
      softNavigations: this.visibleSoftVisits(settings),
    })
  }

  markStarted = (): void => {
    this.publish({ started: true, error: false })
  }
  markError = (): void => {
    this.cancelReports()
    this.publish({ error: true })
  }

  private excludeSoftNavigation(key: string): void {
    this.preEnableSoftNavIds.add(key)
    if (this.preEnableSoftNavIds.size > SOFT_VISIT_IDENTITY_LIMIT) {
      this.preEnableSoftNavIds.delete(this.preEnableSoftNavIds.keys().next().value!)
      // After eviction an untimed callback may belong to an excluded visit.
      this.requireSoftNavigationTime = true
    }
  }

  private observeCls(key: string, value: number): void {
    this.lastObservedCls.set(key, Math.max(this.lastObservedCls.get(key) ?? 0, value))
    if (this.lastObservedCls.size > SOFT_VISIT_IDENTITY_LIMIT) {
      // Keep document baselines and discard the oldest in-app navigation.
      for (const oldest of this.lastObservedCls.keys()) {
        if (!oldest.startsWith("soft:")) continue
        this.lastObservedCls.delete(oldest)
        this.clsBaseline.delete(oldest)
        break
      }
    }
  }

  ingest = (input: unknown): void => {
    if (!this.connections || this.snapshot.error || !input || typeof input !== "object") return
    const raw = input as Record<string, unknown>

    // On BFCache restore, sync full WebVitals settings from storage even if
    // web-vitals' capture-phase pageshow listener ran ahead of ours (audit UI13).
    if (raw.navigationType === BFCACHE_NAVIGATION_TYPE) {
      const latest = this.readSettingsFromStorage()
      if (latest && !settingsEqual(latest, this.snapshot.settings)) {
        this.applySettings(latest)
      }
    }

    const name = raw.name as WebVitalName
    if (!WEB_VITAL_NAMES.includes(name)) return
    if (
      typeof raw.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(raw.id) ||
      typeof raw.value !== "number" ||
      !Number.isFinite(raw.value) ||
      raw.value < 0 ||
      typeof raw.delta !== "number" ||
      !Number.isFinite(raw.delta) ||
      !["good", "needs-improvement", "poor"].includes(String(raw.rating)) ||
      typeof raw.navigationType !== "string" ||
      !NAVIGATION_TYPES.has(raw.navigationType)
    ) {
      return
    }

    const navigationKind: WebVitalNavigationKind =
      raw.navigationType === SOFT_NAVIGATION_TYPE
        ? "soft"
        : raw.navigationType === BFCACHE_NAVIGATION_TYPE
          ? "bfcache"
          : "hard"
    const softKey =
      navigationKind === "soft" &&
      (typeof raw.navigationId === "string" || typeof raw.navigationId === "number")
        ? String(raw.navigationId)
        : ""
    const clsScopeKey = navigationKind === "soft" ? `soft:${softKey}` : navigationKind

    const { settings } = this.snapshot
    if (navigationKind === "soft") {
      if (!SOFT_NAVIGATION_VITALS.includes(name) || !BROWSER_NAVIGATION_ID.test(softKey)) return
      if (!settings.enabled) {
        // Excluded visits never need per-metric baselines.
        this.excludeSoftNavigation(softKey)
        return
      }
    }
    if (!settings.enabled || !settings.metrics[name]) {
      if (name === "CLS") {
        this.observeCls(clsScopeKey, raw.value)
        this.clsBaseline.set(clsScopeKey, this.lastObservedCls.get(clsScopeKey)!)
      }
      return
    }

    // Reject soft navigations that occurred before collection was enabled (audit UI13).
    if (navigationKind === "soft") {
      if (this.preEnableSoftNavIds.has(softKey)) return
      if (
        this.enabledSincePerfMs !== null &&
        (this.enabledSincePerfMs > 0 || this.requireSoftNavigationTime) &&
        !this.softVisits.has(softKey)
      ) {
        // Real Next/web-vitals soft FCP carries `entries: []` and puts the
        // navigation instant in `navigationStartTime`; check it first.
        const navStart = raw.navigationStartTime
        if (typeof navStart === "number" && Number.isFinite(navStart) && navStart > 0) {
          if (navStart < this.enabledSincePerfMs) {
            this.excludeSoftNavigation(softKey)
            return
          }
        } else {
          if (this.requireSoftNavigationTime) return
          const entries = extractEntries(raw)
          const timed = entries.filter(
            (entry) => typeof entry.startTime === "number" && Number.isFinite(entry.startTime)
          )
          if (
            timed.length > 0 &&
            timed.every((entry) => (entry.startTime as number) < this.enabledSincePerfMs!)
          ) {
            this.excludeSoftNavigation(softKey)
            return
          }
        }
      }
    }

    // Filter CLS strictly to shifts inside active collection windows (audit UI13).
    let effectiveValue = raw.value
    let effectiveDelta = raw.delta
    let effectiveRating = raw.rating as WebVitalRecord["rating"]
    if (name === "CLS") {
      this.observeCls(clsScopeKey, raw.value)
      const entries = extractEntries(raw)
      const activeFromEntries =
        this.enabledSincePerfMs !== null && this.enabledSincePerfMs > 0
          ? computeActiveWindowCls(entries, this.enabledSincePerfMs, this.pausedRanges)
          : null
      if (activeFromEntries !== null) {
        if (activeFromEntries <= 0 && raw.value > 0) return
        effectiveValue = activeFromEntries
        effectiveDelta = Math.min(raw.delta, effectiveValue)
        effectiveRating = clsRating(effectiveValue)
      } else {
        const baseline = this.clsBaseline.get(clsScopeKey) ?? 0
        if (baseline > 0) {
          effectiveValue = Math.max(0, Number((raw.value - baseline).toFixed(6)))
          if (effectiveValue <= 0) return
          effectiveDelta = Math.min(raw.delta, effectiveValue)
          effectiveRating = clsRating(effectiveValue)
        }
      }
    }

    const context = this.context ?? (this.dependencies.context ?? documentContext)()
    let visit: VisitState | null
    let isNewSoftVisit = false
    if (navigationKind === "soft") {
      const existing = this.softVisits.get(softKey)
      visit = existing ?? this.createSoftVisit(softKey, raw)
      isNewSoftVisit = !existing
    } else {
      visit = this.pageLoadVisit(context, raw.navigationType, navigationKind)
    }
    if (!visit) return

    if (isNewSoftVisit) {
      this.flushDirtyVisitSummaries(visit.visitId)
    }

    // The hook has no effect cleanup: Strict Mode can create two observers
    // with different random IDs for the same visit. Canonicalize the visit's
    // metric identity and coalesce identical readings. BFCache starts a new
    // visit in onPageShow before the library emits its restored measurements.
    const fingerprint = `${raw.navigationType}:${effectiveValue}:${effectiveDelta}`
    if (visit.fingerprints.get(name) === fingerprint) return
    visit.fingerprints.set(name, fingerprint)
    const id = visit.metricIds.get(name) ?? raw.id
    visit.metricIds.set(name, id)
    const interactionPhase = extractSlowInpPhase(raw)
    const metric: WebVitalRecord = {
      name,
      id,
      value: effectiveValue,
      delta: effectiveDelta,
      rating: effectiveRating,
      navigationType: raw.navigationType,
      navigationKind,
      visitId: visit.visitId,
      route: visit.route,
      runtime: context.runtime,
      appVersion: context.appVersion,
      observedAt: (this.dependencies.now ?? Date.now)(),
      ...(interactionPhase ? { interactionPhase } : {}),
    }
    visit.metrics[name] = metric
    // Local readings stay visible but can never enter a reportable revision.
    if (settings.reporting) {
      visit.reportedMetrics[name] = metric
      visit.revision += 1
    }

    // Receipt proves support even if an engine omits a supportedEntryTypes entry.
    const supported = [...new Set([...(this.snapshot.supported ?? []), name])]
    if (navigationKind !== "soft") {
      this.publish({
        metrics: { ...visit.metrics },
        pageLoadKind: navigationKind,
        supported,
      })
    } else {
      this.publish({
        softNavigations: this.visibleSoftVisits(settings),
        supported,
        softNavigationSupported: true,
      })
    }

    if (!settings.reporting) return
    // If this visit was already reported earlier (e.g. late CLS/INP arriving
    // after a subsequent navigation), emit an updated revision with the same visitId.
    if (visit.lastReportedRevision > 0 && visit.revision > visit.lastReportedRevision) {
      this.sendVisitSummary(visit)
    }
    let controller = this.sends.get(name)
    if (!controller) {
      controller = new AbortController()
      this.sends.set(name, controller)
    }
    const signal = controller.signal
    const send = this.dependencies.report ?? reportMetric
    const trackPageLoadReceipt = navigationKind !== "soft"
    const seq = trackPageLoadReceipt ? (this.deliverySeq.get(name) ?? 0) + 1 : 0
    if (trackPageLoadReceipt) {
      this.deliverySeq.set(name, seq)
      this.publish({
        delivery: {
          ...this.snapshot.delivery,
          [name]: {
            status: "pending",
            delivered: [],
            failed: [],
            updatedAt: (this.dependencies.now ?? Date.now)(),
          },
        },
      })
    }
    void send(metric, { signal })
      .then((result) => {
        if (!trackPageLoadReceipt || signal.aborted || this.deliverySeq.get(name) !== seq) return
        const receipt = normalizeDeliveryReceipt(result, (this.dependencies.now ?? Date.now)())
        this.publish({
          delivery: { ...this.snapshot.delivery, [name]: receipt },
        })
      })
      .catch(() => {
        if (!trackPageLoadReceipt || signal.aborted || this.deliverySeq.get(name) !== seq) return
        this.publish({
          delivery: {
            ...this.snapshot.delivery,
            [name]: {
              status: "failed",
              delivered: [],
              failed: ["reported"],
              updatedAt: (this.dependencies.now ?? Date.now)(),
            },
          },
        })
      })
  }

  private visibleSoftVisits(settings: WebVitalsSettings): WebVitalSoftVisit[] {
    if (!settings.enabled) return []
    return [...this.softVisits.values()]
      .sort((a, b) => {
        if (a.navigationStartTime !== null && b.navigationStartTime !== null) {
          if (a.navigationStartTime !== b.navigationStartTime) {
            return b.navigationStartTime - a.navigationStartTime
          }
        }
        return b.order - a.order
      })
      .map((visit) => ({
        visitId: visit.visitId,
        route: visit.route,
        metrics: Object.fromEntries(
          Object.entries(visit.metrics).filter(([name]) => settings.metrics[name as WebVitalName])
        ) as Partial<Record<WebVitalName, WebVitalRecord>>,
      }))
      .filter((visit) => Object.keys(visit.metrics).length > 0)
      .slice(0, SOFT_VISIT_LIMIT)
  }

  private pageLoadVisit(
    context: Pick<WebVitalRecord, "route">,
    navigationType: string,
    navigationKind: "hard" | "bfcache"
  ): VisitState {
    if (this.hardVisit && this.hardVisit.navigationKind !== navigationKind) {
      this.hardVisit = null
    }
    this.hardVisit ??= {
      visitId: (this.dependencies.visitId ?? nanoid)(),
      order: ++this.visitOrder,
      navigationStartTime: null,
      // The page load keeps the document's initial route through SPA changes.
      route: toReportableRoute(context.route),
      navigationType,
      navigationKind,
      revision: 0,
      lastReportedRevision: 0,
      cleared: false,
      metrics: {},
      reportedMetrics: {},
      fingerprints: new Map(),
      metricIds: new Map(),
    }
    return this.hardVisit
  }

  /** Create identity state for a new in-app navigation, independent of the 5-item UI cap. */
  private createSoftVisit(key: string, raw: Record<string, unknown>): VisitState {
    const navStart =
      typeof raw.navigationStartTime === "number" &&
      Number.isFinite(raw.navigationStartTime) &&
      raw.navigationStartTime > 0
        ? raw.navigationStartTime
        : null
    const visit: VisitState = {
      visitId: (this.dependencies.visitId ?? nanoid)(),
      order: ++this.visitOrder,
      navigationStartTime: navStart,
      route: softNavigationRoute(raw.navigationURL),
      navigationType: SOFT_NAVIGATION_TYPE,
      navigationKind: "soft",
      revision: 0,
      lastReportedRevision: 0,
      cleared: false,
      metrics: {},
      reportedMetrics: {},
      fingerprints: new Map(),
      metricIds: new Map(),
    }
    this.softVisits.set(key, visit)
    if (this.softVisits.size > SOFT_VISIT_IDENTITY_LIMIT) {
      const oldest = this.softVisits.keys().next().value!
      this.softVisits.delete(oldest)
      this.lastObservedCls.delete(`soft:${oldest}`)
      this.clsBaseline.delete(`soft:${oldest}`)
    }
    return visit
  }

  private flushDirtyVisitSummaries(excludeVisitId?: string): void {
    if (!this.snapshot.settings.enabled || !this.snapshot.settings.reporting) return
    const candidates: VisitState[] = []
    if (this.hardVisit) candidates.push(this.hardVisit)
    for (const visit of this.softVisits.values()) candidates.push(visit)
    for (const visit of candidates) {
      if (visit.visitId === excludeVisitId || visit.cleared) continue
      if (visit.revision > visit.lastReportedRevision) {
        this.sendVisitSummary(visit)
      }
    }
  }

  private sendVisitSummary(visit: VisitState): void {
    if (!this.snapshot.settings.enabled || !this.snapshot.settings.reporting || visit.cleared)
      return
    const context = this.context ?? (this.dependencies.context ?? documentContext)()
    const source = visit.reportedMetrics
    const measured = WEB_VITAL_NAMES.filter((name) => source[name] !== undefined)
    if (measured.length === 0) return
    visit.lastReportedRevision = visit.revision
    const summary: WebVitalVisitSummary = {
      visitId: visit.visitId,
      revision: visit.revision,
      route: visit.route,
      navigationType: visit.navigationType,
      navigationKind: visit.navigationKind,
      runtime: context.runtime,
      appVersion: context.appVersion,
      softNavigationSupported: this.snapshot.softNavigationSupported === true,
      supportedMetrics: [...(this.snapshot.supported ?? [])].sort().join(","),
      measuredMetrics: measured.join(","),
      ...(source.LCP ? { lcpMs: source.LCP.value } : {}),
      ...(source.INP ? { inpMs: source.INP.value } : {}),
      ...(source.CLS ? { cls: source.CLS.value } : {}),
      ...(source.FCP ? { fcpMs: source.FCP.value } : {}),
      ...(source.TTFB ? { ttfbMs: source.TTFB.value } : {}),
    }
    if (!this.visitSendController) {
      this.visitSendController = new AbortController()
    }
    const signal = this.visitSendController.signal
    const sendVisit = this.dependencies.reportVisit ?? reportVisitSummary
    void sendVisit(summary, { signal }).catch(() => {
      /* Diagnostics must not interrupt rendering. */
    })
  }

  clear = (): void => {
    this.cancelReports()
    // Keep the bounded dedupe fingerprints: a replay cannot undo Clear.
    // Mark cleared visits so late callbacks never send truncated visit summaries.
    for (const visit of this.softVisits.values()) {
      visit.metrics = {}
      visit.cleared = true
    }
    if (this.hardVisit) {
      this.hardVisit.metrics = {}
      this.hardVisit.cleared = true
    }
    this.publish({ metrics: {}, delivery: {}, softNavigations: [] })
  }

  private cancelReports(): void {
    for (const controller of this.sends.values()) controller.abort()
    this.sends.clear()
    this.visitSendController?.abort()
    this.visitSendController = null
    // Drop any in-flight `"pending"` receipts so cards never stick on "Sending" (audit UI06).
    const nextDelivery: Partial<Record<WebVitalName, WebVitalDeliveryReceipt>> = {}
    let changed = false
    for (const [name, receipt] of Object.entries(this.snapshot.delivery)) {
      if (receipt?.status === "pending") {
        changed = true
      } else if (receipt) {
        nextDelivery[name as WebVitalName] = receipt
      }
    }
    if (changed) this.publish({ delivery: nextDelivery })
  }

  private publish(patch: Partial<WebVitalsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }
}

async function reportMetric(
  metric: WebVitalRecord,
  options: { signal: AbortSignal }
): Promise<WebVitalReportResult> {
  if (typeof window !== "undefined" && !options.signal.aborted) {
    const mod = await import("@/lib/telemetry/web-vitals")
    if (options.signal.aborted) return { delivered: [], failed: [], skippedReason: "aborted" }
    return typeof mod.reportWebVitalDelivery === "function"
      ? mod.reportWebVitalDelivery(metric, options)
      : mod.reportWebVital(metric, options)
  }
  return { delivered: [], failed: [], skippedReason: "aborted" }
}

async function reportVisitSummary(
  summary: WebVitalVisitSummary,
  options: { signal: AbortSignal }
): Promise<BehaviorEventDeliveryResult> {
  if (typeof window !== "undefined" && !options.signal.aborted) {
    const { trackEventDelivery } = await import("@/lib/telemetry/events/track-event")
    if (options.signal.aborted) return { delivered: [], failed: [], skippedReason: "aborted" }
    return trackEventDelivery("app.web_vital_visit", summary, {
      signal: options.signal,
      flushImmediately: true,
      samplingKey: summary.visitId,
    })
  }
  return { delivered: [], failed: [], skippedReason: "aborted" }
}

export function createWebVitalsStore(dependencies: Dependencies = {}): WebVitalsStore {
  return new WebVitalsStore(dependencies)
}

export const webVitalsStore = createWebVitalsStore()
