import { activeDatabaseName } from "@/lib/db/schema"
import type { LeaderAwareTimingDriver } from "@/types/scheduler"
import { isLeaderTab, onLeaderChange, startLeaderElection, stopLeaderElection } from "../tab-lock"
import { WallClockTimers } from "./wall-clock-timers"

const DRIFT_THRESHOLD_MS = 60_000

export class RendererTimingDriver extends WallClockTimers implements LeaderAwareTimingDriver {
  readonly supportsLeaderElection = true as const
  private election?: Promise<void>

  constructor() {
    super(DRIFT_THRESHOLD_MS)
  }

  start(): Promise<void> {
    if (!this.election) {
      const pending = startLeaderElection(activeDatabaseName()).catch((error) => {
        if (this.election === pending) this.election = undefined
        throw error
      })
      this.election = pending
    }
    return this.election
  }

  override stop(): void {
    super.stop()
    this.election = undefined
    stopLeaderElection()
  }

  isLeader(): boolean {
    return isLeaderTab()
  }

  onLeaderChange(cb: (isLeader: boolean) => void): () => void {
    return onLeaderChange(cb)
  }
}
