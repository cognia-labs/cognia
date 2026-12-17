import { measureRange, PERF_NAMESPACE } from "./perf-marker"
import { detectPlatform } from "@/lib/platform/detect"
import { toReportableRoute } from "@/lib/telemetry/reportable-route"

/**
 * Timing for the coding daily-driver budgets (ADR-0268 §14) and cross-shell
 * startup reporting (audit UI09, N3): boot milestones, the composer becoming
 * usable on chat landing routes, and the segments of a send between admission
 * and dispatch.
 */
export const APP_TIMING_MEASURES = {
  /** Wall-clock time a boot milestone's loader was on screen. */
  bootMilestone: (milestone: string) => `boot:${milestone}`,
  /** Time waiting on the full locale catalog after account and settings are ready. */
  catalogWait: "boot:catalog-wait",
  /** Wall-clock time a mobile-specific boot stage ran (audit UI09). */
  mobileBootStage: (stage: string) => `boot:mobile:${stage}`,
  /** One read-only recovery probe (ADR-0260), run before the app mounts. */
  recoveryProbe: (subsystem: string) => `boot:recovery:${subsystem}`,
  /** Recording one recovery probe's outcome with the native controller. */
  recoveryCheckpoint: (subsystem: string) => `boot:recovery-checkpoint:${subsystem}`,
  /** Navigation start → the first chat composer accepted input on a chat landing route. */
  composerReady: "app:composer-ready",
  /** One segment of a send between admission and dispatch. */
  dispatchSegment: (segment: string) => `chat:dispatch:${segment}`,
} as const

/** Routes where the chat composer is part of the initial landing screen (audit N3). */
const CHAT_LANDING_ROUTE = "/"

/** The full timeline name of a measure written here. */
export function appTimingEntryName(measure: string): string {
  return `${PERF_NAMESPACE}${measure}`
}

/** `performance.now()`, or `0` where there is no performance API. */
export function perfNow(): number {
  return typeof performance === "undefined" || typeof performance.now !== "function"
    ? 0
    : performance.now()
}

/**
 * The position on the performance timeline of an epoch-millisecond instant,
 * for owners that keep `Date.now()` stamps (the boot timeline). `null` when
 * the engine has no `timeOrigin` or the instant precedes it.
 */
export function epochToPerfTime(epochMs: number): number | null {
  if (typeof performance === "undefined" || typeof performance.timeOrigin !== "number") return null
  const relative = epochMs - performance.timeOrigin
  return relative >= 0 ? relative : null
}

/** Write a measure between two instants on the performance timeline. */
export function measureSpan(measure: string, startTime: number, endTime: number = perfNow()): void {
  if (!(endTime >= startTime) || startTime < 0) return
  measureRange(measure, startTime, endTime)
}

/** Write a measure between two epoch-millisecond instants. */
export function measureEpochSpan(measure: string, startedAt: number, endedAt: number): void {
  const start = epochToPerfTime(startedAt)
  const end = epochToPerfTime(endedAt)
  if (start === null || end === null) return
  measureSpan(measure, start, end)
}

/**
 * Time an async step as one measure, whether it resolves or throws. The
 * step's result and error pass through untouched.
 */
export async function timeAsync<T>(measure: string, step: () => Promise<T>): Promise<T> {
  const startedAt = perfNow()
  try {
    return await step()
  } finally {
    measureSpan(measure, startedAt)
  }
}

/**
 * Start timing a step whose end is signalled elsewhere; the returned
 * function writes the measure (call it once).
 */
export function startTiming(measure: string): () => void {
  const startedAt = perfNow()
  return () => measureSpan(measure, startedAt)
}

/** Start timing one dispatch segment; see {@link startTiming}. */
export function startDispatchSegment(segment: string): () => void {
  return startTiming(APP_TIMING_MEASURES.dispatchSegment(segment))
}

/** Time one dispatch segment of a send (`chat:dispatch:<segment>`). */
export function timeDispatchSegment<T>(segment: string, step: () => Promise<T>): Promise<T> {
  return timeAsync(APP_TIMING_MEASURES.dispatchSegment(segment), step)
}

let composerReadyMarked = false
let bootMeasuredEmitted = false
let mobileShellSettledMs: number | undefined
let initialLandingRoute: string | null =
  typeof window !== "undefined" && typeof window.location?.pathname === "string"
    ? toReportableRoute(window.location.pathname)
    : null
let hiddenDuringBoot = typeof document !== "undefined" && document.visibilityState === "hidden"

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!composerReadyMarked && document.visibilityState === "hidden") {
      hiddenDuringBoot = true
      if (mobileShellSettledMs !== undefined) {
        reportCrossShellBootMeasured({ durationMs: mobileShellSettledMs })
      }
    }
  })
}

function bootShell(): "browser" | "tauri-webview" | "capacitor-webview" {
  const platform = detectPlatform()
  if (platform === "tauri") return "tauri-webview"
  if (platform === "mobile") return "capacitor-webview"
  return "browser"
}

function bootLaunchKind(): "cold" | "warm" | "bfcache" | "reload" {
  if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
    const nav = performance.getEntriesByType("navigation")[0] as
      PerformanceNavigationTiming | undefined
    if (nav?.type === "reload") return "reload"
    if (nav?.type === "back_forward") return "warm"
  }
  return "cold"
}

/**
 * Report the unified cross-shell boot summary once per document (audit UI09).
 * Uses `app.boot.measured` through the existing consent-gated telemetry pipeline.
 */
export function reportCrossShellBootMeasured(
  options: {
    durationMs?: number
    firstInteractiveMs?: number
  } = {}
): void {
  if (bootMeasuredEmitted) return
  if (typeof window !== "undefined" || process.env.NODE_ENV !== "development") {
    bootMeasuredEmitted = true
    const now = perfNow()
    const durationMs = Math.max(0, Math.round(options.durationMs ?? now))
    const firstInteractiveMs =
      options.firstInteractiveMs !== undefined
        ? Math.max(0, Math.round(options.firstInteractiveMs))
        : undefined
    const initialRoute = initialLandingRoute ?? "/"
    void import("@/lib/telemetry/events/track-event")
      .then(({ trackEvent }) =>
        trackEvent("app.boot.measured", {
          shell: bootShell(),
          launchKind: bootLaunchKind(),
          clockSource: "js-time-origin",
          durationMs,
          ...(firstInteractiveMs !== undefined ? { firstInteractiveMs } : {}),
          hiddenDuringBoot,
          initialRoute,
        })
      )
      .catch(() => undefined)
  }
}

function expectsComposer() {
  return (
    !hiddenDuringBoot &&
    (initialLandingRoute === null || initialLandingRoute === CHAT_LANDING_ROUTE)
  )
}

/** Pairing can settle before the editor mounts. Keep the one summary for
 * interactive readiness until a hidden document can no longer qualify. */
export function markMobileShellSettled(): void {
  mobileShellSettledMs ??= perfNow()
  if (!expectsComposer()) reportCrossShellBootMeasured({ durationMs: mobileShellSettledMs })
}

/**
 * The first chat composer of this page load is ready for input. Written once
 * per document as a measure from navigation start ONLY when the document
 * initially landed on a chat route and stayed visible — landing on `/settings`
 * and navigating to chat minutes later must not inflate startup timing (audit N3).
 */
export function markComposerReady(): void {
  if (composerReadyMarked) return
  composerReadyMarked = true
  if (!expectsComposer()) return
  const readyAt = perfNow()
  measureSpan(APP_TIMING_MEASURES.composerReady, 0, readyAt)
  reportCrossShellBootMeasured({ durationMs: readyAt, firstInteractiveMs: readyAt })
}

export function __resetAppTimingForTesting(options?: {
  initialRoute?: string | null
  hiddenDuringBoot?: boolean
}): void {
  composerReadyMarked = false
  bootMeasuredEmitted = false
  mobileShellSettledMs = undefined
  initialLandingRoute =
    options && "initialRoute" in options
      ? (options.initialRoute ?? null)
      : typeof window !== "undefined" && typeof window.location?.pathname === "string"
        ? toReportableRoute(window.location.pathname)
        : null
  hiddenDuringBoot = options?.hiddenDuringBoot ?? false
}
