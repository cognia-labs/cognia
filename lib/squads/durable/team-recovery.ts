import {
  assessStoredTaskRecovery,
  isStoredChildStopped,
} from "@cognia/agent-orchestration/coordinator"
/**
 * The `team_recovery` review (ADR-0169).
 *
 * A Squad run that cannot be replayed from a verified safe point is never
 * resumed silently. It parks as `needs_input` with a reason code, and THIS
 * module raises the durable interrupt a person answers:
 *
 *   retry_same_host   re-queue every unfinished child, each on its own host
 *   retry_host        re-queue them on one named host (safe checkpoint only)
 *   restart_run       start a linked NEW run through the one launch seam and
 *                     stop this one
 *   terminate         stop this one
 *
 * A run parked before it dispatched anything (`squad_not_ready`,
 * `missing_execution_constraints`, `replacement_cleanup_failed`) has no
 * children to re-queue: it offers `restart_run` and `terminate` only, and the
 * decision validator refuses the rest against the subject's `choices`.
 *
 * The interrupt is the `ExecutionRunInterrupt` the Action Review contract
 * projects, so it is answered from the cockpit, a phone, the CLI or an IM card
 * alike, and survives a restart: the bootstrap re-arms every parked run that
 * has no pending recovery interrupt.
 */

import {
  getAgentTeamRun,
  dexieTeamRunStore,
  listAgentTeamChildRuns,
  listAgentTeamRecoveryCandidates,
  listAgentTeamRuns,
} from "@/lib/db/agent-team-runtime"
import { getDb } from "@/lib/db/schema"
import { agentTeamExecutionRunId } from "@/lib/execution/agent-team-bridge"
import { getExecutionRun, INTERRUPT_CLAIM_MAX_AGE_MS } from "@/lib/db/execution-runs"
import { isUnfinishedChild } from "@cognia/agent-orchestration/replay"
import { isTerminalTeamStatus, latestChildFor } from "@cognia/agent-orchestration/rules"
import { parkActiveSquadRun } from "../squad/squad-run-records"
import type {
  AgentTeamChildRun,
  AgentTeamRunRecord,
} from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type {
  ExecutionRunInterrupt,
  RunControlCommand,
  SquadReviewDecision,
  TeamRecoveryChoice,
} from "@cognia/plugin-contract/types/execution/run"

export const ALL_RECOVERY_CHOICES: readonly TeamRecoveryChoice[] = [
  "retry_same_host",
  "retry_host",
  "restart_run",
  "terminate",
]
export const LEGACY_RECOVERY_CHOICES: readonly TeamRecoveryChoice[] = ["restart_run", "terminate"]
/**
 * A run whose workspace exists on one Host only (`squadRunStaysOnThisHost`), or
 * that has nothing left but its integration: retrying means the same host,
 * never another one.
 */
export const SAME_HOST_RECOVERY_CHOICES: readonly TeamRecoveryChoice[] = [
  "retry_same_host",
  "restart_run",
  "terminate",
]
/**
 * The reasons a run in a lightweight SSH workspace parks on
 * (`sshSquadWaitReason` in `../workspace/ssh-workspace-controller.ts`): its
 * host stopped answering, could not be vouched for, or its folder became
 * restricted. Its member worktrees stay on the host for the resume.
 */
export const SSH_WORKSPACE_RECOVERY_REASONS: ReadonlySet<string> = new Set([
  "ssh_host_unreachable",
  "ssh_host_unverified",
  "ssh_workspace_untrusted",
])

/**
 * The team's tasks are done, but `merge-all` left changes outside their target
 * (`teamIntegrationGap`). Retrying runs the integration again, once a person
 * approved, fixed or abandoned what it was waiting for.
 */
export const INTEGRATION_RECOVERY_REASONS: ReadonlySet<string> = new Set([
  "integration_awaiting_approval",
  "integration_blocked",
])

/** Reason codes under which a parked run needs a recovery decision. */
export const SQUAD_NOT_READY = "squad_not_ready"

export const RECOVERY_REASONS: ReadonlySet<string> = new Set([
  "uncertain_side_effect",
  "stop_unconfirmed",
  "missing_checkpoint",
  "recover_needs_input",
  SQUAD_NOT_READY,
  "missing_execution_constraints",
  "replacement_cleanup_failed",
  "launch_failed",
  "reentry_failed",
  "dispatch_initialization_failed",
  "evidence_incomplete",
  ...SSH_WORKSPACE_RECOVERY_REASONS,
  ...INTEGRATION_RECOVERY_REASONS,
])

export interface TeamRecoverySubject extends Record<string, unknown> {
  reason: string
  choices: TeamRecoveryChoice[]
  uncertainChildIds: string[]
  /** Immutable attempt snapshot; absent only on legacy interrupts. */
  uncertainChildEpochs?: Record<string, number>
  /** The host the uncertain children ran on, when they agree on one. */
  hostRef?: string
}

export interface TeamRecoveryDeps {
  /** Immutable control claim, re-checked before each asynchronous effect. */
  claimToken?: string
  now?: () => number
  arm?: (input: {
    runId: string
    teamId: string
    projectId?: string
    instance: string
    subject: TeamRecoverySubject
  }) => Promise<{ interruptId: string; pending: boolean }>
  retryChild?: (childRunId: string, hostRef?: string) => Promise<unknown>
  control?: (runId: string, action: "resume" | "stop") => Promise<{ ok: boolean; reason?: string }>
  startReplacement?: (input: {
    teamId: string
    parentExecutionRunId: string
    sessionId?: string
    objective: string
    executionConstraints?: AgentTeamRunRecord["executionConstraints"]
  }) => Promise<{ started: boolean; executionRunId?: string; reason?: string }>
  listChildren?: (
    runId: string
  ) => Promise<
    Array<
      Pick<
        AgentTeamChildRun,
        "id" | "taskId" | "status" | "updatedAt" | "hostRef" | "dispatchEpoch"
      >
    >
  >
  assessReplay?: (runId: string) => Promise<{ safe: boolean; uncertainChildIds: string[] }>
}

export type TeamRecoveryApplyRefusal =
  | "interrupt_not_found"
  | "not_a_recovery"
  | "run_not_found"
  | "choice_not_offered"
  | "cross_host_unsafe"
  /** The run cannot use the device the retry is bound for (`RetryHostRefusedError`). */
  | "host_refused"
  | "restart_refused"
  | "control_refused"
  | "stop_unconfirmed"
  | "interrupt_stale"

export interface TeamRecoveryApplyResult {
  applied: boolean
  choice: TeamRecoveryChoice
  reason?: TeamRecoveryApplyRefusal
  /** Set on `restart_run`: the replacement's execution run id. */
  replacementExecutionRunId?: string
}

async function defaultArm(input: {
  runId: string
  teamId: string
  projectId?: string
  instance: string
  subject: TeamRecoverySubject
}): Promise<{ interruptId: string; pending: boolean }> {
  const { armSquadReview } = await import("../gates/squad-review-gate")
  const armed = await armSquadReview({
    runId: input.runId,
    teamId: input.teamId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    kind: "team_recovery",
    instance: input.instance,
    subject: input.subject,
    ...(input.subject.uncertainChildIds.length === 1
      ? {
          childRunId: input.subject.uncertainChildIds[0],
          dispatchEpoch: input.subject.uncertainChildEpochs?.[input.subject.uncertainChildIds[0]!],
        }
      : {}),
  })
  return { interruptId: armed.interruptId, pending: armed.settled === undefined }
}

async function defaultRetryChild(childRunId: string, hostRef?: string): Promise<unknown> {
  const { getDurableTeamCoordinator } = await import("./durable-runtime")
  return getDurableTeamCoordinator().retryChild(childRunId, hostRef)
}

async function defaultControl(runId: string, action: "resume" | "stop") {
  const { controlSquadRun } = await import("./durable-control")
  return controlSquadRun({ runId }, action)
}

async function defaultStartReplacement(input: {
  teamId: string
  parentExecutionRunId: string
  sessionId?: string
  objective: string
  executionConstraints?: AgentTeamRunRecord["executionConstraints"]
}) {
  const [{ startSquadRun }, { buildSquadStartInput }] = await Promise.all([
    import("../squad/start-squad-run"),
    import("../squad/build-start-input"),
  ])
  return startSquadRun(
    buildSquadStartInput({
      squadId: input.teamId,
      goal: input.objective,
      surface: {
        kind: "retry",
        replacesRunId: input.parentExecutionRunId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.executionConstraints ? { executionConstraints: input.executionConstraints } : {}),
      },
    })
  )
}

async function defaultListChildren(runId: string) {
  const { listAgentTeamChildRuns } = await import("@/lib/db/agent-team-runtime")
  return listAgentTeamChildRuns(runId)
}

async function defaultAssessReplay(runId: string) {
  const [{ assessStoredRunRecovery }, { dexieTeamRunStore }] = await Promise.all([
    import("@cognia/agent-orchestration/coordinator"),
    import("@/lib/db/agent-team-runtime"),
  ])
  return assessStoredRunRecovery(dexieTeamRunStore, runId, Date.now())
}

/** The recovery interrupts already raised for a run, pending or settled. */
async function listRecoveryInterrupts(runId: string): Promise<ExecutionRunInterrupt[]> {
  const rows = await getDb()
    .executionRunInterrupts.where("runId")
    .equals(agentTeamExecutionRunId(runId))
    .toArray()
  return rows.filter((row) => row.type === "team_recovery")
}

/** Whether somebody's answer to the run's recovery question is being carried out. */
export async function isRecoveryUnderWay(runId: string): Promise<boolean> {
  const abandoned = Date.now() - INTERRUPT_CLAIM_MAX_AGE_MS
  return (await listRecoveryInterrupts(runId)).some(
    ({ status, decidingClaim: claim }) =>
      status === "pending" && claim !== undefined && (claim.renewedAt ?? claim.at) > abandoned
  )
}

/**
 * Close the run's open recovery question: work went on without its answer, so
 * the attempts it asks about are no longer the current ones.
 */
export async function expireTeamRecoveryInterrupts(runId: string): Promise<void> {
  const open = (await listRecoveryInterrupts(runId)).filter((row) => row.status === "pending")
  if (open.length === 0) return
  const { expireRunInterruptFromSource } = await import("@/lib/execution/run-control")
  for (const row of open) await expireRunInterruptFromSource(row.runId, row.id)
}

/**
 * Raise (or find) the recovery interrupt for a parked run.
 *
 * Idempotent: a pending recovery is returned as is. After one was answered a
 * fresh instance is raised, because the situation the person decided on may
 * have recurred and the earlier receipt must stay what it was.
 */
export async function ensureTeamRecoveryInterrupt(
  runId: string,
  deps: TeamRecoveryDeps = {}
): Promise<{ interruptId: string; pending: boolean } | undefined> {
  const run = await getAgentTeamRun(runId)
  if (!run) return undefined
  if (isTerminalTeamStatus(run.status)) return undefined

  const existing = await listRecoveryInterrupts(runId)
  const pending = existing.find((row) => row.status === "pending")
  if (pending) return { interruptId: pending.id, pending: true }

  // Nothing to re-queue: a Squad that is not ready cannot dispatch children,
  // and a run without its constraints never did. Both restart as a new run or stop.
  const { squadRunStaysOnThisHost } = await import("./durable-runtime")
  const childless =
    run.recoveryReason === SQUAD_NOT_READY ||
    run.recoveryReason === "missing_execution_constraints" ||
    run.recoveryReason === "replacement_cleanup_failed"
  const children = childless ? [] : await (deps.listChildren ?? defaultListChildren)(runId)
  const replay = childless
    ? { safe: false, uncertainChildIds: [] }
    : await (deps.assessReplay ?? defaultAssessReplay)(runId)
  const hosts = new Set(
    children
      .filter((child) => replay.uncertainChildIds.includes(child.id))
      .map((child) => child.hostRef)
      .filter((host): host is string => Boolean(host))
  )
  const subject: TeamRecoverySubject = {
    reason: run.recoveryReason ?? "recover_needs_input",
    choices:
      run.executionConstraints?.version !== 1 || !run.executionConstraints.teamConfig
        ? ["terminate"]
        : [
            ...(childless
              ? LEGACY_RECOVERY_CHOICES
              : squadRunStaysOnThisHost(run.executionConstraints) ||
                  INTEGRATION_RECOVERY_REASONS.has(run.recoveryReason ?? "")
                ? SAME_HOST_RECOVERY_CHOICES
                : ALL_RECOVERY_CHOICES),
          ],
    uncertainChildIds: replay.uncertainChildIds,
    uncertainChildEpochs: Object.fromEntries(
      replay.uncertainChildIds.map((id) => [
        id,
        children.find((child) => child.id === id)?.dispatchEpoch ?? 0,
      ])
    ),
    ...(hosts.size === 1 ? { hostRef: [...hosts][0]! } : {}),
  }
  const instance = `r${existing.length + 1}`
  return (deps.arm ?? defaultArm)({
    runId,
    teamId: run.teamId,
    ...(run.projectId ? { projectId: run.projectId } : {}),
    instance,
    subject,
  })
}

/**
 * Bootstrap re-arm: every run parked on a recovery reason gets its interrupt
 * back if the one it had did not survive (or was never raised, as with a
 * legacy row the history import just created).
 */
export async function armPendingTeamRecoveries(
  deps: TeamRecoveryDeps = {}
): Promise<{ armed: number; alreadyPending: number }> {
  const candidates = await listAgentTeamRecoveryCandidates().catch(() => [] as AgentTeamRunRecord[])
  const parked = (await listAgentTeamRuns().catch(() => [] as AgentTeamRunRecord[])).filter(
    (run) =>
      run.status === "needs_input" && run.recoveryReason && RECOVERY_REASONS.has(run.recoveryReason)
  )
  const seen = new Set<string>()
  let armed = 0
  let alreadyPending = 0
  for (const run of [...parked, ...candidates]) {
    if (seen.has(run.id)) continue
    seen.add(run.id)
    if (run.status !== "needs_input") continue
    const before = await listRecoveryInterrupts(run.id)
    const result = await ensureTeamRecoveryInterrupt(run.id, deps).catch(() => undefined)
    if (!result) continue
    if (before.some((row) => row.status === "pending")) alreadyPending += 1
    else armed += 1
  }
  return { armed, alreadyPending }
}

/**
 * Apply an answered recovery. Called by the team control handler after the
 * gate claimed the decision. The result says what happened; loss of the
 * immutable control claim throws before the next effect can run.
 */
export async function applyTeamRecoveryDecision(
  runId: string,
  interrupt: Pick<ExecutionRunInterrupt, "subject"> & Partial<Pick<ExecutionRunInterrupt, "id">>,
  outcome: "approve" | "deny",
  decision: SquadReviewDecision | undefined,
  deps: TeamRecoveryDeps = {}
): Promise<TeamRecoveryApplyResult> {
  const result = await applyTeamRecoveryDecisionInner(runId, interrupt, outcome, decision, deps)
  const { recordSquadRecoveryOutcome } = await import("../squad/squad-telemetry")
  recordSquadRecoveryOutcome({
    runId,
    choice: result.choice,
    applied: result.applied,
    ...(result.reason ? { reason: result.reason } : {}),
  })
  return result
}

async function applyTeamRecoveryDecisionInner(
  runId: string,
  interrupt: Pick<ExecutionRunInterrupt, "subject"> & Partial<Pick<ExecutionRunInterrupt, "id">>,
  outcome: "approve" | "deny",
  decision: SquadReviewDecision | undefined,
  deps: TeamRecoveryDeps = {}
): Promise<TeamRecoveryApplyResult> {
  const choice: TeamRecoveryChoice =
    outcome === "deny" || decision?.kind !== "team_recovery" ? "terminate" : decision.choice
  const offered = (interrupt.subject as Partial<TeamRecoverySubject> | undefined)?.choices
  if (offered && !offered.includes(choice)) {
    return { applied: false, choice, reason: "choice_not_offered" }
  }
  const run = await getAgentTeamRun(runId)
  if (!run) return { applied: false, choice, reason: "run_not_found" }
  const control = deps.control ?? defaultControl
  const assertClaimCurrent = async () => {
    if (deps.claimToken && interrupt.id) {
      const row = await getDb().executionRunInterrupts.get(interrupt.id)
      if (row?.status !== "pending" || row.decidingClaim?.token !== deps.claimToken)
        throw new Error("interrupt_resolved")
    }
  }
  const parkRecovery = async (reason: string) => {
    await assertClaimCurrent()
    await parkActiveSquadRun(runId, reason, (deps.now ?? Date.now)())
  }

  const epochs = (interrupt.subject as Partial<TeamRecoverySubject> | undefined)
    ?.uncertainChildEpochs
  const epochsCurrent = async () => {
    const children = epochs ? await (deps.listChildren ?? defaultListChildren)(runId) : []
    await assertClaimCurrent()
    if (!epochs) return true // Legacy questions retain their previous behavior.
    return Object.entries(epochs).every(([id, epoch]) => {
      const child = children.find((row) => row.id === id)
      return child !== undefined && (child.dispatchEpoch ?? 0) === epoch
    })
  }
  const stale = async (): Promise<TeamRecoveryApplyResult> => {
    await parkRecovery("recover_needs_input")
    return { applied: false, choice, reason: "interrupt_stale" }
  }
  if (!(await epochsCurrent())) return stale()

  if (choice === "terminate") {
    const result = await control(runId, "stop")
    return result.ok || result.reason === "already_terminal"
      ? { applied: true, choice }
      : { applied: false, choice, reason: "control_refused" }
  }
  if (run.executionConstraints?.version !== 1 || !run.executionConstraints.teamConfig) {
    return { applied: false, choice, reason: "choice_not_offered" }
  }

  if (choice === "restart_run") {
    // A replacement never replays the old checkpoints. Require only stop
    // evidence, before control can finalize the parent or launch new work.
    const children = await listAgentTeamChildRuns(runId)
    if (
      (
        await Promise.all(
          children.map((child) =>
            isStoredChildStopped(dexieTeamRunStore, child, (deps.now ?? Date.now)())
          )
        )
      ).some((stopped) => !stopped)
    ) {
      await parkRecovery("stop_unconfirmed")
      return { applied: false, choice, reason: "stop_unconfirmed" }
    }
    if (!(await epochsCurrent())) return stale()
    try {
      const stopped = await control(runId, "stop")
      if (!stopped.ok && stopped.reason !== "already_terminal") throw new Error("stop_unconfirmed")
    } catch {
      await parkRecovery("stop_unconfirmed")
      return { applied: false, choice, reason: "stop_unconfirmed" }
    }
    // The conversation, if the parked run had one, lives on its execution
    // run row. The replacement keeps it so the chat sees the new run.
    const parentExecution = await getExecutionRun(agentTeamExecutionRunId(runId)).catch(
      () => undefined
    )
    if (!(await epochsCurrent())) return stale()
    const started = await (deps.startReplacement ?? defaultStartReplacement)({
      teamId: run.teamId,
      parentExecutionRunId: agentTeamExecutionRunId(runId),
      objective: run.objective,
      ...(run.executionConstraints ? { executionConstraints: run.executionConstraints } : {}),
      ...(parentExecution?.sessionId ? { sessionId: parentExecution.sessionId } : {}),
    })
    if (!started.started || !started.executionRunId) {
      return { applied: false, choice, reason: "restart_refused" }
    }
    return { applied: true, choice, replacementExecutionRunId: started.executionRunId }
  }

  for (const taskId of new Set(
    (await listAgentTeamChildRuns(runId)).map((child) => child.taskId)
  )) {
    const eligibility = await assessStoredTaskRecovery(
      dexieTeamRunStore,
      runId,
      taskId,
      (deps.now ?? Date.now)()
    )
    if (!eligibility.eligible) {
      await parkRecovery(eligibility.reason)
      return {
        applied: false,
        choice,
        reason:
          eligibility.reason === "stop_unconfirmed" ? "stop_unconfirmed" : "cross_host_unsafe",
      }
    }
  }

  // retry_same_host / retry_host: re-queue every unfinished child, then resume.
  // Not only the uncertain ones: a restart parks the whole run, so a child that
  // was never in doubt waits too, and a dispatch refuses a waiting child.
  // Without a named host the coordinator binds each child to the one it ran on
  // itself: two children of one run may have run on different ones.
  const children = await (deps.listChildren ?? defaultListChildren)(runId)
  const unfinished = [...new Set(children.map((child) => child.taskId))]
    .map((taskId) => latestChildFor(children, taskId)!)
    .filter(isUnfinishedChild)
  const hostRef =
    choice === "retry_host" && decision?.kind === "team_recovery" ? decision.hostRef : undefined
  const retry = deps.retryChild ?? defaultRetryChild
  for (const child of unfinished) {
    if (!(await epochsCurrent())) return stale()
    try {
      await retry(child.id, hostRef)
    } catch (error) {
      // The coordinator refuses a cross-host move without a safe checkpoint,
      // and a device the run cannot use. Children before this one may already be
      // re-queued, which takes the run out of its parked state.
      await parkRecovery(run.recoveryReason ?? "recover_needs_input")
      return {
        applied: false,
        choice,
        reason:
          error instanceof Error && error.name === "RetryHostRefusedError"
            ? "host_refused"
            : "cross_host_unsafe",
      }
    }
  }
  if (!(await epochsCurrent())) return stale()
  const resumed = await control(runId, "resume")
  return resumed.ok
    ? { applied: true, choice }
    : { applied: false, choice, reason: "control_refused" }
}

/** The handler-side entry: read the claimed interrupt and apply it. */
export async function applyTeamRecoveryFromControl(
  command: RunControlCommand,
  deps: TeamRecoveryDeps = {}
): Promise<TeamRecoveryApplyResult> {
  if (!command.interruptId) {
    return { applied: false, choice: "terminate", reason: "interrupt_not_found" }
  }
  const row = await getDb().executionRunInterrupts.get(command.interruptId)
  if (!row || row.runId !== command.runId) {
    return { applied: false, choice: "terminate", reason: "interrupt_not_found" }
  }
  if (row.type !== "team_recovery") {
    return { applied: false, choice: "terminate", reason: "not_a_recovery" }
  }
  const runId = command.runId.startsWith("execution:team:")
    ? command.runId.slice("execution:team:".length)
    : command.runId
  return applyTeamRecoveryDecision(
    runId,
    row,
    command.action === "approve" ? "approve" : "deny",
    command.reviewDecision ?? row.decision,
    deps
  )
}
