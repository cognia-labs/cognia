/**
 * The runtime limit of a scheduled command.
 *
 * A `background-command` task spawns a real OS process and its execution
 * settles immediately, because the execution's job is to start the work.
 * `executeWithTimeout` bounds that execution, never the process.
 *
 * The Host holds the limit: it gets `maxRuntimeMs` with the start and stops the
 * process itself, whether or not this scheduler runs, the task was edited or
 * deleted since. The sweep here runs once a minute. It writes those stops into
 * the run history, and it stops what runs past the limit its task has today: a
 * process started before the limit was set or lowered.
 *
 * `maxRuntimeMs` is opt-in per task. There is deliberately no default: the
 * whole point of `background-command` is work that outlives its run, and a
 * scheduler that silently killed a long job at some invented hour would be a
 * worse failure than the one this fixes. A task with no limit set behaves
 * exactly as it did before.
 *
 * The selection is a pure function so the rule can be read and tested without
 * a supervisor, a clock or a database.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { BackgroundJobRecord } from "@/lib/jobs/background-jobs"
import type { BackgroundCommandTaskPayload, ScheduledTask } from "@/types/scheduler"

export function scheduledProcessOwner(
  task: Pick<ScheduledTask, "id" | "createdAt" | "processRevision">,
  databaseName: string
): string {
  const identity = JSON.stringify([
    databaseName,
    task.id,
    task.createdAt.getTime(),
    task.processRevision ?? null,
  ])
  return `schedule:${bytesToHex(sha256(utf8ToBytes(identity)))}`
}

/** A job that has outlived its task's limit, and by how much. */
export interface OverrunJob {
  jobId: string
  taskId: string
  taskName: string
  /** How long it ran, until now while it still does. */
  ranForMs: number
  /**
   * The limit it passed and is to be stopped for. Absent when the Host has
   * stopped it: that limit was fixed at the start, the task may have another.
   */
  limitMs?: number
}

/**
 * The limit for a task in whole milliseconds, or `undefined` when it has none.
 *
 * Only `background-command` carries one. A `monitor` task is a registration
 * rather than a process, it holds no CPU, and it already has its own
 * `expiresAt`, so giving it a second expiry mechanism would mean two answers
 * to when a watch ends.
 */
export function taskRuntimeLimitMs(
  task: Pick<ScheduledTask, "type" | "payload">
): number | undefined {
  if (task.type !== "background-command") return undefined
  const payload = task.payload as Partial<BackgroundCommandTaskPayload> | undefined
  const limit = payload?.maxRuntimeMs
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return undefined
  return Math.min(Math.ceil(limit), Number.MAX_SAFE_INTEGER)
}

export interface SelectOverrunInput {
  jobs: readonly BackgroundJobRecord[]
  databaseName: string
  tasks: readonly Pick<
    ScheduledTask,
    "id" | "createdAt" | "processRevision" | "name" | "type" | "payload"
  >[]
  nowMs: number
  /** Jobs the Host stopped before this are old news. */
  stoppedSinceMs: number
}

/**
 * Which jobs have passed their owning task's limit: the running ones, and the
 * ones the Host has stopped for it.
 *
 * A job whose task is gone is left alone. Deleting a task does not kill what
 * it started (that is a separate decision, and one the user makes explicitly
 * from the panel), and inventing a limit for an orphan would mean this sweep
 * killing processes under a rule nobody set.
 */
export function selectOverrunJobs(input: SelectOverrunInput): OverrunJob[] {
  const { tasks, databaseName, nowMs, stoppedSinceMs } = input
  const jobs = input.jobs.filter(
    (job) =>
      job.owner.kind === "scheduledTask" &&
      (job.status === "running" ||
        (job.stoppedBy === "expired" && (job.endedAtMs ?? 0) >= stoppedSinceMs))
  )
  if (jobs.length === 0) return []
  const tasksByOwner = new Map(
    tasks.map((task) => [scheduledProcessOwner(task, databaseName), task])
  )
  const overrun: OverrunJob[] = []

  for (const job of jobs) {
    if (job.owner.kind !== "scheduledTask") continue

    const task = tasksByOwner.get(job.owner.taskId)
    if (!task) continue

    const found = { jobId: job.id, taskId: task.id, taskName: task.name }
    if (job.status !== "running") {
      overrun.push({ ...found, ranForMs: (job.endedAtMs ?? nowMs) - job.startedAtMs })
      continue
    }

    const limitMs = taskRuntimeLimitMs(task)
    if (limitMs === undefined) continue

    const ranForMs = nowMs - job.startedAtMs
    // Strictly greater, so a limit of exactly N does not kill at the instant
    // it is reached and race a process that was about to exit cleanly.
    if (ranForMs <= limitMs) continue

    overrun.push({ ...found, ranForMs, limitMs })
  }

  return overrun
}

/** Human-readable summary for the run record the sweep leaves behind. */
export function describeOverrun(job: OverrunJob): string {
  const ranForSeconds = Math.round(job.ranForMs / 1000)
  if (job.limitMs === undefined) {
    return `Killed after ${ranForSeconds}s, at the runtime limit it was started with`
  }
  const limitSeconds = Math.round(job.limitMs / 1000)
  return `Killed after ${ranForSeconds}s, past this task's ${limitSeconds}s limit`
}
