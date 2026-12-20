/**
 * Resume a Squad run that parked waiting for the SSH host of its lightweight
 * SSH workspace (ADR-0082, 2026-12-17 amendment).
 *
 * A run in an SSH folder parks with `ssh_host_unreachable`,
 * `ssh_host_unverified` or `ssh_workspace_untrusted` (`team-recovery.ts`) and
 * raises the ordinary `team_recovery` review. Its member worktrees stay on the
 * host. Once the host answers again the run is resumed by answering that
 * review with `retry_same_host` through the shared control gate, exactly as a
 * person pressing it would: nothing here bypasses the gate, the review or its
 * claim, and a second press (another window, the conversation's footer) is
 * answered by the gate as a duplicate.
 *
 * Resuming re-verifies the host first. The probe goes through the trust-gated
 * agent channel (`lib/terminal/ssh-workspace-git.ts`), so a changed or unknown
 * host key, a one-time-code prompt, or a folder that is restricted now keeps
 * the run parked, and says which. The lifecycle re-verifies again on re-entry
 * (readiness with the frozen folder), so a probe that raced a change cannot
 * carry the run past it.
 *
 * Two callers: the desktop runtime `ssh-squad-host-watch`
 * ({@link startSshSquadHostWatch}), which checks every parked run's host on
 * an interval and whenever a folder's trust changes, so a run resumes when
 * its host comes back whatever screen is open; and the conversation's footer,
 * whose "Retry now" runs the same resume at once.
 */

import { isTerminalTeamStatus } from "@cognia/agent-orchestration/rules"
import type { HostProfile } from "@/lib/platform/capabilities"
import type { AgentTeamRunRecord } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

import { SSH_WORKSPACE_RECOVERY_REASONS } from "../durable/team-recovery"
import { readFrozenRemoteWorkspace } from "../workspace/ssh-workspace-controller"

/** How often the host watch checks the hosts of parked runs. */
export const SSH_SQUAD_HOST_WATCH_INTERVAL_MS = 60_000

/** A run parked waiting for the SSH host of its folder. */
export interface ParkedSshSquadRun {
  runId: string
  teamId: string
  /** The run's id on the execution journal: what the control gate takes. */
  executionRunId: string
  /** `ssh_host_unreachable`, `ssh_host_unverified` or `ssh_workspace_untrusted`. */
  reason: string
  /** The folder the run froze at start: the one resumed into, never another. */
  binding: SessionSshWorkspaceBinding
  /** The pending `team_recovery` review; null until it is raised. */
  interruptId: string | null
}

/** Where a Squad's runs stand, for a conversation that shows it. */
export interface SshSquadRunState {
  /** A run is underway: neither finished nor parked waiting for its host. */
  active: boolean
  /** The latest run parked waiting for its host, if any. */
  parked: ParkedSshSquadRun | null
}

export type SshSquadProbe = "ok" | "host_unreachable" | "host_unverified" | "untrusted"

export type SshSquadResumeOutcome =
  | "resumed"
  /** The host still does not answer. */
  | "host_unreachable"
  /** The host key changed or is unknown, or the host asks for a one-time code. */
  | "host_unverified"
  /** The folder is restricted, or this desktop has no pinned host key for it. */
  | "untrusted"
  /** No review to answer (the run moved on), or the gate refused the answer. */
  | "not_resumable"

export interface SshSquadResumeDeps {
  listRuns?: (teamId?: string) => Promise<AgentTeamRunRecord[]>
  listInterrupts?: (executionRunId: string) => Promise<ExecutionRunInterrupt[]>
  /** Raise (or find) the run's `team_recovery` review. */
  ensureInterrupt?: (runId: string) => Promise<{ interruptId: string } | undefined>
  probe?: (binding: SessionSshWorkspaceBinding, signal?: AbortSignal) => Promise<SshSquadProbe>
  dispatch?: (input: {
    executionRunId: string
    interruptId: string
    hostProfile: HostProfile
    surface: string
  }) => Promise<{ accepted: boolean }>
}

/** The journal id of a team run (`agentTeamExecutionRunId`), without importing the bridge. */
function executionRunIdOf(runId: string): string {
  return `execution:team:${runId}`
}

async function defaultListRuns(teamId?: string) {
  const { listAgentTeamRuns } = await import("@/lib/db/agent-team-runtime")
  return listAgentTeamRuns(teamId)
}

async function defaultListInterrupts(executionRunId: string) {
  const { getDb } = await import("@/lib/db/schema")
  return getDb().executionRunInterrupts.where("runId").equals(executionRunId).toArray()
}

async function defaultEnsureInterrupt(runId: string) {
  const { ensureTeamRecoveryInterrupt } = await import("../durable/team-recovery")
  return ensureTeamRecoveryInterrupt(runId)
}

/** The code a typed facade error carries, or "". */
function codeOf(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code: unknown }).code)
    : ""
}

/** Trust first, then a trivial command: the order the facade itself refuses in. */
export async function probeSshSquadHost(
  binding: SessionSshWorkspaceBinding,
  signal?: AbortSignal
): Promise<SshSquadProbe> {
  const { createSshWorkspaceGit } = await import("@/lib/terminal/ssh-workspace-git")
  try {
    const channel = createSshWorkspaceGit(binding)
    const trust = await channel.trust()
    if (trust.state !== "trusted") return "untrusted"
    return (await channel.reachable(signal)) ? "ok" : "host_unreachable"
  } catch (error) {
    const code = codeOf(error)
    if (code === "ssh_workspace_host_unverified") return "host_unverified"
    if (code === "lightweight_ssh_workspace_untrusted") return "untrusted"
    return "host_unreachable"
  }
}

async function defaultDispatch(input: {
  executionRunId: string
  interruptId: string
  hostProfile: HostProfile
  surface: string
}) {
  const { dispatchRunControl } = await import("@/lib/execution/run-control-dispatch")
  return dispatchRunControl({
    runId: input.executionRunId,
    action: "approve",
    surface: input.surface,
    hostProfile: input.hostProfile,
    interruptId: input.interruptId,
    reviewDecision: { kind: "team_recovery", choice: "retry_same_host" },
  })
}

/** Whether a run is parked on its SSH host; its frozen folder when it is. */
function parkedBinding(run: AgentTeamRunRecord): SessionSshWorkspaceBinding | null {
  if (run.status !== "needs_input") return null
  if (!run.recoveryReason || !SSH_WORKSPACE_RECOVERY_REASONS.has(run.recoveryReason)) return null
  const binding = readFrozenRemoteWorkspace(run.executionConstraints)
  return binding && binding !== "invalid" ? binding : null
}

async function toParked(
  run: AgentTeamRunRecord,
  binding: SessionSshWorkspaceBinding,
  deps: SshSquadResumeDeps
): Promise<ParkedSshSquadRun> {
  const executionRunId = executionRunIdOf(run.id)
  const review = (await (deps.listInterrupts ?? defaultListInterrupts)(executionRunId)).find(
    (row) => row.type === "team_recovery" && row.status === "pending"
  )
  return {
    runId: run.id,
    teamId: run.teamId,
    executionRunId,
    reason: run.recoveryReason!,
    binding,
    interruptId: review?.id ?? null,
  }
}

/** Every run parked waiting for its SSH host, newest first. */
export async function listParkedSshSquadRuns(
  deps: SshSquadResumeDeps = {}
): Promise<ParkedSshSquadRun[]> {
  const runs = [...(await (deps.listRuns ?? defaultListRuns)())].sort(
    (a, b) => b.updatedAt - a.updatedAt
  )
  const parked: ParkedSshSquadRun[] = []
  for (const run of runs) {
    const binding = parkedBinding(run)
    if (binding) parked.push(await toParked(run, binding, deps))
  }
  return parked
}

/**
 * Where one Squad's runs stand. Read-only, so a live query can run it: the
 * review is only looked up here, never raised.
 */
export async function readSshSquadRunState(
  teamId: string,
  deps: SshSquadResumeDeps = {}
): Promise<SshSquadRunState> {
  const runs = [...(await (deps.listRuns ?? defaultListRuns)(teamId))].sort(
    (a, b) => b.updatedAt - a.updatedAt
  )
  let parked: ParkedSshSquadRun | null = null
  let active = false
  for (const run of runs) {
    if (isTerminalTeamStatus(run.status)) continue
    const binding = parkedBinding(run)
    if (binding) {
      parked ??= await toParked(run, binding, deps)
    } else {
      active = true
    }
  }
  return { active, parked }
}

/**
 * Probe the host through the trust-gated channel and, when it answers and the
 * folder is trusted, answer the parked run's review with `retry_same_host`.
 */
export async function resumeParkedSshSquadRun(
  input: {
    parked: Pick<ParkedSshSquadRun, "runId" | "executionRunId" | "binding" | "interruptId">
    hostProfile: HostProfile
    /** Names the pressing surface in the gate's idempotency key. */
    surface: string
    signal?: AbortSignal
  },
  deps: SshSquadResumeDeps = {}
): Promise<SshSquadResumeOutcome> {
  const probe = await (deps.probe ?? probeSshSquadHost)(input.parked.binding, input.signal)
  if (probe !== "ok") return probe
  if (input.signal?.aborted) return "not_resumable"
  // A review lost to a crash between parking and raising it is raised here:
  // `ensureTeamRecoveryInterrupt` is idempotent and answers a terminal run
  // with nothing.
  const interruptId =
    input.parked.interruptId ??
    (await (deps.ensureInterrupt ?? defaultEnsureInterrupt)(input.parked.runId))?.interruptId
  if (!interruptId || input.signal?.aborted) return "not_resumable"
  const outcome = await (deps.dispatch ?? defaultDispatch)({
    executionRunId: input.parked.executionRunId,
    interruptId,
    hostProfile: input.hostProfile,
    surface: input.surface,
  })
  return outcome.accepted ? "resumed" : "not_resumable"
}

export interface SshSquadHostWatchOptions {
  hostProfile: HostProfile
  log: (level: "info" | "warn" | "error", message: string) => void
  intervalMs?: number
  /** Re-check at once when a folder's trust changes; returns its unsubscribe. */
  onTrustChange?: (listener: () => void) => () => void
  deps?: SshSquadResumeDeps
}

/** The surface the watch answers reviews as. */
export const SSH_SQUAD_HOST_WATCH_SURFACE = "ssh-host-watch"

/**
 * Check the hosts of parked runs on an interval and on every trust change, and
 * resume each run whose host answers. One probe per folder per pass; passes
 * never overlap (a request during a pass runs one more pass after it).
 * Returns the teardown.
 */
export function startSshSquadHostWatch(options: SshSquadHostWatchOptions): () => void {
  const controller = new AbortController()
  let running = false
  let again = false

  const pass = async () => {
    if (controller.signal.aborted) return
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        const parked = await listParkedSshSquadRuns(options.deps)
        const probes = new Map<string, Promise<SshSquadProbe>>()
        for (const run of parked) {
          if (controller.signal.aborted) return
          const key = `${run.binding.profileId}\u0000${run.binding.remoteRoot}`
          let probe = probes.get(key)
          if (!probe) {
            probe = (options.deps?.probe ?? probeSshSquadHost)(run.binding, controller.signal)
            probes.set(key, probe)
          }
          const probed = await probe
          const outcome = await resumeParkedSshSquadRun(
            {
              parked: run,
              hostProfile: options.hostProfile,
              surface: SSH_SQUAD_HOST_WATCH_SURFACE,
              signal: controller.signal,
            },
            { ...options.deps, probe: async () => probed }
          )
          if (outcome === "resumed") {
            options.log("info", `Squad run ${run.runId} resumed: its SSH host answers again`)
          }
        }
      } while (again && !controller.signal.aborted)
    } catch (error) {
      if (!controller.signal.aborted) {
        options.log(
          "warn",
          `SSH Squad host watch failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    } finally {
      running = false
    }
  }

  const timer: ReturnType<typeof setInterval> = setInterval(
    () => void pass(),
    options.intervalMs ?? SSH_SQUAD_HOST_WATCH_INTERVAL_MS
  )
  timer.unref?.()
  const stopTrust = options.onTrustChange?.(() => void pass())
  void pass()
  return () => {
    controller.abort()
    clearInterval(timer)
    stopTrust?.()
  }
}
