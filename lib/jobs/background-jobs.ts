import { transport } from "@/lib/tauri"
import { getCompanionConfigGeneration } from "@/lib/tauri/transport-companion"
import { getActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import type { BackgroundMonitorCondition } from "@cognia/plugin-contract/lib/jobs/background-jobs"
export type { BackgroundMonitorCondition } from "@cognia/plugin-contract/lib/jobs/background-jobs"

// The global job center can remount between turns. Keep final refusals at
// the read boundary, scoped to the caller and pairing, rather than its timer.
let listScope:
  | {
      remote: ReturnType<typeof getActiveRemoteTransport>
      pairing: number
      runtime: string
      refusals: Map<string, unknown>
    }
  | undefined

async function readSupervisorList<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const remote = getActiveRemoteTransport()
  const pairing = getCompanionConfigGeneration()
  const runtime = JSON.stringify(getActiveRuntimeTargetContext())
  if (
    listScope?.remote !== remote ||
    listScope.pairing !== pairing ||
    listScope.runtime !== runtime
  )
    listScope = { remote, pairing, runtime, refusals: new Map() }
  const scope = listScope
  const key = JSON.stringify([command, args])
  if (scope.refusals.has(key)) throw scope.refusals.get(key)
  try {
    return await transport.call<T>(command, args)
  } catch (error) {
    if ((error as { retryable?: unknown } | null)?.retryable === false)
      scope.refusals.set(key, error)
    throw error
  }
}

export type BackgroundJobOwner =
  | { kind: "session"; sessionId: string }
  | { kind: "scheduledTask"; taskId: string }
  | { kind: "app" }

export type BackgroundJobStatus = "running" | "exited" | "killed" | "interrupted" | "failed"

export interface BackgroundJobRecord {
  id: string
  command: string
  cwd: string
  owner: BackgroundJobOwner
  status: BackgroundJobStatus
  exitCode?: number
  pid?: number
  startedAtMs: number
  endedAtMs?: number
  totalOutputBytes: number
  droppedOutputBytes: number
  label?: string
  /**
   * Whether anything of the job's process group still runs. Can be true after
   * the job itself has ended. Absent when the Host cannot tell.
   */
  processGroupRunning?: boolean
  /**
   * When the Host stops the running job unless it is extended. The limit of a
   * scheduled command is not reported: nobody can extend it.
   */
  expiresAtMs?: number
  /** Present on a job that the Host stopped because its time was up. */
  stoppedBy?: "expired"
}

/** The job has ended, and what it started still runs. */
export function hasLeftoverProcesses(
  job: Pick<BackgroundJobRecord, "status" | "processGroupRunning">
): boolean {
  return job.status !== "running" && job.processGroupRunning === true
}

/** Whether there is something of the job to stop. */
export function mayStopBackgroundJob(
  job: Pick<BackgroundJobRecord, "status" | "processGroupRunning">
): boolean {
  return job.status === "running" || hasLeftoverProcesses(job)
}

export interface BackgroundJobOutput {
  fromOffset: number
  nextOffset: number
  data: string
  status: BackgroundJobStatus
  exitCode?: number
  hasMore: boolean
}

/**
 * Where an agent-started job reports its end (ADR-0249): the conversation it
 * reports into, the run that started it, whether the agent wants the report,
 * and who stopped it when it did not exit on its own.
 */
export interface BackgroundJobDelivery {
  sessionId: string
  runId?: string
  notify: "on_exit" | "none"
  /** `expired`: it ran as long as a detached job may. */
  stoppedBy?: "agent" | "person" | "owner" | "shutdown" | "expired"
}

/** A detached job that the Host is about to stop, as `jobs://expiring` carries it. */
export interface BackgroundJobExpiring {
  jobId: string
  command: string
  label?: string
  expiresAtMs: number
}

/** A job's end, as `jobs://exited` and `background_job_settlements` carry it. */
export interface BackgroundJobExit {
  jobId: string
  status: Exclude<BackgroundJobStatus, "running">
  exitCode?: number | null
  owner: BackgroundJobOwner
  endedAtMs: number
  startedAtMs: number
  command: string
  label?: string
  outputTail?: string
  delivery?: BackgroundJobDelivery
}

/**
 * Where an agent-registered monitor reports its verdict. `inline` once a
 * blocking `Monitor` call returned it, so it is not delivered again. `sent`
 * while the Host does not know yet whether that call got it.
 */
export interface BackgroundMonitorDelivery {
  sessionId: string
  runId?: string
  state: "pending" | "sent" | "inline"
}

export interface BackgroundMonitorRecord {
  id: string
  condition: { kind: string; [key: string]: unknown }
  owner: BackgroundJobOwner
  status: "waiting" | "fired" | "unsatisfiable" | "cancelled" | "expired"
  createdAtMs: number
  settledAtMs?: number
  expiresAtMs?: number
  detail?: string
  label?: string
  delivery?: BackgroundMonitorDelivery
}

export interface BackgroundJobSettlements {
  jobs: BackgroundJobExit[]
  monitors: BackgroundMonitorRecord[]
}

export async function listBackgroundJobs(
  owner?: BackgroundJobOwner
): Promise<BackgroundJobRecord[]> {
  const result = await readSupervisorList<{ jobs: BackgroundJobRecord[] }>(
    "background_job_list",
    owner ? { owner } : {}
  )
  return result.jobs
}

export async function readBackgroundJobTail(
  job: Pick<BackgroundJobRecord, "id" | "totalOutputBytes">,
  maxBytes = 8192
): Promise<BackgroundJobOutput> {
  return transport.call<BackgroundJobOutput>("background_job_read", {
    jobId: job.id,
    fromOffset: Math.max(0, job.totalOutputBytes - maxBytes),
    maxBytes,
  })
}

/**
 * Read a job's merged output from an absolute byte offset. Callers that need
 * the whole stream loop while `hasMore` is true, advancing `fromOffset` to
 * `nextOffset` (the scheduler script runner does this to capture stdout).
 */
export function readBackgroundJobOutput(
  jobId: string,
  fromOffset: number,
  maxBytes = 8192
): Promise<BackgroundJobOutput> {
  return transport.call<BackgroundJobOutput>("background_job_read", {
    jobId,
    fromOffset: Math.max(0, fromOffset),
    maxBytes,
  })
}

export type BackgroundStopReceipt<T> = T & { stopInitiated?: boolean }

export function killBackgroundJob(
  jobId: string
): Promise<BackgroundStopReceipt<BackgroundJobRecord>> {
  return transport.call<BackgroundStopReceipt<BackgroundJobRecord>>("background_job_kill", {
    jobId,
  })
}

/**
 * Let a detached job go on for another day. Returns when it is stopped now.
 * Call it from the gesture that asks for it only: a paired Host takes a
 * person's approval for it.
 */
export async function extendBackgroundJob(jobId: string): Promise<number> {
  const { withInteractiveApproval } = await import("@/lib/tauri/interactive-approval")
  const { expiresAtMs } = await transport.call<{ expiresAtMs: number }>(
    "background_job_extend",
    await withInteractiveApproval("background_job_extend", { jobId })
  )
  return expiresAtMs
}

/**
 * Start the command of a scheduled task. Asked for again with the same
 * `startKey`, the Host returns the job that the first request started, so a
 * caller that lost the answer never starts a second process.
 */
export function spawnScheduledBackgroundJob(input: {
  taskId: string
  command: string
  cwd: string
  label?: string
  startKey?: string
  /** The Host stops the process this long after its start. Whole milliseconds. */
  maxRuntimeMs?: number
}): Promise<BackgroundJobRecord> {
  return transport.call<BackgroundJobRecord>("background_job_spawn_scheduled", input)
}

/**
 * Start a shell command for an External Bridge client. The host owns the job
 * under the synthetic session `external-bridge:jobs:<clientId>`, so the
 * per-session job cap and owner listing are per client.
 */
export function spawnBridgeBackgroundJob(input: {
  clientId: string
  command: string
  cwd: string
  label?: string
}): Promise<BackgroundJobRecord> {
  return transport.call<BackgroundJobRecord>("background_job_spawn_bridge", input)
}

/** The owner a bridge client's jobs are filed under (mirrors the Rust command). */
export function bridgeJobOwner(clientId: string): BackgroundJobOwner {
  return { kind: "session", sessionId: `external-bridge:jobs:${clientId}` }
}

/**
 * Start a chat composer's `!` line as a supervised job. `program` + `args` are
 * the argv built from the user's configured shell; `command` is the line as
 * typed, for display. The host files the job under
 * {@link chatShellJobOwner}, never under the bare session the agent owns.
 * `adminLease` is the step-up lease a paired client presents after the host
 * refused for want of interactive approval.
 */
export function spawnSessionBackgroundJob(input: {
  sessionId: string
  command: string
  program: string
  args: string[]
  cwd: string
  label?: string
  adminLease?: string
}): Promise<BackgroundJobRecord> {
  const { adminLease, ...request } = input
  return transport.call<BackgroundJobRecord>(
    "background_job_spawn_session",
    adminLease ? { ...request, adminLease } : request
  )
}

/** The owner a chat session's `!` jobs are filed under (mirrors the Rust command). */
export function chatShellJobOwner(sessionId: string): BackgroundJobOwner {
  return { kind: "session", sessionId: `chat-shell:${sessionId}` }
}

/**
 * Long-poll a job's output from `fromOffset`: resolves as soon as new bytes
 * land or the job settles, or after `waitMs` (the host caps it at 30s).
 */
export function waitBackgroundJobOutput(
  jobId: string,
  fromOffset: number,
  options: { maxBytes?: number; waitMs?: number } = {}
): Promise<BackgroundJobOutput> {
  return transport.call<BackgroundJobOutput>("background_job_wait", {
    jobId,
    fromOffset: Math.max(0, fromOffset),
    maxBytes: options.maxBytes ?? 8192,
    waitMs: options.waitMs ?? 0,
  })
}

export async function listBackgroundMonitors(): Promise<BackgroundMonitorRecord[]> {
  const result = await readSupervisorList<{ monitors: BackgroundMonitorRecord[] }>(
    "background_monitor_list",
    {}
  )
  return result.monitors
}

export function cancelBackgroundMonitor(
  monitorId: string
): Promise<BackgroundStopReceipt<BackgroundMonitorRecord>> {
  return transport.call<BackgroundStopReceipt<BackgroundMonitorRecord>>(
    "background_monitor_cancel",
    { monitorId }
  )
}

/** `startKey` works as in {@link spawnScheduledBackgroundJob}. */
export function registerScheduledBackgroundMonitor(input: {
  taskId: string
  condition: BackgroundMonitorCondition
  expiresAtMs?: number
  label?: string
  startKey?: string
}): Promise<BackgroundMonitorRecord> {
  return transport.call<BackgroundMonitorRecord>("background_monitor_register_scheduled", input)
}

/** The last one of a page of ends: when it ended, and its id. */
export interface BackgroundSettledAt {
  atMs: number
  id: string
}

/** Where the next page of ends starts. */
export interface BackgroundSettlementsPage {
  jobsAfter?: BackgroundSettledAt
  monitorsAfter?: BackgroundSettledAt
}

/**
 * Ends of jobs and monitors that conversations are still owed, oldest first,
 * for a consumer reconciling the events it missed (ADR-0249 §7). There may be
 * more of them than one answer holds: ask again after the last ones, until
 * both lists are empty.
 */
export function listBackgroundJobSettlements(
  page: BackgroundSettlementsPage = {}
): Promise<BackgroundJobSettlements> {
  return transport.call<BackgroundJobSettlements>("background_job_settlements", { ...page })
}

/**
 * Take the delivery of an ended job's or settled monitor's outcome for
 * `consumer` (ADR-0249 §7). Several consumers can hear one end; only the
 * first to claim it delivers, and the claimant may claim again.
 */
export async function claimBackgroundJobDelivery(input: {
  kind: "job" | "monitor"
  id: string
  consumer: string
}): Promise<boolean> {
  const result = await transport.call<{ claimed: boolean }>("background_job_claim_delivery", input)
  return result.claimed === true
}
