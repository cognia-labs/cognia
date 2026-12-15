/**
 * One clock for every repeating animation in the TUI.
 *
 * Each `ink-spinner` used to own a `setInterval`, so a turn with four running
 * tool cards ran four timers whose phases depended on when each card mounted:
 * the spinners in a single column visibly chased each other. Subscribers here
 * share one timer per interval and read the same tick, so everything animating
 * at the same cadence animates in step.
 *
 * Ticks also share frames with the rest of the app. Ink draws a frame for every
 * React commit, and a spinner tick on its own timer is a commit of its own: a
 * streaming reply drew about a hundred extra frames just for the 80 ms spinner.
 * Every dispatch calls {@link AnimationClock.joinFrame}, and any tick due within
 * {@link FRAME_SHARE_WINDOW_MS} runs right then, in the same task, so React
 * folds it into that dispatch's commit. A tick that comes due while dispatches
 * keep arriving waits up to the same window for the next one. Each cadence keeps
 * a fixed schedule, so ticks land at most a window early or late but never
 * drift, and an idle clock (no dispatches) ticks exactly on time.
 *
 * The timer is unreferenced where the runtime allows it, so a component that
 * outlives its test (or a frame pending at shutdown) can never hold the process
 * open. The counter restarts once the last subscriber leaves, so an animation
 * always begins at its first frame rather than mid-cycle.
 */

type Listener = (tick: number) => void

/**
 * How far a tick may move to share a frame. A reply streams a commit about
 * every 33 ms (`STREAM_FRAME_MS`), so a window of 20 ms on either side of the
 * scheduled time always holds one, while an 80 ms spinner frame still lands
 * within a quarter of its interval.
 */
export const FRAME_SHARE_WINDOW_MS = 20

interface Channel {
  timer: ReturnType<typeof setTimeout> | null
  /** When the next tick is scheduled; advances by the interval, never drifts. */
  dueAt: number
  tick: number
  listeners: Set<Listener>
}

export interface AnimationClockOptions {
  /** Milliseconds, monotonic. Defaults to `performance.now`. */
  now?: () => number
  /** See {@link FRAME_SHARE_WINDOW_MS}. */
  shareWindowMs?: number
}

export class AnimationClock {
  private readonly channels = new Map<number, Channel>()
  private readonly now: () => number
  private readonly shareWindowMs: number
  /** When the last frame was joined; -Infinity until one was. */
  private lastFrameAt = Number.NEGATIVE_INFINITY

  constructor(options: AnimationClockOptions = {}) {
    this.now = options.now ?? (() => performance.now())
    this.shareWindowMs = options.shareWindowMs ?? FRAME_SHARE_WINDOW_MS
  }

  /** Current frame for a cadence, or 0 when nothing is animating at it. */
  tick(intervalMs: number): number {
    return this.channels.get(intervalMs)?.tick ?? 0
  }

  /** Number of live timers. Exposed so tests can prove the clock is shared. */
  get timerCount(): number {
    return this.channels.size
  }

  /** Listen to a cadence. Returns the unsubscribe. */
  subscribe(intervalMs: number, listener: Listener): () => void {
    const existing = this.channels.get(intervalMs)
    if (existing) {
      existing.listeners.add(listener)
      return () => this.release(intervalMs, listener)
    }
    const channel: Channel = {
      timer: null,
      dueAt: this.now() + intervalMs,
      tick: 0,
      listeners: new Set([listener]),
    }
    this.channels.set(intervalMs, channel)
    this.arm(intervalMs, channel, intervalMs)
    return () => this.release(intervalMs, listener)
  }

  /**
   * A frame is being drawn now (called with every dispatch): run the ticks due
   * within the share window, so their updates join the same commit. Call it in
   * the task that makes the commit's own update.
   */
  joinFrame(): void {
    const now = this.now()
    this.lastFrameAt = now
    for (const [intervalMs, channel] of [...this.channels]) {
      if (now >= channel.dueAt - this.shareWindowMs) this.advance(intervalMs, channel, now)
    }
  }

  private arm(intervalMs: number, channel: Channel, delayMs: number): void {
    if (channel.timer !== null) clearTimeout(channel.timer)
    channel.timer = setTimeout(() => this.onTimer(intervalMs), Math.max(0, delayMs))
    // Node's timer object carries `unref`. A browser/jsdom timer id does not.
    const handle = channel.timer as unknown as { unref?: () => void }
    handle.unref?.()
  }

  private onTimer(intervalMs: number): void {
    const channel = this.channels.get(intervalMs)
    if (!channel) return
    channel.timer = null
    const now = this.now()
    const deadline = channel.dueAt + this.shareWindowMs
    // Frames are arriving (one was joined within two windows): the next one
    // comes within the window, so let it carry the tick.
    if (now < deadline && now - this.lastFrameAt < 2 * this.shareWindowMs) {
      this.arm(intervalMs, channel, deadline - now)
      return
    }
    this.advance(intervalMs, channel, now)
  }

  private advance(intervalMs: number, channel: Channel, now: number): void {
    channel.tick += 1
    channel.dueAt += intervalMs
    // Fell a whole interval behind (a stalled event loop): resume from now
    // rather than replaying the missed ticks back to back.
    if (channel.dueAt <= now) channel.dueAt = now + intervalMs
    this.arm(intervalMs, channel, channel.dueAt - now)
    for (const l of [...channel.listeners]) l(channel.tick)
  }

  private release(intervalMs: number, listener: Listener): void {
    const channel = this.channels.get(intervalMs)
    if (!channel) return
    channel.listeners.delete(listener)
    if (channel.listeners.size > 0) return
    if (channel.timer !== null) clearTimeout(channel.timer)
    this.channels.delete(intervalMs)
  }

  /** Stop every timer. For test teardown, never for production code. */
  stopAll(): void {
    for (const channel of this.channels.values()) {
      if (channel.timer !== null) clearTimeout(channel.timer)
    }
    this.channels.clear()
  }
}

/** The process-wide clock every animated component subscribes to. */
export const animationClock = new AnimationClock()
