/**
 * An execution whose outcome is that of a run which outlives it.
 *
 * Some executors admit a run of their own that a ledger keeps: it may wait in a
 * queue, wait for a person, or go on after the scheduler stopped. Such an
 * execution ends when the run ends. The scheduler hands the executor this
 * handle, addressed by the execution's `AbortSignal` like its clock, so the
 * `(task, execution, signal)` signature of every other executor stays as it is.
 */

/** Abort reason of a scheduler that goes away without giving up its work. */
export const SCHEDULER_STOPPED_REASON = "scheduler-stopped"

export interface FollowedRunHost {
  /** A restored run or the current admission's reservation. A stop leaves that run to the next owner. */
  readonly runId?: string
  /** Write the follow in the run's admission transaction. Call follow only after commit. */
  reserve?: (runId: string) => Promise<void>
  /**
   * Record that this execution's outcome is that of `runId`. True once a
   * restarted scheduler will find the record and wait for the run again, and
   * then a stopping scheduler must leave the run alone.
   */
  follow(runId: string): Promise<boolean>
  /**
   * The run stands still until the returned release is called: it uses neither
   * the task's time limit nor one of the host's execution slots.
   */
  park(): () => void
}

const hosts = new WeakMap<AbortSignal, FollowedRunHost>()

export function provideFollowedRunHost(signal: AbortSignal, host: FollowedRunHost): void {
  hosts.set(signal, host)
}

/** The handle of the execution behind `signal`. Outside a scheduler, one that keeps nothing. */
export function followedRunHost(signal: AbortSignal): FollowedRunHost {
  return hosts.get(signal) ?? { follow: async () => false, park: () => () => undefined }
}
