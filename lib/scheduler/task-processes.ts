/**
 * The OS processes a scheduled task left behind, from the schedule's side.
 *
 * Two of the scheduler's task types reach the host's process supervisor.
 * `background-command` spawns a real OS process through
 * `crates/cognia-jobs`, in its own process group, with its PID recorded in
 * SQLite. `monitor` registers a watcher with the same supervisor. Both of them
 * outlive the execution that started them, on purpose: the execution's job is
 * to *start* the work, so it completes in milliseconds while the thing it
 * started runs for as long as it runs.
 *
 * That is exactly why the panel needed this. A scheduled `background-command`
 * showed a green "completed" run and gave no hint that a process was still
 * alive, and the only surface that listed it, the status-bar Job Center,
 * labelled its owner with a raw task id. So the schedule could start
 * long-running processes and then could not tell you about a single one of
 * them, and the place that could tell you did not know their names.
 *
 * Everything here is a read plus a kill against the supervisor. There is no
 * new storage: the supervisor's own job table is the truth, and mirroring it
 * into Dexie would only create a second answer to "is it still running".
 */

import {
  cancelBackgroundMonitor,
  killBackgroundJob,
  listBackgroundJobs,
  listBackgroundMonitors,
  type BackgroundJobRecord,
  type BackgroundStopReceipt,
  type BackgroundMonitorRecord,
} from "@/lib/jobs/background-jobs"
import { captureDatabaseScope } from "@/lib/db/schema"
import type { ScheduledTask } from "@/types/scheduler"
import { getTaskTypeHostSupport } from "./host-support"
import { scheduledProcessOwner } from "./process-reaper"

/**
 * What the schedule knows about one task's processes.
 *
 * `supported: false` is a distinct answer from an empty list, and the
 * distinction is the whole point. A browser or the mobile webview has no
 * process supervisor at all, so "nothing is running" and "this host could
 * never run one" must not render the same, or a user on their phone reads an
 * empty list as proof their desktop backup finished.
 */
export type TaskProcesses =
  | { supported: false; reason: string }
  | { supported: true; jobs: BackgroundJobRecord[]; monitors: BackgroundMonitorRecord[] }

/** Whether a task of this type can have host processes at all. */
export function taskTypeSpawnsProcesses(type: string): boolean {
  return type === "background-command" || type === "monitor"
}

function ownedBy(
  owner: BackgroundJobRecord["owner"] | BackgroundMonitorRecord["owner"],
  ownerKey: string
): boolean {
  return owner.kind === "scheduledTask" && owner.taskId === ownerKey
}

/**
 * The jobs and monitors this task owns right now.
 *
 * Filtered client-side from the full list rather than through an owner-scoped
 * query, because the supervisor's list command takes an owner filter whose
 * shape is a serialized enum and the whole list is bounded by
 * `MAX_JOBS_GLOBAL` anyway. Reading everything and filtering costs a few dozen
 * rows and keeps this module free of a second wire contract to maintain.
 */
export async function listTaskProcesses(task: {
  id: string
  type: string
  createdAt: Date
  processRevision?: string
}): Promise<TaskProcesses> {
  const support = getTaskTypeHostSupport(task.type as never)
  if (!support.supported) {
    return {
      supported: false,
      reason: "This host has no process supervisor, so it cannot run or show these.",
    }
  }

  const scope = captureDatabaseScope()
  const ownerKey = scheduledProcessOwner(task, scope.databaseName)
  const processes = await Promise.all([listBackgroundJobs(), listBackgroundMonitors()]).catch(
    () => null
  )
  scope.assertActive()
  if (!processes) {
    // The host claims the capability but the supervisor did not answer. Web
    // builds reach here through a transport with no such command. Reported as
    // unsupported rather than as an empty list, for the same reason as above.
    return {
      supported: false,
      reason: "The process supervisor did not answer on this host.",
    }
  }
  const [jobs, monitors] = processes
  return {
    supported: true,
    jobs: jobs.filter((job) => ownedBy(job.owner, ownerKey)),
    monitors: monitors.filter((monitor) => ownedBy(monitor.owner, ownerKey)),
  }
}

/** True while the job is still holding a process. */
export function isJobLive(job: BackgroundJobRecord): boolean {
  return job.status === "running"
}

/** True while the monitor is still waiting on its condition. */
export function isMonitorLive(monitor: BackgroundMonitorRecord): boolean {
  return monitor.status === "waiting"
}

export type ProcessStatus = BackgroundJobRecord["status"] | BackgroundMonitorRecord["status"]

export type ProcessStopReceipt = BackgroundStopReceipt<{ status: ProcessStatus }>

export function processStopOutcome({ status, stopInitiated }: ProcessStopReceipt) {
  if (status === "killed" || status === "cancelled") {
    if (stopInitiated === undefined) return "finished"
    return stopInitiated ? "stopped" : "already-finished"
  }
  if (status === "running" || status === "waiting") return "unconfirmed"
  return "already-finished"
}

/**
 * How many live processes a task is holding, for a badge.
 *
 * Settled jobs are excluded deliberately. A count that included yesterday's
 * exited runs would be a number the user cannot act on, and the row it labels
 * offers a kill button.
 */
export function countLiveProcesses(processes: TaskProcesses): number {
  if (!processes.supported) return 0
  return processes.jobs.filter(isJobLive).length + processes.monitors.filter(isMonitorLive).length
}

/**
 * Stop one job. Kills the whole process group, not just the direct child.
 *
 * The supervisor spawns into its own group (`setsid` on Unix,
 * `CREATE_NEW_PROCESS_GROUP` on Windows) precisely so that a scheduled
 * `npm run build` does not leave its children behind when the user stops it.
 */
export function killTaskJob(jobId: string): Promise<BackgroundStopReceipt<BackgroundJobRecord>> {
  return killBackgroundJob(jobId)
}

export async function resolveScheduledTaskNames(
  ownerKeys: readonly string[]
): Promise<Map<string, Pick<ScheduledTask, "id" | "name">>> {
  const owners = new Set(ownerKeys)
  if (owners.size === 0) return new Map()
  const scope = captureDatabaseScope()
  const { schedulerDb } = await import("./scheduler-db")
  if (!scope.isActive()) return new Map()
  const home = schedulerDb.pinned(scope.databaseName, scope.databaseEpoch)
  const names = new Map<string, Pick<ScheduledTask, "id" | "name">>()
  const results = await Promise.allSettled([
    home.getTasksByType("background-command"),
    home.getTasksByType("monitor"),
  ])
  if (!home.isActive()) return names
  for (const result of results) {
    if (result.status !== "fulfilled") continue
    for (const task of result.value) {
      const key = scheduledProcessOwner(task, home.accountScope)
      if (owners.has(key)) names.set(key, { id: task.id, name: task.name })
    }
  }
  return names
}

/** Stop one monitor without touching the job it may be watching. */
export function cancelTaskMonitor(
  monitorId: string
): Promise<BackgroundStopReceipt<BackgroundMonitorRecord>> {
  return cancelBackgroundMonitor(monitorId)
}
