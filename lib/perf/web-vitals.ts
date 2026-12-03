import { APP_VERSION } from "@/lib/app-version"
import { nanoid } from "nanoid"
import { detectPlatform } from "@/lib/platform/detect"
import { toReportableRoute } from "@/lib/telemetry/reportable-route"
import {
  BEHAVIOR_TELEMETRY_STORAGE_KEY,
  subscribeBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"

/** The metrics Next's `useReportWebVitals` actually subscribes to. */
export const WEB_VITAL_NAMES = ["LCP", "INP", "CLS", "FCP", "TTFB"] as const
export type WebVitalName = (typeof WEB_VITAL_NAMES)[number]
/**
 * Next reports these again for each in-app navigation (`reportSoftNavs`) where
 * the browser exposes soft navigations; TTFB belongs to the page load only.
 */
export const SOFT_NAVIGATION_VITALS: readonly WebVitalName[] = ["LCP", "INP", "CLS", "FCP"]
/** In-app navigations kept on screen, newest first. */
export const SOFT_VISIT_LIMIT = 5
export const WEB_VITALS_STORAGE_KEY = "cognia-web-vitals-v1"

/** `hard`: the page load or a BFCache restore. `soft`: one in-app navigation. */
export type WebVitalNavigationKind = "hard" | "soft"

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
  /** One visit (the page load, or one in-app navigation); generated here, never the browser's id. */
  visitId: string
  route: string
  runtime: string
  appVersion: string
  observedAt: number
}

/** One in-app navigation's measurements, apart from the page load's. */
export interface WebVitalSoftVisit {
  visitId: string
  /** The route the navigation landed on, captured when it was first measured. */
  route: string
  metrics: Partial<Record<WebVitalName, WebVitalRecord>>
}

export interface WebVitalsSnapshot {
  settings: WebVitalsSettings
  /** The page load's measurements. */
  metrics: Partial<Record<WebVitalName, WebVitalRecord>>
  /** In-app navigations, newest first, at most `SOFT_VISIT_LIMIT`. */
  softNavigations: WebVitalSoftVisit[]
  supported: WebVitalName[] | null
  /** Whether this browser reports soft navigations; `null` before connecting. */
  softNavigationSupported: boolean | null
  started: boolean
  error: boolean
  persistenceError: boolean
}

interface Dependencies {
  storage?: Pick<Storage, "getItem" | "setItem">
  supportedEntryTypes?: () => readonly string[]
  supportsInteractionId?: () => boolean
  supportsSoftNavigations?: (entryTypes: readonly string[]) => boolean
  context?: () => Pick<WebVitalRecord, "route" | "runtime" | "appVersion">
  report?: (metric: WebVitalRecord, options: { signal: AbortSignal }) => Promise<boolean>
  now?: () => number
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
const NAVIGATION_TYPES = new Set([
  "navigate",
  "reload",
  "back-forward",
  "back-forward-cache",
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

/** Canonical identity and dedupe state of one visit's measurements. */
interface VisitState {
  visitId: string
  route: string
  fingerprints: Map<WebVitalName, string>
  metricIds: Map<WebVitalName, string>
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
    route: typeof window === "undefined" ? "other" : window.location.pathname,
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

/**
 * A document summary, not interval samples: one record per metric for the
 * page load, and the same for each of the last `SOFT_VISIT_LIMIT` in-app
 * navigations, kept apart so a slow navigation never folds into the page load
 * (audit A07).
 */
export class WebVitalsStore {
  private snapshot: WebVitalsSnapshot = SERVER_SNAPSHOT
  private listeners = new Set<() => void>()
  private connections = 0
  private context: Pick<WebVitalRecord, "route" | "runtime" | "appVersion"> | null = null
  private hardVisit: VisitState | null = null
  /** Keyed by the browser's navigation id, oldest first. */
  private softVisits = new Map<string, VisitState>()
  private sends = new Map<WebVitalName, AbortController>()
  private unsubscribeConsent: (() => void) | null = null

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
      this.context ??= (this.dependencies.context ?? documentContext)()
      this.loadSettings()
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
      this.unsubscribeConsent = subscribeBehaviorTelemetrySettings(() => this.cancelReports())
      if (typeof window !== "undefined") {
        window.addEventListener("storage", this.onStorage)
        // The bundled library also uses capture and emits restored TTFB
        // synchronously. Reset the visit before that callback runs.
        window.addEventListener("pageshow", this.onPageShow, true)
      }
    }
    return () => {
      this.connections--
      if (this.connections === 0) {
        if (typeof window !== "undefined") {
          window.removeEventListener("storage", this.onStorage)
          window.removeEventListener("pageshow", this.onPageShow, true)
        }
        this.unsubscribeConsent?.()
        this.unsubscribeConsent = null
        this.cancelReports()
      }
    }
  }

  private storage(): Pick<Storage, "getItem" | "setItem"> | undefined {
    return (
      this.dependencies.storage ?? (typeof window !== "undefined" ? window.localStorage : undefined)
    )
  }

  private loadSettings(): void {
    try {
      this.applySettings(
        settingsFrom(JSON.parse(this.storage()?.getItem(WEB_VITALS_STORAGE_KEY) ?? "null"))
      )
    } catch {
      this.applySettings(settingsFrom(null))
    }
  }

  private onStorage = (event: StorageEvent): void => {
    if (event.key === BEHAVIOR_TELEMETRY_STORAGE_KEY || event.key === null) this.cancelReports()
    if (event.key === WEB_VITALS_STORAGE_KEY || event.key === null) this.loadSettings()
  }

  private onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted) return
    this.cancelReports()
    this.hardVisit = null
    this.softVisits.clear()
    this.context = (this.dependencies.context ?? documentContext)()
    this.publish({ metrics: {}, softNavigations: [] })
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

  private applySettings(settings: WebVitalsSettings): void {
    const kept = (metrics: Partial<Record<WebVitalName, WebVitalRecord>>) =>
      Object.fromEntries(
        Object.entries(metrics).filter(
          ([name]) => settings.enabled && settings.metrics[name as WebVitalName]
        )
      ) as Partial<Record<WebVitalName, WebVitalRecord>>
    for (const name of WEB_VITAL_NAMES) {
      if (!settings.enabled || !settings.reporting || !settings.metrics[name]) {
        this.sends.get(name)?.abort()
        this.sends.delete(name)
      }
    }
    this.publish({
      settings,
      metrics: kept(this.snapshot.metrics),
      softNavigations: this.snapshot.softNavigations
        .map((visit) => ({ ...visit, metrics: kept(visit.metrics) }))
        .filter((visit) => Object.keys(visit.metrics).length > 0),
    })
  }

  markStarted = (): void => {
    this.publish({ started: true, error: false })
  }
  markError = (): void => {
    this.cancelReports()
    this.publish({ error: true })
  }

  ingest = (input: unknown): void => {
    const { settings } = this.snapshot
    if (
      !this.connections ||
      !settings.enabled ||
      this.snapshot.error ||
      !input ||
      typeof input !== "object"
    )
      return
    const raw = input as Record<string, unknown>
    const name = raw.name as WebVitalName
    if (!WEB_VITAL_NAMES.includes(name) || !settings.metrics[name]) return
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
    )
      return
    const navigationKind: WebVitalNavigationKind =
      raw.navigationType === SOFT_NAVIGATION_TYPE ? "soft" : "hard"
    const context = this.context ?? (this.dependencies.context ?? documentContext)()
    const visit =
      navigationKind === "soft" ? this.softVisit(name, raw) : this.pageLoadVisit(context)
    if (!visit) return
    // The hook has no effect cleanup: Strict Mode can create two observers
    // with different random IDs for the same visit. Canonicalize the visit's
    // metric identity and coalesce identical readings. BFCache starts a new
    // visit in onPageShow before the library emits its restored measurements.
    const fingerprint = `${raw.navigationType}:${raw.value}:${raw.delta}`
    if (visit.fingerprints.get(name) === fingerprint) return
    visit.fingerprints.set(name, fingerprint)
    const id = visit.metricIds.get(name) ?? raw.id
    visit.metricIds.set(name, id)
    const metric: WebVitalRecord = {
      name,
      id,
      value: raw.value,
      delta: raw.delta,
      rating: raw.rating as WebVitalRecord["rating"],
      navigationType: raw.navigationType,
      navigationKind,
      visitId: visit.visitId,
      route: visit.route,
      runtime: context.runtime,
      appVersion: context.appVersion,
      observedAt: (this.dependencies.now ?? Date.now)(),
    }
    // Receipt proves support even if an engine omits a supportedEntryTypes entry.
    const supported = [...new Set([...(this.snapshot.supported ?? []), name])]
    if (navigationKind === "hard") {
      this.publish({ metrics: { ...this.snapshot.metrics, [name]: metric }, supported })
    } else {
      const previous = this.snapshot.softNavigations.find(
        (entry) => entry.visitId === visit.visitId
      )
      const updated: WebVitalSoftVisit = {
        visitId: visit.visitId,
        route: visit.route,
        metrics: { ...previous?.metrics, [name]: metric },
      }
      const live = new Set([...this.softVisits.values()].map((entry) => entry.visitId))
      this.publish({
        softNavigations: [
          updated,
          ...this.snapshot.softNavigations.filter(
            (entry) => entry.visitId !== visit.visitId && live.has(entry.visitId)
          ),
        ],
        supported,
        softNavigationSupported: true,
      })
    }
    if (!settings.reporting) return
    let controller = this.sends.get(name)
    if (!controller) {
      controller = new AbortController()
      this.sends.set(name, controller)
    }
    const signal = controller.signal
    const send = this.dependencies.report ?? reportMetric
    void send(metric, { signal }).catch(() => {
      /* Diagnostics must not interrupt rendering. */
    })
  }

  private pageLoadVisit(context: Pick<WebVitalRecord, "route">): VisitState {
    this.hardVisit ??= {
      visitId: (this.dependencies.visitId ?? nanoid)(),
      // The page load keeps the document's initial route through SPA changes.
      route: toReportableRoute(context.route),
      fingerprints: new Map(),
      metricIds: new Map(),
    }
    return this.hardVisit
  }

  /** The in-app navigation a sample belongs to, by the browser's navigation id. */
  private softVisit(name: WebVitalName, raw: Record<string, unknown>): VisitState | null {
    if (!SOFT_NAVIGATION_VITALS.includes(name)) return null
    const key =
      typeof raw.navigationId === "string" || typeof raw.navigationId === "number"
        ? String(raw.navigationId)
        : ""
    if (!BROWSER_NAVIGATION_ID.test(key)) return null
    const existing = this.softVisits.get(key)
    if (existing) return existing
    const visit: VisitState = {
      visitId: (this.dependencies.visitId ?? nanoid)(),
      route: softNavigationRoute(raw.navigationURL),
      fingerprints: new Map(),
      metricIds: new Map(),
    }
    this.softVisits.set(key, visit)
    if (this.softVisits.size > SOFT_VISIT_LIMIT) {
      this.softVisits.delete(this.softVisits.keys().next().value as string)
    }
    return visit
  }

  clear = (): void => {
    this.cancelReports()
    // Keep the bounded dedupe fingerprints: a replay cannot undo Clear.
    this.publish({ metrics: {}, softNavigations: [] })
  }

  private cancelReports(): void {
    for (const controller of this.sends.values()) controller.abort()
    this.sends.clear()
  }

  private publish(patch: Partial<WebVitalsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }
}

async function reportMetric(
  metric: WebVitalRecord,
  options: { signal: AbortSignal }
): Promise<boolean> {
  const { reportWebVital } = await import("@/lib/telemetry/web-vitals")
  if (options.signal.aborted) return false
  return reportWebVital(metric, options)
}

export function createWebVitalsStore(dependencies: Dependencies = {}): WebVitalsStore {
  return new WebVitalsStore(dependencies)
}

export const webVitalsStore = createWebVitalsStore()
