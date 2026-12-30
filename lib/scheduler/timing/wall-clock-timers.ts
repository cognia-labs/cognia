import type { TaskDueCallback } from "@/types/scheduler"

type TimerHandle = ReturnType<typeof setTimeout>

export interface TimerHost {
  setTimeout: (callback: () => void, ms: number) => TimerHandle
  clearTimeout: (handle: TimerHandle) => void
  now: () => number
}

const defaultHost: TimerHost = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  now: () => Date.now(),
}

export class WallClockTimers {
  private readonly timers = new Map<string, TimerHandle>()
  private readonly host: TimerHost
  private dueCb?: TaskDueCallback

  constructor(
    private readonly maxDelayMs: number,
    host: Partial<TimerHost> = {}
  ) {
    this.host = { ...defaultHost, ...host }
  }

  stop(): void {
    for (const handle of this.timers.values()) this.host.clearTimeout(handle)
    this.timers.clear()
  }

  onDue(cb: TaskDueCallback): void {
    this.dueCb = cb
  }

  arm(taskId: string, fireAtMs: number): void {
    this.disarm(taskId)
    this.schedule(taskId, fireAtMs)
  }

  disarm(taskId: string): void {
    const handle = this.timers.get(taskId)
    if (handle === undefined) return
    this.host.clearTimeout(handle)
    this.timers.delete(taskId)
  }

  get armedCount(): number {
    return this.timers.size
  }

  private schedule(taskId: string, fireAtMs: number): void {
    const delay = Math.max(0, Math.min(fireAtMs - this.host.now(), this.maxDelayMs))
    const handle = this.host.setTimeout(() => {
      if (this.timers.get(taskId) !== handle) return
      if (this.host.now() < fireAtMs) {
        this.schedule(taskId, fireAtMs)
        return
      }
      this.timers.delete(taskId)
      this.dueCb?.(taskId, fireAtMs)
    }, delay)
    handle.unref?.()
    this.timers.set(taskId, handle)
  }
}
