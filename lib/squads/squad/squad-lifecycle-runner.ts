/**
 * Run one Squad lifecycle against the live store, from prepared records to
 * settlement.
 *
 * `startSquadRun` (ADR-0140's one launch seam), the resume path of
 * `squad-control.ts`, recovery and a child retry all execute this SAME code:
 * assemble the runtime deps, run `runTeamLifecycle`, then settle the durable
 * run, the execution row, the GitHub delivery graph and the scheduler event. Two copies of that tail were
 * how a legacy run's execution row once stayed `running` for good.
 *
 * Nothing in here decides whether a run MAY start. Readiness, the duplicate
 * live-run rule and the transactional record creation belong to
 * `start-squad-run.ts`. This module assumes both rows exist.
 */

import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { stackedDeliveryOn } from "@/lib/stack/team-policy"
import { startCollaborationRecorder } from "../run-record/collaboration-recorder"
import { parkActiveSquadRun } from "./squad-run-records"
import { isTaskInRunScope, isUnfinishedTask, tasksLeftWaiting } from "./task-scope"
import type {
  AgentTeam,
  AgentTeammate,
  SendMessageInput,
  TeamTaskStatus,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamRunStatus } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import { AGENT_TEAM_SECURITY_CONFIG_KEYS } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { AgentTeamExecutionConstraints } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type { ExecutionOrigin } from "@/types/execution/origin"
import {
  runTeamLifecycle,
  type RunTeamLifecycleDeps,
  type RunTeamLifecycleResult,
} from "../agent-team-runtime"
import type { TeamRunOrigin } from "../gates/gate-policy"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import {
  isParkedTeamStatus,
  isTerminalTeamStatus,
  teamRunOutcome,
} from "@cognia/agent-orchestration/rules"

/**
 * Pluggable runtime dependencies. Normally set at bootstrap via
 * `configureAgentTeamRuntime`. When that never ran (headless, CLI, scheduler,
 * tests), the runner lazily builds the side-effect-free defaults instead of
 * dying. An explicit configuration still wins.
 */
export type ConfiguredSquadRuntimeDeps = Pick<
  RunTeamLifecycleDeps,
  | "runWorkflowLead"
  | "runLeadPlanning"
  | "runLeadReview"
  | "notifierDeps"
  | "resolveTeamRepo"
  | "resolvePrObserveOctokit"
>

let configuredDeps: ConfiguredSquadRuntimeDeps | null = null

export function configureAgentTeamRuntime(deps: ConfiguredSquadRuntimeDeps): void {
  configuredDeps = deps
}

export function __resetAgentTeamRuntimeForTesting(): void {
  configuredDeps = null
  lifecycleResults.clear()
}

async function ensureConfiguredSquadRuntimeDeps(): Promise<ConfiguredSquadRuntimeDeps> {
  if (configuredDeps) return configuredDeps
  const { buildAgentTeamRuntimeDeps } = await import("../agent-team-runtime-deps")
  configuredDeps = buildAgentTeamRuntimeDeps()
  console.warn(
    "[agent-team] runtime auto-configured with defaults: " +
      "configureAgentTeamRuntime() was never called (bootstrap not mounted?)."
  )
  return configuredDeps
}

function bindSquadStoreReader(
  constraints?: AgentTeamExecutionConstraints
): RunTeamLifecycleDeps["storeReader"] {
  return {
    getTeam: (id) => {
      const team = useAgentTeamStore.getState().getTeam(id)
      if (!team || !constraints?.teamConfig) return team
      return {
        ...team,
        config: {
          ...team.config,
          ...Object.fromEntries(AGENT_TEAM_SECURITY_CONFIG_KEYS.map((key) => [key, undefined])),
          ...constraints.teamConfig,
        },
      }
    },
    getTeammates: (teamId) => useAgentTeamStore.getState().getTeammates(teamId),
    getTeamTasks: (teamId) => useAgentTeamStore.getState().getTeamTasks(teamId),
  }
}

function bindSquadStoreWriter(): RunTeamLifecycleDeps["storeWriter"] {
  return {
    addMessage: (input: SendMessageInput) => useAgentTeamStore.getState().addMessage(input),
    setTaskStatus: (taskId: string, status: TeamTaskStatus, result?: string, error?: string) =>
      useAgentTeamStore.getState().setTaskStatus(taskId, status, result, error),
    updateTeammate: (teammateId: string, updates: Partial<AgentTeammate>) =>
      useAgentTeamStore.getState().updateTeammate(teammateId, updates),
    getTaskStatus: (teamId: string, taskId: string) => {
      const row = useAgentTeamStore.getState().tasks[taskId]
      return row && row.teamId === teamId ? row.status : undefined
    },
    claimTaskForDispatch: (teamId, taskId, options) => {
      const state = useAgentTeamStore.getState()
      const previous = state.tasks[taskId]
      const claim = state.claimTaskForDispatch(teamId, taskId, options)
      if (!claim.ok || !options?.claimantId) return claim
      return {
        ...claim,
        releaseReservation() {
          const live = useAgentTeamStore.getState()
          const task = live.tasks[taskId]
          if (
            task?.teamId !== teamId ||
            task.status !== "in_progress" ||
            task.claimedBy !== options.claimantId ||
            task.startedAt !== claim.task.startedAt
          )
            return
          // Only reverse the claim's own fields. Preserve concurrent edits.
          live.updateTask(taskId, {
            status: previous.status,
            assignedTo: previous.assignedTo,
            claimedBy: previous.claimedBy,
            startedAt: previous.startedAt,
            completedAt: previous.completedAt,
            actualDuration: previous.actualDuration,
            error: previous.error,
          })
        },
      }
    },
    setFinalResult: (teamId: string, result: string | undefined) =>
      useAgentTeamStore.getState().updateTeam(teamId, { finalResult: result }),
    addTask: (input) => useAgentTeamStore.getState().createTask(input),
    updateTask: (taskId, updates) => useAgentTeamStore.getState().updateTask(taskId, updates),
    addEvent: (event) => useAgentTeamStore.getState().addEvent(event),
    addTeammate: (input) => useAgentTeamStore.getState().addTeammate(input),
  }
}

export const resumeTaskFilter: NonNullable<RunTeamLifecycleDeps["taskFilter"]> = isUnfinishedTask

const SQUAD_NOT_READY_REASON = "squad_not_ready"

export interface GuardSquadResumeDeps {
  evaluate?: (
    team: AgentTeam,
    teammates: readonly AgentTeammate[],
    remoteWorkspace?: SessionSshWorkspaceBinding
  ) => Promise<{ ready: boolean; blockers: Array<{ code: string }> }>
  /** The SSH workspace the run froze at launch; read from its record by default. */
  remoteWorkspace?: (runId: string) => Promise<SessionSshWorkspaceBinding | null | "invalid">
  park?: (runId: string, teamId: string) => Promise<void>
  now?: () => number
}

/**
 * The readiness gate every RE-ENTRY passes (ADR-0169). `startSquadRun` refuses
 * a blocked Squad before it writes anything. A resume or a restart-time
 * recovery arrives with the run record already written, so a blocked Squad
 * is PARKED instead: `needs_input` with the `squad_not_ready` reason, a
 * `run.recovery_required` event, and a `team_recovery` review whose only
 * choices are restart or terminate. Nothing dispatches on a Squad that could
 * not have started.
 */
export async function guardSquadResume(
  teamId: string,
  runId: string,
  deps: GuardSquadResumeDeps = {}
): Promise<{ blocked: boolean; blockers: Array<{ code: string }> }> {
  const store = useAgentTeamStore.getState()
  const team = store.teams[teamId]
  if (!team) return { blocked: false, blockers: [] }
  const teammates = Object.values(store.teammates).filter((m) => m.teamId === teamId)
  // A run in a lightweight SSH workspace is judged as one: its host, folder
  // trust and repository, not the Squad's repositories on this desktop.
  const remote = await (deps.remoteWorkspace ?? defaultFrozenRemoteWorkspace)(runId)
  if (remote === "invalid") {
    await (deps.park ?? parkSquadRecovery)(runId, teamId)
    return { blocked: true, blockers: [{ code: "missing_execution_constraints" }] }
  }
  const evaluate =
    deps.evaluate ??
    (async (
      t: AgentTeam,
      ms: readonly AgentTeammate[],
      remoteWorkspace?: SessionSshWorkspaceBinding
    ) => {
      const { evaluateSquadReadiness } = await import("@/lib/squads/squad-readiness")
      return evaluateSquadReadiness({
        team: t,
        teammates: ms,
        ...(remoteWorkspace
          ? { remoteWorkspace: { binding: remoteWorkspace, reentry: true } }
          : {}),
      })
    })
  const readiness = remote
    ? await evaluate(team, teammates, remote)
    : await evaluate(team, teammates)
  if (readiness.ready) return { blocked: false, blockers: [] }
  await (deps.park ?? parkSquadRecovery)(runId, teamId)
  return { blocked: true, blockers: readiness.blockers }
}

async function defaultFrozenRemoteWorkspace(
  runId: string
): Promise<SessionSshWorkspaceBinding | null | "invalid"> {
  const [{ getAgentTeamRun }, { readFrozenRemoteWorkspace }] = await Promise.all([
    import("@/lib/db/agent-team-runtime"),
    import("../workspace/ssh-workspace-controller"),
  ])
  // An unreadable record is judged as local here; the lifecycle reads it
  // again and refuses to run without it.
  const record = await getAgentTeamRun(runId).catch(() => undefined)
  return readFrozenRemoteWorkspace(record?.executionConstraints)
}

export async function parkSquadRecovery(
  runId: string,
  teamId: string,
  reason = SQUAD_NOT_READY_REASON
): Promise<void> {
  const at = Date.now()
  const [{ agentTeamExecutionRunId }, { runEventJournal, semanticRunEvent, getExecutionRun }] =
    await Promise.all([
      import("@/lib/execution/agent-team-bridge"),
      import("@/lib/db/execution-runs"),
    ])
  if (!(await parkActiveSquadRun(runId, reason, at))) return
  const executionRunId = agentTeamExecutionRunId(runId)
  const executionRun = await getExecutionRun(executionRunId).catch(() => undefined)
  if (executionRun && !isTerminalRunStatus(executionRun.status)) {
    await runEventJournal
      .append(
        executionRunId,
        semanticRunEvent(
          "run.recovery_required",
          { reason },
          { ts: at, sourceEventId: `agent-team:${runId}:recovery_required:${at}` }
        )
      )
      .catch(() => undefined)
  }
  useAgentTeamStore.getState().setTeamStatus(teamId, "paused")
  const { ensureTeamRecoveryInterrupt } = await import("../durable/team-recovery")
  await ensureTeamRecoveryInterrupt(runId).catch(() => undefined)
}

/**
 * Give back what a run whose lifecycle is gone still holds on its team's board.
 *
 * Tasks it left mid-flight belong to no live run any more, so they go back to
 * `pending` with their run-owned fields cleared: a run can claim only a task
 * nobody works on. Teammates stuck in run-owned statuses are reset.
 */
export function releaseRunBoard(
  teamId: string,
  run: { runId: string; taskScope?: readonly string[] }
): void {
  const store = useAgentTeamStore.getState()
  for (const t of Object.values(store.tasks)) {
    if (t.teamId !== teamId || !isTaskInRunScope(t, run)) continue
    if (t.status === "claimed" || t.status === "in_progress") {
      store.updateTask(t.id, {
        status: "pending",
        claimedBy: undefined,
        startedAt: undefined,
        completedAt: undefined,
        actualDuration: undefined,
      })
    }
  }
  for (const m of Object.values(store.teammates).filter((m) => m.teamId === teamId)) {
    if (
      m.status === "executing" ||
      m.status === "planning" ||
      m.status === "paused" ||
      m.status === "awaiting_approval"
    ) {
      store.updateTeammate(m.id, { status: "idle", currentTaskId: undefined })
    }
  }
}

/**
 * Put a team's board back into a resumable shape after its lifecycle exited:
 * what it held is released (`releaseRunBoard`), and the blackboard is re-seeded
 * from persisted results (shared memory is in-memory only, so a restart empties
 * it, and the surviving tasks would otherwise read empty upstream results).
 */
export async function prepareSquadResume(
  teamId: string,
  run: { runId: string; taskScope?: readonly string[] }
): Promise<void> {
  releaseRunBoard(teamId, run)
  const { restoreTaskResults } = await import("../memory/shared-memory-orchestrator")
  await restoreTaskResults(
    teamId,
    Object.values(useAgentTeamStore.getState().tasks)
      .filter((t) => t.teamId === teamId)
      .map((t) => t.id)
  )
}

export interface RunSquadLifecycleInput {
  /** Automatic restart recovery must still own admission after awaited setup. */
  recovery?: { signal?: AbortSignal }
  teamId: string
  /** The durable run id. Its records already exist. */
  runId: string
  origin?: TeamRunOrigin | string
  triggeredFrom?: WorkflowTriggeredFrom
  sessionId?: string
  ultracode?: boolean
  taskFilter?: RunTeamLifecycleDeps["taskFilter"]
  /** Re-enters a run an earlier leg left (`RunTeamLifecycleDeps.resume`). */
  resume?: true
  planApprovalDelegate?: RunTeamLifecycleDeps["planApprovalDelegate"]
  requirePlanApprovalFloor?: boolean
  permissionCeiling?: AgentPermissionCeiling
  workflowWorkspace?: import("@/lib/task-workspace/remote-workflow").WorkflowSquadRef
  sessionWorkingDir?: string
  /** Persona to enter the Squad as, resolved by the caller. */
  entryPersona?: { id: string; name: string; systemPrompt: string }
  /** The knowledge a launching workflow may read. */
  knowledgeAccess?: RunTeamLifecycleDeps["knowledgeAccess"]
  /** Team-completion fan-outs that led here (the workflow loop guard). */
  triggerChainDepth?: number
  /** Every teammate stays on this Host (a delivery's run, ADR-0264 §5). */
  colocateTeammates?: true
  /** The Squad tasks this run is for (`isTaskInRunScope`). Absent: the whole board. */
  taskScope?: readonly string[]
  /**
   * The lightweight SSH workspace the run works in (ADR-0082, 2026-12-17
   * amendment), frozen with the run's constraints at launch.
   */
  remoteWorkspace?: SessionSshWorkspaceBinding
  traceId?: string
  /**
   * `person` when a person named this launch (ADR-0248). Not part of the
   * frozen authority, so a recovery restored from it is derived.
   */
  executionOrigin?: ExecutionOrigin
  /** Prompt fragments from capability grants frozen onto this Squad run. */
  grantInstructions?: readonly string[]
  /** Default reasoning effort from capability grants frozen onto this Squad run. */
  grantEffort?: import("@cognia/plugin-contract/types/agent-config/agent-modes").AgentEffortLevel
}

export interface RunSquadLifecycleDeps {
  /** Overrides the configured deps, for tests and for a caller-bound persona. */
  runtimeDeps?: ConfiguredSquadRuntimeDeps
  run?: typeof runTeamLifecycle
}

/** Re-entry must use the original authority, never today's permissive defaults. */
export async function restoreSquadRunInput(
  teamId: string,
  runId: string
): Promise<RunSquadLifecycleInput | undefined> {
  const { getAgentTeamRun } = await import("@/lib/db/agent-team-runtime")
  const record = await getAgentTeamRun(runId)
  if (!record || record.teamId !== teamId) throw new Error("Unknown Squad run")
  if (record.executionConstraints?.version !== 1 || !record.executionConstraints.teamConfig) {
    await parkSquadRecovery(runId, teamId, "missing_execution_constraints")
    return undefined
  }
  return { teamId, runId, ...record.executionConstraints }
}

/**
 * Execute the lifecycle and settle everything it owns. Never throws on the
 * run's own failure: the result carries the status and the journal carries the
 * event. Throws only when the store has no such team.
 */
export async function runSquadLifecycle(
  input: RunSquadLifecycleInput,
  deps: RunSquadLifecycleDeps = {}
): Promise<RunTeamLifecycleResult> {
  input.recovery?.signal?.throwIfAborted()
  const { getAgentTeamRun } = await import("@/lib/db/agent-team-runtime")
  input.recovery?.signal?.throwIfAborted()
  const persisted = await getAgentTeamRun(input.runId)
  input.recovery?.signal?.throwIfAborted()
  if (persisted && persisted.teamId !== input.teamId)
    throw new Error("Squad run belongs to another team")
  if (persisted && isTerminalTeamStatus(persisted.status)) {
    return { runId: input.runId, status: teamRunOutcome(persisted.status) }
  }
  if (
    persisted &&
    (persisted.executionConstraints?.version !== 1 || !persisted.executionConstraints.teamConfig)
  ) {
    await parkSquadRecovery(input.runId, input.teamId, "missing_execution_constraints")
    return { runId: input.runId, status: "failed", reason: "missing_execution_constraints" }
  }
  if (persisted?.executionConstraints) {
    const frozen = persisted.executionConstraints
    // The SSH workspace is part of the authority: a run re-enters in the
    // folder it was launched in, never on this desktop, and a field that is
    // not a binding parks the run rather than resuming it locally.
    const { readFrozenRemoteWorkspace } = await import("../workspace/ssh-workspace-controller")
    const remoteWorkspace = readFrozenRemoteWorkspace(frozen)
    const workflowWorkspace =
      "workflowWorkspace" in frozen
        ? (frozen.workflowWorkspace as typeof input.workflowWorkspace)
        : undefined
    if ("workflowWorkspace" in frozen || input.workflowWorkspace) {
      try {
        if (
          !workflowWorkspace ||
          remoteWorkspace ||
          frozen.sessionWorkingDir ||
          workflowWorkspace.sessionId !== frozen.sessionId ||
          workflowWorkspace.squadId !== input.teamId
        )
          throw new Error("Invalid frozen workflow selection")
        ;(await import("@/lib/task-workspace/remote-workflow")).requireWorkflowSquad(
          workflowWorkspace
        )
      } catch {
        await parkSquadRecovery(input.runId, input.teamId, "missing_execution_constraints")
        return { runId: input.runId, status: "failed", reason: "missing_execution_constraints" }
      }
    }
    if (remoteWorkspace === "invalid") {
      await parkSquadRecovery(input.runId, input.teamId, "missing_execution_constraints")
      return { runId: input.runId, status: "failed", reason: "missing_execution_constraints" }
    }
    input = {
      ...input,
      origin: frozen.origin,
      triggeredFrom: frozen.triggeredFrom,
      permissionCeiling: frozen.permissionCeiling,
      requirePlanApprovalFloor: frozen.requirePlanApprovalFloor,
      sessionId: frozen.sessionId,
      workflowWorkspace,
      sessionWorkingDir: frozen.sessionWorkingDir,
      entryPersona: frozen.entryPersona,
      ultracode: frozen.ultracode,
      knowledgeAccess: frozen.knowledgeAccess,
      triggerChainDepth: frozen.triggerChainDepth,
      colocateTeammates: frozen.colocateTeammates,
      taskScope: frozen.taskScope,
      remoteWorkspace: remoteWorkspace ?? undefined,
      grantInstructions: Array.isArray(
        (frozen as unknown as { grantInstructions?: unknown }).grantInstructions
      )
        ? (frozen as unknown as { grantInstructions: unknown[] }).grantInstructions.filter(
            (item): item is string => typeof item === "string" && item.length > 0
          )
        : undefined,
      grantEffort:
        typeof (frozen as unknown as { grantEffort?: unknown }).grantEffort === "string"
          ? (
              frozen as unknown as {
                grantEffort: import("@cognia/plugin-contract/types/agent-config/agent-modes").AgentEffortLevel
              }
            ).grantEffort
          : undefined,
    }
  }
  const { teamId, runId } = input
  let runtimeDeps = deps.runtimeDeps
  if (!runtimeDeps) {
    if (input.entryPersona) {
      const { buildAgentTeamRuntimeDeps } = await import("../agent-team-runtime-deps")
      runtimeDeps = buildAgentTeamRuntimeDeps({ entryPersona: input.entryPersona })
    } else {
      runtimeDeps = await ensureConfiguredSquadRuntimeDeps()
    }
  }
  input.recovery?.signal?.throwIfAborted()
  const run = deps.run ?? runTeamLifecycle
  const { startSquadRunSpan } = await import("./squad-telemetry")
  const admitted = await getAgentTeamRun(runId)
  input.recovery?.signal?.throwIfAborted()
  if (admitted && isTerminalTeamStatus(admitted.status)) {
    return { runId, status: teamRunOutcome(admitted.status) }
  }
  if (persisted && !admitted) return { runId, status: "failed", reason: "run_not_found" }
  if (input.recovery && admitted?.status !== "recovering") {
    return { runId, status: "failed", reason: "recovery_superseded" }
  }

  if (admitted) {
    const [{ assessStoredRunRecovery }, { dexieTeamRunStore }] = await Promise.all([
      import("@cognia/agent-orchestration/coordinator"),
      import("@/lib/db/agent-team-runtime"),
    ])
    // A task this leg leaves alone is not replayed by it, whatever state its
    // executor is in.
    const leftWaiting = tasksLeftWaiting(
      Object.values(useAgentTeamStore.getState().tasks).filter((task) => task.teamId === teamId),
      input,
      input.taskFilter
    )
    const eligibility = await assessStoredRunRecovery(
      dexieTeamRunStore,
      runId,
      Date.now(),
      new Set(leftWaiting.map((task) => task.id))
    )
    if (!eligibility.safe) {
      await parkSquadRecovery(runId, teamId, eligibility.reason ?? "stop_unconfirmed")
      return { runId, status: "failed", reason: eligibility.reason ?? "stop_unconfirmed" }
    }
  }

  // The store's `status` is a mirror of the durable run, written here and only
  // here (ADR-0169): surfaces read the run record, and the mirror exists so
  // synchronous callers (board guards, presence) do not each open a query.
  useAgentTeamStore.getState().setTeamStatus(teamId, "executing")

  // The root span. Teammate dispatch spans join it through `traceId`, reviews
  // and recovery hang off it, and the terminal reason closes it.
  const team = useAgentTeamStore.getState().teams[teamId]
  const configuredRuntimeDeps = runtimeDeps
  const rootSpan = startSquadRunSpan({
    runId,
    teamId,
    ...(team?.projectId ? { projectId: team.projectId } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
  })

  const recorder = admitted
    ? startCollaborationRecorder(
        {
          runId,
          teamId,
          ...(input.taskScope ? { taskScope: input.taskScope } : {}),
          ...(input.resume ? { resumed: true } : {}),
        },
        { source: useAgentTeamStore }
      )
    : undefined
  const result = await run(
    teamId,
    {
      runId,
      // Publication belongs inside the real lifecycle's finally, before either
      // terminal record is written. A hold is persisted before it can settle.
      beforeCompletion: () =>
        publishSquadDelivery(teamId, runId, configuredRuntimeDeps, persisted?.executionConstraints),
      storeReader: bindSquadStoreReader(persisted?.executionConstraints),
      storeWriter: bindSquadStoreWriter(),
      runWorkflowLead: runtimeDeps.runWorkflowLead,
      runLeadPlanning: runtimeDeps.runLeadPlanning,
      ...(runtimeDeps.runLeadReview ? { runLeadReview: runtimeDeps.runLeadReview } : {}),
      notifierDeps: runtimeDeps.notifierDeps,
      ...(runtimeDeps.resolveTeamRepo ? { resolveTeamRepo: runtimeDeps.resolveTeamRepo } : {}),
      ...(runtimeDeps.resolvePrObserveOctokit
        ? { resolvePrObserveOctokit: runtimeDeps.resolvePrObserveOctokit }
        : {}),
      ...(input.origin ? { origin: input.origin as TeamRunOrigin } : {}),
      ...(input.triggeredFrom ? { triggeredFrom: input.triggeredFrom } : {}),
      ...(input.taskFilter ? { taskFilter: input.taskFilter } : {}),
      ...(input.resume ? { resume: true } : {}),
      ...(input.planApprovalDelegate ? { planApprovalDelegate: input.planApprovalDelegate } : {}),
      ...(input.requirePlanApprovalFloor ? { requirePlanApprovalFloor: true } : {}),
      ...(input.permissionCeiling ? { parentPermissionCeiling: input.permissionCeiling } : {}),
      ...(input.workflowWorkspace ? { workflowWorkspace: input.workflowWorkspace } : {}),
      ...(input.sessionWorkingDir ? { sessionWorkingDir: input.sessionWorkingDir } : {}),
      ...(input.knowledgeAccess ? { knowledgeAccess: input.knowledgeAccess } : {}),
      ...(input.triggerChainDepth ? { triggerChainDepth: input.triggerChainDepth } : {}),
      ...(input.colocateTeammates ? { colocateTeammates: true as const } : {}),
      ...(input.taskScope ? { taskScope: input.taskScope } : {}),
      ...(input.remoteWorkspace ? { remoteWorkspace: input.remoteWorkspace } : {}),
      ...(input.executionOrigin ? { executionOrigin: input.executionOrigin } : {}),
      ...(input.grantInstructions?.length
        ? { grantInstructions: [...input.grantInstructions] }
        : {}),
      ...(input.grantEffort ? { grantEffort: input.grantEffort } : {}),
      traceId: input.traceId ?? rootSpan.traceId,
      // Manual "Run with ultracode" forces orchestration, an explicit normal run
      // turns it off, omitted lets the team's autoMode decide.
      ...(input.ultracode === true
        ? { ultracodeOverride: "force" as const }
        : input.ultracode === false
          ? { ultracodeOverride: "off" as const }
          : {}),
    },
    ...(input.recovery?.signal ? ([input.recovery.signal] as const) : ([] as const))
  ).finally(() => recorder?.stop())

  if (input.recovery?.signal?.aborted) return result
  rememberSquadLifecycleResult(result)
  await settleSquadRun(teamId, runId, result)
  notifySquadRunEnded(runId)
  return result
}

const squadRunEndListeners = new Set<(runId: string) => void>()

/**
 * Hear every Squad run that ends in this process, once it is settled. For
 * work owed to whoever handed the run over that no caller waits for (a retry
 * launched from the run's card). Returns the unsubscribe.
 */
export function onSquadRunEnded(listener: (runId: string) => void): () => void {
  squadRunEndListeners.add(listener)
  return () => {
    squadRunEndListeners.delete(listener)
  }
}

export function notifySquadRunEnded(runId: string): void {
  for (const listener of squadRunEndListeners) {
    try {
      listener(runId)
    } catch (error) {
      console.warn("Squad run end listener failed", error)
    }
  }
}

/**
 * The lifecycle's own result for runs that ended in this process, newest
 * last. The execution row records how a run ended, not why (a rejected plan,
 * an exhausted budget): a caller that waited for the row reads the reason
 * here (`runSquadToEnd`).
 */
const lifecycleResults = new Map<string, RunTeamLifecycleResult>()
const LIFECYCLE_RESULT_LIMIT = 256

function rememberSquadLifecycleResult(result: RunTeamLifecycleResult): void {
  lifecycleResults.delete(result.runId)
  lifecycleResults.set(result.runId, result)
  if (lifecycleResults.size > LIFECYCLE_RESULT_LIMIT) {
    lifecycleResults.delete(lifecycleResults.keys().next().value!)
  }
}

/** How the lifecycle of `runId` ended here, when it ran in this process. */
export function endedSquadLifecycleResult(runId: string): RunTeamLifecycleResult | undefined {
  return lifecycleResults.get(runId)
}

/** Close the root span with the terminal status, the reason code and the token totals. */
async function closeSquadRunSpan(
  runId: string,
  durableRun: { status: AgentTeamRunStatus; recoveryReason?: string } | undefined,
  result: RunTeamLifecycleResult
): Promise<void> {
  const [{ endSquadRunSpan, squadDuplicateControlCount }, { aggregateAgentTeamRunUsage }] =
    await Promise.all([import("./squad-telemetry"), import("@/lib/db/agent-team-runtime")])
  const parked = durableRun !== undefined && isParkedTeamStatus(durableRun.status)
  // Suites stub the db module without the aggregate. No totals is a span
  // without usage, not a failed settle.
  const totals =
    typeof aggregateAgentTeamRunUsage === "function"
      ? ((await aggregateAgentTeamRunUsage(runId).catch(() => undefined)) as
          Record<string, unknown> | undefined)
      : undefined
  const num = (key: string) => (typeof totals?.[key] === "number" ? (totals[key] as number) : 0)
  endSquadRunSpan({
    runId,
    terminalStatus: parked ? durableRun!.status : result.status,
    ...(durableRun?.recoveryReason
      ? { terminalReason: durableRun.recoveryReason }
      : result.reason
        ? { terminalReason: result.reason }
        : {}),
    ...(totals
      ? {
          usage: {
            inputTokens: num("promptTokens"),
            outputTokens: num("completionTokens"),
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        }
      : {}),
    duplicateControls: squadDuplicateControlCount(runId),
  })
}

/**
 * Publish while the real lifecycle still owns a live execution. A policy hold
 * is durable before that lifecycle chooses its terminal or waiting event.
 */
/**
 * A pause, a stop or a failure already decided this run's fate, so a late
 * delivery result must not replace it. A completed run is the one terminal
 * status delivery still acts on.
 */
export function controlDecisionStands(status: AgentTeamRunStatus): boolean {
  return isParkedTeamStatus(status) || (isTerminalTeamStatus(status) && status !== "completed")
}

async function publishSquadDelivery(
  teamId: string,
  runId: string,
  runtimeDeps: ConfiguredSquadRuntimeDeps,
  constraints?: AgentTeamExecutionConstraints
): Promise<void> {
  const { getAgentTeamRun, updateAgentTeamRunIfCurrent } =
    await import("@/lib/db/agent-team-runtime")
  const durableRun = await getAgentTeamRun(runId)
  const team = bindSquadStoreReader(constraints).getTeam(teamId)
  if (
    team &&
    durableRun &&
    !controlDecisionStands(durableRun.status) &&
    durableRun.stop?.state !== "requested" &&
    durableRun.stop?.state !== "unconfirmed" &&
    stackedDeliveryOn(team.config.githubDeliveryPolicy)
  ) {
    const {
      prepareAndPublishGithubStack,
      STACK_PUBLISH_HELD_REASON,
      STACK_PUBLISH_REFUSED_REASON,
      StackPublishHeldError,
    } = await import("../delivery/github-delivery-adapter")
    try {
      await prepareAndPublishGithubStack(team, runId, {
        resolveTeamRepo: runtimeDeps.resolveTeamRepo,
        resolveOctokit: runtimeDeps.resolvePrObserveOctokit,
      })
    } catch (error) {
      // A reason CODE on the run. The message stays out of the record: it is
      // provider text, and the row is projected onto every surface. A publish
      // the outbound policy stopped (ADR-0239 phase 2) waits for a person's
      // "approve and publish"; its draft graph is kept.
      const held = error instanceof StackPublishHeldError
      const patch = {
        status: "needs_input",
        recoveryReason: held
          ? error.reason === "held"
            ? STACK_PUBLISH_HELD_REASON
            : STACK_PUBLISH_REFUSED_REASON
          : "delivery_failed",
        updatedAt: Date.now(),
      } as const
      // Stop/pause can win while the provider is in flight. Never replace its
      // control decision with a late delivery error or approval hold.
      for (;;) {
        const current = await getAgentTeamRun(runId)
        if (
          !current ||
          controlDecisionStands(current.status) ||
          current.stop?.state === "requested" ||
          current.stop?.state === "unconfirmed"
        )
          return
        if (await updateAgentTeamRunIfCurrent(runId, current, patch)) break
      }
      useAgentTeamStore.getState().setTeamStatus(teamId, "paused")
      if (!held) console.warn("[agent-team] GitHub delivery failed", { runId, error })
      return
    }
  }
}

/** Mirror the settled lifecycle, close its span, and emit the scheduler event. */
async function settleSquadRun(
  teamId: string,
  runId: string,
  result: RunTeamLifecycleResult
): Promise<void> {
  const [{ getAgentTeamRun }, { settleAgentTeamExecutionRun }] = await Promise.all([
    import("@/lib/db/agent-team-runtime"),
    import("@/lib/execution/agent-team-bridge"),
  ])
  let durableRun = await getAgentTeamRun(runId).catch(() => undefined)
  if (
    result.status === "cancelled" &&
    durableRun &&
    !isTerminalTeamStatus(durableRun.status) &&
    !isParkedTeamStatus(durableRun.status)
  ) {
    // The lifecycle settling its own abort: the machine's coordinator step,
    // not its entry (the abort already happened and this function writes the
    // mirror), then the stop's interrupt denial.
    const { controlDurableRun, denyPendingSquadInterrupts } =
      await import("../durable/durable-control")
    try {
      await controlDurableRun(runId, "stop")
    } catch {
      await parkSquadRecovery(runId, teamId, "stop_unconfirmed")
      return
    }
    durableRun = await getAgentTeamRun(runId).catch(() => undefined)
    if (durableRun?.status === "cancelled") {
      const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
      await denyPendingSquadInterrupts(agentTeamExecutionRunId(runId), Date.now()).catch(
        () => undefined
      )
    }
  }

  const durableStatus: AgentTeamRunStatus | undefined = durableRun?.status
  const parked = durableStatus !== undefined && isParkedTeamStatus(durableStatus)
  if (durableStatus !== undefined && isTerminalTeamStatus(durableStatus)) {
    result = { ...result, status: teamRunOutcome(durableStatus) }
  }

  useAgentTeamStore.getState().setTeamStatus(teamId, parked ? "paused" : result.status)

  const terminal = ["completed", "failed", "cancelled"].includes(result.status)
  await closeSquadRunSpan(runId, durableRun, result)

  // Publication uses this run's credentials; keep it live through delivery,
  // including a policy hold that a person can release later.
  if (durableRun && !parked && terminal) {
    await settleAgentTeamExecutionRun(
      durableRun,
      result.status as "completed" | "failed" | "cancelled"
    ).catch(() => undefined)
  }
  if (!parked) {
    void emitTeamCompletedSchedulerEvent(teamId, result.status, durableRun?.executionConstraints)
  }
}

/**
 * Whether a scheduled Agent Team task waits for this run and announces its end
 * itself (`executors/team-executor.ts`). An issue wakeup starts its Squad from
 * the schedule too, but its task is no Agent Team task and announces nothing;
 * it is the one that names the tasks its run is for.
 */
function isScheduledTeamTaskRun(constraints: AgentTeamExecutionConstraints | undefined): boolean {
  return constraints?.triggeredFrom?.source === "schedule" && !constraints.taskScope
}

/**
 * Emit an `agent-team:completed` scheduler event when a team run succeeded, so
 * event-triggered scheduled tasks (and forward chains) can react. Lazy import
 * and best-effort.
 */
export async function emitTeamCompletedSchedulerEvent(
  teamId: string,
  status: string,
  constraints: AgentTeamExecutionConstraints | undefined
): Promise<void> {
  if (status !== "completed" || isScheduledTeamTaskRun(constraints)) return
  try {
    const { emitSchedulerEvent } = await import("@/lib/scheduler/event-integration")
    await emitSchedulerEvent("agent-team:completed", { teamId, status }, "agent-team")
  } catch {
    // Scheduler unavailable (web-only path). Best-effort.
  }
}
