import { measureRange, PERF_NAMESPACE } from "./perf-marker"

/**
 * Timing for the coding daily-driver budgets (ADR-0268 §14): boot, the
 * composer becoming usable, and the segments of a send between admission and
 * dispatch. Every entry is a User Timing measure under the shared
 * `workflow-ai:` namespace, so DevTools, the renderer collector and the replay
 * harness (`scripts/bench/coding-replay/`) read the same instants.
 *
 * `boot:` and `app:` measures stay on the global timeline (a handful per page
 * load). `chat:` measures are drained by the renderer collector into its
 * bounded per-name history, like the turn phases.
 */
export const APP_TIMING_MEASURES = {
  /** Wall-clock time a boot milestone's loader was on screen. */
  bootMilestone: (milestone: string) => `boot:${milestone}`,
  /** One read-only recovery probe (ADR-0260), run before the app mounts. */
  recoveryProbe: (subsystem: string) => `boot:recovery:${subsystem}`,
  /** Recording one recovery probe's outcome with the native controller. */
  recoveryCheckpoint: (subsystem: string) => `boot:recovery-checkpoint:${subsystem}`,
  /** Navigation start → the first chat composer accepted input. */
  composerReady: "app:composer-ready",
  /** One segment of a send between admission and dispatch. */
  dispatchSegment: (segment: string) => `chat:dispatch:${segment}`,
} as const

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

/**
 * The first chat composer of this page load is ready for input. Written once
 * per document as a measure from navigation start, the instant a warm or cold
 * start is judged by.
 */
export function markComposerReady(): void {
  if (composerReadyMarked) return
  composerReadyMarked = true
  measureSpan(APP_TIMING_MEASURES.composerReady, 0)
}

export function __resetAppTimingForTesting(): void {
  composerReadyMarked = false
}
