/**
 * A `!` line in a conversation bound to a lightweight SSH workspace
 * (ADR-0082 D1.2, amended by ADR-0235).
 *
 * Such a conversation has no local working directory, and its line must never
 * run on this machine. It runs on the SSH host instead, in the workspace's
 * remote root, through the workspace facade's `personStart`: the saved
 * profile and confinement the agent's `ssh_workspace_exec` uses. It is the
 * person typing, as in the interactive SSH terminal tab, so a restricted
 * (untrusted) folder runs it too.
 *
 * It runs as a job on this desktop's SSH job registry
 * (`crates/cognia-terminal/src/ssh_exec_job.rs`, `lib/terminal/ssh-exec-jobs.ts`),
 * the remote twin of a Host job, and follows the `!` job model
 * (`./shell-job-run.ts`) with the same run: its output streams into the card,
 * Stop ends it, "Move to background" turns the card into a note and posts the
 * result as a new message, and it is listed in the Job Center. The registry
 * outlives the composer and serves every window, so a reloaded conversation
 * picks the card back up where the job is.
 *
 * Where it differs, the lines say so rather than fake it:
 *
 * - **Stop** asks the host to send the command TERM, then KILL, and closes
 *   the channel. When the host never reports that the command ended, the
 *   result says so: with no terminal, the command can keep running until it
 *   next writes output.
 * - **No full log.** The registry keeps the last 1 MiB; the card shows the
 *   last 64 KiB, as for a Host job.
 * - **This desktop only.** The job lives in this app. Another device viewing
 *   the conversation, or this one after the app restarted, shows the card as
 *   detached and writes nothing.
 * - **Starting can fail** before anything runs: a missing saved host, a
 *   folder that no longer resolves, a refused or unknown host key, missing
 *   credentials. The card is posted first (the host may take seconds to
 *   dial) and becomes that error.
 */

import type { UIMessage } from "ai"

import type { BackgroundJobOutput, BackgroundJobRecord } from "@/lib/jobs/background-jobs"
import type { ShellJobBlock, ShellJobRemote } from "@/lib/slash-commands/system-blocks"
import { openLightweightSshWorkspace } from "@/lib/terminal/lightweight-ssh-workspace"
import { readSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import {
  cancelSshExec,
  listSshExecJobs,
  mintSshExecId,
  readSshExecJob,
  readSshExecJobTail,
  waitSshExecJob,
  type SshExecJobRecord,
  type SshExecJobSlice,
} from "@/lib/terminal/ssh-exec-jobs"
import {
  sshWorkspaceLabel,
  type SessionSshWorkspaceBinding,
} from "@/lib/terminal/ssh-workspace-binding"
import { loggers } from "@cognia/logging"
import { formatShellJobResult, type ShellJobCopy, type ShellJobResult } from "./shell-job"
import {
  buildShellJobCardMessage,
  followShellJobRun,
  shellJobCardMessageId,
  ShellJobRun,
  type ShellJobHost,
  type ShellJobTranscript,
  type ShellRunView,
} from "./shell-job-run"

/** A `!` card for a line that runs on an SSH host. */
export type SshShellJobBlock = ShellJobBlock & { remote: ShellJobRemote }

/** The registry calls a run makes, injected for tests. */
export interface SshShellJobApi {
  list: (sessionId: string) => Promise<SshExecJobRecord[]>
  read: (jobId: string, fromOffset: number, maxBytes: number) => Promise<SshExecJobSlice>
  wait: (
    jobId: string,
    fromOffset: number,
    options: { maxBytes?: number; waitMs?: number }
  ) => Promise<SshExecJobSlice>
  tail: (
    job: Pick<SshExecJobRecord, "id" | "totalOutputBytes">,
    maxBytes: number
  ) => Promise<SshExecJobSlice>
  cancel: (jobId: string) => Promise<boolean>
}

export const DEFAULT_SSH_SHELL_JOB_API: SshShellJobApi = {
  list: (sessionId) => listSshExecJobs(sessionId),
  read: (jobId, fromOffset, maxBytes) => readSshExecJob(jobId, fromOffset, maxBytes),
  wait: (jobId, fromOffset, options) => waitSshExecJob(jobId, fromOffset, options),
  tail: (job, maxBytes) => readSshExecJobTail(job, maxBytes),
  cancel: (jobId) => cancelSshExec(jobId),
}

export interface SshShellRunDeps {
  transcript: ShellJobTranscript
  copy: ShellJobCopy
  /** Test seam: defaults to {@link DEFAULT_SSH_SHELL_JOB_API}. */
  api?: SshShellJobApi
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function asOutput(slice: SshExecJobSlice): BackgroundJobOutput {
  return {
    fromOffset: slice.fromOffset,
    nextOffset: slice.nextOffset,
    data: slice.data,
    status: slice.status,
    ...(slice.exitCode !== null ? { exitCode: slice.exitCode } : {}),
    hasMore: slice.hasMore,
  }
}

function asRecord(record: SshExecJobRecord): BackgroundJobRecord {
  return {
    id: record.id,
    command: record.command,
    cwd: record.cwd,
    owner: { kind: "session", sessionId: record.sessionId },
    status: record.status,
    ...(record.exitCode !== null ? { exitCode: record.exitCode } : {}),
    startedAtMs: record.startedAtMs,
    ...(record.endedAtMs !== null ? { endedAtMs: record.endedAtMs } : {}),
    totalOutputBytes: record.totalOutputBytes,
    // The ring dropped everything before its oldest retained byte.
    droppedOutputBytes: record.firstRetainedOffset,
    ...(record.label ? { label: record.label } : {}),
  }
}

/**
 * The registry, in the shape a run polls a Host with. `wait` always reaches
 * it: the jobs live on this desktop, never on a selected remote Host.
 */
function sshJobHost(api: SshShellJobApi, sessionId: string): ShellJobHost {
  return {
    wait: async (jobId, fromOffset, options = {}) =>
      asOutput(await api.wait(jobId, fromOffset, options)),
    read: async (jobId, fromOffset, maxBytes = 8192) =>
      asOutput(await api.read(jobId, fromOffset, maxBytes)),
    list: async () => (await api.list(sessionId)).map(asRecord),
    tail: async (job, maxBytes = 8192) => asOutput(await api.tail(job, maxBytes)),
    kill: (jobId) => api.cancel(jobId),
    canLongPoll: () => true,
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }
}

function textMessage(id: string, text: string): UIMessage {
  return { id, role: "system", parts: [{ type: "text", text }] as UIMessage["parts"] }
}

/** A `!` line on an SSH host: a Host job's run, over the SSH job registry. */
export class SshShellRun extends ShellJobRun {
  /** Set while the job is being registered; a Stop then waits for it. */
  private starting = false
  private stopRequested = false

  constructor(
    private readonly block: SshShellJobBlock,
    deps: SshShellRunDeps,
    private readonly api: SshShellJobApi,
    /** Registers the job; `null` when re-attaching to one that exists. */
    private readonly start: (() => Promise<unknown>) | null
  ) {
    super(block, deps, sshJobHost(api, block.sessionId))
  }

  private get hostLabel(): string {
    return this.block.remote.label
  }

  protected override async begin(): Promise<boolean> {
    if (!this.start) return true
    this.starting = true
    try {
      await this.start()
    } catch (error) {
      const detail = errorText(error)
      loggers.chat.warn("a remote shell line did not start", {
        jobId: this.block.jobId,
        error: detail,
      })
      this.update({ phase: "settled", status: "failed", stopping: false })
      await this.write(
        textMessage(
          shellJobCardMessageId(this.block.jobId),
          this.deps.copy.remoteFailed(this.block.command, this.hostLabel, detail)
        )
      )
      return false
    } finally {
      this.starting = false
    }
    if (this.stopRequested) {
      try {
        await super.stop()
      } catch (error) {
        loggers.chat.warn("stopping a remote shell line failed", {
          jobId: this.block.jobId,
          error: errorText(error),
        })
        this.update({ stopping: false })
      }
    }
    return true
  }

  /** A Stop pressed while the job is still being registered lands once it is. */
  override async stop(): Promise<void> {
    if (this.starting) {
      this.stopRequested = true
      this.update({ stopping: true })
      return
    }
    await super.stop()
  }

  protected override movedToBackgroundText(command: string): string {
    return this.deps.copy.remoteMovedToBackground(command, this.hostLabel)
  }

  protected override lostText(command: string, detail: string): string {
    return this.deps.copy.remoteLost(command, this.hostLabel, detail)
  }

  /** The registry's own record: why it failed, and whether a stop was confirmed. */
  private async record(): Promise<SshExecJobRecord | undefined> {
    try {
      return (await this.api.list(this.block.sessionId)).find(
        (candidate) => candidate.id === this.block.jobId
      )
    } catch {
      return undefined
    }
  }

  protected override async settledText(result: ShellJobResult): Promise<string> {
    const { copy } = this.deps
    if (result.status === "failed") {
      const record = await this.record()
      return copy.remoteFailed(result.command, this.hostLabel, record?.detail ?? copy.statusFailed)
    }
    const text = formatShellJobResult(copy, result, copy.remoteTruncated)
    if (result.status !== "killed") return text
    const record = await this.record()
    return record?.stopConfirmed === false
      ? `${text}\n\n${copy.remoteStopUnconfirmed(this.hostLabel)}`
      : text
  }
}

/** The saved host's label for `binding`, as the card names it. */
function hostLabelOf(binding: SessionSshWorkspaceBinding): string {
  return sshWorkspaceLabel(
    binding,
    readSavedSshHosts().find((profile) => profile.id === binding.profileId)
  )
}

/**
 * Pick up a card after a reload, or in the Job Center's window: follow the
 * job when this desktop has it, else show it detached and write nothing. It
 * may be running fine elsewhere (another device viewing the conversation), or
 * it ended with an app that has since restarted.
 */
export function reattachSshShellRun(block: SshShellJobBlock, deps: SshShellRunDeps): ShellRunView {
  return followShellJobRun(
    block.jobId,
    () => new SshShellRun(block, deps, deps.api ?? DEFAULT_SSH_SHELL_JOB_API, null),
    { reattach: true }
  )
}

export interface StartSshShellLineInput {
  sessionId: string
  binding: SessionSshWorkspaceBinding
  /** The line as typed, without the `!`. */
  line: string
  transcript: ShellJobTranscript
  copy: ShellJobCopy
  /** Job Center label, already translated. */
  label?: string
  /** Test seam: registers the job; defaults to the facade's `personStart`. */
  start?: (jobId: string) => Promise<unknown>
  /** Test seam: defaults to {@link DEFAULT_SSH_SHELL_JOB_API}. */
  api?: SshShellJobApi
  /** Test seam: the saved host the label names. */
  hostLabel?: string
}

/**
 * Post the card for `line` in the conversation and start it on the host.
 * The card goes in first: the run rewrites that row, and a fast `ls` must not
 * settle before it exists.
 */
export async function startSshShellLine(input: StartSshShellLineInput): Promise<ShellRunView> {
  const jobId = mintSshExecId("job")
  const block: SshShellJobBlock = {
    kind: "shell-job",
    jobId,
    sessionId: input.sessionId,
    command: input.line,
    cwd: input.binding.remoteRoot,
    remote: {
      kind: "ssh",
      profileId: input.binding.profileId,
      label: input.hostLabel ?? hostLabelOf(input.binding),
    },
  }
  try {
    await input.transcript.upsert(input.sessionId, buildShellJobCardMessage(block))
  } catch (error) {
    loggers.chat.error("posting a remote shell line's card failed", error, { jobId })
  }
  const start =
    input.start ??
    ((id: string) =>
      openLightweightSshWorkspace(input.binding).personStart(input.line, {
        jobId: id,
        sessionId: input.sessionId,
        ...(input.label ? { label: input.label } : {}),
      }))
  const api = input.api ?? DEFAULT_SSH_SHELL_JOB_API
  return followShellJobRun(
    jobId,
    () =>
      new SshShellRun(block, { transcript: input.transcript, copy: input.copy, api }, api, () =>
        start(jobId)
      )
  )
}
