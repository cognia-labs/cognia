/**
 * This desktop's commands on lightweight SSH workspace hosts
 * (`crates/cognia-terminal/src/ssh_exec_job.rs`, ADR-0082 D1.2).
 *
 * A `!` line in an SSH conversation runs as a **job** there, the remote twin
 * of a Host job: it streams, runs on whether or not anyone watches, keeps the
 * last 1 MiB of its merged output readable by byte offset, and is stopped by
 * id. One registry serves every window of this desktop, so a reloaded
 * conversation and the Job Center follow the same job the composer started.
 * Starting one goes through the workspace facade
 * (`./lightweight-ssh-workspace.ts`), which confines its directory; this
 * module only reads, waits on and stops what already runs.
 *
 * `ssh_exec_cancel` also stops a one-shot command (`ssh_exec_command`) that
 * was sent with an `execId`: how the agent's `ssh_workspace_exec` honours a
 * cancelled call.
 *
 * Every call is client-local (`localTransport`): the jobs, the saved SSH
 * profiles and the pinned host keys live on this desktop only.
 */

import { localTransport } from "@/lib/tauri/transport-instance"

export type SshExecJobStatus = "running" | "exited" | "killed" | "interrupted" | "failed"

/** A job as the registry reports it. Absent values are `null`. */
export interface SshExecJobRecord {
  id: string
  sessionId: string
  command: string
  cwd: string
  label: string | null
  /** Where it runs, as `user@host[:port]`. */
  host: string | null
  status: SshExecJobStatus
  exitCode: number | null
  /** The signal it died of, when the host reported one. */
  signal: string | null
  startedAtMs: number
  endedAtMs: number | null
  totalOutputBytes: number
  /** The oldest output offset still readable. */
  firstRetainedOffset: number
  /** A Stop is in progress. */
  stopping: boolean
  /** For a stopped job: whether the host reported that the command ended. */
  stopConfirmed: boolean | null
  /** Why it failed or was interrupted, in English for the log. */
  detail: string | null
  hostKeyFingerprint: string | null
  transport: "russh" | "openssh" | null
}

/** A slice of a job's merged output, addressed by byte offset. */
export interface SshExecJobSlice {
  /** Past the asked offset when the bytes in between were dropped. */
  fromOffset: number
  nextOffset: number
  /** Led by a truncation marker when `droppedBytes` is non-zero. */
  data: string
  status: SshExecJobStatus
  exitCode: number | null
  hasMore: boolean
  droppedBytes: number
}

export type SshExecCall = <T>(command: string, args?: Record<string, unknown>) => Promise<T>

const desktopCall: SshExecCall = <T>(command: string, args?: Record<string, unknown>) =>
  localTransport.call<T>(command, args)

/** An id the registry accepts: unique, and `[A-Za-z0-9._:-]` only. */
export function mintSshExecId(kind: "job" | "exec"): string {
  return `ssh-${kind}-${globalThis.crypto.randomUUID()}`
}

/** The jobs this desktop knows, oldest first; one conversation's when given. */
export function listSshExecJobs(
  sessionId?: string,
  call: SshExecCall = desktopCall
): Promise<SshExecJobRecord[]> {
  return call<SshExecJobRecord[]>("ssh_exec_job_list", sessionId ? { sessionId } : {})
}

/** A job's output from `fromOffset`. */
export function readSshExecJob(
  jobId: string,
  fromOffset: number,
  maxBytes = 8192,
  call: SshExecCall = desktopCall
): Promise<SshExecJobSlice> {
  return call<SshExecJobSlice>("ssh_exec_job_read", {
    jobId,
    fromOffset: Math.max(0, fromOffset),
    maxBytes,
  })
}

/** The last `maxBytes` of a job's output. */
export function readSshExecJobTail(
  job: Pick<SshExecJobRecord, "id" | "totalOutputBytes">,
  maxBytes = 8192,
  call: SshExecCall = desktopCall
): Promise<SshExecJobSlice> {
  return readSshExecJob(job.id, Math.max(0, job.totalOutputBytes - maxBytes), maxBytes, call)
}

/**
 * Long-poll a job's output from `fromOffset`: resolves as soon as new bytes
 * land or the job ends, or after `waitMs` (the registry caps it at 30 s).
 */
export function waitSshExecJob(
  jobId: string,
  fromOffset: number,
  options: { maxBytes?: number; waitMs?: number } = {},
  call: SshExecCall = desktopCall
): Promise<SshExecJobSlice> {
  return call<SshExecJobSlice>("ssh_exec_job_wait", {
    jobId,
    fromOffset: Math.max(0, fromOffset),
    maxBytes: options.maxBytes ?? 8192,
    waitMs: options.waitMs ?? 0,
  })
}

/**
 * Stop the job or one-shot command `id`: the host is sent TERM, then KILL,
 * and the channel is closed. False when nothing by that id is running.
 */
export function cancelSshExec(id: string, call: SshExecCall = desktopCall): Promise<boolean> {
  return call<boolean>("ssh_exec_cancel", { id })
}
