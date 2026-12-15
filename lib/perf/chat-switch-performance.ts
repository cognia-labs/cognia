import { measureRange } from "./perf-marker"
import { viewReadiness } from "./view-readiness"
import { detectPlatform } from "@/lib/platform/detect"

/**
 * How long switching to a thread takes (ADR-0268 §14, perf audit UI03 / N2).
 *
 * A switch starts when the chat store focuses a session. Two kinds:
 *
 * - `first-open`: the session had no slice yet, so its history is read from
 *   Dexie. A long one paints its newest rows first (`tail`), then the full
 *   read replaces them (`full`). A short one only paints `full`.
 * - `reopen`: the slice is still in memory and paints on the next frame
 *   (`visible`); the full read that re-validates it follows (`full`).
 *
 * Each instant is taken on the animation frame after the matching pane
 * commits its content. A newer switch or explicit
 * `cancel()` replaces an older one that has not finished; a document that went
 * hidden at any point during the switch records nothing for the frames it never
 * painted (audit N2).
 */
export type ChatSwitchKind = "first-open" | "reopen"

export const CHAT_SWITCH_MEASURES = {
  firstOpenTail: "chat:switch:first-open:tail",
  firstOpenFull: "chat:switch:first-open:full",
  reopenVisible: "chat:switch:reopen:visible",
  reopenFull: "chat:switch:reopen:full",
} as const

interface ChatSwitchDependencies {
  now: () => number
  measure: (name: string, startTime: number, endTime: number) => void
  requestFrame: ((callback: () => void) => void) | null
  isHidden: () => boolean
  /** Last timestamp when the document transitioned to hidden (audit N2). */
  lastHiddenAt?: () => number
  recordOutcome?: (outcome: "ready" | "error" | "cancelled" | "missing") => void
  reportViewReady?: (sample: {
    actionKind: string
    outcome: "ready" | "error" | "cancelled"
    durationMs: number
  }) => void
}

interface ActiveSwitch {
  sessionId: string
  kind: ChatSwitchKind
  startedAt: number
  startedHidden: boolean
  tailWritten: boolean
  pending?: () => void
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

function defaultReportViewReady(sample: {
  actionKind: string
  outcome: "ready" | "error" | "cancelled"
  durationMs: number
}): void {
  const platform = detectPlatform()
  const runtime =
    platform === "mobile"
      ? typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)
        ? "capacitor-android"
        : "capacitor-ios"
      : platform === "web"
        ? "browser"
        : platform
  void import("@/lib/telemetry/events/track-event")
    .then(({ trackEvent }) =>
      trackEvent("app.view.ready", {
        viewKind: "chat",
        actionKind: sample.actionKind,
        outcome: sample.outcome,
        durationMs: sample.durationMs,
        route: "/",
        runtime,
      })
    )
    .catch(() => undefined)
}

const DEFAULT_DEPENDENCIES: ChatSwitchDependencies = {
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
  recordOutcome: (outcome) => viewReadiness.recordOutcome("chat", outcome),
  reportViewReady: defaultReportViewReady,
}

export class ChatSwitchRecorder {
  private active: ActiveSwitch | null = null
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  pendingCommit(sessionId: string): (() => void) | undefined {
    return this.active?.sessionId === sessionId ? this.active.pending : undefined
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  constructor(private readonly dependencies: ChatSwitchDependencies = DEFAULT_DEPENDENCIES) {}

  /** The store focused `sessionId`; `kind` says whether its slice was already in memory. */
  begin(sessionId: string, kind: ChatSwitchKind): void {
    if (!sessionId) return
    this.cancel()
    const current = {
      sessionId,
      kind,
      startedAt: this.dependencies.now(),
      startedHidden: this.dependencies.isHidden(),
      tailWritten: false,
    }
    this.active = current
    if (kind === "reopen") {
      this.afterCommit(current, () => {
        this.write(current, CHAT_SWITCH_MEASURES.reopenVisible)
      })
    }
  }

  closeUnobserved(): void {
    if (!this.active) return
    this.active = null
    this.dependencies.recordOutcome?.("missing")
    this.notify()
  }

  /** Cancel an in-flight switch (focus cleared or history load failed; audit N2). */
  cancel(sessionId?: string, outcome: "cancelled" | "error" = "cancelled"): void {
    const current = this.active
    if (!current) return
    if (sessionId && current.sessionId !== sessionId) return
    if (this.wasHidden(current)) return this.closeUnobserved()
    this.active = null
    if (current.pending) this.notify()
    this.dependencies.recordOutcome?.(outcome)
    const durationMs = Math.max(0, Math.round(this.dependencies.now() - current.startedAt))
    this.dependencies.reportViewReady?.({
      actionKind: `switch:${current.kind}`,
      outcome,
      durationMs,
    })
  }

  /** A first open painted its newest rows ahead of the full history. */
  markTail(sessionId: string): void {
    const current = this.active
    if (!current || current.sessionId !== sessionId || current.kind !== "first-open") return
    if (current.tailWritten) return
    current.tailWritten = true
    this.afterCommit(current, () => {
      this.write(current, CHAT_SWITCH_MEASURES.firstOpenTail)
    })
  }

  /** The full history read was handed to the store; the switch is over. */
  markFull(sessionId: string): void {
    const current = this.active
    if (!current || current.sessionId !== sessionId) return
    this.afterCommit(current, () => {
      const endTime = this.write(
        current,
        current.kind === "first-open"
          ? CHAT_SWITCH_MEASURES.firstOpenFull
          : CHAT_SWITCH_MEASURES.reopenFull
      )
      this.dependencies.recordOutcome?.("ready")
      this.dependencies.reportViewReady?.({
        actionKind: `switch:${current.kind}`,
        outcome: "ready",
        durationMs: Math.max(0, Math.round(endTime - current.startedAt)),
      })
      if (this.active === current) this.active = null
    })
  }

  private wasHidden(current: ActiveSwitch): boolean {
    if (current.startedHidden || this.dependencies.isHidden()) return true
    const hiddenAt = this.dependencies.lastHiddenAt?.()
    return typeof hiddenAt === "number" && hiddenAt >= current.startedAt
  }

  private afterCommit(current: ActiveSwitch, write: () => void): void {
    const { requestFrame } = this.dependencies
    if (!requestFrame) {
      if (this.wasHidden(current)) return this.closeUnobserved()
      write()
      return
    }
    const acknowledge = () => {
      if (this.active !== current || current.pending !== acknowledge) return
      current.pending = undefined
      this.notify()
      requestFrame(() => {
        if (this.active !== current) return
        if (this.wasHidden(current)) return this.closeUnobserved()
        write()
      })
    }
    // A full read can replace an uncommitted preview in the same React batch.
    current.pending = acknowledge
    this.notify()
  }

  private write(current: ActiveSwitch, name: string): number {
    const endTime = Math.max(current.startedAt, this.dependencies.now())
    this.dependencies.measure(name, current.startedAt, endTime)
    return endTime
  }
}

export const chatSwitchPerformance = new ChatSwitchRecorder()
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => chatSwitchPerformance.closeUnobserved())
}
