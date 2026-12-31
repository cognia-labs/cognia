/**
 * Start a Squad run. The only launch seam (ADR-0140, hardened by ADR-0169).
 *
 * Chat, IM, workflow nodes, the scheduler, slash commands, plugins, Issues,
 * Bots, the CLI and paired devices all arrive here. What differs per surface is
 * only what genuinely differs: where the run came from (gate policy and who
 * fans progress back), whether there is a channel to ask a human on, and
 * whether a connector binding is wanted.
 *
 * What is the same for every caller, and enforced here rather than trusted:
 *
 *   1. Readiness. A Squad missing its repository or environment binding is
 *      refused with the blocker codes `evaluateSquadReadiness` computes, the
 *      same codes the settings panel and the fleet show.
 *   2. One live run per Squad. A second start while one is open returns the
 *      open run instead of forking a duplicate. Retries with the same `runId`
 *      are idempotent for the same reason.
 *   3. Fail-closed, transactional creation. The durable run record and the
 *      canonical `ExecutionRun` are written in one transaction BEFORE any
 *      dispatch. If that write fails, nothing executes and the caller is told.
 *   4. Where it works. A conversation in a lightweight SSH workspace (ADR-0082,
 *      2026-12-17 amendment) runs its Squad in that folder on the SSH host: the binding is read from the conversation's row, judged by
 *      readiness (folder trust first, then the host and its repository), and
 *      frozen with the run's constraints, so a resume or a restart works in the
 *      same folder.
 *
 * The heavy Agent-Team graph is dynamically imported so it never enters a
 * caller's bundle eagerly, which matters for the static-export mobile build.
 * Loaders stay injectable.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import type {
  ExecutionRunInitiator,
  RunAuthorityV1,
} from "@cognia/plugin-contract/types/execution/run"
import type { AgentEffortLevel } from "@cognia/plugin-contract/types/agent-config/agent-modes"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"
import type { ExecutionOrigin } from "@/types/execution/origin"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import type { AgentTeam, AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamExecutionConstraints } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import {
  deliveryRunTeamConfig,
  layerReworkTeamConfig,
  type SquadDelivery,
  type SquadStackLayer,
  type SquadDeliveryRefusal,
} from "./delivery-run"
import { AGENT_TEAM_SECURITY_CONFIG_KEYS } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import {
  deriveExternalSessionPermission,
  teamPermissionCeiling,
} from "@/lib/ai/agent/external/policy/permission-cascade"
import type { SquadReadiness, SquadReadinessBlocker } from "@/lib/squads/squad-readiness"
import { carryDeliveryConsent } from "@/lib/stack/team-policy"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import type { ApprovalDecision } from "@/lib/runtime/approval-bus"
import type { KnowledgeReadingAccess } from "@cognia/plugin-contract/lib/knowledge-base/runtime/progressive-reading"

/** A request for human sign-off on the lead's plan, raised mid-run. */
export interface SquadPlanApprovalRequest {
  planText: string
  revision: number
  riskReason?: string
  /** Aborted when the plan review settles externally (e.g. Desktop) or run stops (L06). */
  signal?: AbortSignal
}

/**
 * The answer a plan-approval delegate owes the Squad's plan gate.
 *
 * Named, never `unknown`: the gate reads `outcome === "approve"` and treats
 * anything else as a rejection, so a delegate answering with any other shape
 * (a bare boolean, a Bot decision's `"approved"`) silently rejects a plan a
 * person approved.
 */
export type SquadPlanApprovalDecision = ApprovalDecision

export type SquadPlanApprovalDelegate = (
  request: SquadPlanApprovalRequest
) => Promise<SquadPlanApprovalDecision>

export interface StartSquadRunInput {
  localAuthorization?: LocalPersonRun
  workflowWorkspaceId?: string
  squadId: string
  /**
   * The Squad to run when the caller brings one instead of naming a stored one
   * (a plugin's ad-hoc team). The run is judged and frozen from it, and it is
   * saved under `squadId` only once nothing can refuse the start any more: a
   * refused start leaves the stored Squad of that id as it was.
   */
  definition?: AgentTeam
  /** Seeded as the Squad's objective. A blank goal leaves the existing one. */
  goal: string
  /**
   * Gate-policy origin. `"im"` and other headless origins fail a plan gate
   * fast unless a `planApprovalDelegate` proves there is somewhere to ask.
   */
  origin: string
  triggeredFrom: WorkflowTriggeredFrom
  /**
   * Who caused the run (ADR-0248): `person` when a person named it. Its
   * teammates' sandbox starts queue in that band (ADR-0269 §4). Held for this
   * launch only, never frozen with the run's authority: a recovery or a
   * retry is derived. Absent is derived.
   */
  executionOrigin?: ExecutionOrigin
  /**
   * The conversation this run belongs to. Without it the run is uncarded:
   * nothing binds it to a thread, so no progress projects and every control
   * callback is rejected as a mismatch.
   */
  session?: ChatSession
  /** Initiator who launched this run (persisted on ExecutionRun for control authorization, ADV09). */
  initiator?: ExecutionRunInitiator
  /** Persona to enter the Squad as, when the surface binds one. */
  characterId?: string
  permissionCeiling?: AgentPermissionCeiling
  /**
   * Plan approval owed by the surface's autonomy level, independent of risk.
   * ORed into the Squad's own flag and the risk-derived gate. It can raise a
   * gate, never lower one.
   */
  requirePlanApprovalFloor?: boolean
  /** The plan is answered by an adapter's operators only. Frozen, so a retry asks them too. */
  operatorOnlyPlanApproval?: boolean
  planApprovalDelegate?: SquadPlanApprovalDelegate
  /** Create a connector conversation binding for this run (IM only). */
  bindConnectorRun?: boolean
  /** Pre-minted run id. Doubles as the idempotency key. */
  runId?: string
  /** Manual "run with ultracode" override. Omitted lets the Squad decide. */
  ultracode?: boolean
  /** The settled run this one replaces (a `retry`). */
  parentRunId?: string
  /** Host-captured coordinator lineage; never a replacement request. */
  authorityParentRunId?: string
  /**
   * The run that launched this one as its child (`launchChildRun`, ADR-0252
   * §3): written as the row's parent, with the parent's acting identity. No
   * replacement semantics. A replacement's parent is the run it replaces, so
   * this is ignored when `parentRunId` is set.
   */
  launchedByRunId?: string
  /** Explicit run authority narrowing requested for this Squad run (ADR-0243). */
  authority?: RunAuthorityV1
  /** Prompt fragments from capability grants, frozen onto the run. */
  grantInstructions?: readonly string[]
  /** Default reasoning effort from capability grants, frozen onto the run. */
  grantEffort?: AgentEffortLevel
  /** Per-run USD ceiling from capability grants, declared on the run's ledger. */
  maxBudgetUsd?: number
  /** Frozen authority supplied by the governed replacement path. */
  executionConstraints?: AgentTeamExecutionConstraints
  /**
   * The knowledge a launching workflow may read (`resolveWorkflowKnowledgeAccess`).
   * Frozen with the run's authority.
   */
  knowledgeAccess?: KnowledgeReadingAccess
  /** Team-completion fan-outs that led here (the workflow loop guard). */
  triggerChainDepth?: number
  /**
   * The run serves a delivery and works in its worktree (ADR-0264 §5): the
   * frozen config is rewritten by `deliveryRunTeamConfig`, ultracode is off
   * and every teammate stays on this Host. Ignored beside
   * `executionConstraints`, which are already frozen.
   */
  delivery?: SquadDelivery
  /**
   * The run reworks one layer of a published stack and lands on its branch
   * (`layerReworkTeamConfig`); otherwise as `delivery`.
   */
  stackLayer?: SquadStackLayer
  /**
   * The Squad tasks this run is for, frozen with its authority. The run then
   * takes the task graph even when the Squad prefers ultracode: an ultracode
   * plan is drawn from the objective alone, so it would neither read these
   * tasks nor settle them. Ignored beside `executionConstraints`.
   */
  taskScope?: readonly string[]
}

export type StartSquadRunRefusal =
  | "squad_not_found"
  | "no_squad_id"
  | "dispatch_error"
  /** Readiness blockers stand. See `blockers`. */
  | "not_ready"
  /** A live run already exists. See `runId`. */
  | "already_running"
  /** The run records could not be written. Nothing was started. */
  | "journal_failed"
  /** The Squad bootstrap has not finished (or failed). Nothing was started. */
  | "runtime_not_ready"
  /**
   * The Squad cannot serve the delivery it was started for: it writes to
   * several repositories, or to none. See `deliveryRefusal`.
   */
  | "delivery_unsupported"
  /**
   * The conversation's row could not be read to tell whether it works in a
   * lightweight SSH workspace. Nothing is started: run here, the Squad might
   * work on this desktop for a conversation whose folder is on another machine.
   */
  | "workspace_unreadable"

export interface StartSquadRunResult {
  started: boolean
  /** The durable run id. On `already_running`, the open run. */
  runId?: string
  /** `execution:team:<runId>`, for callers that watch or link the row. */
  executionRunId?: string
  /**
   * The Squad's display name as the store had it at dispatch. Returned rather
   * than looked up so a chat surface need not import the agent-team store.
   */
  squadName?: string
  reason?: StartSquadRunRefusal
  blockers?: SquadReadinessBlocker[]
  /** True when the same `runId` was already launched and this call was a replay. */
  duplicate?: boolean
  /** Why a delivery's run was refused, on `delivery_unsupported`. */
  deliveryRefusal?: SquadDeliveryRefusal
}

// Minimal structural shapes for the dynamically-imported modules so the loaders
// stay injectable and typed without importing the heavy graph eagerly.
export interface SquadStoreLike {
  getTeam(teamId: string): unknown
  getTeammates(teamId: string): unknown
  getTeamTasks(teamId: string): unknown
  updateTeam(teamId: string, updates: { task?: string }): void
  /** Needed, like `upsertTeam`, only by a launch that brings its `definition`. */
  getTeammate?(teammateId: string): unknown
  upsertTeam?(team: AgentTeam): void
}

export interface SquadRunRecordsSeed {
  localAuthorization?: LocalPersonRun
  runId: string
  teamId: string
  objective: string
  projectId?: string
  sessionId?: string
  origin: string
  priority?: number
  environmentVersionId?: string
  executionConstraints?: AgentTeamExecutionConstraints
  parentRunId?: string
  authorityParentRunId?: string
  launchedByRunId?: string
  authority?: RunAuthorityV1
  startedAt: number
}

export interface StartSquadRunDeps {
  /**
   * Waits for the ordered Squad bootstrap (ADR-0169). Resolves `false` when it
   * failed or timed out. Defaults to `awaitSquadRuntimeReady`.
   */
  awaitRuntimeReady?: () => Promise<boolean>
  /** Returns the live Agent-Team store state (`useAgentTeamStore.getState()`). */
  loadStore?: () => Promise<SquadStoreLike>
  /** Readiness gate. Defaults to `evaluateSquadReadiness` with live readers. */
  evaluateReadiness?: (
    team: AgentTeam,
    teammates: readonly AgentTeammate[],
    remoteWorkspace?: SessionSshWorkspaceBinding,
    workflowWorkspace?: import("@/lib/task-workspace/remote-workflow").WorkflowSquadRef
  ) => Promise<SquadReadiness>
  /** The team's open run, if any. */
  findLiveRun?: (teamId: string) => Promise<{ id: string } | undefined>
  /** Transactional record creation. Throws on failure. */
  createRunRecords?: (
    seed: SquadRunRecordsSeed
  ) => Promise<{ runId?: string; executionRunId: string; created: boolean; replacedRunId?: string }>
  stopReplacedRun?: (runId: string, teamId: string) => Promise<void>
  parkFailedLaunch?: (runId: string, reason: string) => Promise<void>
  /** IM only: bind the execution run to the conversation. */
  bindConnectorRun?: (input: {
    executionRunId: string
    projectId?: string
    session: ChatSession
  }) => Promise<void>
  /** Executes the lifecycle. Fire-and-forget from here. */
  runLifecycle?: (input: {
    teamId: string
    runId: string
    origin: string
    triggeredFrom: WorkflowTriggeredFrom
    sessionId?: string
    ultracode?: boolean
    planApprovalDelegate?: SquadPlanApprovalDelegate
    requirePlanApprovalFloor?: boolean
    permissionCeiling?: AgentPermissionCeiling
    workflowWorkspace?: import("@/lib/task-workspace/remote-workflow").WorkflowSquadRef
    sessionWorkingDir?: string
    entryPersona?: { id: string; name: string; systemPrompt: string }
    knowledgeAccess?: KnowledgeReadingAccess
    triggerChainDepth?: number
    colocateTeammates?: true
    taskScope?: readonly string[]
    remoteWorkspace?: SessionSshWorkspaceBinding
    executionOrigin?: ExecutionOrigin
    grantInstructions?: readonly string[]
    grantEffort?: AgentEffortLevel
  }) => Promise<unknown>
  loadCharacter?: (
    characterId: string
  ) => Promise<{ id: string; name: string; systemPrompt: string } | undefined>
  /** Returns `resolveEffectiveCwdForSession` (ADR-0144). */
  resolveSessionCwd?: (session: ChatSession) => Promise<string | null>
  /** The remote folder the conversation works in, read from its row; throws when unreadable. */
  resolveRemoteWorkspace?: (sessionId: string) => Promise<SessionSshWorkspaceBinding | null>
  now?: () => number
}

async function defaultAwaitRuntimeReady(): Promise<boolean> {
  const { awaitSquadRuntimeReady } = await import("@/lib/squads/bootstrap")
  return awaitSquadRuntimeReady()
}

async function defaultLoadStore(): Promise<SquadStoreLike> {
  const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
  return useAgentTeamStore.getState() as unknown as SquadStoreLike
}

async function defaultEvaluateReadiness(
  team: AgentTeam,
  teammates: readonly AgentTeammate[],
  remoteWorkspace?: SessionSshWorkspaceBinding,
  workflowWorkspace?: import("@/lib/task-workspace/remote-workflow").WorkflowSquadRef
): Promise<SquadReadiness> {
  const { evaluateSquadReadiness } = await import("@/lib/squads/squad-readiness")
  return evaluateSquadReadiness({
    team,
    teammates,
    ...(remoteWorkspace ? { remoteWorkspace: { binding: remoteWorkspace } } : {}),
    ...(workflowWorkspace ? { workflowWorkspace } : {}),
  })
}

async function defaultFindLiveRun(teamId: string) {
  const { findLiveSquadRun } = await import("./squad-run-records")
  return findLiveSquadRun(teamId)
}

async function defaultCreateRunRecords(seed: SquadRunRecordsSeed) {
  const { createSquadRunRecords } = await import("./squad-run-records")
  return createSquadRunRecords(seed)
}

/** The one control machine's stop. Throws unless the replaced run is settled. */
async function defaultStopReplacedRun(runId: string, _teamId: string): Promise<void> {
  const { controlSquadRun } = await import("../durable/durable-control")
  const result = await controlSquadRun({ runId }, "stop")
  if (!result.ok && result.reason !== "already_terminal" && result.reason !== "run_not_found") {
    throw new Error(result.reason ?? "stop_unconfirmed")
  }
}

async function defaultParkFailedLaunch(runId: string, reason: string): Promise<void> {
  const { parkActiveSquadRun } = await import("./squad-run-records")
  await parkActiveSquadRun(runId, reason, Date.now())
}

async function defaultBindConnectorRun(input: {
  executionRunId: string
  projectId?: string
  session: ChatSession
}): Promise<void> {
  const { ensureConnectorRunBinding } = await import("@/lib/execution/agent-state-bridge")
  await ensureConnectorRunBinding(input.executionRunId, input.projectId, input.session)
}

async function defaultRunLifecycle(
  input: Parameters<NonNullable<StartSquadRunDeps["runLifecycle"]>>[0]
): Promise<unknown> {
  const { runSquadLifecycle } = await import("./squad-lifecycle-runner")
  return runSquadLifecycle({
    teamId: input.teamId,
    runId: input.runId,
    origin: input.origin,
    triggeredFrom: input.triggeredFrom,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
    ...(input.planApprovalDelegate ? { planApprovalDelegate: input.planApprovalDelegate } : {}),
    ...(input.requirePlanApprovalFloor ? { requirePlanApprovalFloor: true } : {}),
    ...(input.permissionCeiling ? { permissionCeiling: input.permissionCeiling } : {}),
    ...(input.workflowWorkspace ? { workflowWorkspace: input.workflowWorkspace } : {}),
    ...(input.sessionWorkingDir ? { sessionWorkingDir: input.sessionWorkingDir } : {}),
    ...(input.entryPersona ? { entryPersona: input.entryPersona } : {}),
    ...(input.knowledgeAccess ? { knowledgeAccess: input.knowledgeAccess } : {}),
    ...(input.triggerChainDepth ? { triggerChainDepth: input.triggerChainDepth } : {}),
    ...(input.colocateTeammates ? { colocateTeammates: true as const } : {}),
    ...(input.taskScope ? { taskScope: input.taskScope } : {}),
    ...(input.remoteWorkspace ? { remoteWorkspace: input.remoteWorkspace } : {}),
    ...(input.executionOrigin ? { executionOrigin: input.executionOrigin } : {}),
    ...(input.grantInstructions?.length ? { grantInstructions: [...input.grantInstructions] } : {}),
    ...(input.grantEffort ? { grantEffort: input.grantEffort } : {}),
  })
}

async function defaultResolveSessionCwd(session: ChatSession): Promise<string | null> {
  const { resolveEffectiveCwdForSession } = await import("@/lib/chat/session-effective-cwd")
  return resolveEffectiveCwdForSession(session)
}

async function defaultResolveRemoteWorkspace(
  sessionId: string
): Promise<SessionSshWorkspaceBinding | null> {
  const { readConversationRemoteWorkspace } =
    await import("@/lib/workspace/remote-workspace-inheritance")
  return readConversationRemoteWorkspace(sessionId)
}

async function defaultLoadCharacter(characterId: string) {
  const { resolveCharacterById } = await import("@/lib/db/characters")
  const character = await resolveCharacterById(characterId)
  return character
    ? { id: character.id, name: character.name, systemPrompt: character.systemPrompt ?? "" }
    : undefined
}

/**
 * The Squad a launch judges and freezes, with its roster. A definition the
 * caller brought is read as the store would keep it, so its delivery consent
 * is the one a person gave the stored Squad and never one it carries itself
 * (ADR-0239).
 */
function launchedSquad(
  store: SquadStoreLike,
  squadId: string,
  definition: AgentTeam | undefined
): { squad: AgentTeam; teammates: AgentTeammate[]; save?: (goal: string) => void } | undefined {
  const stored = store.getTeam(squadId) as AgentTeam | undefined
  if (!definition) {
    if (!stored) return undefined
    return {
      squad: stored,
      teammates: (store.getTeammates(squadId) as AgentTeammate[] | undefined) ?? [],
    }
  }
  const { getTeammate, upsertTeam } = store
  if (!getTeammate || !upsertTeam) throw new Error("This store cannot save a brought Squad")
  const squad: AgentTeam = {
    ...definition,
    id: squadId,
    config: carryDeliveryConsent(stored?.config, definition.config),
  }
  return {
    squad,
    teammates: (definition.teammateIds ?? []).flatMap((id) => {
      const member = getTeammate(id) as AgentTeammate | undefined
      return member ? [member] : []
    }),
    save: (goal) => upsertTeam(goal ? { ...squad, task: goal } : squad),
  }
}

/** Mint a run id in the format the execution bridge and run list expect. */
export function mintSquadRunId(): string {
  return `run_team_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
}

/**
 * Launch a Squad run. Fire-and-forget: the lifecycle is started but NOT
 * awaited. A Squad run can take minutes, and every caller has something to
 * acknowledge quickly. Returns once the run is journalled and launched, or
 * with a typed refusal the caller can report.
 */
export async function startSquadRun(
  input: StartSquadRunInput,
  deps: StartSquadRunDeps = {}
): Promise<StartSquadRunResult> {
  const squadId = input.squadId?.trim()
  if (!squadId) return { started: false, reason: "no_squad_id" }
  const now = deps.now ?? Date.now

  // 0. The runtime. Definitions still hydrating, adapters not yet installed
  // or recovery still walking live runs: a launch waits, and if the wait
  // ends without a ready runtime it is refused rather than raced.
  let runtimeReady = false
  try {
    runtimeReady = await (deps.awaitRuntimeReady ?? defaultAwaitRuntimeReady)()
  } catch {
    runtimeReady = false
  }
  if (!runtimeReady) return { started: false, reason: "runtime_not_ready" }

  let store: SquadStoreLike
  let launched: ReturnType<typeof launchedSquad>
  try {
    store = await (deps.loadStore ?? defaultLoadStore)()
    launched = launchedSquad(store, squadId, input.definition)
  } catch {
    return { started: false, reason: "dispatch_error" }
  }
  if (!launched) return { started: false, reason: "squad_not_found" }
  const { squad, teammates, save } = launched
  const squadName = typeof squad.name === "string" ? squad.name : undefined
  const projectId = typeof squad.projectId === "string" ? squad.projectId : undefined
  const named = squadName ? { squadName } : {}

  // ADV08 / O2: When a caller supplies a deterministic idempotency `runId`
  // that already landed in `agentTeamRuns`, short-circuit as an idempotent
  // duplicate BEFORE readiness/persona gates so retries after completion never
  // fail due to later config drift or spawn a second Squad run.
  if (input.runId && !deps.createRunRecords) {
    try {
      const { getDb } = await import("@/lib/db/schema")
      const existing = await getDb().agentTeamRuns.get(input.runId)
      if (existing && existing.teamId === squadId) {
        return {
          started: true,
          runId: existing.id,
          executionRunId: `execution:team:${existing.id}`,
          duplicate: true,
          ...named,
        }
      }
    } catch {
      // Ignore when Dexie is unavailable in pure mock unit tests.
    }
  }

  // Where the run works. A run that carries its frozen constraints (a
  // restart) keeps the folder it froze; a new one reads the conversation's
  // row, because a retry or a child launch carries only the id. A row that
  // cannot be read refuses: the run must not work on this desktop for a
  // conversation whose folder may be on another machine.
  let remoteWorkspace: SessionSshWorkspaceBinding | null = null
  if (input.executionConstraints) {
    const { readFrozenRemoteWorkspace } =
      await import("@/lib/squads/workspace/ssh-workspace-controller")
    const frozen = readFrozenRemoteWorkspace(input.executionConstraints)
    if (frozen === "invalid") return { started: false, reason: "dispatch_error", ...named }
    remoteWorkspace = frozen
  } else if (input.session) {
    try {
      remoteWorkspace = await (deps.resolveRemoteWorkspace ?? defaultResolveRemoteWorkspace)(
        input.session.id
      )
    } catch {
      return { started: false, reason: "workspace_unreadable", ...named }
    }
  }

  let workflowWorkspace: import("@/lib/task-workspace/remote-workflow").WorkflowSquadRef | undefined
  try {
    const { assertWorkflowChoice, selectWorkflowWorkspace, requiresWorkflowChoice } =
      await import("@/lib/task-workspace/workflow-selection")
    const { requireWorkflowSquad } = await import("@/lib/task-workspace/remote-workflow")
    const frozen = input.executionConstraints
    const sessionId = frozen?.sessionId ?? input.session?.id
    if (input.workflowWorkspaceId !== undefined) {
      if (
        !sessionId ||
        frozen ||
        remoteWorkspace ||
        input.localAuthorization !==
          (await import("@/lib/execution/acting-authority")).LOCAL_PERSON_RUN
      )
        throw new Error("A workflow selection requires a local user")
      await selectWorkflowWorkspace(input.workflowWorkspaceId, { sessionId, squadId })
    }
    const lease = sessionId ? assertWorkflowChoice({ sessionId, squadId }) : undefined
    if (requiresWorkflowChoice(input.session) && !lease)
      throw new Error("Workflow selection required")
    if (frozen && "workflowWorkspace" in frozen) {
      workflowWorkspace = frozen.workflowWorkspace as typeof workflowWorkspace
      if (
        !workflowWorkspace ||
        workflowWorkspace.sessionId !== sessionId ||
        workflowWorkspace.squadId !== squadId
      )
        throw new Error("Invalid workflow selection")
      requireWorkflowSquad(workflowWorkspace)
    } else if (lease && sessionId) {
      if (
        frozen ||
        input.localAuthorization !==
          (await import("@/lib/execution/acting-authority")).LOCAL_PERSON_RUN
      )
        throw new Error("Missing workflow authority")
      workflowWorkspace = { sessionId, squadId, key: lease.proposalKey }
      requireWorkflowSquad(workflowWorkspace)
    }
    if (
      workflowWorkspace &&
      (remoteWorkspace ||
        input.delivery ||
        input.session?.projectThread ||
        input.session?.collaboration ||
        squad.config?.repositories?.length ||
        squad.config?.environmentRef)
    )
      throw new Error("Incompatible Squad workspace")
  } catch {
    return { started: false, reason: "workspace_unreadable", ...named }
  }

  // 1. Readiness. Blocked Squads stay visible and editable. They do not run.
  let readiness: SquadReadiness
  try {
    const evaluate = deps.evaluateReadiness ?? defaultEvaluateReadiness
    readiness = workflowWorkspace
      ? await evaluate(squad, teammates, undefined, workflowWorkspace)
      : remoteWorkspace
        ? await evaluate(squad, teammates, remoteWorkspace)
        : await evaluate(squad, teammates)
  } catch {
    return { started: false, reason: "dispatch_error", ...named }
  }
  if (!readiness.ready) {
    return { started: false, reason: "not_ready", blockers: readiness.blockers, ...named }
  }

  const entryPersona = input.characterId
    ? await (deps.loadCharacter ?? defaultLoadCharacter)(input.characterId)
    : undefined
  // Fail closed: a conversation bound to a Character that has since been
  // deleted must not silently run the Squad as nobody.
  if (input.characterId && !entryPersona) {
    return { started: false, reason: "dispatch_error", ...named }
  }

  // 2. One live run per Squad. A replay of the same run id is the same run.
  let runId = input.runId ?? mintSquadRunId()
  let live: { id: string } | undefined
  try {
    live = await (deps.findLiveRun ?? defaultFindLiveRun)(squadId)
  } catch {
    return { started: false, reason: "dispatch_error", ...named }
  }
  const replacesRunId = input.parentRunId?.replace(/^execution:team:/, "")
  if (live && live.id !== runId && !replacesRunId && !input.runId) {
    return {
      started: false,
      reason: "already_running",
      runId: live.id,
      executionRunId: `execution:team:${live.id}`,
      ...named,
    }
  }

  // Where the conversation says work happens. The Squad's own `workingDir`
  // knows nothing about the workspace the conversation is in, and the
  // lifecycle prefers this only when the Squad has not named its own
  // repositories. A conversation in an SSH workspace has no local directory.
  const sessionWorkingDir =
    input.session && !remoteWorkspace && !workflowWorkspace
      ? await (deps.resolveSessionCwd ?? defaultResolveSessionCwd)(input.session).catch(() => null)
      : null

  // 3. Records first, in one transaction. Failure means nothing executes.
  let executionRunId: string
  let duplicate = false
  let replacedRunId: string | undefined
  const authorityCeiling: AgentPermissionCeiling = input.authority
    ? {
        ...(input.authority.permissionMode
          ? {
              permissionMode:
                input.authority.permissionMode === "auto"
                  ? "acceptEdits"
                  : input.authority.permissionMode,
            }
          : {}),
        ...(input.authority.tools?.allow !== undefined
          ? { allowedTools: [...input.authority.tools.allow] }
          : {}),
        ...(input.authority.tools?.deny?.length
          ? { disallowedTools: [...input.authority.tools.deny] }
          : {}),
      }
    : {}
  const permissionCeiling = deriveExternalSessionPermission(
    authorityCeiling,
    deriveExternalSessionPermission(
      input.permissionCeiling ?? {},
      teamPermissionCeiling(squad.config)
    )
  )
  // Unspecified host settings may change between launches; freeze an asking
  // mode instead of inheriting a future unattended permission escalation.
  permissionCeiling.permissionMode ??= "default"
  const ownTeamConfig = Object.fromEntries(
    AGENT_TEAM_SECURITY_CONFIG_KEYS.map((key) => [key, squad.config?.[key]])
  ) as NonNullable<AgentTeamExecutionConstraints["teamConfig"]>
  const delivery =
    input.executionConstraints !== undefined
      ? undefined
      : input.delivery
        ? deliveryRunTeamConfig(ownTeamConfig, input.delivery)
        : input.stackLayer
          ? layerReworkTeamConfig(ownTeamConfig, input.stackLayer)
          : undefined
  if (delivery && !delivery.ok) {
    return {
      started: false,
      reason: "delivery_unsupported",
      deliveryRefusal: delivery.reason,
      ...named,
    }
  }
  const executionConstraints: AgentTeamExecutionConstraints = JSON.parse(
    JSON.stringify(
      input.executionConstraints ?? {
        version: 1,
        origin: input.origin,
        triggeredFrom: input.triggeredFrom,
        requirePlanApprovalFloor:
          input.requirePlanApprovalFloor === true || squad.config?.requirePlanApproval === true,
        ...(input.operatorOnlyPlanApproval ? { operatorOnlyPlanApproval: true } : {}),
        permissionCeiling,
        teamConfig: delivery?.ok ? delivery.teamConfig : ownTeamConfig,
        ...(input.session ? { sessionId: input.session.id } : {}),
        ...(sessionWorkingDir ? { sessionWorkingDir } : {}),
        ...(workflowWorkspace ? { workflowWorkspace } : {}),
        // The app-side `SshSquadFrozenConstraints` field (validated on read).
        ...(remoteWorkspace ? { remoteWorkspace } : {}),
        ...(entryPersona ? { entryPersona } : {}),
        ...(delivery || input.taskScope
          ? { ultracode: false }
          : input.ultracode !== undefined
            ? { ultracode: input.ultracode }
            : {}),
        ...(delivery ? { colocateTeammates: true } : {}),
        ...(input.taskScope ? { taskScope: [...input.taskScope] } : {}),
        ...(input.knowledgeAccess ? { knowledgeAccess: input.knowledgeAccess } : {}),
        ...(input.triggerChainDepth ? { triggerChainDepth: input.triggerChainDepth } : {}),
        ...(input.grantInstructions?.length
          ? { grantInstructions: [...input.grantInstructions] }
          : {}),
        ...(input.grantEffort ? { grantEffort: input.grantEffort } : {}),
      }
    )
  ) as AgentTeamExecutionConstraints
  // Stop the parent before record creation can retire it or publish cancellation.
  if (replacesRunId && live?.id === replacesRunId && replacesRunId !== runId) {
    try {
      await (deps.stopReplacedRun ?? defaultStopReplacedRun)(replacesRunId, squadId)
    } catch {
      await (deps.parkFailedLaunch ?? defaultParkFailedLaunch)(replacesRunId, "stop_unconfirmed")
      return { started: false, reason: "dispatch_error", ...named }
    }
  }
  try {
    const records = await (deps.createRunRecords ?? defaultCreateRunRecords)({
      localAuthorization: input.localAuthorization,
      runId,
      teamId: squadId,
      objective: input.goal.trim() || squad.task || squadName || squadId,
      ...(projectId ? { projectId } : {}),
      ...(input.session ? { sessionId: input.session.id } : {}),
      ...(input.initiator ? { initiator: input.initiator } : {}),
      origin: input.origin,
      executionConstraints,
      priority: executionConstraints.teamConfig?.resourcePolicy?.priority ?? 0,
      ...(executionConstraints.teamConfig?.environmentRef
        ? { environmentVersionId: executionConstraints.teamConfig.environmentRef.versionId }
        : {}),
      ...(input.parentRunId
        ? { parentRunId: input.parentRunId }
        : input.launchedByRunId
          ? { launchedByRunId: input.launchedByRunId }
          : {}),
      ...(input.authorityParentRunId ? { authorityParentRunId: input.authorityParentRunId } : {}),
      ...(input.authority ? { authority: input.authority } : {}),
      startedAt: now(),
    })
    executionRunId = records.executionRunId
    runId = records.runId ?? runId
    duplicate = !records.created
    replacedRunId = records.replacedRunId
  } catch (error) {
    if (error instanceof Error && error.name === "SquadRunConflictError" && "runId" in error) {
      const conflictingRunId = String(error.runId)
      return {
        started: false,
        reason: "already_running",
        runId: conflictingRunId,
        executionRunId: `execution:team:${conflictingRunId}`,
        ...named,
      }
    }
    return { started: false, reason: "journal_failed", ...named }
  }
  if (duplicate) {
    // An idempotency key never dispatches again, including after settlement.
    return { started: true, runId, executionRunId, duplicate: true, ...named }
  }
  if (replacedRunId) {
    try {
      await (deps.stopReplacedRun ?? defaultStopReplacedRun)(replacedRunId, squadId)
    } catch {
      await (deps.parkFailedLaunch ?? defaultParkFailedLaunch)(runId, "stop_unconfirmed")
      return { started: false, runId, executionRunId, reason: "dispatch_error", ...named }
    }
  }
  if (input.goal.trim() && !save) {
    try {
      store.updateTeam(squadId, { task: input.goal.trim() })
    } catch {
      await (deps.parkFailedLaunch ?? defaultParkFailedLaunch)(runId, "launch_failed")
      return { started: false, runId, executionRunId, reason: "dispatch_error", ...named }
    }
  }

  let releaseBudget: (() => Promise<unknown>) | undefined
  if (input.maxBudgetUsd !== undefined) {
    try {
      const { declareRunBudget } = await import("@/lib/execution/run-ledger")
      releaseBudget = await declareRunBudget(executionRunId, { costUsd: input.maxBudgetUsd })
    } catch {
      await (deps.parkFailedLaunch ?? defaultParkFailedLaunch)(runId, "budget_declaration_failed")
      return { started: false, runId, executionRunId, reason: "dispatch_error", ...named }
    }
  }

  // Last of all: past this point only a store failure can refuse the start.
  if (save) {
    try {
      save(input.goal.trim())
    } catch {
      await releaseBudget?.().catch(() => undefined)
      await (deps.parkFailedLaunch ?? defaultParkFailedLaunch)(runId, "launch_failed")
      return { started: false, runId, executionRunId, reason: "dispatch_error", ...named }
    }
  }

  // The connector binding follows the records, before the lifecycle: a runner
  // only projects onto a binding it can already see.
  if (input.bindConnectorRun && input.session) {
    try {
      await (deps.bindConnectorRun ?? defaultBindConnectorRun)({
        executionRunId,
        ...(projectId ? { projectId } : {}),
        session: input.session,
      })
    } catch {
      /* the run is journalled and controllable without its card */
    }
  }

  // Fire-and-forget. Progress and failures surface through the run row and the
  // notification path. They must never reject the caller's dispatch.
  void Promise.resolve()
    .then(() =>
      (deps.runLifecycle ?? defaultRunLifecycle)({
        teamId: squadId,
        runId,
        ...executionConstraints,
        ...(workflowWorkspace ? { workflowWorkspace } : {}),
        ...(remoteWorkspace ? { remoteWorkspace } : {}),
        ...(input.planApprovalDelegate ? { planApprovalDelegate: input.planApprovalDelegate } : {}),
        ...(input.executionOrigin ? { executionOrigin: input.executionOrigin } : {}),
      })
    )
    .catch(() => (deps.parkFailedLaunch ?? defaultParkFailedLaunch)(runId, "launch_failed"))
    .catch(() => undefined)
    .finally(() => releaseBudget?.().catch(() => undefined))

  return { started: true, runId, executionRunId, ...named }
}
