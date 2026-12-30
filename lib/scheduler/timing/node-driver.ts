/**
 * Node timing driver — the headless Node backend's timing source
 * (`cognia-agent serve`, ADR-0059).
 *
 * The brain is a single long-lived Node process: there is no second tab to
 * elect a leader against and no background-tab throttling to defend
 * against, so neither the renderer driver's tab-lock nor its 60-second drift
 * poll applies. This driver is the smallest correct thing for that host —
 * one `setTimeout` per armed task, `unref`'d so a pending alarm never keeps
 * the process alive on shutdown, and long delays are chunked so a fire time
 * beyond the 32-bit `setTimeout` ceiling (~24.8 days) is still honoured.
 *
 * `supportsLeaderElection` is `false`: like the Rust daemon, this process is
 * the sole timing authority for its own `CogniaSchedulerDB`. Selection lives
 * in `task-scheduler.ts` (`platform === "headless"`), and the choice is
 * pinned by `task-scheduler.test.ts`.
 */

import type { SchedulerTimingDriver } from "@/types/scheduler"
import { WallClockTimers, type TimerHost } from "./wall-clock-timers"

export type NodeTimerHost = TimerHost
export const MAX_TIMEOUT_MS = 2_147_483_647

export class NodeTimingDriver extends WallClockTimers implements SchedulerTimingDriver {
  readonly supportsLeaderElection = false as const

  constructor(host: Partial<NodeTimerHost> = {}) {
    super(MAX_TIMEOUT_MS, host)
  }

  async start(): Promise<void> {}
}
