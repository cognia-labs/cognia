/**
 * A `!` line in a conversation bound to a lightweight SSH workspace
 * (ADR-0082 D1.2, amended by ADR-0235).
 *
 * Such a conversation has no local working directory, and its line must never
 * run on this machine. It runs on the SSH host instead, in the workspace's
 * remote root, through the workspace facade's `personExec`: the same
 * `ssh_exec_command` path, confinement and saved profile the agent's
 * `ssh_workspace_exec` uses. It is the person typing, as in the interactive
 * SSH terminal tab, so a restricted (untrusted) folder runs it too.
 *
 * It fits the `!` job model (`./shell-job-run.ts`): the same card, the same
 * transcript rows under ids derived from the job id, the same "Move to
 * background" that turns the card into a note and posts the result as a new
 * message, and a registry that outlives the composer. What `ssh_exec_command`
 * cannot do, the card says rather than fakes:
 *
 * - **No streaming.** The command returns once, when the remote command exits:
 *   exit code, stdout and stderr. The card waits; the result lands whole.
 * - **No Stop.** The command takes no cancel signal and has no cancel command
 *   (`crates/cognia-terminal/src/ssh_exec.rs`), so the card offers none
 *   (`canStop: false`).
 * - **Bounded.** {@link REMOTE_SHELL_TIMEOUT_SECS} (the command's own
 *   ceiling) and {@link REMOTE_SHELL_MAX_OUTPUT_BYTES} per stream; past the
 *   timeout the channel closes and the outcome is reported as unknown.
 * - **Held by this window.** Only the window that started a line receives its
 *   result. A reload, or another window on the same conversation, shows the
 *   card as detached and writes nothing.
 *
 * Errors are reported as they come: a missing saved host, a folder that no
 * longer resolves, a refused or unknown host key, missing credentials, a
 * dropped connection.
 */

import type { UIMessage } from "ai"

import type { BackgroundJobStatus } from "@/lib/jobs/background-jobs"
import type { ShellJobBlock, ShellJobRemote } from "@/lib/slash-commands/system-blocks"
import {
  openLightweightSshWorkspace,
  type LightweightSshExecResult,
} from "@/lib/terminal/lightweight-ssh-workspace"
import { readSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import {
  sshWorkspaceLabel,
  type SessionSshWorkspaceBinding,
} from "@/lib/terminal/ssh-workspace-binding"
import { loggers } from "@cognia/logging"
import { appendTail, EMPTY_TAIL, formatShellJobResult, type ShellJobCopy } from "./shell-job"
import {
  buildShellJobCardMessage,
  shellJobCardMessageId,
  shellJobResultMessageId,
  type ShellJobSnapshot,
  type ShellJobTranscript,
  type ShellRunView,
} from "./shell-job-run"

/** The longest a remote line may run: `ssh_exec_command`'s own ceiling. */
export const REMOTE_SHELL_TIMEOUT_SECS = 300
/** The most output kept per stream on the host side: the command's own ceiling. */
export const REMOTE_SHELL_MAX_OUTPUT_BYTES = 1024 * 1024

/** A `!` card for a line that ran on an SSH host. */
export type SshShellJobBlock = ShellJobBlock & { remote: ShellJobRemote }

/** Runs the line on the host as the person, in the workspace root. */
export type SshShellExec = (command: string) => Promise<LightweightSshExecResult>

export interface SshShellRunDeps {
  transcript: ShellJobTranscript
  copy: ShellJobCopy
  exec: SshShellExec
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function textMessage(id: string, text: string): UIMessage {
  return { id, role: "system", parts: [{ type: "text", text }] as UIMessage["parts"] }
}

/** Stdout, then stderr: the command reports them apart, so they cannot interleave here. */
function mergedOutput(result: Pick<LightweightSshExecResult, "stdout" | "stderr">): string {
  if (!result.stderr) return result.stdout
  if (!result.stdout) return result.stderr
  return result.stdout.endsWith("\n")
    ? `${result.stdout}${result.stderr}`
    : `${result.stdout}\n${result.stderr}`
}

type Listener = () => void

export class SshShellRun implements ShellRunView {
  /** `ssh_exec_command` has no cancel: once sent, a line runs to its end or the timeout. */
  readonly canStop = false
  private snapshot: ShellJobSnapshot
  private readonly listeners = new Set<Listener>()

  constructor(
    private readonly block: SshShellJobBlock,
    private readonly deps: SshShellRunDeps
  ) {
    this.snapshot = {
      jobId: block.jobId,
      sessionId: block.sessionId,
      command: block.command,
      cwd: block.cwd,
      phase: "running",
      output: EMPTY_TAIL,
      status: "running",
      stopping: false,
    }
  }

  getSnapshot = (): ShellJobSnapshot => this.snapshot

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private update(patch: Partial<ShellJobSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  /** A failed write is logged, not thrown: the run is a detached promise. */
  private async write(message: UIMessage): Promise<void> {
    try {
      await this.deps.transcript.upsert(this.snapshot.sessionId, message)
    } catch (error) {
      loggers.chat.error("writing a remote shell line's transcript row failed", error, {
        jobId: this.snapshot.jobId,
        messageId: message.id,
      })
    }
  }

  /** The row the outcome goes in: the card, or a new message once it was moved away. */
  private outcomeId(): string {
    const { jobId, phase } = this.snapshot
    return phase === "background" ? shellJobResultMessageId(jobId) : shellJobCardMessageId(jobId)
  }

  /** Send the line and write its outcome. Resolves once that is written. */
  async run(): Promise<void> {
    try {
      let result: LightweightSshExecResult
      try {
        result = await this.deps.exec(this.block.command)
      } catch (error) {
        await this.fail(errorText(error))
        return
      }
      await this.settle(result)
    } finally {
      registry.delete(this.snapshot.jobId)
    }
  }

  private async settle(result: LightweightSshExecResult): Promise<void> {
    const id = this.outcomeId()
    const tail = appendTail(EMPTY_TAIL, mergedOutput(result))
    const output = { text: tail.text, truncated: tail.truncated || result.truncated }
    // No exit status means the remote command was ended by a signal.
    const status: BackgroundJobStatus = result.exitCode === null ? "interrupted" : "exited"
    const exitCode = result.exitCode ?? undefined
    this.update({ phase: "settled", status, exitCode, output })
    await this.write(
      textMessage(
        id,
        formatShellJobResult(
          this.deps.copy,
          { command: this.block.command, status, exitCode, output },
          this.deps.copy.remoteTruncated
        )
      )
    )
  }

  private async fail(detail: string): Promise<void> {
    const id = this.outcomeId()
    loggers.chat.warn("a remote shell line did not finish", {
      jobId: this.snapshot.jobId,
      error: detail,
    })
    this.update({ phase: "settled", status: "failed" })
    await this.write(
      textMessage(
        id,
        this.deps.copy.remoteFailed(this.block.command, this.block.remote.label, detail)
      )
    )
  }

  /**
   * Stop showing the card and post the result as a new message when the line
   * exits. The line itself is unaffected: it was already sent.
   */
  async moveToBackground(): Promise<void> {
    if (this.snapshot.phase !== "running") return
    const { jobId, command } = this.snapshot
    this.update({ phase: "background" })
    await this.write(
      textMessage(
        shellJobCardMessageId(jobId),
        this.deps.copy.remoteMovedToBackground(command, this.block.remote.label)
      )
    )
  }

  /** Never offered (`canStop` is false): the line cannot be stopped once sent. */
  async stop(): Promise<void> {
    throw new Error(
      `"${this.block.command}" was sent to ${this.block.remote.label} over SSH and cannot be stopped from here`
    )
  }
}

const registry = new Map<string, SshShellRun>()

/** The run following `jobId` in this window, if it started it. */
export function getSshShellRun(jobId: string): SshShellRun | undefined {
  return registry.get(jobId)
}

/** Begin a run for a card already in the transcript. Returns the existing run for its id. */
export function startSshShellRun(block: SshShellJobBlock, deps: SshShellRunDeps): SshShellRun {
  const existing = registry.get(block.jobId)
  if (existing) return existing
  const run = new SshShellRun(block, deps)
  registry.set(block.jobId, run)
  void run.run()
  return run
}

/**
 * A card with no run behind it: a reload, or a window that did not start the
 * line. Its result went to the window that sent it, so nothing is followed
 * and nothing is written.
 */
export function detachedSshShellRun(block: SshShellJobBlock): ShellRunView {
  const snapshot: ShellJobSnapshot = {
    jobId: block.jobId,
    sessionId: block.sessionId,
    command: block.command,
    cwd: block.cwd,
    phase: "detached",
    output: EMPTY_TAIL,
    status: "running",
    stopping: false,
  }
  return {
    canStop: false,
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    moveToBackground: async () => undefined,
    stop: async () => {
      throw new Error(`"${block.command}" is not followed in this window`)
    },
  }
}

/** The facade's `personExec` on `binding`, bounded as the command allows. */
export function sshWorkspaceShellExec(binding: SessionSshWorkspaceBinding): SshShellExec {
  return async (command) =>
    openLightweightSshWorkspace(binding).personExec(command, {
      timeoutSecs: REMOTE_SHELL_TIMEOUT_SECS,
      maxOutputBytes: REMOTE_SHELL_MAX_OUTPUT_BYTES,
    })
}

export interface StartSshShellLineInput {
  sessionId: string
  binding: SessionSshWorkspaceBinding
  /** The line as typed, without the `!`. */
  line: string
  transcript: ShellJobTranscript
  copy: ShellJobCopy
  /** Test seam: defaults to {@link sshWorkspaceShellExec}. */
  exec?: SshShellExec
  /** Test seam: the saved host the label names. */
  hostLabel?: string
}

/**
 * Post the card for `line` in the conversation and send it to the host. The
 * card goes in first: the run rewrites that row, and a fast `ls` must not
 * settle before it exists.
 */
export async function startSshShellLine(input: StartSshShellLineInput): Promise<SshShellRun> {
  const label =
    input.hostLabel ??
    sshWorkspaceLabel(
      input.binding,
      readSavedSshHosts().find((profile) => profile.id === input.binding.profileId)
    )
  const block: SshShellJobBlock = {
    kind: "shell-job",
    jobId: `ssh-${globalThis.crypto.randomUUID()}`,
    sessionId: input.sessionId,
    command: input.line,
    cwd: input.binding.remoteRoot,
    remote: { kind: "ssh", profileId: input.binding.profileId, label },
  }
  try {
    await input.transcript.upsert(input.sessionId, buildShellJobCardMessage(block))
  } catch (error) {
    loggers.chat.error("posting a remote shell line's card failed", error, { jobId: block.jobId })
  }
  return startSshShellRun(block, {
    transcript: input.transcript,
    copy: input.copy,
    exec: input.exec ?? sshWorkspaceShellExec(input.binding),
  })
}

/** Test seam: forget every run. */
export function __resetSshShellRunsForTests(): void {
  registry.clear()
}
