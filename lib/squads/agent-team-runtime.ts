/**
 * Agent Team runtime — F-path synthesizer (ADR-0022).
 *
 * Translates a team + its tasks into a synthesized VisualWorkflow, registers
 * per-run shared state (TeammatePool / BudgetGuard / TeamNotifier / dynamic
 * controllers) in the TeamRunContext WeakMap, and delegates execution to
 * runWorkflow. Plan-approval, deadlock, budget, and teammate-fix gates stay
 * in this synthesizer — they're team-specific and don't leak to other
 * workflow consumers.
 *
 * Per ADR-0022 §3.8.
 */

import { approvedBudgetExtension } from "@/lib/execution/budget-extensions"
import { nanoid } from "nanoid"
import { loggers } from "@cognia/logging"
import type {
  AgentTeam,
  AgentTeammate,
  AgentTeamTask,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamRunStatus } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { SubAgentTokenUsage } from "@cognia/plugin-contract/types/agent/sub-agent"
import { openSquadReview, type SquadReviewOutcome } from "./gates/squad-review-gate"
import {
  buildKnownCapabilityIds,
  validateInstanceCapabilitiesWith,
  refreshAllInstanceCapabilityWarnings,
} from "@/lib/squads/capability-audit"
import { runWorkflow, type RunWorkflowResult } from "@/lib/workflow/runtime/orchestrator"
import { installTeamWorkflowNodeRuntime } from "./workflow-nodes/install"
// Re-exported for existing importers; the parser itself is a leaf (no runtime).
export { parseProposedPlan } from "./plan-parse"
import type {
  VisualWorkflow,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"
import { createConcurrencyController } from "@/lib/workflow/runtime/concurrency-controller"
import { createModelPreferenceController } from "@/lib/workflow/runtime/model-preference-controller"
import { cheapModelHintFromSettings } from "@/lib/ai/routing/cheap-model-hint"
import { createTeammatePool } from "./teammate/teammate-pool"
import { resolveTeamTwinRuntime } from "./teammate/twin-context"
import { createTeamNotifier, type TeamNotifierDeps } from "./team-notifier"
import {
  registerTeamRunContext,
  unregisterTeamRunContext,
  getTeamRunContext,
  type TeamStoreWriter,
} from "./team-run-context"
import { registerActiveSquadRunWorkspace } from "./squad/active-run-registry"
import { synthesizeTeamIntegration, synthesizeTeamWorkflow } from "./synthesize-workflow"
import { resolveEffectiveSquadBudget } from "./gates/budget-guard"
import { createTurnsInFlight } from "./gates/turns-in-flight"
import { applyGateBehavior, resolveGatePolicy, type TeamRunOrigin } from "./gates/gate-policy"
import { buildTeamRiskInput } from "./risk-input"
import { isTaskReviewEnabled } from "./gates/task-review-policy"
import { classifyRisk } from "@/lib/policy/risk/classify-risk"
import { requiredCeremony } from "@/lib/policy/risk/ceremony"
import { createDeadlockHandler } from "./gates/deadlock-gate"
import { runTeamWaves } from "./team-wave-runner"
import { openSquadPlanDesk } from "./autonomy/desk"
import { isAutonomousSquad } from "./autonomy/mode"
import { runSquadPasses } from "./autonomy/run-passes"
import { isNotStarted } from "./autonomy/task-board"
import { createLedgerCheckpoint } from "./ledger/progress-ledger-checkpoint"
import {
  RateLimitResumeController,
  createRealResumeDeps,
  renderNudgeContinuePrompt,
} from "./durable/rate-limit-resume"
import { isUltracodeActive, type UltracodeOverride } from "./ultracode/ultracode-trigger"
import { teamPromptContext } from "./team-prompts"
import { squadRunReportText } from "./squad/squad-run-report"
import { isTaskInRunScope, isUnfinishedTask, tasksLeftWaiting } from "./squad/task-scope"
import { integratesAtEnd } from "@/lib/stack/team-policy"
import { getPluginLifecycleHooks } from "@/lib/plugin/messaging/hooks-system"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import { isTerminalTeamStatus, teamRunOutcome } from "@cognia/agent-orchestration/rules"
import {
  executionEventForSettledTeamRun,
  isSettledTeamRunStatus,
  type SettledTeamRunStatus,
} from "@/lib/execution/run-status"

/** Planning result kept compatible with the legacy LeadPlanResult shape. */
export interface LeadPlanResult {
  planText: string
  tokenUsage?: SubAgentTokenUsage
}

export interface RunTeamLifecycleDeps {
  runWorkflowLead?: (params: {
    team: AgentTeam
    lead: AgentTeammate
    prompt: string
    systemPrompt: string
    phase: "planning" | "synthesis"
    signal: AbortSignal
  }) => Promise<string>
  /** Optional caller-allocated id used to bind an inbound job before side effects begin. */
  runId?: string
  /** Publish/park a successful Squad before its durable and execution terminal writes. */
  beforeCompletion?: () => Promise<void>
  /**
   * This lifecycle re-enters a run whose earlier leg stopped. Such a run may
   * have no task left and still have to integrate, deliver and complete.
   */
  resume?: boolean
  storeReader: {
    getTeam(teamId: string): AgentTeam | undefined
    getTeammates(teamId: string): AgentTeammate[]
    getTeamTasks(teamId: string): AgentTeamTask[]
  }
  storeWriter: TeamStoreWriter
  /**
   * Called when the plan-approval gate is open — i.e. when
   * `team.config.requirePlanApproval` is set OR the risk assessment raised it
   * (ADR-0070), so this fires for teams that never set the flag.
   */
  runLeadPlanning?: (params: {
    team: AgentTeam
    lead: AgentTeammate
    feedback?: string
    signal: AbortSignal
  }) => Promise<LeadPlanResult>
  /**
   * Ask the lead to review one task's work (ADR-0071). Only called when
   * `team.config.taskReview.enabled`. Reaches the review node through
   * `TeamRunContext.runLeadReview`.
   */
  runLeadReview?: (params: {
    team: AgentTeam
    lead: AgentTeammate
    task: import("./squad/lead-review").LeadReviewTask
    workerName?: string
    workerOutput: string
    evidence: import("./ledger/review-evidence").ReviewEvidence
    revision: number
    previousFeedback?: string
    signal: AbortSignal
  }) => Promise<import("./squad/lead-review").LeadReviewVerdict>
  /** Wired by buildAgentTeamRuntimeDeps in production. */
  notifierDeps?: TeamNotifierDeps
  /**
   * Origin of this team run when it was triggered from an IM channel
   * (e.g. an `action.team.run` node inside a workflow that
   * `startWorkflowFromIM` kicked off). Threaded onto the synthesized team
   * `runWorkflow` as `triggeredBy` so the execution bridge +
   * run-presentation runner fan the team's progress + final result back
   * to the originating conversation. Omitted for UI / API runs, which keeps
   * their behavior unchanged (no IM fan-out).
   */
  triggeredFrom?: WorkflowTriggeredFrom
  /**
   * Where this run was triggered from. Headless origins (scheduler / remote /
   * external / plugin / im / delegation) resolve the HITL gates through
   * `resolveGatePolicy` instead of blocking on a modal nobody is watching —
   * see `team/gate-policy.ts`. Defaults to "im" when `triggeredFrom.source`
   * is "im", else "interactive" (unchanged behavior for UI runs).
   */
  origin?: TeamRunOrigin
  /**
   * Ask a human about the lead's plan through the run's OWN surface.
   *
   * Supplying it is the caller's proof that a reachable human exists — which
   * is what flips the gate policy from `fail-fast` to `delegate`. `resolveGatePolicy`
   * defaults to no channel, so every existing caller keeps today's behaviour.
   */
  planApprovalDelegate?: (request: {
    planText: string
    revision: number
    riskReason?: string
  }) => Promise<import("@/lib/runtime/approval-bus").ApprovalDecision>
  /**
   * Ceremony the OPERATOR's autonomy level owes, independent of risk
   * (ADR-0070 + the autonomy axis). ORed with the risk-derived gate and the
   * team's own flag, never subtracted from either — a permissive autonomy
   * level must not be able to cancel a gate risk raised.
   */
  requirePlanApprovalFloor?: boolean
  /**
   * Operator override for ultracode orchestration (ADR-0022 addendum).
   * `"force"` runs the ultracode pattern composition regardless of autoMode;
   * `"off"` forces the flat task DAG. Omitted → the team's `ultracode.autoMode`
   * + routing assessment decide (see `isUltracodeActive`).
   */
  ultracodeOverride?: UltracodeOverride
  /**
   * Optional run-scoped agent-trace id (eval target). Threaded onto the
   * TeamRunContext so every teammate dispatch emits its span under this trace,
   * letting the caller assemble the run via `queryByTrace`.
   */
  traceId?: string
  /** Parent IM ceiling inherited by every teammate dispatch in this run. */
  parentPermissionCeiling?: import("@cognia/plugin-contract/types/agent/permission-ceiling").AgentPermissionCeiling
  /** Grant-contributed instructions frozen onto this Squad run. */
  grantInstructions?: readonly string[]
  /** Grant-contributed default effort frozen onto this Squad run. */
  grantEffort?: import("@cognia/plugin-contract/types/agent-config/agent-modes").AgentEffortLevel
  /**
   * Every teammate dispatch stays on this Host, over any host its binding
   * names (a delivery's run, ADR-0264 §5).
   */
  colocateTeammates?: true
  /** `person` when a person named this run (ADR-0248); see `TeamRunContext.executionOrigin`. */
  executionOrigin?: import("@/types/execution/origin").ExecutionOrigin
  knowledgeAccess?: import("@/lib/knowledge-base/runtime/progressive-reading").KnowledgeReadingAccess
  /**
   * The remote workflow workspace admission this Squad run works in: the
   * parent session, the Squad, and the proposal key it was admitted under.
   * Checked against the live remote-workflow session before the run starts and
   * again when the durable coordinator prepares it; the run then works in the
   * workflow graph and drops the Squad's `config.workingDir`. It cannot be
   * combined with `remoteWorkspace`, `sessionWorkingDir`, configured
   * repositories or an environment ref; such a run ends early as failed.
   */
  workflowWorkspace?: import("@/lib/task-workspace/remote-workflow").WorkflowSquadRef
  /**
   * The conversation's resolved working directory (ADR-0144), when the surface
   * that started this run has one.
   *
   * A Squad is an executor a conversation is handed to, and the conversation
   * already answers "where does work happen" through
   * `resolveEffectiveCwdForSession` — its workspace root, its editor pin, its
   * project. The team's own `config.workingDir` was written once when the
   * Squad was configured and knows none of that, so a Squad run started from a
   * conversation in workspace B used to work in whatever directory the Squad
   * was set up with.
   *
   * Only consulted when the Squad has no explicitly configured repositories:
   * a Squad that names its own repositories is stating where it works, and
   * that statement outranks the caller's ambient directory.
   */
  sessionWorkingDir?: string
  /**
   * The lightweight SSH workspace the run works in, frozen at launch
   * (ADR-0082 D1.2, 2026-12-15 amendment). The run's one repository is that
   * folder on the SSH host: every member works in its own Git worktree there,
   * through the trust-gated agent channel, and `merge-all` integrates into the
   * remote repository. Outranks `sessionWorkingDir` and the Squad's own
   * repositories, which name folders on this desktop.
   */
  remoteWorkspace?: import("@cognia/plugin-contract/types/execution-context").SessionSshWorkspaceBinding
  /**
   * Depth of the team-completion → workflow → team chain that produced this
   * run (0 = root). Threaded by the `action.team.run` executor from the
   * outer run's `trigger.payload.chainDepth`; the terminal `trigger.team`
   * fan-out stops past MAX_TEAM_TRIGGER_CHAIN_DEPTH (loop guard).
   */
  triggerChainDepth?: number
  /**
   * The repository a working directory publishes to, and a client for it.
   * Stacked delivery reads both; absent on web and when unconfigured, where
   * nothing is published.
   */
  resolveTeamRepo?: (workingDir: string) => Promise<{
    fullName: string
    defaultBranch: string
    /** The repository's GitHub deployment (ADR-0176); github.com when absent. */
    host?: import("@/lib/github/host").GithubHost
  } | null>
  resolvePrObserveOctokit?: (
    repoFullName: string,
    host?: import("@/lib/github/host").GithubHost,
    credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  ) => Promise<import("@/lib/github/pr-observe/types").OctokitLike | null>
  /**
   * Optional filter applied to the team's task list before synthesis — used
   * by a resume and a child retry to skip already-done work. Filtered-out
   * task ids are threaded as `satisfiedDependencyIds` so surviving tasks that
   * depend on them synthesize cleanly (their blackboard results remain
   * readable via `readDependencyResults`). Omitted → all tasks run
   * (unchanged behavior).
   *
   * An UNFINISHED task it leaves out waits for a person (`tasksLeftWaiting`).
   * The filter must then leave out the tasks that depend on it too, and the leg
   * ends with the run parked on that decision instead of settled.
   */
  taskFilter?: (task: AgentTeamTask) => boolean
  /**
   * The Squad tasks this run was launched for (`isTaskInRunScope`), applied on
   * top of `taskFilter`. Omitted: the whole board.
   */
  taskScope?: readonly string[]
}

export interface RunTeamLifecycleResult {
  /** Matches the workflowRuns row id; UI navigation key. */
  runId: string
  status: "completed" | "failed" | "cancelled"
  reason?: string
  /** The synthesized workflow's terminal output (e.g. `{ report }` for ultracode). */
  output?: unknown
  /** Echo of the run-scoped trace id when one was supplied. */
  traceId?: string
}

const inflightControllers = new Map<
  string,
  { controller: AbortController; runId: string; settled: Promise<void> }
>()

/**
 * The team's in-flight run controller. A test seam only: the lifecycle suites
 * assert that a run leaves none behind and that a stale stop does not abort
 * the current one. No production code reads it.
 */
export function __getInflightControllerForTesting(teamId: string): AbortController | undefined {
  return inflightControllers.get(teamId)?.controller
}

/** Host registry identity for callbacks that run before TeamRunContext registration. */
export function getInflightTeamRunId(teamId: string): string | undefined {
  return inflightControllers.get(teamId)?.runId
}

/** Control-plane decisions win over a late executor result or setup error. */
async function settleDurableRunStatus(
  runId: string,
  status: SettledTeamRunStatus,
  reason?: string
): Promise<AgentTeamRunStatus | undefined> {
  const { getAgentTeamRun, settleAgentTeamRunIfCurrent } =
    await import("@/lib/db/agent-team-runtime")
  const { whenStopEnded } = await import("./durable/durable-control")
  for (;;) {
    // A stop waits for each member's engine to end and then settles the run. The
    // lifecycle it aborted gets here sooner, and would find members not yet ended.
    await whenStopEnded(runId)
    const current = await getAgentTeamRun(runId)
    if (!current) return undefined
    // Already settled (by a control decision, or a racing settle): keep it.
    if (isSettledTeamRunStatus(current.status)) return current.status
    const now = Date.now()
    const updated = await settleAgentTeamRunIfCurrent(runId, current, {
      status,
      ...(reason ? { recoveryReason: reason } : {}),
      ...(isTerminalTeamStatus(status) ? { completedAt: now } : {}),
      updatedAt: now,
    })
    if (updated) return updated
    // A control decision or usage update raced us. Read its result before
    // choosing the canonical journal event; never publish our stale status.
  }
}

/**
 * Only the exact run recorded in the remote owner marker can prove completion.
 * Distinct ids can map to the same Git-safe directory name.
 */
async function sshSquadRunIsFinished(runId: string): Promise<boolean> {
  const { getAgentTeamRun } = await import("@/lib/db/agent-team-runtime")
  const run = await getAgentTeamRun(runId)
  return !!run && isTerminalTeamStatus(run.status)
}

export async function runTeamLifecycle(
  teamId: string,
  deps: RunTeamLifecycleDeps,
  externalSignal?: AbortSignal
): Promise<RunTeamLifecycleResult> {
  let previous = inflightControllers.get(teamId)
  while (previous) {
    if (!previous.controller.signal.aborted) throw new Error(`Team ${teamId} is already running`)
    await previous.settled
    previous = inflightControllers.get(teamId)
  }
  const ac = new AbortController()
  const runId = deps.runId ?? `run_team_${nanoid(12)}`
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  // Held while the run works in a lightweight SSH workspace's repository.
  let releaseRemoteRoot: (() => void) | undefined
  const onExternalAbort = () => ac.abort(externalSignal?.reason)
  if (externalSignal) {
    if (externalSignal.aborted) ac.abort(externalSignal.reason)
    else
      externalSignal.addEventListener("abort", onExternalAbort, {
        once: true,
      })
  }
  let resolveSettled!: () => void
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve
  })
  inflightControllers.set(teamId, { controller: ac, runId, settled })

  try {
    // Read off the live board: a member or a person can change the plan while
    // the leg runs.
    const leftWaiting = () =>
      tasksLeftWaiting(deps.storeReader.getTeamTasks(teamId), { ...deps, runId }, deps.taskFilter)
    /**
     * The open status a leg ends its run in while left-out tasks wait for a
     * person, or `undefined` when the leg's own end is the run's.
     */
    const openForLeftWaiting = async (
      status: RunTeamLifecycleResult["status"]
    ): Promise<"paused" | "needs_input" | undefined> => {
      if (status === "cancelled" || ac.signal.aborted || leftWaiting().length === 0) return
      const [{ parkSquadRecovery }, { assessStoredRunRecovery }, runDb] = await Promise.all([
        import("./squad/squad-lifecycle-runner"),
        import("@cognia/agent-orchestration/coordinator"),
        import("@/lib/db/agent-team-runtime"),
      ])
      // A pause that came first keeps the run: its resume works every task.
      const current = (await runDb.getAgentTeamRun(runId))?.status
      if (current === "pausing" || current === "paused") return "paused"
      const { reason } = await assessStoredRunRecovery(runDb.dexieTeamRunStore, runId, Date.now())
      await parkSquadRecovery(runId, teamId, reason ?? "recover_needs_input")
      return "needs_input"
    }
    const finishEarlyExit = async (
      status: "failed" | "cancelled",
      reason: string
    ): Promise<RunTeamLifecycleResult> => {
      const open = await openForLeftWaiting(status)
      const durableStatus = await settleDurableRunStatus(runId, open ?? status, reason).catch(
        () => undefined
      )
      if (durableStatus) {
        const resolved = isTerminalTeamStatus(durableStatus)
          ? teamRunOutcome(durableStatus)
          : status
        const { getExecutionRun, runEventJournal } = await import("@/lib/db/execution-runs")
        const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
        const executionRunId = agentTeamExecutionRunId(runId)
        const executionRun = await getExecutionRun(executionRunId).catch(() => undefined)
        if (
          executionRun &&
          !isTerminalRunStatus(executionRun.status) &&
          isTerminalTeamStatus(durableStatus)
        ) {
          await runEventJournal
            .append(executionRunId, {
              id: `execution-event:${runId}:team-terminal:${durableStatus}`,
              ts: Date.now(),
              type: executionEventForSettledTeamRun(durableStatus),
              visibility: "summary",
              payload: { summary: `Agent team run ${resolved}: ${reason}` },
            })
            .catch(() => undefined)
        }
        return { runId, status: resolved, reason }
      }
      return { runId: deps.runId ?? "", status, reason }
    }

    if (ac.signal.aborted) {
      return await finishEarlyExit("cancelled", "Aborted before start")
    }
    const storedTeam = deps.storeReader.getTeam(teamId)
    if (!storedTeam) {
      return await finishEarlyExit("failed", `Team ${teamId} not found`)
    }
    if (storedTeam.config.defaultTimeout && storedTeam.config.defaultTimeout > 0) {
      deadlineTimer = setTimeout(() => {
        const timeout = new Error("AgentTeam run deadline exceeded")
        timeout.name = "TimeoutError"
        ac.abort(timeout)
      }, storedTeam.config.defaultTimeout)
    }
    // Fold the caller's directory in ONCE, here, rather than at each of the
    // four places `config.workingDir` is read (root construction, the durable
    // primary-repository path, and both dispatch paths). A local clone: the
    // store still holds what the Squad was configured with, because the
    // conversation's directory belongs to this run, not to the Squad.
    if (deps.workflowWorkspace) {
      const { requireWorkflowSquad } = await import("@/lib/task-workspace/remote-workflow")
      requireWorkflowSquad(deps.workflowWorkspace)
      if (
        deps.workflowWorkspace.squadId !== teamId ||
        deps.remoteWorkspace ||
        deps.sessionWorkingDir ||
        storedTeam.config.repositories?.length ||
        storedTeam.config.environmentRef
      )
        return await finishEarlyExit("failed", "Incompatible Squad workspace")
    }
    const team: AgentTeam = deps.workflowWorkspace
      ? { ...storedTeam, config: { ...storedTeam.config, workingDir: undefined } }
      : deps.remoteWorkspace
        ? (await import("./workspace/ssh-workspace-controller")).sshSquadTeamView(
            storedTeam,
            deps.remoteWorkspace
          )
        : deps.sessionWorkingDir &&
            !(storedTeam.config.repositories && storedTeam.config.repositories.length > 0)
          ? {
              ...storedTeam,
              config: { ...storedTeam.config, workingDir: deps.sessionWorkingDir },
            }
          : storedTeam
    const allMembers = deps.storeReader.getTeammates(teamId)
    const workers = allMembers.filter((m) => m.role === "teammate")
    if (workers.length === 0) {
      return await finishEarlyExit("failed", "No teammates available")
    }
    const needsLead =
      deps.workflowWorkspace &&
      !deps.taskScope &&
      isTaskReviewEnabled(team.config) &&
      !team.config.governancePolicy?.approval?.requireResultReview &&
      deps.storeReader
        .getTeamTasks(teamId)
        .every(
          (t) => !!t.metadata?.addedByRunId || t.status === "completed" || t.status === "cancelled"
        )
    // A resumed run already has the assignments its lead planned.
    const leadPlanned =
      deps.resume === true &&
      deps.storeReader
        .getTeamTasks(teamId)
        .some((t) => t.status === "completed" && isTaskInRunScope(t, { runId, taskScope: [] }))
    const acceptWorkflowReview =
      needsLead && !leadPlanned
        ? await (
            await import("./workflow-lead")
          ).prepareWorkflowLead(
            team,
            workers,
            allMembers.find((m) => m.id === team.leadId),
            deps,
            runId,
            ac.signal
          )
        : undefined
    const allTasks = deps.storeReader.getTeamTasks(teamId)
    // Fresh start AND resume both skip terminal/dropped tasks (`cancelled`,
    // `completed`, `review`). Only `completed` tasks count as satisfied
    // upstream dependencies; tasks depending on a `cancelled` task are blocked.
    const runTasks = allTasks.filter((t) =>
      isTaskInRunScope(t, { runId, taskScope: needsLead ? [] : deps.taskScope })
    )
    const candidateTasks = runTasks.filter((t) =>
      deps.taskFilter ? deps.taskFilter(t) && t.status !== "cancelled" : isUnfinishedTask(t)
    )
    const cancelledTaskIds = new Set(
      allTasks.filter((t) => t.status === "cancelled").map((t) => t.id)
    )
    const blockedByCancelledTaskIds = new Set<string>()
    if (cancelledTaskIds.size > 0) {
      let changed = true
      while (changed) {
        changed = false
        for (const t of candidateTasks) {
          if (blockedByCancelledTaskIds.has(t.id)) continue
          if (
            t.dependencies.some(
              (dep) => cancelledTaskIds.has(dep) || blockedByCancelledTaskIds.has(dep)
            )
          ) {
            blockedByCancelledTaskIds.add(t.id)
            changed = true
          }
        }
      }
    }
    const tasks = candidateTasks.filter((t) => !blockedByCancelledTaskIds.has(t.id))
    const externallySatisfiedIds =
      tasks.length === allTasks.length
        ? undefined
        : new Set(
            allTasks.filter((t) => !tasks.includes(t) && t.status === "completed").map((t) => t.id)
          )
    // Ultracode runs are driven by the team objective (team.task string) + a
    // planned pattern composition, not the flat task list — so they don't
    // require pre-seeded tasks. Flat runs still do.
    const ultracodeActive = isUltracodeActive(team, deps.ultracodeOverride)
    // A resumed run whose tasks were all done when it stopped has nothing to
    // dispatch, but still owes what a run does last: its integration, its
    // delivery and its completion.
    const workDone =
      deps.resume === true &&
      !ultracodeActive &&
      tasks.length === 0 &&
      leftWaiting().length === 0 &&
      blockedByCancelledTaskIds.size === 0 &&
      runTasks.some((t) => t.status === "completed" || t.status === "review")
    if (!ultracodeActive && tasks.length === 0 && !workDone) {
      if (blockedByCancelledTaskIds.size > 0) {
        return await finishEarlyExit(
          "failed",
          `Tasks blocked by cancelled dependencies: ${[...blockedByCancelledTaskIds].join(", ")}`
        )
      }
      if (
        runTasks.some((t) => t.status === "cancelled") &&
        runTasks.every((t) => t.status === "cancelled" || t.status === "completed")
      ) {
        return await finishEarlyExit("cancelled", "All tasks are cancelled")
      }
      return await finishEarlyExit("failed", "No tasks to dispatch")
    }
    // A run whose tasks must pass a lead review needs the reviewer before the
    // first task writes anything: without one the review node fails after the
    // work is done, and nothing downstream can start.
    const lead = allMembers.find((m) => m.id === team.leadId)
    const reviewsTasks = !ultracodeActive && isTaskReviewEnabled(team.config)
    if (reviewsTasks && !workDone && !(lead && deps.runLeadReview)) {
      return await finishEarlyExit(
        "failed",
        "Task review is required for this Squad, but it has no lead to review the work"
      )
    }

    // ── Allocate runId early so the onTeamStart hook can carry it ──
    const origin: TeamRunOrigin =
      deps.origin ?? (deps.triggeredFrom?.source === "im" ? "im" : "interactive")
    const isoCfg = team.config.workspaceIsolation
    // The same condition the synthesized workflow ends in an integration on.
    const integratesRunAtEnd = integratesAtEnd(team.config) && !ultracodeActive
    const configuredRoots =
      team.config.repositories && team.config.repositories.length > 0
        ? team.config.repositories
            .filter((repository) => repository.writable)
            .map((repository) => ({
              logicalRootId: repository.id,
              sourceRoot: repository.path,
            }))
        : team.config.workingDir
          ? [{ logicalRootId: "primary", sourceRoot: team.config.workingDir }]
          : []
    let workspaceController:
      import("./workspace/registry-controller").AgentTeamWorkspaceController | undefined
    let registryController:
      import("./workspace/registry-controller").AgentTeamRegistryWorkspaceController | undefined
    let sshController:
      import("./workspace/ssh-workspace-controller").AgentTeamSshWorkspaceController | undefined
    if (deps.remoteWorkspace) {
      const [
        { AgentTeamSshWorkspaceController, sshSquadOwnerId },
        { createSshWorkspaceGit },
        durableRuntime,
      ] = await Promise.all([
        import("./workspace/ssh-workspace-controller"),
        import("@/lib/terminal/ssh-workspace-git"),
        import("./durable/durable-runtime"),
      ])
      const channel = createSshWorkspaceGit(deps.remoteWorkspace)
      // Both spellings of the folder (as bound, and as the host resolves
      // it) are this profile's remote root for the life of the run.
      const realRoot = await channel.realRoot().catch(() => channel.remoteRoot)
      const releases = [...new Set([channel.remoteRoot, realRoot])].map((root) =>
        durableRuntime.registerRemoteTeamRoot(root)
      )
      releaseRemoteRoot = () => {
        for (const release of releases) release()
      }
      sshController = new AgentTeamSshWorkspaceController({
        runId,
        channel,
        ...(isoCfg?.baseRef ? { baseRef: isoCfg.baseRef } : {}),
        // Stopping the run cancels the command in flight on the host.
        signal: ac.signal,
        ownerId: await sshSquadOwnerId(),
        isRunFinished: sshSquadRunIsFinished,
      })
      workspaceController = sshController
    } else if (configuredRoots.length > 0) {
      const [{ AgentTeamRegistryWorkspaceController }, { deleteWorkspaceBranch }] =
        await Promise.all([
          import("./workspace/registry-controller"),
          import("@/lib/task-workspace/client"),
        ])
      registryController = new AgentTeamRegistryWorkspaceController({
        runId,
        roots: configuredRoots,
        // Stopping the run cancels a dispatch's checkout still in progress.
        signal: ac.signal,
        // `select` rolls back the branches it made when a later one fails.
        deleteBranch: async (workspaceId, branch) => {
          await deleteWorkspaceBranch(workspaceId, branch)
        },
        base: isoCfg?.baseRef
          ? { kind: "gitRef", gitRef: isoCfg.baseRef }
          : origin === "interactive"
            ? { kind: "workingState" }
            : { kind: "remoteDefault" },
      })
      workspaceController = registryController
    }
    // Every Squad runs on the durable coordinator (ADR-0169). The records
    // already exist (`startSquadRun` wrote them transactionally), so
    // `prepareRun` only installs the run policy and moves `queued` to
    // `running`. The environment is admitted here, and a failure to admit it
    // fails THIS run with a reason code rather than falling back anywhere.
    let durableEnvironment:
      NonNullable<import("./team-run-context").TeamRunContext["durableEnvironment"]> | undefined
    {
      try {
        const { getDurableTeamCoordinator } = await import("./durable/durable-runtime")
        const coordinator = getDurableTeamCoordinator()
        if (deps.workflowWorkspace) {
          await coordinator.prepareRun(team, runId, "workflow-graph")
          const { requireWorkflowSquad } = await import("@/lib/task-workspace/remote-workflow")
          await requireWorkflowSquad(deps.workflowWorkspace).check()
        } else {
          await coordinator.prepareRun(team, runId)
          if (!team.config.environmentRef) {
            throw new Error("missing_environment_ref")
          }
          const [{ getProjectEnvironmentVersion }, { createLocalTauriExecutionEnvironment }] =
            await Promise.all([
              import("@/lib/db/project-environments"),
              import("@/lib/ai/agent/execution/local-tauri-environment"),
            ])
          const profile = await getProjectEnvironmentVersion(team.config.environmentRef.versionId)
          if (!profile || profile.environmentId !== team.config.environmentRef.environmentId) {
            throw new Error("environment_not_found")
          }
          const primary = team.config.repositories?.find(
            (repository) => repository.role === "primary"
          )
          const repositoryPath = primary?.path ?? team.config.workingDir
          if (!repositoryPath) throw new Error("missing_primary_repository")
          // Capability truth comes from the host adapter, never from the team's
          // requested policy. Unsupported sandbox/network guarantees therefore
          // fail closed instead of being treated as capabilities by declaration.
          if (!workspaceController) {
            throw new Error("workspace_controller_unavailable")
          }
          const setupAdapter = createLocalTauriExecutionEnvironment()
          const controller = workspaceController
          const remote = sshController
          const adapter = createLocalTauriExecutionEnvironment({
            // A member worktree on an SSH host has no OS sandbox or network
            // policy this desktop can enforce: a profile that requires either
            // fails admission (`environment_unenforceable`).
            ...(remote ? { sandboxSupported: false, networkPolicySupported: false } : {}),
            // Admission validates and freezes the profile; setup itself runs only
            // after the Registry alias exists, never against the live checkout.
            executeSetup: async () => ({ success: true }),
            openWorkspace: async (input) => {
              const repositoryId =
                configuredRoots.find((root) => root.sourceRoot === input.repositoryPath)
                  ?.logicalRootId ??
                primary?.id ??
                "primary"
              const lease = await controller.openDispatch({
                taskId: input.taskId,
                teammateId: input.teammateId,
                repositoryId,
                childRunId: input.childRunId,
              })
              try {
                // The version this run froze, with the repository's approved
                // `.cognia/workspace.json` on top (AGT14). The environment's
                // current row may have been edited since and has no say here.
                const frozen = input.profile.profile
                const [{ environmentOfVersion }, { resolveEnvironmentForRun }] = await Promise.all([
                  import("@/lib/db/project-environments"),
                  import("@/lib/project-environment/resolve-environment"),
                ])
                const { environment } = await resolveEnvironmentForRun({
                  environment: environmentOfVersion(frozen),
                  executionRoot: lease.primaryAlias,
                  surface: "scheduled",
                  projectId: frozen.projectId,
                })
                const effectiveProfile = {
                  ...frozen,
                  setupScript: environment.setupScript,
                  variables: environment.variables,
                }
                if (remote) await remote.runSetup(effectiveProfile, lease.primaryAlias)
                else
                  await setupAdapter.prepare(
                    effectiveProfile,
                    lease.primaryAlias,
                    { executionRunId: `execution:team:${input.runId}` },
                    input.signal
                  )
              } catch (error) {
                try {
                  await lease.abort()
                } catch (cleanupError) {
                  throw new AggregateError(
                    [error, cleanupError],
                    "Workspace setup and lease cleanup failed",
                    { cause: error }
                  )
                }
                throw error
              }
              return {
                executionRoot: lease.primaryAlias,
                additionalAliases: [...lease.additionalAliases],
                workspaceRunId: lease.run.runId,
                ...(lease.branch ? { branch: lease.branch } : {}),
                settle: lease.settle,
              }
            },
          })
          const prepared = await adapter.prepare(profile, repositoryPath)
          durableEnvironment = {
            adapter,
            profile: Object.freeze(structuredClone(profile)),
            preparedByRepository: new Map([[primary?.id ?? "primary", prepared]]),
          }
          if (remote) {
            // Recovery on the host: worktrees of runs that ended without their
            // cleanup go, the remote queue finishes what a drop interrupted, and
            // the tasks this run already completed come back as candidates.
            // Hygiene, not admission: only a host that went away stops the run.
            const { sshSquadWaitReason } = await import("./workspace/ssh-workspace-controller")
            await remote.prune().catch((error: unknown) => {
              if (sshSquadWaitReason(error)) throw error
            })
            const { listAgentTeamChildRuns } = await import("@/lib/db/agent-team-runtime")
            await remote.recover(
              await listAgentTeamChildRuns(runId),
              (teammateId) => allMembers.find((member) => member.id === teammateId)?.name
            )
          } else if (deps.resume && integratesRunAtEnd && registryController) {
            // The tasks an earlier leg completed still owe their integration.
            const { listAgentTeamChildRuns } = await import("@/lib/db/agent-team-runtime")
            await registryController.recover(
              await listAgentTeamChildRuns(runId),
              (teammateId) => allMembers.find((member) => member.id === teammateId)?.name
            )
          }
        }
      } catch (error) {
        // A host that does not answer, cannot be vouched for, or a folder that
        // is restricted now parks the run to wait for it instead of failing.
        const sshWait = sshController
          ? (await import("./workspace/ssh-workspace-controller")).sshSquadWaitReason(error)
          : null
        if (sshWait) {
          const { parkSquadRecovery } = await import("./squad/squad-lifecycle-runner")
          await parkSquadRecovery(runId, teamId, sshWait)
          return { runId, status: "failed", reason: sshWait }
        }
        const reason = error instanceof Error ? error.message : String(error)
        const durableStatus = await settleDurableRunStatus(runId, "failed", reason)
        const status =
          durableStatus && isTerminalTeamStatus(durableStatus)
            ? teamRunOutcome(durableStatus)
            : "failed"
        const { getExecutionRun, runEventJournal } = await import("@/lib/db/execution-runs")
        const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
        const executionRunId = agentTeamExecutionRunId(runId)
        const executionRun = await getExecutionRun(executionRunId).catch(() => undefined)
        if (
          executionRun &&
          !isTerminalRunStatus(executionRun.status) &&
          durableStatus &&
          isTerminalTeamStatus(durableStatus)
        ) {
          await runEventJournal
            .append(executionRunId, {
              id: `execution-event:${runId}:team-terminal:${durableStatus}`,
              ts: Date.now(),
              type: executionEventForSettledTeamRun(durableStatus),
              visibility: "summary",
              payload: { summary: `Agent team run ${status} during durable admission` },
            })
            .catch(() => undefined)
        }
        return { runId, status, reason }
      }
    }
    const hooks = getPluginLifecycleHooks()
    hooks.dispatchOnTeamStart({
      teamId,
      runId,
      workers: allMembers.map((m) => ({ id: m.id, name: m.name, role: m.role })),
      taskCount: tasks.length,
    })

    // ── Resolve the per-run gate policy from the trigger origin ──
    // Headless origins resolve gates immediately (auto-approve / auto-reject /
    // fail-fast) instead of blocking on a modal nobody is watching.
    const gatePolicy = resolveGatePolicy(origin, {
      approvalChannel: deps.planApprovalDelegate !== undefined,
    })

    // Notifier is created BEFORE the pre-run gates so the capability-audit
    // gate can open its modal (interactive) or emit its warning (headless).
    // It has no dependency on the pool/budget built further down.
    const notifier = createTeamNotifier({ runId, teamId }, deps.notifierDeps)

    // ── Pre-run capability-audit gate ──
    // If any team/teammate references a capability id that no longer resolves
    // (e.g. a contributing plugin was disabled), surface the stale ids and ask
    // the operator to confirm before spending tokens on a degraded run.
    {
      const known = await buildKnownCapabilityIds()
      const auditWarnings = [
        ...validateInstanceCapabilitiesWith(known, team),
        ...workers.flatMap((w) => validateInstanceCapabilitiesWith(known, team, w)),
      ]
      if (auditWarnings.length > 0 && !workDone) {
        // Populate the derived sidecar map so the consent UI + Settings red
        // dots can enumerate exactly which ids are stale.
        void refreshAllInstanceCapabilityWarnings()
        if (gatePolicy.capabilityAudit === "block") {
          // Interactive: the durable interrupt is the ask. The notification
          // only points at it.
          notifier.notify({
            level: "critical",
            title: "Stale capabilities detected",
            body: `${auditWarnings.length} capability reference(s) no longer resolve (a contributing plugin may be disabled). Review the run to continue or cancel.`,
            runId,
            teamId,
            dedupeKey: `capability-audit:${runId}`,
          })
        } else {
          notifier.notify({
            level: "warn",
            title: "Proceeding with stale capabilities",
            body: `${auditWarnings.length} capability reference(s) no longer resolve; the ${origin} run continues without them (headless policy).`,
            runId,
            teamId,
            dedupeKey: `capability-audit:${runId}`,
          })
        }
        const decision = await applyGateBehavior(gatePolicy.capabilityAudit, () =>
          openSquadReview({
            runId,
            teamId,
            ...(team.projectId ? { projectId: team.projectId } : {}),
            kind: "capability_audit",
            instance: "pre-run",
            // The review form lists these ids (`squad-review-form.tsx`). Ids
            // only: they name installed capabilities, never run content.
            subject: {
              staleCount: auditWarnings.length,
              missingCapabilities: [...new Set(auditWarnings.map((w) => w.missingId))],
            },
            signal: ac.signal,
          }).then((outcome) => ({
            outcome: outcome.outcome === "approve" ? ("approve" as const) : ("reject" as const),
          }))
        ).catch(() => ({ outcome: "reject" as const }))
        if (decision.outcome !== "approve") {
          return await finishEarlyExit(
            "cancelled",
            "Operator declined to run with stale capabilities"
          )
        }
      }
    }

    // ── Pre-run risk assessment (ADR-0070) ──
    // Deterministic: inspects what the roster can actually reach, never asks a
    // model. Raises the plan-approval gate for a medium/high-risk run even when
    // the operator left `requirePlanApproval` off — a run that will drive the
    // mouse, shell out, or destroy data owes a human a look at the plan first.
    // Low-risk runs are untouched (no new friction), which is why the classifier
    // gates on positive evidence rather than on uncertainty. Note this is
    // origin-blind: an IM-bound run is judged by what its roster can reach, not
    // by the fact that it will reply into the thread it was summoned from.
    const riskAssessment = classifyRisk(buildTeamRiskInput({ team, workers, tasks }))
    const riskRaisedGate =
      (team.config.riskGating ?? true) && requiredCeremony(riskAssessment).requirePlanApproval
    const operatorPlanApproval =
      Boolean(team.config.requirePlanApproval) ||
      Boolean(team.config.governancePolicy?.approval?.requirePlanApproval)
    const requirePlanApproval =
      operatorPlanApproval || riskRaisedGate || deps.requirePlanApprovalFloor === true
    // Only explain the gate by its risk when risk is the SOLE cause. An
    // operator who set `requirePlanApproval` already knows why the gate is
    // there; telling them it's the risk assessment would be a lie.
    const gateIsRiskOnly =
      riskRaisedGate && !operatorPlanApproval && deps.requirePlanApprovalFloor !== true

    // ── Plan-approval gate (synthesizer-local; never enters workflow) ──
    if (requirePlanApproval && !workDone) {
      // Headless: fail fast BEFORE running lead planning — approval without a
      // human is meaningless and planning tokens would be wasted on a run
      // that cannot be approved. Whether the gate was an explicit operator
      // choice or risk-raised, honor it by failing loudly instead of
      // auto-approving; a risky unattended run is exactly what this refuses.
      if (gatePolicy.planApproval !== "block" && gatePolicy.planApproval !== "delegate") {
        const reason = gateIsRiskOnly
          ? `This run touches ${riskAssessment.reason} and cannot proceed unattended (origin=${origin}); run it interactively, or set riskGating=false to opt out`
          : `requirePlanApproval is enabled but this run is headless (origin=${origin}); approve interactively or disable plan approval`
        notifier.notify({
          level: "critical",
          title: "Headless run blocked by plan approval",
          body: reason,
          runId,
          teamId,
          dedupeKey: `plan-approval-headless:${runId}`,
        })
        return await finishEarlyExit("failed", reason)
      }
      const lead = allMembers.find((m) => m.id === team.leadId)
      if (!lead) {
        return await finishEarlyExit("failed", "Lead teammate not found")
      }
      if (!deps.runLeadPlanning) {
        return await finishEarlyExit(
          "failed",
          "requirePlanApproval=true but runLeadPlanning dep not provided"
        )
      }
      const maxRev = Math.max(1, team.config.maxPlanRevisions ?? 1)
      let approved = false
      let feedback: string | undefined
      for (let i = 0; i < maxRev; i++) {
        if (ac.signal.aborted) break
        // Every other failure in this block returns a `failed` result; planning
        // was the one that threw straight out of `runTeamLifecycle`, so a
        // misconfigured provider surfaced as an unhandled rejection instead of
        // a run the operator can see failed (and why).
        let planResult: LeadPlanResult
        try {
          planResult = await deps.runLeadPlanning({
            team,
            lead,
            feedback,
            signal: ac.signal,
          })
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          notifier.notify({
            level: "critical",
            title: "Lead planning failed",
            body: reason,
            runId,
            teamId,
            dedupeKey: `plan-failed:${runId}`,
          })
          return await finishEarlyExit("failed", reason)
        }
        // Publish the plan before waiting: the coordination panel renders
        // the proposed plan while the lead is `awaiting_approval`, and the
        // durable interrupt opened below is what the cockpit, a phone and an
        // IM card answer.
        deps.storeWriter.updateTeammate(lead.id, {
          status: "awaiting_approval",
          proposedPlan: planResult.planText,
        })
        notifier.notify({
          level: "critical",
          title: "Plan awaiting approval",
          body: gateIsRiskOnly
            ? `This run touches ${riskAssessment.reason}, so approval is required. Review the lead's plan, or reject with feedback for another revision.`
            : "The lead proposed a plan. Approve to start the run, or reject with feedback for another revision.",
          runId,
          teamId,
          dedupeKey: `plan-approval:${runId}:${i}`,
        })
        // Both `block` and `delegate` open the SAME durable interrupt. A
        // delegate (an IM card) is raced against it, so a plan approved from
        // a chat thread and one approved from the cockpit are indistinguishable
        // to everything downstream, including the rejection feedback, which
        // re-enters this loop as the next revision's instruction either way.
        const askPlan = (delegate?: (signal?: AbortSignal) => Promise<SquadReviewOutcome>) =>
          openSquadReview({
            runId,
            teamId,
            ...(team.projectId ? { projectId: team.projectId } : {}),
            kind: "plan",
            instance: `revision-${i}`,
            subject: {
              revision: i,
              maxRevisions: maxRev,
              ...(gateIsRiskOnly ? { riskReason: riskAssessment.reason } : {}),
            },
            signal: ac.signal,
            ...(delegate ? { delegate } : {}),
          }).catch(() => ({ kind: "plan" as const, outcome: "deny" as const }))
        const planDelegate = deps.planApprovalDelegate
          ? async (signal?: AbortSignal): Promise<SquadReviewOutcome> => {
              const answer = await deps.planApprovalDelegate!({
                planText: planResult.planText,
                revision: i,
                ...(gateIsRiskOnly ? { riskReason: riskAssessment.reason } : {}),
                ...(signal ? { signal } : {}),
              })
              return {
                kind: "plan",
                outcome: answer.outcome === "approve" ? "approve" : "deny",
                ...(answer.feedback ? { feedback: answer.feedback } : {}),
              }
            }
          : undefined
        const reviewed =
          gatePolicy.planApproval === "block" || gatePolicy.planApproval === "delegate"
            ? await askPlan(planDelegate)
            : undefined
        const reviewedFeedback =
          reviewed && reviewed.kind === "plan" && "feedback" in reviewed
            ? reviewed.feedback
            : undefined
        const decision = reviewed
          ? {
              outcome: reviewed.outcome === "approve" ? ("approve" as const) : ("reject" as const),
              ...(reviewedFeedback ? { feedback: reviewedFeedback } : {}),
            }
          : await applyGateBehavior(gatePolicy.planApproval, async () => ({
              outcome: "reject" as const,
            }))
        // Decision (or abort) received — lift the lead out of awaiting_approval
        // so neither answer surface keeps rendering a live-looking gate.
        deps.storeWriter.updateTeammate(lead.id, { status: "idle" })
        if (decision.outcome === "approve") {
          approved = true
          hooks.dispatchOnTeamPlanReady({
            teamId,
            runId,
            plan: planResult.planText,
          })
          break
        }
        feedback = decision.feedback
      }
      if (!approved) {
        return await finishEarlyExit(
          ac.signal.aborted ? "cancelled" : "failed",
          ac.signal.aborted ? "Aborted during plan approval" : "Plan rejected after max revisions"
        )
      }
    }

    // ── Build per-run shared state (notifier hoisted above the pre-run gates) ──
    const concurrency = createConcurrencyController(team.config.maxConcurrentTeammates ?? 5)
    const modelPref = createModelPreferenceController({
      resolveCheapModel: cheapModelHintFromSettings,
    })
    const pool = createTeammatePool({ teammates: workers, teamId, runId })
    // ADR-0090 Phase 7: one budget authority per run tree. Hydrate from
    // `resolveEffectiveSquadBudget` + durable child usage + settled
    // `budget_extension` interrupts so re-entry/restart keeps spent tokens and
    // applies each approved extension once without colliding on `crossing-N`.
    const effectiveBudget = resolveEffectiveSquadBudget(team.config)
    let initialUsedTokens = 0
    let approvedExtraTokens = 0
    let initialBudgetCrossings = 0
    {
      const [
        { aggregateAgentTeamRunUsage, getAgentTeamRun },
        { getDb },
        { agentTeamExecutionRunId },
      ] = await Promise.all([
        import("@/lib/db/agent-team-runtime"),
        import("@/lib/db/schema"),
        import("@/lib/execution/agent-team-bridge"),
      ])
      const persistedRun = await getAgentTeamRun(runId).catch(() => undefined)
      if (persistedRun) {
        const usage = await aggregateAgentTeamRunUsage(runId).catch(
          () => persistedRun.resourceUsage
        )
        // A turn the host died in wrote no total, but its calls are on record.
        const { budgetedTokens, listRunModelCalls } = await import("@/lib/db/run-model-calls")
        const calls = await listRunModelCalls(agentTeamExecutionRunId(runId)).catch(() => [])
        initialUsedTokens = Math.max(
          0,
          usage?.totalTokens ?? persistedRun.resourceUsage?.totalTokens ?? 0,
          budgetedTokens(calls).totalTokens
        )
      }
      const interrupts = await getDb()
        .executionRunInterrupts.where("runId")
        .equals(agentTeamExecutionRunId(runId))
        .toArray()
        .catch(() => [])
      for (const row of interrupts) {
        if (row.reviewKind !== "budget_extension") continue
        const match = /:crossing-(\d+)$/.exec(row.id)
        if (match) {
          initialBudgetCrossings = Math.max(
            initialBudgetCrossings,
            Number.parseInt(match[1]!, 10) || 0
          )
        }
        approvedExtraTokens += approvedBudgetExtension(row)?.extraTokens ?? 0
      }
    }
    const { createRunBudgetGovernor } = await import("@/lib/ai/agent/execution/run-budget-governor")
    const governor = createRunBudgetGovernor({
      runId,
      limit: effectiveBudget.limit > 0 ? effectiveBudget.limit + approvedExtraTokens : 0,
      initialUsed: initialUsedTokens,
      warnAt: effectiveBudget.warnAt,
      critAt: effectiveBudget.critAt,
      onCritical: effectiveBudget.onCritical,
      notifier,
      concurrencyCtrl: concurrency,
      modelCtrl: modelPref,
    })
    const budget = governor.guard
    const turns = createTurnsInFlight()

    // ── Guarded rate-limit resume controller ──
    // On a teammate rate-limit failure, dispatch-teammate reports the cooldown
    // here; once it elapses (and the run is still alive) we post a single
    // guarded "continue" nudge into the team mailbox so the lead/member resumes
    // instead of stalling. Disposed in `finally`. Gated by config (default on).
    const nudgeCfg = team.config.nudges ?? {}
    const rateLimitResume =
      nudgeCfg.enabled !== false
        ? new RateLimitResumeController(
            createRealResumeDeps(
              ({ memberId, generation }) => {
                const member = workers.find((w) => w.id === memberId)
                notifier.notify({
                  level: "info",
                  title: `Resuming after rate-limit cooldown`,
                  body: `${member?.name ?? memberId} is being nudged to continue.`,
                  runId,
                  teamId,
                  dedupeKey: `nudge:${runId}:${memberId}:${generation}`,
                })
                deps.storeWriter.addMessage({
                  teamId,
                  senderId: "system",
                  recipientId: team.leadId || memberId,
                  type: "system",
                  content: renderNudgeContinuePrompt(teamPromptContext(team)),
                  structuredPayload: {
                    type: "nudge",
                    nudgeType: "rate_limit_resume",
                    generation,
                  },
                })
              },
              {
                maxPerHour: nudgeCfg.maxPerMemberPerHour,
                busyWindowMs: nudgeCfg.busySignalWindowMs,
              }
            )
          )
        : undefined

    // ── Wire HITL gate subscriptions ──
    const subs: Array<() => void> = []

    // Deadlock gate: open the HITL recovery modal, or — when the team disabled
    // `enableDeadlockRecovery` — fast-fail instead of hanging. See deadlock-gate.ts.
    subs.push(
      pool.onAllUnavailable(
        createDeadlockHandler({
          recovery: team.config.enableDeadlockRecovery !== false,
          behavior: gatePolicy.deadlock,
          runId,
          teamId,
          ...(team.projectId ? { projectId: team.projectId } : {}),
          notifier,
          concurrency,
          pool,
          signal: ac.signal,
          abort: (err) => ac.abort(err),
        })
      )
    )

    // Per ADR-0022 §2.2 / §4.6. Non-blocking teammate-fix gate: the run
    // continues on the remaining teammates; the user can rejoin the
    // disqualified one (or skip permanently) via the modal.
    subs.push(
      pool.onTeammateDisqualified((teammateId, reason) => {
        if (ac.signal.aborted) return
        const tm = workers.find((w) => w.id === teammateId)
        if (gatePolicy.teammateFix !== "block") {
          // Headless: reject semantics are fail-open (leave disqualified, run
          // continues on the remaining workers) — inform, don't gate.
          notifier.notify({
            level: "info",
            title: `Teammate disqualified: ${tm?.name ?? teammateId}`,
            body: `Reason: ${reason}. Headless ${origin} run continues on the remaining teammates.`,
            runId,
            teamId,
            dedupeKey: `teammate-fix:${runId}:${teammateId}`,
          })
          return
        }
        notifier.notify({
          level: "critical",
          title: `Teammate disqualified: ${tm?.name ?? teammateId}`,
          body: `Reason: ${reason}. Fix configuration and rejoin, or skip.`,
          runId,
          teamId,
          dedupeKey: `teammate-fix:${runId}:${teammateId}`,
        })
        void openSquadReview({
          runId,
          teamId,
          ...(team.projectId ? { projectId: team.projectId } : {}),
          kind: "teammate_repair",
          instance: teammateId,
          subject: { teammateId, reason: "disqualified" },
          signal: ac.signal,
        })
          .then((decision) => {
            if (
              decision.outcome === "approve" &&
              decision.kind === "teammate_repair" &&
              decision.action === "rejoin"
            ) {
              pool.rejoin(teammateId)
            }
            // deny or skip: leave disqualified, the run keeps going on the rest.
          })
          .catch(() => {
            // signal aborted while waiting: no-op
          })
      })
    )

    // Wire budget threshold events to the plugin hooks pipeline. Plugins
    // listening on onTeamBudgetWarn see both warning and critical crossings
    // with `used` / `limit` snapshots so they can decide whether to nudge
    // model preference, post a dashboard, or veto further dispatch.
    subs.push(
      budget.on("warning_crossed", () => {
        const status = budget.status()
        hooks.dispatchOnTeamBudgetWarn({
          teamId,
          runId,
          level: "warning",
          used: status.used,
          limit: status.limit,
        })
      })
    )
    subs.push(
      budget.on("critical_crossed", () => {
        const status = budget.status()
        hooks.dispatchOnTeamBudgetWarn({
          teamId,
          runId,
          level: "critical",
          used: status.used,
          limit: status.limit,
        })
      })
    )

    let budgetResolverActive = false
    let budgetCrossings = initialBudgetCrossings
    let limitStop: string | undefined
    subs.push(
      budget.on("pause_for_review", () => {
        if (ac.signal.aborted || budgetResolverActive) return
        if (gatePolicy.budget !== "block") {
          // Headless: nobody can grant an extension — abort instead of
          // parking the run at concurrency 0 forever. The limit is found
          // crossed in the middle of a turn, which is let to its end; an
          // autonomous Squad lets every running task finish (ADR-0278).
          concurrency.holdGate?.()
          limitStop = `Token budget exhausted (headless ${origin} run)`
          void (isAutonomousSquad(team.config) ? turns.afterAll() : turns.afterNext()).then(() =>
            ac.abort(new Error(limitStop))
          )
          return
        }
        budgetResolverActive = true
        budgetCrossings += 1
        const releaseHold = concurrency.holdGate
          ? concurrency.holdGate()
          : (concurrency.reduceTo(0), () => {})
        const budgetStatus = budget.status()
        void openSquadReview({
          runId,
          teamId,
          ...(team.projectId ? { projectId: team.projectId } : {}),
          kind: "budget_extension",
          instance: `crossing-${budgetCrossings}`,
          subject: { used: budgetStatus.used, limit: budgetStatus.limit },
          signal: ac.signal,
        })
          .then((decision) => {
            if (decision.outcome === "approve" && decision.kind === "budget_extension") {
              if (decision.extraTokens > 0) {
                budget.extendLimit(decision.extraTokens)
                releaseHold()
              } else {
                ac.abort(new Error("budget_extension_declined"))
              }
            } else {
              ac.abort(new Error("budget_extension_declined"))
            }
          })
          .catch(() => {
            // signal aborted — no-op
          })
          .finally(() => {
            budgetResolverActive = false
          })
      })
    )

    // ── Employee Digital Twin runtime (ADR-0003 × ADR-0022) ──
    // Build the shared vector-store deps once per run when any teammate is
    // twin-bound OR the team exposes team-level knowledge twins OR the run may
    // recruit twins mid-run; enumerate recruitable twins only when adaptive
    // re-planning / the progress ledger can re-staff. Fully best-effort.
    const usesTwin =
      workers.some((w) => Boolean(w.config?.twinId)) ||
      (team.config.knowledgeTwinIds?.length ?? 0) > 0
    const mayRecruit =
      team.config.adaptiveReplan?.enabled === true || team.config.progressLedger?.enabled === true
    const { twinDeps, availableTwins } = await resolveTeamTwinRuntime({
      buildDeps: usesTwin || mayRecruit,
      listAvailable: mayRecruit,
    })
    // Once per run, after the twin deps so the memory backend can share their
    // vector-store client instead of opening a second one. See
    // `./memory/memory-context`.
    const { resolveTeamMemoryRuntime } = await import("./memory/memory-context")
    const memoryDeps = await resolveTeamMemoryRuntime(twinDeps)

    // ── Workspace isolation: one Registry/Bundle authority ──
    // A tool-capable local dispatch may only receive a Registry alias. Browser
    // text-only execution does not touch the filesystem and needs no controller.
    // `merge-all` and a stack's layers are applied by the synthesized
    // reconcile node (ADR-0227) of the task DAG; an ultracode pattern workflow
    // has no task gates to hang it on, so there it is promoted for review like
    // `select`.
    const unattended = ultracodeActive && integratesAtEnd(team.config)
    if (unattended || (isoCfg?.enabled && isoCfg.reconcile === "select")) {
      notifier.notify({
        level: "warn",
        title: "Workspace promotion requires review",
        body: unattended
          ? "Ultracode runs do not integrate teammate workspaces automatically. Review the agent changes and integrate them explicitly."
          : `The ${isoCfg?.reconcile} reconcile mode is not applied automatically to detached Registry environments. Review and promote the result explicitly.`,
        runId,
        teamId,
        dedupeKey: `wsiso-promotion:${runId}`,
      })
    }

    const desk =
      ultracodeActive || acceptWorkflowReview
        ? undefined
        : openSquadPlanDesk({
            runId,
            team,
            ...(deps.taskScope ? { taskScope: deps.taskScope } : {}),
            storeReader: deps.storeReader,
            storeWriter: deps.storeWriter,
            pool,
            budget,
            notifier,
            attended: gatePolicy.replan === "block",
            signal: ac.signal,
          })

    // ── Register the per-run context FIRST ──
    // Ultracode planning + every pattern/dispatch node reads it via
    // getTeamRunContext(runId); registering before synthesis lets the planner
    // dispatch a teammate to author the pattern composition.
    registerTeamRunContext({
      ...(deps.workflowWorkspace ? { workflowWorkspace: deps.workflowWorkspace } : {}),
      ...(acceptWorkflowReview ? { acceptWorkflowReview } : {}),
      runId,
      teamId,
      ...(deps.traceId ? { traceId: deps.traceId } : {}),
      team,
      pool,
      budget,
      turns,
      governor,
      notifier,
      concurrency,
      modelPref,
      ...(durableEnvironment ? { durableEnvironment } : {}),
      gatePolicy,
      // Blocking task review (ADR-0071). Both only when review is enabled, so a
      // team without it carries no reviewer and the review node is never
      // emitted. `allMembers` (not `workers`) — the lead is excluded from
      // dispatch, which is exactly why it can review.
      ...(reviewsTasks && lead ? { lead, runLeadReview: deps.runLeadReview } : {}),
      // IM/workflow trigger origin — lets run-scoped consumers (e.g. the
      // team_post_to_chat collaboration tool) resolve the bound conversation.
      ...(deps.triggeredFrom ? { triggeredFrom: deps.triggeredFrom } : {}),
      ...(deps.knowledgeAccess ? { knowledgeAccess: structuredClone(deps.knowledgeAccess) } : {}),
      ...(deps.parentPermissionCeiling
        ? { parentPermissionCeiling: deps.parentPermissionCeiling }
        : {}),
      ...(deps.grantInstructions?.length ? { grantInstructions: [...deps.grantInstructions] } : {}),
      ...(deps.grantEffort ? { grantEffort: deps.grantEffort } : {}),
      ...(deps.colocateTeammates ? { colocateTeammates: true as const } : {}),
      ...(deps.executionOrigin ? { executionOrigin: deps.executionOrigin } : {}),
      storeWriter: deps.storeWriter,
      ...(rateLimitResume ? { rateLimitResume } : {}),
      ...(twinDeps ? { twinDeps } : {}),
      ...(memoryDeps ? { memoryDeps } : {}),
      ...(availableTwins.length > 0 ? { availableTwins } : {}),
      // Lazily populated by dispatchTeammate on first claim — see
      // `lib/squads/dispatch-teammate.ts`.
      resolvedCapabilities: new Map(),
      // Lazily populated by resolveTeammateExternalAgent for external-backed
      // teammates — see `lib/squads/resolve-external-backing.ts`.
      externalAgentInstances: new Map(),
      ...(workspaceController ? { workspaceController } : {}),
      ...(desk ? { desk } : {}),
      // Every member of a run in a lightweight SSH workspace runs on this
      // desktop, bound to its worktree on the host: no worker host can reach it.
      ...(sshController && deps.remoteWorkspace
        ? {
            remoteWorkspace: { binding: deps.remoteWorkspace, controller: sshController },
            colocateTeammates: true as const,
          }
        : {}),
      cancelledTaskIds,
      blockedByCancelledTaskIds,
    })
    const unregisterActiveWorkspace = registerActiveSquadRunWorkspace({
      runId,
      teamId,
      ...(durableEnvironment ? { durableEnvironment } : {}),
      ...(workspaceController ? { workspaceController } : {}),
    })

    // Plan changes an earlier leg left waiting or approved: with one of them
    // open, a run whose tasks are all done is not done.
    if (deps.resume) await desk?.resume()
    const nothingLeft =
      workDone && !(desk && (desk.waiting() > 0 || desk.tasks().some(isNotStarted)))

    // ── Synthesize the VisualWorkflow (ultracode patterns vs. flat task DAG) ──
    // The per-wave path (synthesized inside `runTeamWaves`) is engaged by EITHER
    // adaptive re-planning OR the progress ledger — both need the between-wave
    // checkpoint hook, which the single-pass `runWorkflow` does not expose. So
    // enabling the progress ledger alone is sufficient (it does not silently
    // require `adaptiveReplan.enabled`).
    const adaptiveFlat =
      desk !== undefined ||
      (!ultracodeActive &&
        (team.config.adaptiveReplan?.enabled === true ||
          team.config.progressLedger?.enabled === true))
    let workflow: VisualWorkflow | undefined

    // Run one synthesized workflow with the stable runId + trigger binding.
    // Reused per-wave by the adaptive path so every wave overwrites the same
    // run row (single-run view); the IM-origin binding flows onto each call.
    // The synthesized workflow is made of team nodes, which the workflow engine
    // runs through its port: make sure this host has the implementations
    // installed even when no composition root ran (tests, scripts).
    installTeamWorkflowNodeRuntime()
    const runOneWorkflow = async (wf: VisualWorkflow, signal: AbortSignal = ac.signal) => {
      // A resumed/recovered Squad run reuses its `runId`; if the prior leg's
      // workflow row settled when the leg paused or crashed, reopen it so
      // `runWorkflow`'s terminal guard admits the remaining tasks.
      const { getDb } = await import("@/lib/db/schema")
      const existingWf = await getDb()
        .workflowRuns.get(runId)
        .catch(() => undefined)
      if (
        existingWf &&
        (existingWf.status === "succeeded" ||
          existingWf.status === "failed" ||
          existingWf.status === "cancelled")
      ) {
        await getDb()
          .workflowRuns.update(runId, {
            status: "running",
            completedAt: undefined,
            error: undefined,
            cancelRequestedAt: undefined,
          })
          .catch(() => undefined)
        await getDb()
          .executionRuns.update(`execution:workflow:${runId}`, {
            status: "running",
            endedAt: undefined,
          })
          .catch(() => undefined)
      }
      return runWorkflow({
        workflow: wf,
        trigger: {
          workflowId: wf.id,
          kind: "trigger.team",
          payload: { teamId },
          originAt: Date.now(),
          // Carry the IM origin onto the trigger binding too, so any
          // downstream node that inspects `ctx.trigger.binding` sees the
          // originating conversation (parity with `startWorkflowFromIM`).
          ...(deps.triggeredFrom?.adapterId && deps.triggeredFrom?.conversationKey
            ? {
                binding: {
                  adapterId: deps.triggeredFrom.adapterId,
                  conversationKey: deps.triggeredFrom.conversationKey,
                  ...(deps.triggeredFrom.sessionId
                    ? { sessionId: deps.triggeredFrom.sessionId }
                    : {}),
                },
              }
            : {}),
        },
        runId,
        signal,
        concurrency,
        // IM-origin fan-out: the progress-runner only mirrors runs whose
        // `triggeredBy.source === "im"`. Threading this is the single line
        // that lights up team → IM result delivery; UI/API runs omit it.
        ...(deps.triggeredFrom ? { triggeredBy: deps.triggeredFrom } : {}),
      })
    }

    // Track final status so the finally block can fire onTeamComplete
    // with a meaningful payload even when runWorkflow throws.
    let finalStatus: RunTeamLifecycleResult["status"] = "failed"
    let finalReason: string | undefined
    let suppressCompletionFanout = false
    let lifecycleResult: RunTeamLifecycleResult | undefined
    try {
      if (ultracodeActive) {
        // Side-effect import registers the pattern.* node executors.
        await import("./patterns/index")
        const [{ planUltracodeWorkflow }, { synthesizeUltracodeWorkflow }] = await Promise.all([
          import("./ultracode/ultracode-planner"),
          import("./ultracode/synthesize-ultracode"),
        ])
        const teamCtx = getTeamRunContext(runId)!
        const plan = await planUltracodeWorkflow(teamCtx, { signal: ac.signal })
        ;({ workflow } = synthesizeUltracodeWorkflow({
          team,
          plan,
          initialConcurrency: concurrency.get(),
          wallClockTimeoutMs: team.config.defaultTimeout,
        }))
      } else if (!adaptiveFlat && !nothingLeft) {
        try {
          ;({ workflow } = synthesizeTeamWorkflow({
            team,
            tasks,
            initialConcurrency: concurrency.get(),
            wallClockTimeoutMs: team.config.defaultTimeout,
            ...(externallySatisfiedIds ? { satisfiedDependencyIds: externallySatisfiedIds } : {}),
          }))
        } catch (err) {
          finalStatus = "failed"
          finalReason = err instanceof Error ? err.message : String(err)
          deps.storeWriter.setFinalResult?.(teamId, undefined)
          lifecycleResult = {
            runId,
            status: "failed",
            reason: finalReason,
            ...(deps.traceId ? { traceId: deps.traceId } : {}),
          }
          return lifecycleResult
        }
      }

      let result: Awaited<ReturnType<typeof runWorkflow>>
      if (nothingLeft) {
        const { getDb } = await import("@/lib/db/schema")
        // The answers of the tasks are on the run's row from the earlier leg.
        const earlier = (await getDb().workflowRuns.get(runId))?.output
        const integrated = integratesRunAtEnd
          ? await runOneWorkflow(
              synthesizeTeamIntegration({
                team,
                initialConcurrency: concurrency.get(),
                wallClockTimeoutMs: team.config.defaultTimeout,
              })
            )
          : undefined
        result = {
          runId,
          status: "succeeded",
          ...integrated,
          ...(earlier !== undefined ? { output: earlier } : {}),
        }
        if (integrated && earlier !== undefined) {
          await getDb()
            .workflowRuns.update(runId, { output: earlier })
            .catch(() => undefined)
        }
        finalStatus =
          result.status === "succeeded"
            ? "completed"
            : result.status === "cancelled"
              ? "cancelled"
              : "failed"
        finalReason = result.error?.message
      } else if (adaptiveFlat) {
        const waveCtx = getTeamRunContext(runId)!
        // When the progress ledger is enabled, swap the lead-only re-plan
        // checkpoint for the ledger checkpoint (stall detection + autonomous
        // escalation). The ledger instance is created once so its cross-wave
        // stall state persists across waves.
        const ledgerCheckpoint =
          team.config.progressLedger?.enabled === true
            ? createLedgerCheckpoint({ ctx: waveCtx, signal: ac.signal })
            : undefined
        // Every wave reuses the same runId so the run row is overwritten in
        // place (single-run view), but the orchestrator's ownership guard
        // (ADR-0061 P4) short-circuits on a terminal row — wave N-1's
        // "succeeded" would silently skip every later wave. Re-open the row
        // between waves; a "cancelled" row is a companion soft-cancel and
        // must still kill the run, so it is honored, never resurrected.
        let executedWaves = 0
        const accumulatedWaveOutputs: Record<string, unknown> = {}
        const mergeWaveOutput = (waveIndex: number, waveOutput: unknown): void => {
          if (!waveOutput || typeof waveOutput !== "object" || Array.isArray(waveOutput)) return
          const rec = waveOutput as Record<string, unknown>
          if (typeof rec.text === "string" || typeof rec.report === "string") {
            accumulatedWaveOutputs[`__wave_${waveIndex}`] = rec
            return
          }
          for (const [stepId, stepValue] of Object.entries(rec)) {
            accumulatedWaveOutputs[stepId] = stepValue
          }
        }
        const runWaveReentrant = async (
          wf: VisualWorkflow,
          signal: AbortSignal
        ): Promise<RunWorkflowResult> => {
          if (executedWaves > 0) {
            const { getDb } = await import("@/lib/db/schema")
            const row = await getDb().workflowRuns.get(runId)
            if (row?.status === "cancelled") {
              return { runId, status: "cancelled" }
            }
            if (row && (row.status === "succeeded" || row.status === "failed")) {
              await getDb().workflowRuns.update(runId, { status: "running" })
            }
          }
          executedWaves += 1
          const waveResult = await runOneWorkflow(wf, signal)
          mergeWaveOutput(executedWaves, waveResult.output)
          return waveResult
        }
        const waveInput = {
          teamCtx: waveCtx,
          ...(externallySatisfiedIds ? { satisfiedDependencyIds: externallySatisfiedIds } : {}),
          initialConcurrency: concurrency.get(),
          ...(team.config.defaultTimeout ? { wallClockTimeoutMs: team.config.defaultTimeout } : {}),
          signal: ac.signal,
          runWave: runWaveReentrant,
        }
        // The members of an autonomous run change its plan themselves, so the
        // lead's checkpoints between waves have nothing to decide (ADR-0278).
        const waveRes = desk
          ? await runSquadPasses({
              ...waveInput,
              desk,
              ...(deps.taskFilter ? { taskFilter: deps.taskFilter } : {}),
            })
          : await runTeamWaves({
              ...waveInput,
              tasks,
              ...(ledgerCheckpoint ? { checkpoint: ledgerCheckpoint } : {}),
            })
        // A no-task run (or one with no executed wave) has no lastResult; the
        // wave status is authoritative. Preserve outputs across all executed waves
        // so `readSquadRunReport` retains earlier waves' answers (F05).
        const mergedOutput =
          executedWaves > 1 && Object.keys(accumulatedWaveOutputs).length > 0
            ? accumulatedWaveOutputs
            : waveRes.lastResult?.output
        if (executedWaves > 1 && mergedOutput !== undefined) {
          const { getDb } = await import("@/lib/db/schema")
          await getDb()
            .workflowRuns.update(runId, { output: mergedOutput })
            .catch(() => undefined)
        }
        result = waveRes.lastResult
          ? {
              ...waveRes.lastResult,
              ...(mergedOutput !== undefined ? { output: mergedOutput } : {}),
            }
          : { runId, status: "succeeded" }
        finalStatus =
          waveRes.status === "succeeded"
            ? "completed"
            : waveRes.status === "cancelled"
              ? "cancelled"
              : "failed"
        finalReason = waveRes.error?.message ?? result.error?.message
      } else {
        result = await runOneWorkflow(workflow!)
        finalStatus =
          result.status === "succeeded"
            ? "completed"
            : result.status === "cancelled"
              ? "cancelled"
              : "failed"
        finalReason = result.error?.message
      }
      // The cut-short waves only know they were stopped, not that the limit did it.
      if (finalStatus === "cancelled") finalReason ??= limitStop
      if (finalStatus === "completed" && !ultracodeActive) {
        if (blockedByCancelledTaskIds.size > 0) {
          finalStatus = "failed"
          finalReason = `Tasks blocked by cancelled dependencies: ${[...blockedByCancelledTaskIds].join(", ")}`
        } else if (
          desk
            ? desk.tasks().every((t) => t.status === "cancelled")
            : tasks.length > 0 && tasks.every((t) => cancelledTaskIds.has(t.id))
        ) {
          finalStatus = "cancelled"
          finalReason = "All tasks were cancelled"
        }
      }
      if (
        needsLead &&
        finalStatus === "completed" &&
        !(await import("./squad/squad-run-report")).approvedLeadReport(result.output)
      ) {
        finalStatus = "failed"
        finalReason = "Missing workflow Lead report"
      }
      const waiting = finalStatus === "completed" ? leftWaiting() : []
      if (waiting.length > 0) {
        finalStatus = "failed"
        finalReason = `Tasks wait for a decision: ${waiting.map((t) => t.title).join(", ")}`
      }
      // The team shows its latest run's report: an Ultracode run's synthesis
      // (its one terminal `pattern.synthesize` step) or a task run's answers,
      // and none when this run produced none, so a run never shows an
      // earlier run's report as its own.
      deps.storeWriter.setFinalResult?.(
        teamId,
        finalStatus === "completed" ? squadRunReportText(result.output) : undefined
      )
      lifecycleResult = {
        runId: result.runId,
        status: finalStatus,
        reason: finalReason,
        output: result.output,
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
      }
      return lifecycleResult
    } catch (err) {
      finalReason = err instanceof Error ? err.message : String(err)
      deps.storeWriter.setFinalResult?.(teamId, undefined)
      throw err
    } finally {
      // The terminal execution-journal event is written for EVERY run.
      // `watch-squad-run.ts` waits on exactly this signal to release the
      // conversation, and the cockpit's Stop button is only honest once the
      // row settles.
      const abortMessage =
        ac.signal.reason instanceof Error
          ? ac.signal.reason.message
          : String(ac.signal.reason ?? "")
      // `paused` and `needs_input` are deliberately NOT terminal: a paused
      // Squad is still the conversation's turn and can be steered.
      let desiredStatus: SettledTeamRunStatus =
        finalStatus === "cancelled" && abortMessage === "paused"
          ? "paused"
          : finalStatus === "cancelled" && abortMessage === "shutdown"
            ? "terminated"
            : finalStatus === "completed"
              ? "completed"
              : finalStatus === "cancelled"
                ? "cancelled"
                : "failed"
      let settlementError: unknown
      if (desiredStatus === "completed") {
        try {
          await deps.beforeCompletion?.()
        } catch (error) {
          settlementError = error
          desiredStatus = "failed"
          finalReason = error instanceof Error ? error.message : String(error)
        }
      }
      // Finished work that is not integrated waits for a person; the settle
      // below keeps that status. A stop or a pause that won keeps its own.
      const integrationGap = getTeamRunContext(runId)?.integrationGap
      if (integrationGap && desiredStatus === "failed" && !ac.signal.aborted) {
        const { parkSquadRecovery } = await import("./squad/squad-lifecycle-runner")
        await parkSquadRecovery(runId, teamId, integrationGap.reason)
      }
      desiredStatus = (await openForLeftWaiting(finalStatus)) ?? desiredStatus
      const teamRunStatus = await settleDurableRunStatus(runId, desiredStatus, finalReason).catch(
        (error) => {
          settlementError = error
          return undefined
        }
      )
      suppressCompletionFanout = !teamRunStatus || !isTerminalTeamStatus(teamRunStatus)
      // A run that ended gives back its member worktrees and branches on the
      // SSH host; a parked one keeps them for its resume. The cleanup has its
      // own bounded signal: a stop, the deadline or the budget already
      // aborted the run's. One that fails (the host went away) is logged and
      // left to a later `prune` from this desktop.
      if (sshController && teamRunStatus && isTerminalTeamStatus(teamRunStatus)) {
        const { SSH_SQUAD_CLEANUP_TIMEOUT_MS } =
          await import("./workspace/ssh-workspace-controller")
        await sshController
          .cleanup({ signal: AbortSignal.timeout(SSH_SQUAD_CLEANUP_TIMEOUT_MS) })
          .catch((error: unknown) => {
            loggers.agent.warn("Could not clean up a Squad run's worktrees on its SSH host", {
              runId,
              error: error instanceof Error ? error.message : String(error),
            })
          })
      }
      if (teamRunStatus && isTerminalTeamStatus(teamRunStatus)) {
        finalStatus = teamRunOutcome(teamRunStatus)
        if (lifecycleResult) lifecycleResult.status = finalStatus
      }
      const { getExecutionRun, runEventJournal } = await import("@/lib/db/execution-runs")
      const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
      const executionRunId = agentTeamExecutionRunId(runId)
      const executionRun = await getExecutionRun(executionRunId).catch(() => undefined)
      if (teamRunStatus && executionRun && !isTerminalRunStatus(executionRun.status)) {
        // A settle only ever lands on a settled status; anything else the
        // control plane left behind still needs a person, as before.
        const eventType = isSettledTeamRunStatus(teamRunStatus)
          ? executionEventForSettledTeamRun(teamRunStatus)
          : "run.waiting"
        await runEventJournal
          .append(executionRunId, {
            id: `execution-event:${runId}:team-terminal:${teamRunStatus}`,
            ts: Date.now(),
            type: eventType,
            visibility: "summary",
            payload: {
              summary:
                eventType === "run.waiting"
                  ? "Agent team run requires input"
                  : `Agent team run ${teamRunStatus}`,
            },
          })
          .catch(() => undefined)
      }
      if (!suppressCompletionFanout) {
        hooks.dispatchOnTeamComplete({
          teamId,
          runId,
          status: finalStatus,
          reason: finalReason,
        })
      }
      // "On team finished" workflow fan-out (trigger.team). Fire-and-forget:
      // the linkage module PII-gates reason/finalResult and enforces the
      // chain-depth loop guard. This terminal block is the single point every
      // start surface funnels through, so no per-trigger wiring is needed.
      if (!suppressCompletionFanout) {
        void import("./team-completion-linkage")
          .then(({ dispatchTeamCompletedTriggers }) =>
            dispatchTeamCompletedTriggers({
              teamId,
              teamName: team.name,
              runId,
              status: finalStatus,
              ...(finalReason ? { reason: finalReason } : {}),
              // This run's report, not the team's last Ultracode synthesis.
              ...(() => {
                const finalResult =
                  finalStatus === "completed"
                    ? squadRunReportText(lifecycleResult?.output)
                    : undefined
                return finalResult ? { finalResult } : {}
              })(),
              chainDepth: deps.triggerChainDepth ?? 0,
            })
          )
          .catch(() => {
            // Best-effort — fan-out failures must not affect the run result.
          })
      }
      for (const u of subs) {
        try {
          u()
        } catch {
          /* listener already gone */
        }
      }
      // Cancel any pending resume timer so it can't fire after the run ends.
      rateLimitResume?.dispose()
      unregisterActiveWorkspace()
      unregisterTeamRunContext(runId)
      if (settlementError) throw settlementError
      // Pending reviews are durable interrupts. A paused run keeps them for
      // its resume, a stopped run has them denied by the control machine
      // (`durable-control.ts`). The waiters themselves are released by the
      // abort signal.
    }
  } finally {
    clearTimeout(deadlineTimer)
    releaseRemoteRoot?.()
    externalSignal?.removeEventListener("abort", onExternalAbort)
    if (inflightControllers.get(teamId)?.controller === ac) inflightControllers.delete(teamId)
    resolveSettled()
  }
}

/** Cancel a running team. Returns true if a controller was found + aborted. */
export function abortTeam(teamId: string, reason?: unknown, runId?: string): boolean {
  const active = inflightControllers.get(teamId)
  if (runId && active?.runId !== runId) return false
  const ctrl = active?.controller
  if (!ctrl || ctrl.signal.aborted) return false
  ctrl.abort(reason ?? new Error("Aborted by caller"))
  return true
}

/** Test-only — abort in-flight waiters before dropping their ownership. */
export function __resetInflightForTesting(): void {
  for (const { controller } of inflightControllers.values()) controller.abort()
  inflightControllers.clear()
}
