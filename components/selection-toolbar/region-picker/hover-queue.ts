/**
 * Paces the overlay's hit tests: at most one in flight, plus the newest point
 * waiting behind it, and no more than one sent per {@link HOVER_INTERVAL_MS}.
 *
 * A control query can take the target application up to 150 ms to answer, so
 * sending one per `pointermove` would queue dozens behind a slow app and paint
 * highlights for where the pointer *was*. Only the newest point is ever worth
 * asking about, and only an answer to the newest point is applied: an older
 * answer arriving late would flash the control the pointer already left.
 */

import type { CssPoint, RegionPickerHoverReply } from "@/lib/tauri/region-picker"

/** 30 hit tests a second, the plan's budget. */
export const HOVER_INTERVAL_MS = 33

export type HoverAnswer = Extract<RegionPickerHoverReply, { kind: "element" | "window" | "none" }>

export interface HoverQueueOptions {
  send: (seq: number, point: CssPoint) => Promise<RegionPickerHoverReply>
  /** Called with the answer to the newest point only. */
  onAnswer: (answer: HoverAnswer, point: CssPoint) => void
  intervalMs?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export class HoverQueue {
  private seq = 0
  private latest = 0
  private inFlight = false
  private pending: { seq: number; point: CssPoint } | null = null
  private lastSentAt = Number.NEGATIVE_INFINITY
  private timer: unknown = null
  private disposed = false
  private readonly points = new Map<number, CssPoint>()
  private readonly intervalMs: number
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(private readonly options: HoverQueueOptions) {
    this.intervalMs = options.intervalMs ?? HOVER_INTERVAL_MS
    this.now = options.now ?? (() => performance.now())
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  /** Ask about `point`; anything asked before it is no longer wanted. */
  push(point: CssPoint): void {
    if (this.disposed) return
    this.seq += 1
    this.latest = this.seq
    this.pending = { seq: this.seq, point }
    this.pump()
  }

  /**
   * Forget everything asked so far (a new session or display, or the user
   * pressed): answers still in flight are dropped when they arrive.
   */
  reset(): void {
    this.seq += 1
    this.latest = this.seq
    this.pending = null
    this.points.clear()
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
    }
  }

  dispose(): void {
    this.reset()
    this.disposed = true
  }

  private pump(): void {
    if (this.disposed || this.inFlight || this.timer !== null || !this.pending) return
    const wait = this.lastSentAt + this.intervalMs - this.now()
    if (wait > 0) {
      this.timer = this.setTimer(() => {
        this.timer = null
        this.pump()
      }, wait)
      return
    }
    const { seq, point } = this.pending
    this.pending = null
    this.inFlight = true
    this.lastSentAt = this.now()
    this.points.set(seq, point)
    this.options
      .send(seq, point)
      .then((reply) => this.settle(seq, reply))
      .catch(() => this.settle(seq, null))
  }

  private settle(seq: number, reply: RegionPickerHoverReply | null): void {
    this.inFlight = false
    const point = this.points.get(seq)
    this.points.delete(seq)
    if (
      !this.disposed &&
      reply &&
      point &&
      reply.seq === this.latest &&
      (reply.kind === "element" || reply.kind === "window" || reply.kind === "none")
    ) {
      this.options.onAnswer(reply, point)
    }
    this.pump()
  }
}
