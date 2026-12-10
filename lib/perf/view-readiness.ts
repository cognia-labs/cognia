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

export interface ViewReadinessSample {
  viewKind: BusinessViewKind
  actionKind: string
  outcome: BusinessViewOutcome
  durationMs: number
  route: string
  runtime: string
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
  viewKind: BusinessViewKind
  actionKind: string
  startedAt: number
  route: string
  settled: boolean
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
    typeof window === "undefined" ? "other" : toReportableRoute(window.location.pathname),
  runtime: currentRuntime,
  report: defaultReport,
}

export interface ViewReadinessHandle {
  /** Settle on the next paint frame once content is committed (or immediately for error/cancelled). */
  settle(outcome: BusinessViewOutcome, options?: { waitForFrame?: boolean }): void
}

export class ViewReadinessRecorder {
  private readonly active = new Map<string, ActiveViewOperation>()
  private nextToken = 0

  constructor(private readonly dependencies: ViewReadinessDependencies = DEFAULT_DEPENDENCIES) {}

  begin(viewKind: BusinessViewKind, actionKind: string): ViewReadinessHandle {
    const key = `${viewKind}:${actionKind}`
    const prior = this.active.get(key)
    if (prior && !prior.settled) {
      this.finalize(prior, "cancelled")
    }
    const op: ActiveViewOperation = {
      token: ++this.nextToken,
      viewKind,
      actionKind,
      startedAt: this.dependencies.now(),
      route: this.dependencies.route(),
      settled: false,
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
          if (this.dependencies.isHidden() || this.dependencies.lastHiddenAt() >= op.startedAt) {
            op.settled = true
            this.active.delete(key)
            return
          }
          this.finalize(op, outcome)
        })
      },
    }
  }

  private finalize(op: ActiveViewOperation, outcome: BusinessViewOutcome): void {
    op.settled = true
    const key = `${op.viewKind}:${op.actionKind}`
    if (this.active.get(key) === op) this.active.delete(key)
    if (
      outcome !== "cancelled" &&
      (this.dependencies.isHidden() || this.dependencies.lastHiddenAt() >= op.startedAt)
    ) {
      return
    }
    const endTime = Math.max(op.startedAt, this.dependencies.now())
    const durationMs = Math.max(0, Math.round(endTime - op.startedAt))
    // Suppress zero-ms synchronous mount→unmount cancels (for example React StrictMode).
    if (outcome === "cancelled" && endTime === op.startedAt) return
    this.dependencies.measure(`view:${op.viewKind}:${op.actionKind}`, op.startedAt, endTime)
    try {
      this.dependencies.report({
        viewKind: op.viewKind,
        actionKind: op.actionKind,
        outcome,
        durationMs,
        route: op.route,
        runtime: this.dependencies.runtime(),
      })
    } catch {
      // Telemetry is best-effort.
    }
  }
}

export const viewReadiness = new ViewReadinessRecorder()
