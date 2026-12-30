/**
 * Rust alarm-daemon timing driver — the Tauri desktop timing source.
 *
 * Delegates timing to the in-process Rust alarm daemon
 * (`src-tauri/src/scheduler/daemon.rs`) so tasks fire while the window is
 * minimized to the tray (renderer timers are throttled on hidden webviews).
 * There is no leader election: the single native process is the sole authority.
 *
 * The daemon's `scheduler:task-due` event carries the instant the task was
 * armed for, and that is the slot reported: it is the occurrence, so a fire
 * the daemon reached late (a sleeping laptop) keeps the slot's identity, and a
 * re-arm that lands between the fire and this listener cannot relabel it.
 */

import type { SchedulerTimingDriver, TaskDueCallback } from "@/types/scheduler"
import { loggers } from "@cognia/logging"

import { armTask, disarmTask, listenTaskDue } from "../daemon-bridge"
import { SchedulerError } from "../errors"

export class RustDaemonTimingDriver implements SchedulerTimingDriver {
  readonly supportsLeaderElection = false as const

  /** Armed instants by task id; a re-arm that raced a fire stays armed. */
  private armedAt = new Map<string, { fireAtMs: number; generation: number; version: number }>()
  private dueCb: TaskDueCallback | null = null
  private restoreFailure?: TaskDueCallback
  private unlisten: (() => void) | null = null
  private startPromise: Promise<void> | null = null
  /** Preserve IPC mutation order per task (arm → re-arm/disarm). */
  private mutationQueues = new Map<string, Promise<void>>()
  /** Invalidates callbacks and async subscriptions from an earlier lifecycle. */
  private lifecycleVersion = 0

  async start(): Promise<void> {
    if (this.unlisten) return
    if (this.startPromise) return this.startPromise

    const version = ++this.lifecycleVersion
    const startPromise = (async () => {
      const unlisten = await listenTaskDue(({ taskId, scheduledForMs, generation }) => {
        const deliver = () => {
          if (version !== this.lifecycleVersion) return
          const arm = this.armedAt.get(taskId)
          if (
            arm?.version !== version ||
            arm.generation !== generation ||
            arm.fireAtMs !== scheduledForMs
          )
            return
          this.armedAt.delete(taskId)
          if (Date.now() < scheduledForMs) {
            if (this.mutationQueues.has(taskId)) return
            void this.arm(taskId, scheduledForMs).catch((error) => {
              loggers.scheduler.error(
                `Failed to restore native alarm ${taskId} after clock rollback:`,
                error
              )
              if (
                version === this.lifecycleVersion &&
                !this.mutationQueues.has(taskId) &&
                !this.armedAt.has(taskId)
              )
                this.restoreFailure?.(taskId, scheduledForMs)
            })
            return
          }
          this.dueCb?.(taskId, scheduledForMs)
        }
        // A native event can precede its arm receipt. Wait only for commands already issued.
        const pending = this.mutationQueues.get(taskId)
        if (pending) void pending.then(deliver, deliver)
        else deliver()
      })

      if (version !== this.lifecycleVersion) {
        unlisten()
        return
      }
      this.unlisten = unlisten
    })()
    this.startPromise = startPromise
    try {
      await startPromise
    } finally {
      if (this.startPromise === startPromise) {
        this.startPromise = null
      }
    }
  }

  stop(): void {
    this.lifecycleVersion += 1
    this.startPromise = null
    this.unlisten?.()
    this.unlisten = null
    for (const taskId of new Set([...this.armedAt.keys(), ...this.mutationQueues.keys()])) {
      void this.disarm(taskId).catch((error) =>
        loggers.scheduler.error(`Failed to disarm native task ${taskId}:`, error)
      )
    }
  }

  alarmGeneration(taskId: string): number | undefined {
    return this.armedAt.get(taskId)?.generation
  }

  async waitUntilDisarmed(): Promise<void> {
    const pending = await Promise.allSettled(this.mutationQueues.values())
    if (!this.armedAt.size) return
    const failure = pending.find((result) => result.status === "rejected")
    throw SchedulerError.timingDriverFailed(
      "scheduler_disarm_task",
      failure?.reason ?? new Error("Native alarms are still registered")
    )
  }

  onDue(cb: TaskDueCallback): void {
    this.dueCb = cb
  }

  onRestoreFailure(cb: TaskDueCallback): void {
    this.restoreFailure = cb
  }

  arm(taskId: string, fireAtMs: number): Promise<void> {
    const version = this.lifecycleVersion
    return this.enqueueMutation(taskId, async () => {
      if (version !== this.lifecycleVersion) return
      const generation = await armTask(taskId, fireAtMs)
      if (generation === undefined)
        throw SchedulerError.timingDriverFailed(
          "scheduler_arm_task",
          new Error("The native scheduler did not acknowledge the alarm")
        )
      this.armedAt.set(taskId, { fireAtMs, generation, version })
    })
  }

  disarm(taskId: string): Promise<void> {
    return this.enqueueMutation(taskId, async () => {
      const arm = this.armedAt.get(taskId)
      if (!arm) return
      await disarmTask(taskId, arm.generation)
      this.armedAt.delete(taskId)
    })
  }

  private enqueueMutation(taskId: string, mutation: () => Promise<void>): Promise<void> {
    const previous = this.mutationQueues.get(taskId) ?? Promise.resolve()
    const tracked = previous
      .catch(() => undefined)
      .then(mutation)
      .finally(() => {
        if (this.mutationQueues.get(taskId) === tracked) {
          this.mutationQueues.delete(taskId)
        }
      })
    this.mutationQueues.set(taskId, tracked)
    return tracked
  }
}
