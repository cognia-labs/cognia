import { measureRange } from "./perf-marker"
import { detectPlatform } from "@/lib/platform/detect"
import { toReportableRoute } from "@/lib/telemetry/reportable-route"

/**
 * Bounded business-view readiness timer (audit UI03).
 *
 * Browser soft-navigation heuristics do not fire on same-URL pane switches,
 * search queries, Inbox data hydration, or visual workflow canvas opens. This
 * module provides one framework-free, low-cardinality readiness seam across
 * Browser, Tauri and Capacitor shells:
 *
 * - Writes `view:<viewKind>:<actionKind>` User Timing measures.
 * - Excludes spans that spent time in a hidden document (`lastHiddenAt`).
 * - Supersedes earlier in-flight operations on the same `(viewKind, actionKind)`.
 * - Emits optional `app.view.ready` behavior telemetry (fail-closed when off).
 */
export type BusinessViewKind = "chat" | "search" | "inbox" | "workflow"
export type BusinessViewOutcome = "ready" | "empty" | "error" | "cancelled"

interface ViewOutcomeCounts {
  success: number
  cancelled: number
  error: number
  missing: number
  total: number
}

export interface ViewReadinessSample {
  viewKind: BusinessViewKind
  actionKind: string
  outcome: BusinessViewOutcome
  durationMs: number
  route: string
  runtime: string
  hiddenDuringAttempt?: boolean
}

export interface ViewReadinessBeginOptions {
  /**
   * Optional instance/panel scope key so concurrent independent panels using
   * the same `(viewKind, actionKind)` do not cancel each other. Omit for
   * single-view replacement semantics.
   */
  scopeKey?: string
  /**
   * When true, settling after a background/foreground switch still reports the
   * sample (with `hiddenDuringAttempt: true`) instead of dropping it. Default
   * `false` preserves foreground-only paint-SLO semantics.
   */
  reportAfterHidden?: boolean
}

export interface ViewReadinessDependencies {
  now: () => number
  measure: (name: string, startTime: number, endTime: number) => void
  requestFrame: ((callback: () => void) => void) | null
  isHidden: () => boolean
  lastHiddenAt: () => number
  route: () => string
  runtime: () => string
  report: (sample: ViewReadinessSample) => void
}

interface ActiveViewOperation {
  token: number
  key: string
  viewKind: BusinessViewKind
  actionKind: string
  startedAt: number
  startedHidden: boolean
  route: string
  settled: boolean
  reportAfterHidden: boolean
}

function perfNow(): number {
  return typeof performance === "undefined" || typeof performance.now !== "function"
    ? 0
    : performance.now()
}

let documentHiddenAt = Number.NEGATIVE_INFINITY
if (typeof document !== "undefined") {
  if (document.visibilityState === "hidden") documentHiddenAt = perfNow()
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") documentHiddenAt = perfNow()
  })
}

function currentRuntime(): string {
  const platform = detectPlatform()
  if (platform === "mobile") {
    return typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)
      ? "capacitor-android"
      : "capacitor-ios"
  }
  return platform === "web" ? "browser" : platform
}

function defaultReport(sample: ViewReadinessSample): void {
  void import("@/lib/telemetry/events/track-event")
    .then(({ trackEvent }) => trackEvent("app.view.ready", sample))
    .catch(() => undefined)
}

const DEFAULT_DEPENDENCIES: ViewReadinessDependencies = {
  now: perfNow,
  measure: (name, startTime, endTime) => measureRange(name, startTime, endTime),
  requestFrame:
    typeof requestAnimationFrame === "function"
      ? (callback) => {
          requestAnimationFrame(() => callback())
        }
      : null,
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  lastHiddenAt: () => documentHiddenAt,
  route: () =>
    typeof window === "undefined" || typeof window.location?.pathname !== "string"
      ? "other"
      : toReportableRoute(window.location.pathname),
  runtime: currentRuntime,
  report: defaultReport,
}

export interface ViewReadinessHandle {
  /** Settle on the next paint frame once content is committed (or immediately for error/cancelled). */
  settle(outcome: BusinessViewOutcome, options?: { waitForFrame?: boolean }): void
}

const MAX_ACTIVE_VIEW_OPERATIONS = 64
const STALE_VIEW_OPERATION_MS = 5 * 60 * 1000

export class ViewReadinessRecorder {
  private readonly active = new Map<string, ActiveViewOperation>()
  private nextToken = 0
  private readonly outcomes = new Map<BusinessViewKind, ViewOutcomeCounts>()

  constructor(private readonly dependencies: ViewReadinessDependencies = DEFAULT_DEPENDENCIES) {}

  /** Window-local totals only. Never store scope keys, action names, routes, or payloads. */
  recordOutcome(viewKind: BusinessViewKind, outcome: BusinessViewOutcome | "missing"): void {
    const counts = this.outcomes.get(viewKind) ?? {
      success: 0,
      cancelled: 0,
      error: 0,
      missing: 0,
      total: 0,
    }
    const bucket = outcome === "ready" || outcome === "empty" ? "success" : outcome
    counts[bucket]++
    counts.total++
    this.outcomes.set(viewKind, counts)
  }

  readOutcomes() {
    return Array.from(this.outcomes, ([viewKind, counts]) => ({ viewKind, ...counts }))
  }

  clearOutcomes(): void {
    this.outcomes.clear()
  }

  /** A pagehide can abandon a pending frame without ever firing its callback. */
  closeUnobserved(): void {
    for (const entry of this.active.values()) this.recordOutcome(entry.viewKind, "missing")
    this.active.clear()
  }

  private pruneStale(now: number): void {
    for (const [entryKey, entry] of this.active) {
      if (now - entry.startedAt > STALE_VIEW_OPERATION_MS) {
        this.recordOutcome(entry.viewKind, "missing")
        this.active.delete(entryKey)
      }
    }
    while (this.active.size >= MAX_ACTIVE_VIEW_OPERATIONS) {
      const oldest = this.active.values().next().value!
      this.recordOutcome(oldest.viewKind, "missing")
      this.active.delete(oldest.key)
    }
  }

  begin(
    viewKind: BusinessViewKind,
    actionKind: string,
    beginOptions?: ViewReadinessBeginOptions
  ): ViewReadinessHandle {
    const now = this.dependencies.now()
    this.pruneStale(now)
    // Unambiguous tuple key prevents collisions between actionKinds containing
    // colons (e.g. `inbox` + `"open:all"`) and explicit `scopeKey` values.
    const key = JSON.stringify([viewKind, actionKind, beginOptions?.scopeKey ?? null])
    const prior = this.active.get(key)
    if (prior && !prior.settled) {
      this.finalize(prior, "cancelled")
    }
    const op: ActiveViewOperation = {
      token: ++this.nextToken,
      key,
      viewKind,
      actionKind,
      startedAt: now,
      startedHidden: this.dependencies.isHidden(),
      route: this.dependencies.route(),
      settled: false,
      reportAfterHidden: beginOptions?.reportAfterHidden === true,
    }
    this.active.set(key, op)

    return {
      settle: (outcome, options) => {
        if (op.settled || this.active.get(key) !== op) return
        const waitForFrame = options?.waitForFrame ?? (outcome === "ready" || outcome === "empty")
        const { requestFrame } = this.dependencies
        if (!waitForFrame || !requestFrame) {
          this.finalize(op, outcome)
          return
        }
        requestFrame(() => {
          if (op.settled || this.active.get(key) !== op) return
          this.finalize(op, outcome)
        })
      },
    }
  }

  private finalize(op: ActiveViewOperation, outcome: BusinessViewOutcome): void {
    op.settled = true
    if (this.active.get(op.key) === op) this.active.delete(op.key)
    const wasHidden =
      op.startedHidden ||
      this.dependencies.isHidden() ||
      this.dependencies.lastHiddenAt() >= op.startedAt
    const endTime = Math.max(op.startedAt, this.dependencies.now())
    const durationMs = Math.max(0, Math.round(endTime - op.startedAt))
    // Suppress zero-ms synchronous mount→unmount cancels (for example React StrictMode).
    if (outcome === "cancelled" && endTime === op.startedAt) return
    this.recordOutcome(op.viewKind, wasHidden ? "missing" : outcome)
    if (wasHidden && !op.reportAfterHidden) return
    if (!wasHidden) {
      const name = `view:${op.viewKind}:${op.actionKind}`
      const success = outcome === "ready" || outcome === "empty"
      this.dependencies.measure(success ? name : `${name}:${outcome}`, op.startedAt, endTime)
    }
    try {
      this.dependencies.report({
        viewKind: op.viewKind,
        actionKind: op.actionKind,
        outcome,
        durationMs,
        route: op.route,
        runtime: this.dependencies.runtime(),
        ...(op.reportAfterHidden ? { hiddenDuringAttempt: wasHidden } : {}),
      })
    } catch {
      // Telemetry is best-effort.
    }
  }
}

export const viewReadiness = new ViewReadinessRecorder()
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => viewReadiness.closeUnobserved())
}
