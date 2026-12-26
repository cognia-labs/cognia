/**
 * Shared teammate-dispatch runner for Squad workflows and multi-agent patterns (ADR-0022).
 *
 * Claims a teammate from the pool (using non-exclusive round-robin so concurrent
 * fan-out steps can reuse teammates), executes one turn (tool-enabled through the
 * sidecar on desktop, text-only fallback elsewhere), validates the output, updates
 * circuit-breaker and budget counters, and emits lifecycle hooks.
 *
 * Invariant: this function is the single emitter of `onTeammateClaim` and
 * `onTeammateRelease` plugin hooks (interleaved with agent lifecycle hooks and
 * system-bus events); the pool itself does not emit them to avoid double-counting.
 */

import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"

import { getPluginLifecycleHooks } from "@/lib/plugin/messaging/hooks-system"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import { startSpan, endSpan, recordEvent } from "@cognia/agent-trace/emitter"
import { classifyProviderErrorInfo } from "@cognia/provider-routing/error-classifier"
import { defaultEngineForProvider } from "@/lib/ai/agent/runtime-catalog/types"
import { RoutingAttemptController } from "@cognia/provider-routing"
import { hasNoLeakingPii, redactText } from "@cognia/redact"
import { DEFAULT_ROUTING_CONFIG } from "@cognia/provider-types/model-mapping"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { recordTeamUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import type { RunCallPhase } from "@/lib/db/run-model-calls"
import { claimedTurn } from "@/lib/usage/claimed-turn-usage"
import { openTurnMeter, type TurnMeter, type TurnTokens } from "@/lib/usage/turn-meter"
import { registerGatewayTaskAttribution } from "@/lib/gateway/task-attribution"
import { agentTeamExecutionRunId } from "@/lib/execution/agent-team-bridge"
import { toTraceparent } from "@/lib/agent-trace/trace-context"
import type {
  AgentTeammate,
  ResolvedCapabilities,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { AppSettings, Character } from "@cognia/agent-config-types"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"
import {
  deriveExternalSessionPermission,
  teamPermissionCeiling,
} from "@/lib/ai/agent/external/policy/permission-cascade"
import { exceedsPermissionMode } from "@cognia/agent-contracts/permission-lattice"
import {
  encodeRemoteWorkerPolicy,
  REMOTE_WORKER_POLICY_CAPABILITY,
} from "../workers/remote-worker-policy"
import {
  adaptPermissionMode,
  PROTOCOL_PERMISSION_MODE_SUPPORT,
} from "@/lib/ai/agent/external/policy/permission-modes"
import { resolveTeammateCapabilities } from "./capability-resolver"
import { resolveTeammatePinnedConfigId, resolveTeammatePresetId } from "./resolve-external-backing"
import { ExternalAgentBindingError } from "@/lib/ai/agent/external/config/agent-binding"
import { holdPersonSpawn } from "@/lib/sandbox/spawn-placement-registry"
import {
  teammateBaseAgentId,
  teammateSystemPrompt,
  teammateToCharacter,
} from "./teammate-character"
import { applyTeammateTwinContext } from "./twin-context"
import type { TeamRunContext } from "../team-run-context"
import { visibleTeamDerivedText, visibleTeamTurn } from "../team-run-context"
import { isTaskReviewEnabled } from "../gates/task-review-policy"
import type { ClaimOptions } from "./teammate-pool"
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"
import { capturedTurnUnfinished } from "@/lib/ai/agent/execution/capture-types"
import type { AgentChildEnvironmentSession } from "@/lib/ai/agent/execution/local-tauri-environment"
import { createTeammateProgressReporter } from "./teammate-progress-coalescer"
import { agendaFingerprint, parseRateLimitCooldown } from "../gates/nudge-guard"
import type { AgentTeamDispatchLease } from "../workspace/registry-controller"
import type { ResourceChange } from "@/lib/task-workspace/types"
import { workspaceEvidenceRevision } from "../ledger/evidence-bundle"
import { useSettingsStore } from "@/stores/settings"
import type {
  AgentCapabilityEvidence,
  AgentCapabilityId,
  ResolvedAgentExecutionSpec,
} from "@cognia/agent-config-types/agent-execution"
import { rebindResolvedAgentExecutionHost } from "@/lib/ai/agent/execution/resolve-agent-execution-spec"
import { isAgentTeamRemoteDispatchEnabled } from "@/lib/ai/agent/execution/feature-flags"
import {
  resolveTeammateExecutionBinding,
  migrateTeammateExecutionBinding,
  type ResolvedTeammateBinding,
} from "./execution-binding-resolver"
import {
  getRemoteWorkerRuntime,
  RemoteWorkerWaitingError,
  selectRemoteWorker,
  type RemoteWorkerDescriptor,
  type RemoteWorkerTurnControl,
} from "../workers/remote-worker-runtime"
import { requestWorkerWake, shouldAttemptWake } from "../workers/wake-worker"
import { runMemberFusionTurn } from "./member-fusion-turn"
import { externalSessionControl, remoteTurnControl, sidecarSessionControl } from "./child-controls"
import { routingPlanTraceAttributes } from "@/lib/routing/plan-trace-attributes"
import {
  TeammateBindingError,
  coolDownDeployment,
  resolveMemberExecutionTarget,
  type MemberExecutionTarget,
} from "./member-execution-target"
import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"
import {
  resolveTeammateModelSelection,
  resolveTeammateTemperature,
  teammateCeilingPermissionMode,
  teammateModelCatalog,
  type TeammateModelCatalog,
  type TeammateModelSelection,
} from "./teammate-model-selection"
import type { SendOptions } from "@cognia/agent-config-types"
import type { AgentCapabilityGrantV1 } from "@cognia/agent-config-types/agent-capability-grant"
import {
  normalizeTeammateUsage,
  teammateResponseModel,
  teammateSpanUsage,
  teammateTurnCost,
  teammateUsageRow,
  type TeammateTokenUsage,
  type TeammateTurnOutcome,
} from "./teammate-usage"

const DEFAULT_PER_TASK_TIMEOUT_MS = 600_000

export type TeammateChannel = "sidecar" | "text" | "external"

export class RemoteTeammateUnavailableError extends Error {
  constructor(
    readonly reason: "remoteDispatchDisabled" | "remoteDispatchUnavailable",
    message: string
  ) {
    super(message)
    this.name = "RemoteTeammateUnavailableError"
  }
}

async function assertRemoteDispatchAvailable(durableReady = true): Promise<void> {
  const reason = !isAgentTeamRemoteDispatchEnabled()
    ? "remoteDispatchDisabled"
    : !durableReady
      ? "remoteDispatchUnavailable"
      : undefined
  if (!reason) return
  const { getRuntimeTranslator } = await import("@/lib/i18n/runtime-translator")
  const t = await getRuntimeTranslator("agentTeamsWorkspace.teammateConfig.executionBinding")
  throw new RemoteTeammateUnavailableError(reason, t(reason))
}

/** A teammate turn's tokens; see `./teammate-usage.ts` for every channel's shape. */
export type TokenUsage = TeammateTokenUsage

/**
 * An exact-worker claim (`requireTeammateId`) could not be satisfied. Distinct
 * from the generic "no available teammate", which is retryable because any
 * teammate will do — here only one will, so retrying cannot help.
 */
/**
 * The teammate's external runtime could not be reached.
 *
 * A distinct class rather than a bare `Error` because the caller's correct
 * response differs from a retryable pool miss: the external agent is missing
 * from this HOST (a browser shell, an uninstalled CLI, a disabled plugin), so
 * re-driving the same dispatch will hit the same wall until the environment
 * changes.
 */
export class ExternalRuntimeUnavailableError extends Error {
  constructor(
    readonly teammateName: string,
    readonly wantedRuntime: string
  ) {
    super(
      `dispatchTeammate: "${teammateName}" is configured to run on "${wantedRuntime}", ` +
        `which is unavailable on this host; the task was NOT re-routed to the built-in engine`
    )
    this.name = "ExternalRuntimeUnavailableError"
  }
}

/**
 * A teammate's external runtime and its execution binding disagree: the
 * teammate resolved an external agent, but its binding pins a built-in runtime
 * policy. Not retryable — the configuration has to change.
 */
export class TeammateRuntimeConflictError extends Error {
  constructor(
    readonly teammateName: string,
    readonly externalRuntime: string,
    readonly frozenRuntime: string
  ) {
    super(
      `dispatchTeammate: "${teammateName}" runs on external agent "${externalRuntime}", ` +
        `but its execution binding pins the built-in "${frozenRuntime}" runtime`
    )
    this.name = "TeammateRuntimeConflictError"
  }
}

export class UnavailableRequiredTeammateError extends Error {
  constructor(readonly teammateId: string) {
    super(`dispatchTeammate: required teammate "${teammateId}" is unavailable`)
    this.name = "UnavailableRequiredTeammateError"
  }
}

export interface DispatchTeammateArgs {
  /** Logical (sub-)task id used for pool.claim + store status writes. */
  taskId: string
  /**
   * The user prompt for the teammate turn. A function form receives the
   * claimed teammate so the caller can build a persona-aware prompt (the
   * legacy executor uses `buildTeammatePrompt(team, teammate, task)`).
   */
  prompt: string | ((teammate: AgentTeammate, reach: { teamTools: boolean }) => string)
  /** System prompt override; falls back to teammate/team default. */
  systemPrompt?: string
  /** Caller signal (run / pattern). Combined with a per-task timeout. */
  signal?: AbortSignal
  /** Per-task timeout (ms). Falls back to `team.config.defaultTimeout` or 600s. */
  timeoutMs?: number
  /** Force the text-only path even on desktop (used by pure-reasoning lenses). */
  preferToolEnabled?: boolean
  /** Durable-v2 workspace access classification. Defaults to write. */
  access?: "read" | "write"
  /** Evidence requirements: UI work additionally requires visual proof. */
  taskKind?: "general" | "code" | "ui"
  /** Target repository binding id. Defaults to the team's primary repository. */
  repositoryId?: string
  /** Required ownership declaration for isolated parallel writers. */
  fileOwnership?: string[]
  /** Minimum non-whitespace chars. Falls back to `team.config.minOutputChars`. */
  minOutputChars?: number
  /** Enforce empty/min-output validation (EMPTY_OUTPUT). Default true. */
  validateOutput?: boolean
  /** Mirror the result to the store (result_share message + task status). Default false. */
  recordToStore?: boolean
  /**
   * Skill-aware assignment hint forwarded to `pool.claim`. When this teammate
   * is available the pool claims it directly; otherwise it falls back to
   * round-robin. Set from a task's `assignedTo`.
   */
  preferTeammateId?: string
  /**
   * Exact-worker claim forwarded to `pool.claim`: dispatch to THIS teammate or
   * fail. Used by the lead-review revision loop (ADR-0071) so a revision goes
   * back to the author of the work under review. Wins over `preferTeammateId`.
   */
  requireTeammateId?: string
  /**
   * Under workspace isolation, groups dispatches that must share ONE git
   * worktree (pipeline handoff). Defaults to `taskId` → one worktree per
   * dispatch. Ignored when isolation is off.
   */
  workspaceKey?: string
  /** What the turn is for, in the run's account of its tokens. Default: the task itself. */
  phase?: RunCallPhase
}

export interface DispatchTeammateResult {
  text: string
  teammateId: string
  teammateName: string
  usage?: TokenUsage
  channel: TeammateChannel
  /**
   * Set when the dispatch ran on a lesser rail than the teammate's
   * configuration asked for (ADR-0090 Phase 6). Machine-readable — the same
   * value keys the run notifier copy and is forwarded onto the
   * `action.team.task` workflow node output.
   */
  degradedReason?: "sidecar-unavailable"
}

const spentTokens = ({ promptTokens, completionTokens, totalTokens }: TurnTokens) => ({
  promptTokens,
  completionTokens,
  totalTokens,
})

/**
 * A member's own parameters for one turn, resolved once by the dispatch and
 * applied by whichever rail runs it.
 */
interface MemberTurnParams {
  /** The provider/model pair (`./teammate-model-selection.ts`). */
  selection: TeammateModelSelection
  catalog?: TeammateModelCatalog
  /**
   * The member's effort and narrow-only permission cap, as an `agent-team`
   * capability grant: an input to the resolver, clamped by the same ceilings
   * as the profile (ADR-0198). Empty when the member sets neither.
   */
  grants: readonly AgentCapabilityGrantV1[]
  /** Explicit sampling temperature; carried only where the engine takes one. */
  temperature?: number
}

/**
 * Carry the member's temperature on an attempt whose engine takes one. Claude
 * Code (the Claude Agent SDK) has no sampling temperature; the Cognia loop
 * reads it from `modelParams`. Applied per attempt because a routing fallback
 * can move the turn to the other engine.
 */
async function withMemberTemperature<T extends SendOptions>(
  options: T,
  temperature: number | undefined
): Promise<T> {
  if (temperature === undefined) return options
  const { sidecarEngineOfOptions } = await import("@/lib/chat/engine-session")
  if (sidecarEngineOfOptions(options) !== "ai-sdk") return options
  return { ...options, modelParams: { ...options.modelParams, temperature } }
}

/** The pair the rails run on, from a resolved member target. */
function selectionFromTarget(
  target: MemberExecutionTarget,
  previous: TeammateModelSelection
): TeammateModelSelection {
  return {
    ...(target.provider ? { provider: target.provider } : {}),
    ...(target.model ? { model: target.model } : {}),
    ...(target.alias ? { alias: true } : {}),
    source: target.decidedBy === "binding" ? "member" : previous.source,
  }
}

/**
 * The policy the spec freezes for a resolved member target: its deployment
 * and credential, with the model role already resolved into the model (the
 * role name is never a model id).
 */
function targetPolicy(
  policy: ResolvedTeammateBinding["policy"],
  target: MemberExecutionTarget
): ResolvedTeammateBinding["policy"] {
  const {
    deploymentRef: _deployment,
    credentialProfileRef: _credential,
    modelBindingRef: _role,
    ...rest
  } = policy
  return {
    ...rest,
    ...(target.deploymentRef ? { deploymentRef: target.deploymentRef } : {}),
    ...(target.credentialProfileRef ? { credentialProfileRef: target.credentialProfileRef } : {}),
  }
}

/** Run one teammate turn through the tool-enabled sidecar path. */
async function runToolEnabled(
  teamCtx: TeamRunContext,
  teammate: AgentTeammate,
  resolvedCaps: ResolvedCapabilities,
  prompt: string,
  systemPrompt: string,
  modelHint: string | undefined,
  signal: AbortSignal,
  onCaptureEvent?: (event: CaptureStreamEvent) => void,
  maxSteps?: number,
  cwdOverride?: string,
  spanId?: string,
  onSessionCreated?: (
    sessionId: string,
    personalVisibilityDigest: string
  ) => Promise<void | (() => void)>,
  taskKind?: DispatchTeammateArgs["taskKind"],
  baseAgent?: Character,
  onExecutorStarted?: (stopped: Promise<void>) => void,
  onExecutorAccepted?: (sessionId: string) => void,
  processOrigin?: { childRunId: string; dispatchEpoch: number },
  additionalRoots: readonly string[] = [],
  remoteWorkspace?: SessionSshWorkspaceBinding,
  member?: MemberTurnParams,
  taskId?: string,
  meter?: TurnMeter
): Promise<TeammateTurnOutcome> {
  // A member of a run in a lightweight SSH workspace works in its worktree on
  // the host: the session carries that binding and no local directory, so it
  // gets the `ssh_workspace_*` tools and none of the local ones.
  const cwd =
    remoteWorkspace || teamCtx.workflowWorkspace
      ? undefined
      : (cwdOverride ?? teamCtx.team.config?.workingDir)
  const character = teammateToCharacter({
    team: teamCtx.team,
    teammate,
    resolvedCaps,
    cwd,
    modelHint,
    ...(baseAgent ? { baseAgent } : {}),
    ...(member?.catalog ? { catalog: member.catalog } : {}),
    ...(member ? { selection: member.selection } : {}),
  })
  // The dispatch's resolved system prompt wins over the bridge's default.
  character.systemPrompt = systemPrompt

  const [sessionsDb, settingsDb, buildOpts, runner] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/db/settings"),
    import("@/lib/claude/build-options"),
    import("@/lib/ai/agent/execution/run-and-capture"),
  ])

  // A fresh session per dispatch — the sidecar tracks one in-flight query per
  // session id, so concurrent pattern fan-out needs distinct sessions.
  // `kind: "team"` makes resolveSendOptions union the team-context subagents.
  const { remoteWorkspaceExecutionContext, assertSessionRemoteWorkspace } =
    await import("@/lib/workspace/remote-workspace-inheritance")
  const session = await sessionsDb.createSession({
    title: `Ultracode — ${teammate.name}`,
    programmaticCreator: "team-teammate",
    kind: "team",
    characterId: character.id,
    // The Squad's workspace, whichever one this device has open: its
    // environment and settings are the ones the member works under.
    ...(teamCtx.team.projectId ? { projectId: teamCtx.team.projectId } : {}),
    ...(remoteWorkspace
      ? { executionContext: remoteWorkspaceExecutionContext(remoteWorkspace) }
      : cwd
        ? { workingDir: cwd }
        : {}),
  })
  if (remoteWorkspace) assertSessionRemoteWorkspace(session, remoteWorkspace)
  // Team ceiling: the teammate character already carries its own `allowedTools`
  // (= teammate.config.tools); clamp that resolved surface against the team's
  // ceiling so a teammate can never widen beyond what the team permits.
  const teamCeiling = teamPermissionCeiling(teamCtx.team.config)
  const ceiling = teamCtx.parentPermissionCeiling
    ? deriveExternalSessionPermission(teamCtx.parentPermissionCeiling, teamCeiling)
    : teamCeiling
  // Bind this ephemeral session to the teammate's identity so host-routed
  // team-collaboration tools (`../collaboration-tools.ts`) know who is calling.
  const { registerTeamDispatchContext, clearTeamDispatchContext, clearResolvedPermissionCeiling } =
    await import("@/lib/ai/agent/execution/delegation/dispatch-context-registry")
  registerTeamDispatchContext(session.id, {
    teamId: teamCtx.teamId,
    teammateId: teammate.id,
    teammateName: teammate.name,
    runId: teamCtx.runId,
    ...(taskId ? { taskId } : {}),
    ...(cwd ? { executionRoot: cwd } : {}),
  })
  let releaseLiveControl: (() => void) | undefined
  const { startToolExecutionRun, finishToolExecutionRun } =
    await import("@/lib/execution/acting-authority")
  let releaseWorkflow: (() => Promise<void>) | undefined
  let execution: Awaited<ReturnType<typeof startToolExecutionRun>> | undefined
  let executionFailed = true
  const executorStops: Promise<void>[] = []
  try {
    execution = await startToolExecutionRun(session.id, {
      ...(teamCtx.runId
        ? { parentRunId: teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}` }
        : {}),
    })
    if (teamCtx.workflowWorkspace) {
      const { bindRemoteWorkflowChild } = await import("@/lib/task-workspace/remote-workflow")
      releaseWorkflow = await bindRemoteWorkflowChild(
        teamCtx.workflowWorkspace.sessionId,
        `execution:team:${teamCtx.runId}`,
        session.id,
        execution.id,
        teamCtx.workflowWorkspace
      )
    }
    const appSettings =
      (await settingsDb.getSettings().catch(() => undefined)) ??
      useSettingsStore.getState().settings
    const sessionRow = (await sessionsDb.getSession(session.id)) ?? session
    const sendOptions = await buildOpts.resolveSendOptions({
      ...(teamCtx.workflowWorkspace ? { engine: "ai-sdk" as const } : {}),
      personalCredentialContext: { sessionId: session.id, executionRunId: execution.id },
      // Without it the turn names its session as its run. No such run exists,
      // so the egress fence closes and the member's file tools are refused.
      executionIdentity: { sessionId: session.id, runId: execution.id },
      session: sessionRow,
      character,
      appSettings: appSettings ?? null,
      ...(ceiling ? { permissionCeiling: ceiling } : {}),
      ...(teamCtx.knowledgeAccess ? { knowledgeAccess: teamCtx.knowledgeAccess } : {}),
      // The teammate's resolved `subagentIds` narrow the team session's native
      // subagents to the ones this member was given. An empty list means the
      // team configured none, so the whole team surface stays (as for MCP).
      ...(resolvedCaps.subagentIds.length > 0
        ? { subagentIds: [...resolvedCaps.subagentIds] }
        : {}),
      // The team's other repositories, as task copies beside the cwd.
      ...(additionalRoots.length > 0 ? { bundleRoots: additionalRoots } : {}),
      // The member's effort and permission cap: resolver inputs, never a
      // post-resolution patch, so the team ceiling still clamps them.
      ...(member?.grants.length ? { capabilityGrants: member.grants } : {}),
      // The member's sampling temperature: resolver input, applied only when
      // the resolved engine takes one (`ai-sdk`).
      ...(member?.temperature !== undefined ? { temperature: member.temperature } : {}),
      routingSurface: "agent",
      routingContextHint: {
        promptText: prompt,
        // The dispatch's declared task kind is the one signal the classifier
        // cannot read off a fresh session: code and UI work are both `coding`
        // (UI additionally demands visual proof downstream). "general" is left
        // out so the text classifier keeps its say.
        ...(taskKind === "code" || taskKind === "ui" ? { category: "coding" as const } : {}),
      },
      // Twin-backed teammate (ADR-0003): feed the task prompt (and the per-run
      // vector leg, when the run built one) so resolveSendOptions' twin
      // branch injects the twin's persona + per-task RAG.
      ...(character.twinId
        ? {
            ...(teamCtx.twinDeps ? { twinDeps: teamCtx.twinDeps } : {}),
            twinUserMessage: prompt,
            twinInjectSource: "team",
          }
        : {}),
      // Long-term memory (ADR-0069). `resolveSendOptions` decides per its own
      // enabled/temporary gate whether to recall; `build-options` needs BOTH
      // the deps and a user message, and a teammate's task prompt is that
      // message. Without this pair the injection branch was skipped silently on
      // every teammate turn, so a conversation handed to a Squad lost the
      // memories the direct path would have recalled.
      ...(teamCtx.memoryDeps && prompt.trim()
        ? { memoryDeps: teamCtx.memoryDeps, memoryUserMessage: prompt }
        : {}),
    })
    // Name the turn for lifecycle-hook scoping. `resolveSendOptions` defaults
    // every turn to `"chat"` because that is what it normally resolves; a
    // teammate dispatch is not, and without this its SessionStart/Stop fired as
    // an anonymous chat session — indistinguishable from the user typing.
    sendOptions.agentKind = "teammate"
    sendOptions.agentRef = teammate.id
    if (processOrigin) Object.assign(sendOptions, { processOrigin })
    if (meter?.traceparent) sendOptions.traceparent = meter.traceparent
    // Apply the resolved step budget as an explicit per-dispatch turn cap. The
    // sidecar dispatcher honors `maxTurns` (an explicit value takes precedence
    // over its default 256-turn budget).
    if (typeof maxSteps === "number" && maxSteps > 0) {
      sendOptions.maxTurns = maxSteps
    }
    const { enforceRunAuthorityOnSendOptions } = await import("@/lib/execution/run-authority")
    await enforceRunAuthorityOnSendOptions(execution.id, sendOptions)
    if (
      teamCtx.workflowWorkspace &&
      (sendOptions.cwd ||
        sendOptions.additionalDirectories?.length ||
        sendOptions.execution?.runtimeAdapter !== "ai-sdk" ||
        !sendOptions.pluginTools?.some((t) => t.name === "wf_read_graph"))
    )
      throw new Error("Squad workflow requires a rootless reader")
    // `preferCheap` with no model to move to: the reasoning ladder is the other
    // large cost lever, and dropping it is the only downshift still available
    // when the user has no cheap lane configured. Previously `preferCheap` was
    // read nowhere at all, so a budget escalation changed nothing whatsoever.
    if (teamCtx.modelPref.get().preferCheap && !modelHint && sendOptions.effort) {
      delete sendOptions.effort
    }
    const plan = sendOptions.routingPlan
    const controller = plan
      ? new RoutingAttemptController(
          plan,
          appSettings?.routingConfig?.maxFallbackAttempts ??
            DEFAULT_ROUTING_CONFIG.maxFallbackAttempts
        )
      : undefined
    let candidate = controller?.begin()
    let attemptOptions = sendOptions
    let result: Awaited<ReturnType<typeof runner.runAndCaptureAssistantReply>> | undefined
    let lastError: unknown

    if (plan && spanId) {
      recordEvent(spanId, {
        name: "routing.plan",
        at: Date.now(),
        // Shared projection with the chat executor. This site used to omit the
        // classification entirely, so a teammate turn contributed a decision id
        // with no score and calibration counted it as absent.
        attributes: routingPlanTraceAttributes(plan),
      })
      if (plan.shadowComparison?.differs) {
        recordEvent(spanId, {
          name: "routing.shadow_diff",
          at: Date.now(),
          attributes: {
            decisionId: plan.decisionId,
            selectedProviderId: plan.selected.providerId,
            selectedModelId: plan.selected.modelId,
            shadowProviderId: plan.shadowComparison.selected.providerId,
            shadowModelId: plan.shadowComparison.selected.modelId,
          },
        })
      }
    }

    do {
      const attemptIndex = controller?.state.candidateIndex ?? 0
      if (plan && spanId && candidate) {
        recordEvent(spanId, {
          name: "routing.attempt",
          at: Date.now(),
          attributes: {
            decisionId: plan.decisionId,
            attemptIndex,
            providerId: candidate.providerId,
            modelId: candidate.modelId,
          },
        })
      }
      let committed = false
      let executorStopped = true
      try {
        signal.throwIfAborted()
        const visible = await visibleTeamTurn(
          teamCtx,
          prompt,
          JSON.stringify({
            systemPrompt: attemptOptions.systemPrompt,
            appendSystemPrompt: attemptOptions.appendSystemPrompt,
          }),
          `teammate-native:${teammate.id}`
        )
        // The dispatch books this turn, whichever window shows its session.
        const visibleOptions = claimedTurn(session.id, {
          ...attemptOptions,
          ...(visible.withheld ? { systemPrompt: "", appendSystemPrompt: undefined } : {}),
          personalVisibilityDigest: visible.personalVisibilityDigest,
          personalVisibilityHasWithheld: visible.withheld,
        })
        releaseLiveControl?.()
        releaseLiveControl =
          (await onSessionCreated?.(session.id, visible.personalVisibilityDigest)) || undefined
        result = await runner.runAndCaptureAssistantReply(
          session.id,
          visible.prompt,
          visibleOptions,
          {
            signal,
            ...(onExecutorAccepted ? { onExecutorAccepted } : {}),
            ...(onExecutorStarted
              ? {
                  onExecutorStarted: (stopped: Promise<void>) => {
                    executorStopped = false
                    executorStops.push(stopped)
                    void stopped.then(() => {
                      executorStopped = true
                    })
                    onExecutorStarted(stopped)
                  },
                }
              : {}),
            ...(plan || onCaptureEvent
              ? {
                  onEvent: (event: CaptureStreamEvent) => {
                    const commits =
                      (event.type === "text-delta" && event.delta.length > 0) ||
                      event.type === "tool-call"
                    if (commits && !committed) {
                      committed = true
                      controller?.commit()
                      if (plan && spanId) {
                        recordEvent(spanId, {
                          name: "routing.commit",
                          at: Date.now(),
                          attributes: {
                            decisionId: plan.decisionId,
                            attemptIndex,
                            trigger: event.type,
                          },
                        })
                      }
                    }
                    onCaptureEvent?.(event)
                  },
                }
              : {}),
            ...(meter ? { onModelCall: meter.onModelCall } : {}),
            ...(teamCtx.workflowWorkspace
              ? { outboundPolicy: { executionRunId: execution.id, unattended: true } }
              : {}),
            execution: {
              kind: "team",
              label: `Team ${session.id.slice(0, 8)}`,
              ...(session.projectId ? { projectId: session.projectId } : {}),
            },
            // A Host-run agent's sandbox queues in the band of whoever named
            // the run (ADR-0269 §4).
            ...(teamCtx.executionOrigin ? { executionOrigin: teamCtx.executionOrigin } : {}),
          }
        )
        controller?.complete()
        break
      } catch (error) {
        lastError = error
        if (signal.aborted) {
          controller?.cancel()
          throw error
        }
        if (!executorStopped) throw error
        const next = controller?.failAndAdvance() ?? null
        if (!next || !appSettings) throw error
        candidate = next
        const { resolveProviderAttemptOptions, applyProviderAttemptLimits } =
          await import("@/lib/ai/providers/provider-attempt-options")
        const resolvedAttempt = await resolveProviderAttemptOptions(
          next.providerId,
          appSettings,
          undefined,
          false,
          next.modelId
        )
        const previousOutputLimit = attemptOptions.modelParams?.maxOutputTokens
        attemptOptions = {
          ...sendOptions,
          provider: next.providerId,
          model: next.modelId,
          providerCredentials: resolvedAttempt.providerCredentials,
          protocolAdapterSpec: resolvedAttempt.protocolAdapterSpec,
          modelParams: resolvedAttempt.modelParams,
          providerConcurrencyLimit: resolvedAttempt.concurrentLimit,
          fallbackModel: undefined,
          aliasResolution: sendOptions.aliasResolution
            ? {
                ...sendOptions.aliasResolution,
                resolvedTo: { providerId: next.providerId, modelId: next.modelId },
              }
            : undefined,
        }
        attemptOptions = await withMemberTemperature(
          {
            ...attemptOptions,
            ...applyProviderAttemptLimits(attemptOptions, appSettings, previousOutputLimit),
          },
          member?.temperature
        )
        if (plan && spanId) {
          recordEvent(spanId, {
            name: "routing.fallback",
            at: Date.now(),
            attributes: {
              decisionId: plan.decisionId,
              attemptIndex: controller?.state.candidateIndex ?? attemptIndex + 1,
              providerId: next.providerId,
              modelId: next.modelId,
            },
          })
        }
      }
    } while (candidate)

    if (!result) {
      throw lastError instanceof Error
        ? lastError
        : new Error("dispatchTeammate: no routing candidate")
    }
    executionFailed = capturedTurnUnfinished(result) !== null
    const usage = normalizeTeammateUsage(result.usage)
    // The attempt that answered: a routing fallback swaps the provider and
    // model the turn started with, and only the answering pair is evidence.
    return {
      text: result.text ?? "",
      ...(usage ? { usage } : {}),
      billing: {
        kind: "priced",
        ...(attemptOptions.provider || attemptOptions.model
          ? {
              servedBy: {
                ...(attemptOptions.provider ? { providerId: attemptOptions.provider } : {}),
                ...(attemptOptions.model ? { modelId: attemptOptions.model } : {}),
              },
            }
          : {}),
      },
    }
  } finally {
    // These sessions belong to one dispatch, not to a continuing conversation.
    // An interrupted/completed turn may leave background tools alive. Closing
    // requests disposal; only the independent runtime signal confirms it.
    if (onExecutorStarted) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const close = (await import("@/lib/ai/agent/execution/sidecar-client")).closeSession(
          session.id
        )
        await Promise.race([
          close.then(() => Promise.all(executorStops)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000)
          }),
        ])
      } catch {
        // The durable observer retains unconfirmed state after transport loss.
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    releaseLiveControl?.()
    const { forgetContextSessionState } =
      await import("@/lib/ai/agent/execution/contributions/context-session-state")
    forgetContextSessionState(session.id)
    clearResolvedPermissionCeiling(session.id)
    clearTeamDispatchContext(session.id)
    try {
      try {
        await releaseWorkflow?.()
      } finally {
        if (execution) await finishToolExecutionRun(execution.id, executionFailed)
      }
    } finally {
      // The dispatch owns this cascade; do not outlive its database scope.
      await sessionsDb.deleteSession(session.id).catch(() => undefined)
    }
  }
}

/**
 * Run one teammate turn through an external CLI agent (Thread A1). The teammate
 * is backed by an external preset resolved upstream; we apply the permission
 * cascade (team → teammate) before handing the prompt to the manager, which
 * spawns/reuses the CLI process and streams back a final response.
 */
async function runExternalBacked(
  teamCtx: TeamRunContext,
  teammate: AgentTeammate,
  resolvedCaps: ResolvedCapabilities,
  agentId: string,
  prompt: string,
  systemPrompt: string,
  signal: AbortSignal,
  onCaptureEvent?: (event: CaptureStreamEvent) => void,
  cwdOverride?: string,
  model?: string,
  sessionId?: string,
  onSessionCreated?: (sessionId: string) => Promise<void | (() => void)>,
  onExecutorStopped?: () => void,
  processOrigin?: { childRunId: string; dispatchEpoch: number },
  retainedVisibilityDigest?: string,
  onVisibilityPrepared?: (digest: string) => void,
  additionalRoots: readonly string[] = [],
  /** The member's reasoning effort; dropped while the run's budget asks for cheap. */
  reasoningEffort?: string,
  taskId?: string,
  meter?: TurnMeter
): Promise<TeammateTurnOutcome> {
  const [
    { getExternalAgentManager },
    { deriveExternalSessionPermission },
    { resolveAcpMcpServers },
    { pipeExternalEventsToCapture },
    { parseGatewaySessionId },
  ] = await Promise.all([
    import("@/lib/ai/agent/external/manager"),
    import("@/lib/ai/agent/external/policy/permission-cascade"),
    import("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers"),
    import("@/lib/ai/agent/external/session/external-event-progress"),
    import("@/lib/ai/agent/external/config/gateway-task"),
  ])
  const manager = getExternalAgentManager()

  // Cascade: the team is the parent ceiling; the teammate may only further
  // restrict. The team's allow/deny/mode ceiling (when configured) flows in as
  // the parent so a teammate can never widen beyond it — nor beyond the
  // external agent's own configured default permission mode.
  const agentDefaultMode = manager.getAgent(agentId)?.config.defaultPermissionMode
  const inherited = deriveExternalSessionPermission(
    teamCtx.parentPermissionCeiling ?? {},
    teamPermissionCeiling(teamCtx.team.config)
  )
  const memberPermissionMode = teammate.config?.permissionMode
    ? deriveExternalSessionPermission(
        agentDefaultMode ? { permissionMode: agentDefaultMode } : {},
        { permissionMode: teammateCeilingPermissionMode(teammate.config.permissionMode) }
      ).permissionMode
    : undefined
  const merged = deriveExternalSessionPermission(inherited, {
    ...(teammate.config?.tools ? { allowedTools: teammate.config.tools } : {}),
    ...(teammate.config?.sandboxPolicy ? { sandboxPolicy: teammate.config.sandboxPolicy } : {}),
    // The member's own cap narrows the team's (and agent's default); a protocol
    // that cannot enforce the result is refused below rather than run wider.
    ...(memberPermissionMode ? { permissionMode: memberPermissionMode } : {}),
  })
  const imposesModeCeiling = Boolean(
    inherited.permissionMode ||
    (merged.permissionMode && merged.permissionMode !== "bypassPermissions")
  )
  const effectiveCeiling = {
    ...inherited,
    ...(imposesModeCeiling && merged.permissionMode
      ? { permissionMode: merged.permissionMode }
      : {}),
  }
  const { authorityFromPermissionCeiling } = await import("@/lib/execution/acting-authority")
  const { externalAuthorityOptions } = await import("@/lib/ai/agent/external/policy/run-authority")
  const inheritedAuthority = await authorityFromPermissionCeiling(
    inherited,
    `execution:team:${teamCtx.runId}`
  )
  if (inheritedAuthority)
    externalAuthorityOptions(
      inheritedAuthority,
      {},
      manager.getAgent(agentId)?.config ?? { protocol: "custom" }
    )
  // Native tool/MCP policy is translated by the manager, before session creation.
  if (merged.sandboxPolicy || teammate.config?.sandboxEnabled || teamCtx.team.config.sandboxEnabled)
    throw new Error("External teammate cannot enforce the inherited sandbox policy")
  if (imposesModeCeiling && merged.permissionMode) {
    const protocol = manager.getAgent(agentId)?.config.protocol
    if (
      !protocol ||
      !(protocol in PROTOCOL_PERMISSION_MODE_SUPPORT) ||
      ["a2a", "http", "websocket", "custom"].includes(protocol) ||
      exceedsPermissionMode(
        merged.permissionMode,
        adaptPermissionMode(merged.permissionMode, protocol).mode
      )
    )
      throw new Error("External teammate cannot enforce the inherited permission mode")
  }

  // Forward the teammate's explicitly-resolved MCP servers into the external
  // agent's session, and when MCP is supported + teamCollaboration is enabled
  // (or an assigned MCP server carries per-tool restrictions), mount a Host
  // local MCP Tool Host so external teammates (Codex / Pi / OpenCode) can use
  // both `team_*` collaboration tools and policy-filtered upstream MCP servers.
  const mcpScope = teamCtx.team.projectId ? { scope: { projectId: teamCtx.team.projectId } } : {}
  const appSettings = useSettingsStore.getState().settings
  const wantsTeamTools =
    appSettings?.selfInvokeTools?.teamCollaboration === true || teamCtx.desk !== undefined
  const { buildDeclaredCapabilityProfile } =
    await import("@/lib/ai/agent/external/capability/capability-profile")
  const agentProtocol = manager.getAgent?.(agentId)?.config?.protocol
  const agentProfile =
    manager.getAgentCapabilityProfile?.(agentId) ??
    (agentProtocol ? buildDeclaredCapabilityProfile({ protocol: agentProtocol }) : undefined)
  const extMcpLevel = agentProfile?.effective?.mcp?.level
  const supportsToolHost = extMcpLevel === "native" || extMcpLevel === "equivalent"

  let mcpServers: import("@cognia/plugin-contract/types/agent/external-agent").AcpMcpServerConfig[] =
    []
  let effectiveSystemPrompt = systemPrompt
  let externalToolHost:
    import("@/lib/ai/agent/external/session/renderer-tool-host").RendererToolHost | undefined
  let teamDispatchSessionId: string | undefined
  let toolHostPark:
    import("@/lib/ai/agent/execution/permissions/unattended-park").UnattendedPark | undefined

  let observedSessionId: string | undefined
  const liveControl: { release?: () => void } = {}
  let sessionWrite = Promise.resolve()
  let sessionWriteError: unknown
  // On a Cognia model the gateway serves this agent's calls, and books them for
  // the run once it knows whose they are.
  let releaseGatewayTask: (() => void) | undefined
  let gatewayTaskId: string | undefined
  const followGatewayTask = (id: string) => {
    const task = parseGatewaySessionId(id)?.taskId
    if (!meter || !task || task === gatewayTaskId) return
    releaseGatewayTask?.()
    gatewayTaskId = task
    releaseGatewayTask = registerGatewayTaskAttribution(task, {
      chatSessionId: `team:${teamCtx.runId}`,
      ...(teamCtx.team.projectId ? { projectId: teamCtx.team.projectId } : {}),
      onCall: ({ id: callId, inputTokens, outputTokens, ...call }) =>
        meter.onModelCall({
          id: `gateway:${callId}`,
          providerId: call.providerId,
          model: call.modelId,
          startedAt: call.endedAt - call.latencyMs,
          endedAt: call.endedAt,
          outcome: call.outcome,
          ...(inputTokens !== undefined || outputTokens !== undefined
            ? {
                usage: {
                  inputTokens: inputTokens ?? 0,
                  outputTokens: outputTokens ?? 0,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                },
              }
            : {}),
        }),
    })
  }
  const observeSession = (id: string | undefined) => {
    if (id) followGatewayTask(id)
    if (!id || id === observedSessionId || !onSessionCreated) return
    observedSessionId = id
    sessionWrite = sessionWrite
      .then(async () => {
        liveControl.release?.()
        liveControl.release = (await onSessionCreated(id)) || undefined
      })
      .catch((error: unknown) => {
        sessionWriteError = error
      })
  }
  const capture = onCaptureEvent ? pipeExternalEventsToCapture(onCaptureEvent) : undefined
  const { startToolExecutionRun, finishToolExecutionRun } =
    await import("@/lib/execution/acting-authority")
  const entry = await startToolExecutionRun(undefined, {
    parentRunId: teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}`,
    title: "External teammate turn",
  })
  // ADR-0269 §4: a teammate of a run a person named places and (re)starts
  // its agent's sandbox in that person's band, for as long as the turn runs.
  const releasePersonHold =
    teamCtx.executionOrigin === "person" ? holdPersonSpawn(agentId) : undefined
  let executionFailed = true
  try {
    if (supportsToolHost) {
      const { resolveProxyableMcpServerMap } =
        await import("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers")
      const proxyable =
        resolvedCaps.mcpServerIds.length > 0
          ? await resolveProxyableMcpServerMap(resolvedCaps.mcpServerIds, mcpScope)
          : { servers: {}, restrictions: {}, hasRestrictions: false }
      const serverNames = Object.keys(proxyable.servers)
      const ceilingMcpDisallowed = (merged.disallowedTools ?? []).filter((tool) =>
        serverNames.some((name) => tool === `mcp__${name}` || tool.startsWith(`mcp__${name}__`))
      )
      const combinedDisallowed = [
        ...new Set([...(proxyable.restrictions.disallowedTools ?? []), ...ceilingMcpDisallowed]),
      ]
      const hasEffectiveRestrictions = proxyable.hasRestrictions || ceilingMcpDisallowed.length > 0
      const needsProxyHost = wantsTeamTools || (hasEffectiveRestrictions && serverNames.length > 0)
      if (needsProxyHost) {
        const [
          { createRendererToolHost },
          { registerTeamDispatchContext, clearTeamDispatchContext },
          { teamToolFamily },
          { createUnattendedPark, UNATTENDED_PARK_TTL_MS },
          { createUnattendedPermissionResponder },
        ] = await Promise.all([
          import("@/lib/ai/agent/external/session/renderer-tool-host"),
          import("@/lib/ai/agent/execution/delegation/dispatch-context-registry"),
          import("@/lib/squads/collaboration-tools"),
          import("@/lib/ai/agent/execution/permissions/unattended-park"),
          import("@/lib/ai/agent/execution/permissions/unattended-responder"),
        ])
        const dispatchSessionId = `team:${teamCtx.runId}:${teammate.id}:${taskId ?? "turn"}`
        let pluginTools: Array<{
          name: string
          description: string
          jsonSchema: Record<string, unknown>
          pluginId: string
        }> = []
        if (wantsTeamTools) {
          teamDispatchSessionId = dispatchSessionId
          registerTeamDispatchContext(dispatchSessionId, {
            teamId: teamCtx.teamId,
            teammateId: teammate.id,
            teammateName: teammate.name,
            runId: teamCtx.runId,
            ...(taskId ? { taskId } : {}),
            ...(cwdOverride ? { executionRoot: cwdOverride } : {}),
          })
          const surfaced = await teamToolFamily.surface({
            session: { id: dispatchSessionId, kind: "team" } as never,
            settings: appSettings,
            agent: teammate.config?.twinId
              ? ({ twinId: teammate.config.twinId } as never)
              : undefined,
          } as never)
          if (surfaced?.tools?.length) {
            pluginTools = surfaced.tools.map((t) => ({
              name: t.name,
              description: t.description,
              jsonSchema: t.jsonSchema as Record<string, unknown>,
              pluginId: "cognia-squads-builtin",
            }))
            if (surfaced.instructions) {
              effectiveSystemPrompt = [effectiveSystemPrompt, surfaced.instructions]
                .filter(Boolean)
                .join("\n\n")
            }
          }
        }
        const park = createUnattendedPark({
          origin: "agent-team",
          sessionId: dispatchSessionId,
          label: `${teamCtx.team.name} · ${teammate.name}`,
          ...(teamCtx.team.projectId ? { projectId: teamCtx.team.projectId } : {}),
          parentRunId: entry.id,
          ttlMs: UNATTENDED_PARK_TTL_MS,
          signal,
        })
        const responder = createUnattendedPermissionResponder("external teammate", { park })
        const host = createRendererToolHost(dispatchSessionId)
        try {
          const started = await host.start({
            agentId,
            sendOptions: {
              ...((cwdOverride ?? teamCtx.team.config?.workingDir)
                ? { cwd: cwdOverride ?? teamCtx.team.config?.workingDir }
                : {}),
              ...(merged.permissionMode ? { permissionMode: merged.permissionMode } : {}),
              ...(pluginTools.length > 0 ? { pluginTools } : {}),
              ...(serverNames.length > 0 ? { mcpServers: proxyable.servers } : {}),
              ...(combinedDisallowed.length > 0 ? { disallowedTools: combinedDisallowed } : {}),
              ...(proxyable.restrictions.disallowedMcpToolPatterns
                ? {
                    disallowedMcpToolPatterns: proxyable.restrictions
                      .disallowedMcpToolPatterns as Record<string, string[]>,
                  }
                : {}),
              ...(proxyable.restrictions.toolPermissionRules
                ? {
                    toolPermissionRules: proxyable.restrictions.toolPermissionRules.filter(
                      (rule): rule is { tool: string; decision: "ask" | "deny" } =>
                        "decision" in rule && (rule.decision === "ask" || rule.decision === "deny")
                    ),
                  }
                : {}),
            },
            signal,
            onPermissionRequest: async (request) => responder.onPermissionRequest(request),
          })
          toolHostPark = park
          externalToolHost = host
          const hostedBuiltins =
            pluginTools.length > 0
              ? started.mcpServers.filter((s) => s.name === "cognia-plugin-tools")
              : []
          mcpServers = [...hostedBuiltins, ...(started.proxiedMcpServers ?? [])]
        } catch (err) {
          await park.finish("failed").catch(() => undefined)
          await host.close().catch(() => undefined)
          if (teamDispatchSessionId) {
            clearTeamDispatchContext(teamDispatchSessionId)
            teamDispatchSessionId = undefined
          }
          if (hasEffectiveRestrictions) throw err
          mcpServers = await resolveAcpMcpServers(resolvedCaps.mcpServerIds, mcpScope)
        }
      } else {
        mcpServers = await resolveAcpMcpServers(resolvedCaps.mcpServerIds, mcpScope)
      }
    } else {
      mcpServers = await resolveAcpMcpServers(resolvedCaps.mcpServerIds, mcpScope)
    }

    // Placement and process creation are both after canonical child admission.
    const { placeDispatchedAgent } = await import("@/lib/sandbox/host-agent-placement")
    await placeDispatchedAgent(agentId, cwdOverride ?? teamCtx.team.config?.workingDir, manager)
    signal.throwIfAborted()
    const visible = await visibleTeamTurn(
      teamCtx,
      prompt,
      effectiveSystemPrompt,
      `teammate-external:${teammate.id}`
    )
    if (
      sessionId &&
      visible.withheld &&
      retainedVisibilityDigest !== visible.personalVisibilityDigest
    ) {
      sessionId = undefined
      observedSessionId = undefined
    }
    onVisibilityPrepared?.(visible.personalVisibilityDigest)
    // A reused adapter may emit neither a session event nor an id in its result.
    // Persist the new audience before it can consume this turn's visible text.
    if (sessionId) {
      observeSession(sessionId)
      await sessionWrite
      if (sessionWriteError) throw sessionWriteError
    }
    // Whether the agent takes extra roots is a handshake answer for ACP, so
    // connect first (after placement, which decides where it runs).
    let extraRoots: readonly string[] = []
    if (additionalRoots.length > 0) {
      const { acceptsAdditionalRoots } =
        await import("@/lib/ai/agent/external/capability/additional-roots")
      await manager.connect(agentId).catch(() => undefined)
      // The tool host above serves plugin and MCP tools only, no file tools.
      const run = { cogniaFileTools: false }
      if (acceptsAdditionalRoots(manager.getAgentCapabilityProfile(agentId), run)) {
        extraRoots = additionalRoots
      }
    }
    // The preset is only the executable. An absent teammate binding selects
    // native mode; a retained gateway session carries its frozen binding. A
    // teammate pinned to one exact config runs THAT saved agent, so its own
    // gateway binding (or native mode) applies unless the teammate overrides.
    const inheritsAgentBinding =
      teammate.config?.cogniaModel === undefined &&
      Boolean(sessionId || resolveTeammatePinnedConfigId(teammate))
    // The binding the manager will apply, resolved the way it resolves it
    // (`gatewayBindingFor`): it decides who pays for the turn.
    const taskBinding =
      teammate.config?.cogniaModel !== undefined
        ? teammate.config.cogniaModel
        : inheritsAgentBinding
          ? (manager.getAgent(agentId)?.config.cogniaModel ??
            parseGatewaySessionId(sessionId)?.binding ??
            null)
          : null
    const result = await manager.execute(
      agentId,
      visible.prompt,
      bindPersonalEgressOptions(
        {
          ...(teammate.config?.cogniaModel !== undefined
            ? { cogniaModel: teammate.config.cogniaModel }
            : inheritsAgentBinding
              ? {}
              : { cogniaModel: null }),
          ...(sessionId ? { sessionId } : {}),
          systemPrompt: visible.systemPrompt,
          // The sidecar and text channels both honour the resolved model; the
          // external channel used to drop it on the floor, so an external teammate
          // silently ran on whatever its CLI's own config selected.
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(imposesModeCeiling && merged.permissionMode
            ? { permissionMode: merged.permissionMode }
            : {}),
          ...(merged.allowedTools ? { allowedTools: merged.allowedTools } : {}),
          permissionCeiling: Object.keys(effectiveCeiling).length ? effectiveCeiling : undefined,
          ...((cwdOverride ?? teamCtx.team.config?.workingDir)
            ? { workingDirectory: cwdOverride ?? teamCtx.team.config?.workingDir }
            : {}),
          // The team's other repositories ride as extra roots for an agent that
          // takes them; any other works in the primary repository only.
          ...(mcpServers.length > 0 || processOrigin || extraRoots.length > 0
            ? {
                context: {
                  custom: {
                    ...(mcpServers.length > 0 ? { mcpServers } : {}),
                    ...(processOrigin ? { processOrigin } : {}),
                    ...(extraRoots.length > 0 ? { additionalDirectories: [...extraRoots] } : {}),
                  },
                },
              }
            : {}),
          // Live progress: translate the external protocol stream into the same
          // CaptureStreamEvent frames the sidecar channel emits, so an external
          // teammate streams tool-calls/text into the activity panel too.
          onEvent: (event) => {
            observeSession(event.sessionId)
            capture?.(event)
          },
          signal,
        },
        { executionRunId: entry.id }
      ),
      ...(onExecutorStopped ? ([onExecutorStopped] as const) : [])
    )
    observeSession(result.sessionId)
    await sessionWrite
    if (sessionWriteError) throw sessionWriteError

    if (!result.success) {
      throw new Error(result.error || `external agent ${agentId} returned a failure`)
    }

    executionFailed = false
    const usage = normalizeTeammateUsage(result.tokenUsage)
    // A gateway task ran on a Cognia model and the gateway books every request
    // it served (the chat lane's `cognia` payer); any other turn ran on the
    // agent's own account. The session the manager returns is the evidence,
    // the binding it was asked for the fallback.
    const gatewayTask = parseGatewaySessionId(result.sessionId)
    const binding = gatewayTask?.binding ?? taskBinding ?? undefined
    return {
      text: result.finalResponse ?? "",
      ...(usage ? { usage } : {}),
      billing:
        gatewayTask || binding
          ? {
              kind: "external",
              payer: "cognia",
              ...(binding?.providerId || binding?.modelId
                ? {
                    binding: {
                      ...(binding.providerId ? { providerId: binding.providerId } : {}),
                      ...(binding.modelId ? { modelId: binding.modelId } : {}),
                    },
                  }
                : {}),
            }
          : { kind: "external", payer: "agent" },
    }
  } finally {
    releaseGatewayTask?.()
    releasePersonHold?.()
    if (toolHostPark) {
      await toolHostPark.finish(executionFailed ? "failed" : "completed").catch(() => undefined)
    }
    if (externalToolHost) {
      await externalToolHost.close().catch(() => undefined)
    }
    if (teamDispatchSessionId) {
      const { clearTeamDispatchContext } =
        await import("@/lib/ai/agent/execution/delegation/dispatch-context-registry")
      clearTeamDispatchContext(teamDispatchSessionId)
    }
    try {
      await sessionWrite
      liveControl.release?.()
    } finally {
      await finishToolExecutionRun(entry.id, executionFailed)
    }
  }
}

/** Run one teammate turn through the text-only AI-SDK fallback (web/mobile). */
async function runTextOnly(
  teamCtx: TeamRunContext,
  prompt: string,
  systemPrompt: string,
  modelHint: string | undefined,
  signal: AbortSignal,
  maxSteps?: number,
  knowledgeAccess?: TeamRunContext["knowledgeAccess"],
  onExecutorStopped?: () => void,
  remoteWorkspace?: SessionSshWorkspaceBinding,
  member?: MemberTurnParams,
  onEvent?: (event: CaptureStreamEvent) => void,
  meter?: TurnMeter
): Promise<TeammateTurnOutcome> {
  const { executeAgent } = await import("@/lib/ai/agent/agent-executor")
  signal.throwIfAborted()
  const visible = await visibleTeamTurn(teamCtx, prompt, systemPrompt, "teammate-text")
  const result = await executeAgent(visible.prompt, {
    parentRunId: teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}`,
    systemPrompt: visible.systemPrompt,
    // The same pair the tool rail runs on. A budget alias picks its own
    // provider; an explicit 0 temperature is a choice and is kept.
    ...(member
      ? {
          ...(member.selection.model ? { model: member.selection.model } : {}),
          ...(member.selection.provider && !member.selection.alias
            ? { provider: member.selection.provider }
            : {}),
          ...(member.temperature !== undefined ? { temperature: member.temperature } : {}),
          ...(member.grants.length ? { capabilityGrants: member.grants } : {}),
        }
      : modelHint
        ? { model: modelHint }
        : {}),
    ...(typeof maxSteps === "number" && maxSteps > 0 ? { maxSteps } : {}),
    abortSignal: signal,
    ...(knowledgeAccess ? { knowledgeAccess } : {}),
    // Should the host pick a tool rail, it works in the member's remote
    // worktree, never on this desktop.
    ...(remoteWorkspace ? { remoteWorkspace } : {}),
    ...(onEvent ? { onEvent } : {}),
    ...(meter ? { accounting: meter } : {}),
  })
  // Only the completion rail drains its text stream and finishReason here.
  // A Host/environment change can select a tool rail instead; its capture
  // result alone cannot prove executor teardown.
  if (result.channel === "text") onExecutorStopped?.()
  const usage = normalizeTeammateUsage(result.usage)
  return {
    text: result.text ?? "",
    ...(usage ? { usage } : {}),
    billing: { kind: "priced", ...(result.servedBy ? { servedBy: result.servedBy } : {}) },
  }
}

/**
 * Claim a teammate and run one dispatch. Throws on no-available-teammate
 * (retryable by the workflow runStep) and on LLM/validation failure (after
 * recording the failure on the breaker).
 */
export async function dispatchTeammate(
  teamCtx: TeamRunContext,
  args: DispatchTeammateArgs
): Promise<DispatchTeammateResult> {
  const environmentPolicy = teamCtx.durableEnvironment?.profile.policy
  const requiresSandbox =
    !!environmentPolicy &&
    (environmentPolicy.requireSandbox ||
      environmentPolicy.requiredRuntimeCapabilities.includes("sandbox") ||
      environmentPolicy.requiredRuntimeCapabilities.includes("network_policy") ||
      environmentPolicy.network === "off" ||
      environmentPolicy.network === "allowlist" ||
      !!environmentPolicy.allowedDomains?.length)
  if (requiresSandbox && environmentPolicy) {
    const ceiling = deriveExternalSessionPermission(teamCtx.parentPermissionCeiling ?? {}, {
      sandboxPolicy: {
        network:
          environmentPolicy.network ??
          (environmentPolicy.allowedDomains?.length ? "allowlist" : "on"),
        networkAllowlist: environmentPolicy.allowedDomains ?? [],
      },
    })
    teamCtx = { ...teamCtx, parentPermissionCeiling: ceiling }
  }
  const claimOptions: ClaimOptions | undefined = args.requireTeammateId
    ? { requireTeammateId: args.requireTeammateId }
    : args.preferTeammateId
      ? { preferTeammateId: args.preferTeammateId }
      : undefined
  let teammate = teamCtx.pool.claim(args.taskId, claimOptions)
  if (!teammate) {
    if (args.requireTeammateId) {
      // Distinguishable on purpose: an exact-worker claim has no substitute, so
      // the review loop must fail the task rather than retry into the same wall.
      throw new UnavailableRequiredTeammateError(args.requireTeammateId)
    }
    // Retryable — workflow runStep backs off; the pool may free up.
    throw new Error("dispatchTeammate: no available teammate")
  }
  if (args.recordToStore) {
    if (teamCtx.storeWriter.getTaskStatus?.(teamCtx.teamId, args.taskId) === "cancelled") {
      throw Object.assign(new Error(`dispatchTeammate: task "${args.taskId}" was cancelled`), {
        retryable: false,
      })
    }
  }
  if (requiresSandbox)
    teammate = { ...teammate, config: { ...teammate.config, sandboxEnabled: true } }

  // Resolve + cache the teammate's plugin capability bundle once per run.
  if (!teamCtx.resolvedCapabilities.has(teammate.id)) {
    teamCtx.resolvedCapabilities.set(
      teammate.id,
      resolveTeammateCapabilities(teamCtx.team, teammate)
    )
  }
  let resolvedCaps = teamCtx.resolvedCapabilities.get(teammate.id)!

  const hooks = getPluginLifecycleHooks()
  hooks.dispatchOnTeammateClaim({
    teamId: teamCtx.teamId,
    runId: teamCtx.runId,
    teammateId: teammate.id,
    taskId: args.taskId,
  })
  hooks.dispatchOnAgentStart(teammate.id, {
    teamId: teamCtx.teamId,
    runId: teamCtx.runId,
    taskId: args.taskId,
    role: teammate.role,
    name: teammate.name,
  })
  // Plugin bus: a team agent run started (ids only — PII red-line).
  emitSystemBusEvent(SystemEvents.AGENT_STARTED, {
    agentId: teammate.id,
    teamId: teamCtx.teamId,
    runId: teamCtx.runId,
    taskId: args.taskId,
    role: teammate.role,
  })

  const behaviorStartedAt = Date.now()
  let channel: TeammateChannel = "text"
  void trackEvent("agent.teammate.started", {
    runId: teamCtx.runId,
    teamId: teamCtx.teamId,
    role: teammate.role,
  })

  let released = false
  const release = (kind: "success" | "failure", error?: Error): void => {
    if (released) return
    released = true
    hooks.dispatchOnTeammateRelease({
      teamId: teamCtx.teamId,
      runId: teamCtx.runId,
      teammateId: teammate.id,
      taskId: args.taskId,
      result: kind,
      error: error?.message,
    })
    if (kind === "success") hooks.dispatchOnAgentComplete(teammate.id, undefined)
    else if (error) hooks.dispatchOnAgentError(teammate.id, error)
    // Plugin bus: team agent run settled (ids only). On error we publish the
    // bounded error CLASS (`error.name`), never `error.message` — the bus is
    // reachable by any `events:subscribe` plugin (PII red-line).
    const busPayload = { agentId: teammate.id, teamId: teamCtx.teamId, runId: teamCtx.runId }
    if (kind === "success") emitSystemBusEvent(SystemEvents.AGENT_COMPLETED, busPayload)
    else if (error)
      emitSystemBusEvent(SystemEvents.AGENT_ERROR, { ...busPayload, error: error.name })
    const durationMs = Math.max(0, Date.now() - behaviorStartedAt)
    if (kind === "success") {
      void trackEvent("agent.teammate.completed", {
        runId: teamCtx.runId,
        teamId: teamCtx.teamId,
        channel,
        durationMs,
      })
    } else if (error) {
      void trackEvent("agent.teammate.failed", {
        runId: teamCtx.runId,
        teamId: teamCtx.teamId,
        errorType: error.name || "Error",
        durationMs,
      })
    }
  }

  let durableDispatch:
    | Awaited<ReturnType<typeof import("../durable/durable-dispatch").beginDurableDispatch>>
    | undefined
  let reporter: ReturnType<typeof createTeammateProgressReporter> | null = null
  let span: ReturnType<typeof startSpan> | undefined
  let turnOver: (() => void) | undefined
  let budgetAccount: ReturnType<NonNullable<TeamRunContext["governor"]>["allocate"]> | undefined
  let taskWorkspaceLease: AgentTeamDispatchLease | undefined
  let durableEnvironmentSession: AgentChildEnvironmentSession | undefined
  let taskWorkspaceExecutionRoot: string | undefined
  // The task copies of the team's other repositories, beside the execution
  // root. A teammate works in all of them (ADR-0147, 2026-11-08 amendment).
  let taskWorkspaceAdditionalRoots: string[] = []
  let taskWorkspaceChanges: unknown[] = []
  let settleRemoteDispatchLease: (() => Promise<void>) | undefined
  // The member's resolved target; the failure path benches a rate-limited
  // pool deployment so the next dispatch picks another.
  let memberTarget: MemberExecutionTarget | undefined
  // The turn that ran, kept for the failure path: a reply that fails output
  // validation or completion still spent its tokens.
  let spentTurn: TeammateTurnOutcome | undefined
  let meter: TurnMeter | undefined
  // An external agent's calls are booked by the gateway that served them.
  let gatewayBooksCalls = false
  const bookTurn = (turn: Omit<TeammateTurnOutcome, "text">): void => {
    const usage = teammateUsageRow(turn)
    if (!usage) return
    swallowUsageWrite(
      recordTeamUsage({
        runId: teamCtx.runId,
        teammateId: teammate.id,
        taskId: args.taskId,
        ...(durableDispatch ? { attemptId: durableDispatch.childRunId } : {}),
        usage: {
          ...usage,
          ...(teamCtx.team.projectId ? { projectId: teamCtx.team.projectId } : {}),
        },
      })
    )
  }
  const settleRemoteDispatch = async (): Promise<void> => {
    const settle = settleRemoteDispatchLease
    settleRemoteDispatchLease = undefined
    await settle?.()
  }
  let environmentEvidence:
    | Awaited<
        ReturnType<NonNullable<typeof teamCtx.durableEnvironment>["adapter"]["collectEvidence"]>
      >
    | undefined
  const settleDurableEnvironment = async (
    finalState: "ready" | "failed" | "cancelled",
    collectEvidence = false
  ): Promise<unknown[]> => {
    if (!durableEnvironmentSession || !teamCtx.durableEnvironment) return []
    const session = durableEnvironmentSession
    durableEnvironmentSession = undefined
    let changes: unknown[] = []
    const errors: unknown[] = []
    try {
      changes = await session.settle(finalState)
      if (collectEvidence) {
        environmentEvidence = await teamCtx.durableEnvironment.adapter.collectEvidence(
          session.childRunId
        )
      }
    } catch (error) {
      errors.push(error)
    }
    try {
      await teamCtx.durableEnvironment.adapter.dispose(session.childRunId)
    } catch (error) {
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1)
      throw new AggregateError(errors, "Agent environment settlement and disposal failed")
    return changes
  }
  try {
    const timeoutMs =
      args.timeoutMs ??
      (typeof teamCtx.team.config?.defaultTimeout === "number" &&
      teamCtx.team.config.defaultTimeout > 0
        ? teamCtx.team.config.defaultTimeout
        : DEFAULT_PER_TASK_TIMEOUT_MS)
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    let combinedSignal = args.signal ? AbortSignal.any([args.signal, timeoutSignal]) : timeoutSignal

    // A teammate backed by a saved agent (or variant, or pack character) runs
    // on that agent's effective profile. One that no longer resolves fails the
    // dispatch rather than quietly running as a generic teammate.
    const baseAgentId = teammateBaseAgentId(resolvedCaps)
    let baseAgent: Character | undefined
    if (baseAgentId) {
      const { resolveCharacterById } = await import("@/lib/db/characters")
      baseAgent = await resolveCharacterById(baseAgentId)
      if (!baseAgent) {
        throw new Error(
          `Teammate "${teammate.name}" is backed by agent "${baseAgentId}", which was not found`
        )
      }
    }

    const baseSystemPrompt = teammateSystemPrompt({
      team: teamCtx.team,
      teammate,
      baseAgent,
      override: args.systemPrompt,
    })
    const systemPrompt =
      teamCtx.grantInstructions && teamCtx.grantInstructions.length > 0
        ? [baseSystemPrompt, ...teamCtx.grantInstructions].filter(Boolean).join("\n\n")
        : baseSystemPrompt

    const { modelHint, preferCheap } = teamCtx.modelPref.get()
    // The member's provider/model pair, effort, permission cap and
    // temperature, resolved once and applied by whichever rail runs the turn.
    // Under budget pressure the cheap lane wins over the member's own effort.
    const memberEffort = preferCheap ? undefined : (teammate.config?.effort ?? teamCtx.grantEffort)
    const memberPermission = teammate.config?.permissionMode
    const hasCatalogData = (s: AppSettings | null | undefined): boolean =>
      Boolean(
        s &&
        (Object.keys(s.providerSettings ?? {}).length > 0 ||
          (s.customProviders?.length ?? 0) > 0 ||
          (s.modelMappings?.length ?? 0) > 0)
      )
    const storeSettings = useSettingsStore.getState().settings
    const dbSettings = hasCatalogData(storeSettings)
      ? undefined
      : await import("@/lib/db/settings").then((m) => m.getSettings()).catch(() => undefined)
    const hydratedSettings = hasCatalogData(storeSettings)
      ? storeSettings
      : hasCatalogData(dbSettings)
        ? dbSettings
        : (dbSettings ?? storeSettings)
    const catalog = hydratedSettings ? teammateModelCatalog(hydratedSettings) : undefined
    const member: MemberTurnParams = {
      selection: resolveTeammateModelSelection({
        teammate,
        team: teamCtx.team,
        ...(baseAgent ? { baseAgent } : {}),
        ...(modelHint ? { modelHint } : {}),
        ...(catalog ? { catalog } : {}),
      }),
      ...(catalog ? { catalog } : {}),
      grants:
        memberEffort || memberPermission
          ? [
              {
                schemaVersion: 1,
                source: { kind: "agent-team", id: teammate.id },
                ...(memberEffort ? { effort: memberEffort } : {}),
                ...(memberPermission ? { permissionMode: memberPermission } : {}),
              },
            ]
          : [],
      ...(() => {
        const temperature = resolveTeammateTemperature({ teammate, team: teamCtx.team })
        return temperature !== undefined ? { temperature } : {}
      })(),
    }
    // Resolved agentic step budget: a teammate's own `maxSteps` overrides the
    // team-level `defaultMaxSteps`. Undefined → the channel keeps its own default
    // (executeAgent's internal cap / the sidecar dispatcher's 256-turn budget).
    const positive = (v: unknown): number | undefined =>
      typeof v === "number" && v > 0 ? v : undefined
    const maxSteps =
      positive(teammate.config?.maxSteps) ?? positive(teamCtx.team.config?.defaultMaxSteps)

    const runtime = teammate.config?.runtime ?? "claude"
    let frozenExecutionSpec: ResolvedAgentExecutionSpec | undefined
    const binding = resolveTeammateExecutionBinding({
      member: teammate.config?.execution ?? migrateTeammateExecutionBinding(teammate.config ?? {}),
      teamDefault: teamCtx.team.config?.defaultExecution,
      ...(teamCtx.colocateTeammates ? { colocate: true } : {}),
    })
    const executionTarget = binding.executionTarget
    // A saved remote target remains authoritative when rollout is disabled.
    // Refuse before even resolving a local external runtime or workspace.
    if (executionTarget.mode !== "colocate") await assertRemoteDispatchAvailable()
    let externalAgentId: string | null = null
    const wantsExternal = runtime !== "claude" || resolvedCaps.externalAgentPresetIds.length > 0
    if (
      teamCtx.workflowWorkspace &&
      (wantsExternal ||
        executionTarget.mode !== "colocate" ||
        (teammate.config?.fusionAction && teammate.config.fusionAction !== "auto"))
    )
      throw new Error("Unsupported workflow teammate runtime")
    if (teammate.config?.cogniaModel && !wantsExternal) {
      const failure = new Error(
        "A Cognia gateway model binding requires an external teammate runtime"
      )
      throw failure
    }
    if (wantsExternal) {
      // External-backed teammate: route to the external CLI agent. On web/mobile,
      // with an unknown preset, or with the contributing plugin disabled, this
      // returns null — which is now a HARD FAILURE, see below.
      const { resolveTeammateExternalAgent } = await import("./resolve-external-backing")
      try {
        externalAgentId = await resolveTeammateExternalAgent(teammate, resolvedCaps, teamCtx)
      } catch (error) {
        // A pinned config that cannot run is the user's choice failing, not a
        // host limitation: say which config, and do not run another one.
        if (error instanceof ExternalAgentBindingError) {
          teamCtx.notifier.notify({
            level: "critical",
            title: "Pinned external agent config unavailable",
            body: `${teammate.name} is pinned to external agent config "${error.configId}": ${error.message}`,
            runId: teamCtx.runId,
            teamId: teamCtx.teamId,
            taskId: args.taskId,
            dedupeKey: `external-binding:${teamCtx.runId}:${teammate.id}`,
          })
        }
        throw error
      }
      if (externalAgentId) channel = "external"
    }
    // Reconcile the pair with the execution binding: a pinned or pool-picked
    // deployment, its credential and model role become the provider/model the
    // rails run on and the spec freezes (`./member-execution-target.ts`).
    // External agents run their own models; their binding stays as authored.
    // A remote worker cannot take a routing alias, so a budget downshift does
    // not reach one.
    let deploymentProfiles: readonly DeploymentProfile[] = []
    let providerAvailable: ((providerId: string) => boolean) | undefined
    const initialSelection = member.selection
    if (!wantsExternal) {
      const needsProfiles = Boolean(
        binding.policy.deploymentRef ||
        binding.candidateIds ||
        binding.policy.modelBindingRef ||
        binding.policy.credentialProfileRef
      )
      if (needsProfiles) {
        const [{ listDeploymentProfiles }, { useCircuitBreakerStore }] = await Promise.all([
          import("@/lib/db/provider-profiles"),
          import("@/stores/settings/circuit-breaker-store"),
        ])
        deploymentProfiles = await listDeploymentProfiles()
        const breaker = useCircuitBreakerStore.getState()
        providerAvailable = (providerId) => breaker.isAvailable(providerId)
      }
      const resolved = resolveMemberExecutionTarget({
        selection:
          executionTarget.mode === "colocate"
            ? member.selection
            : resolveTeammateModelSelection({
                teammate,
                team: teamCtx.team,
                ...(baseAgent ? { baseAgent } : {}),
                ...(catalog ? { catalog } : {}),
              }),
        binding,
        implicitBinding: !teammate.config?.execution && Boolean(teammate.config?.provider),
        deployments: deploymentProfiles,
        catalog: catalog ?? teammateModelCatalog(null),
        ...(providerAvailable ? { providerAvailable } : {}),
      })
      if (!resolved.ok) {
        const failure = new TeammateBindingError(teammate.name, resolved.diagnostic)
        teamCtx.notifier.notify({
          level: "critical",
          title: "Teammate execution binding cannot run",
          body: failure.message,
          runId: teamCtx.runId,
          teamId: teamCtx.teamId,
          taskId: args.taskId,
          dedupeKey: `member-binding:${teamCtx.runId}:${teammate.id}:${resolved.diagnostic.code}`,
        })
        throw failure
      }
      memberTarget = resolved.target
      member.selection = selectionFromTarget(resolved.target, member.selection)
    }
    // What the dispatch asks for, recorded as the span's request model. It is
    // intent only: the usage and cost below follow what actually answered.
    const requestedModel = teammate.config?.cogniaModel?.modelId ?? member.selection.model
    // The runtime the resolver must freeze. A `claude` teammate that picks up
    // an external preset through its capability bundle runs on that preset:
    // feeding the resolver the declared `claude` made it freeze the built-in
    // rail, and `channelFromSpec` then overwrote the external channel resolved
    // above, so the external agent never ran.
    const effectiveRuntime = externalAgentId
      ? (resolveTeammatePresetId(teammate, resolvedCaps) ?? runtime)
      : runtime

    // A teammate the user pointed at Codex does not get quietly run on Claude.
    //
    // This used to notify and fall back: the resolver was fed `runtime: "claude"`
    // whenever the external agent had not resolved, so the frozen spec recorded
    // the built-in rail and everything downstream — model, tools, session store,
    // cost attribution — described a run the user never asked for. A warning
    // toast is not consent. The only fallback that would be legitimate is one the
    // teammate DECLARES, and no such field exists yet, so the honest outcome is
    // to fail with something a caller can act on.
    if (wantsExternal && !externalAgentId) {
      const wantedAgent =
        runtime !== "claude"
          ? runtime
          : (resolvedCaps.externalAgentPresetIds[0] ?? "external agent")
      const failure = new ExternalRuntimeUnavailableError(teammate.name, wantedAgent)
      teamCtx.notifier.notify({
        level: "critical",
        title: "External runtime unavailable",
        body: `${teammate.name} is configured to run on "${wantedAgent}", but that external agent is unavailable here — the task was not run on a different engine.`,
        runId: teamCtx.runId,
        teamId: teamCtx.teamId,
        taskId: args.taskId,
        dedupeKey: `external-unavailable:${teamCtx.runId}:${teammate.id}`,
      })
      throw failure
    }
    // Host truth for this dispatch, derived from the host profile once and used
    // for both the provisional channel pick and the resolver call below. The
    // headless brain and a paired companion are hosts too, not web renderers.
    const { resolveAgentExecutionEnvironment, agentHostAvailable } =
      await import("@/lib/ai/agent/execution/host-environment")
    const environment = resolveAgentExecutionEnvironment()
    if (channel !== "external" && args.preferToolEnabled !== false && runtime === "claude") {
      if (agentHostAvailable(environment)) channel = "sidecar"
    }

    // The negotiated capability projection for the resolved external agent.
    //
    // Read from the manager (which built it at handshake time) rather than
    // re-derived here: a second derivation is a second answer, and the point of
    // the profile is that there is only one. `undefined` for a built-in teammate,
    // and for an external agent whose profile is not negotiated — the resolver
    // drops an un-negotiated projection anyway, but not sending one keeps the
    // reason for the fallback visible at the call site.
    let externalCapabilities:
      | {
          effective: AgentCapabilityId[]
          support: Partial<Record<AgentCapabilityId, AgentCapabilityEvidence>>
          profileDigest: string
          negotiated: boolean
        }
      | undefined
    if (externalAgentId) {
      const [{ getExternalAgentManager }, { projectExternalAgentCapabilitiesToSpec }] =
        await Promise.all([
          import("@/lib/ai/agent/external/manager"),
          import("@cognia/agent-config-types/external-agent-capability"),
        ])
      const manager = getExternalAgentManager()
      const profile = manager.getAgentCapabilityProfile(externalAgentId)
      if (profile) {
        const projection = projectExternalAgentCapabilitiesToSpec(profile)
        externalCapabilities = {
          effective: projection.effective,
          support: projection.support,
          profileDigest: profile.digest,
          negotiated: profile.negotiated,
        }
      }
    }

    // ADR-0090: the unified resolver owns the channel decision. It is fed the
    // RESOLVED external backing (external-agent availability is environment truth
    // resolved above, exactly like host availability): a teammate whose external
    // agent did not resolve executes as built-in — non-claude runtimes on the
    // text rail, claude on the agent rail.
    {
      const { getAgentExecutionFlags } = await import("@/lib/ai/agent/execution/feature-flags")
      const { resolveAgentExecutionSpec, channelFromSpec } =
        await import("@/lib/ai/agent/execution/resolve-agent-execution-spec")
      // ADR-0090 Phase 7: fixed-precedence execution binding (member → team
      // default; run/app-default/managed slots reserved). A legacy raw-cred
      // member migrates to its provider-id deployment ref at dispatch time
      // (refs only — the raw values are never copied). The member target above
      // already picked the pool's deployment and resolved the model role into
      // a concrete model, so the spec freezes what actually runs.
      const { spec } = resolveAgentExecutionSpec({
        surface: "team",
        environment,
        flags: getAgentExecutionFlags(),
        policy: memberTarget ? targetPolicy(binding.policy, memberTarget) : binding.policy,
        legacy: {
          // Honest by construction: the guard above guarantees that a non-claude
          // runtime reached a resolved external agent, so there is no case left
          // where this would have to be rewritten to "claude".
          runtime: effectiveRuntime,
          // The pair every rail runs on, not two independently chosen halves.
          ...(member.selection.provider && !member.selection.alias
            ? { providerId: member.selection.provider }
            : {}),
          modelId: teammate.config?.cogniaModel?.modelId ?? member.selection.model,
          toolsEnabled: args.preferToolEnabled !== false,
        },
        // ADR-0090 external SSOT: the negotiated capability profile is what the
        // spec freezes against, not the `external` family fallback. Absent for a
        // built-in teammate and for an agent that has not completed its
        // handshake — the resolver refuses an un-negotiated profile itself.
        ...(externalCapabilities ? { externalCapabilities } : {}),
        identity: { sessionId: teamCtx.runId, runId: teamCtx.runId },
      })
      frozenExecutionSpec = spec
      channel = channelFromSpec(spec, environment)
      // A resolved external agent must be what runs. An execution binding that
      // pins a built-in runtime policy contradicts it; refuse rather than run
      // the built-in rail under an external teammate's name.
      if (externalAgentId && channel !== "external") {
        throw new TeammateRuntimeConflictError(teammate.name, effectiveRuntime, spec.runtimeAdapter)
      }
      // ADR-0090 Phase 7: intersect the plugin capability bundle with what the
      // FROZEN runtime can serve (mcp / native subagents / tool-backed ids).
      // A later dispatch may freeze a different runtime. Keep the cached
      // team bundle intact and clamp only this invocation.
      const { clampCapabilitiesToRuntime } = await import("./capability-resolver")
      resolvedCaps = clampCapabilitiesToRuntime(resolvedCaps, spec.capabilities.effective)
      void import("@/lib/telemetry/events/track-event")
        .then(({ trackEvent }) =>
          trackEvent("agent.execution.resolved", {
            surface: "team",
            runtime: spec.runtimeAdapter,
            routeKind: spec.route.kind,
            executionKind: spec.executionKind,
            legacyMigrated: spec.legacyMigrated === true,
          })
        )
        .catch(() => undefined)
    }

    // A run in a lightweight SSH workspace works only through the member's
    // remote worktree. An external CLI agent runs on this desktop in a local
    // directory, and a Router + Fusion member answers with a fusion run that
    // has no remote workspace: neither can follow it there, so both refuse
    // (readiness names them before a run starts).
    if (teamCtx.workflowWorkspace && channel !== "sidecar")
      throw new Error("Workflow teammate requires the sidecar")
    if (teamCtx.remoteWorkspace) {
      const { SshSquadMemberUnsupportedError } =
        await import("../workspace/ssh-workspace-controller")
      if (channel === "external") throw new SshSquadMemberUnsupportedError("external_agent")
      const fusion = teammate.config?.fusionAction
      if (fusion && fusion !== "auto") throw new SshSquadMemberUnsupportedError("member_fusion")
    }

    // Degradation is a first-class, machine-readable outcome (ADR-0090 Phase 6):
    // both notifier copies key off these derived reasons, and the winning reason
    // rides the dispatch result so workflow events / plugin meta can surface it.
    const sidecarDegraded =
      channel === "text" && runtime === "claude" && args.preferToolEnabled !== false
    const degradedReason: DispatchTeammateResult["degradedReason"] = sidecarDegraded
      ? "sidecar-unavailable"
      : undefined
    if (sidecarDegraded) {
      // A tool-capable `claude` teammate could not get the desktop sidecar. On a
      // desktop target this "should never happen"; when it does the teammate
      // silently loses tools + sub-agent nesting, so surface it instead of
      // degrading quietly. Excludes external, intentional text
      // (preferToolEnabled === false), and non-claude runtimes.
      teamCtx.notifier.notify({
        level: "warn",
        title: "Teammate degraded to text channel",
        body: `${teammate.name} is running without tools or sub-agent nesting — the desktop sidecar was unavailable.`,
        runId: teamCtx.runId,
        teamId: teamCtx.teamId,
        taskId: args.taskId,
        dedupeKey: `text-fallback:${teamCtx.runId}:${teammate.id}`,
      })
    }
    let promptText =
      typeof args.prompt === "function"
        ? args.prompt(teammate, {
            // Only this device's tool rail is certain to offer them. An external
            // agent or a remote worker may turn out to have none.
            teamTools:
              channel === "sidecar" &&
              executionTarget.mode === "colocate" &&
              (teammate.config?.fusionAction ?? "auto") === "auto" &&
              (teamCtx.desk !== undefined ||
                useSettingsStore.getState().settings?.selfInvokeTools?.teamCollaboration === true),
          })
        : args.prompt
    if (
      teamCtx.workflowWorkspace &&
      (args.repositoryId || args.fileOwnership?.length || args.access === "write")
    )
      throw new Error("Workflow teammates cannot request repository ownership")
    const durableRepositoryId = teamCtx.workflowWorkspace
      ? "workflow-graph"
      : (args.repositoryId ??
        teamCtx.team.config?.repositories?.find((repository) => repository.role === "primary")
          ?.id ??
        "primary")
    const durableRepository = teamCtx.team.config?.repositories?.find(
      (repository) => repository.id === durableRepositoryId
    )
    const dispatchWorkingDir = durableRepository?.path ?? teamCtx.team.config?.workingDir
    // Every Squad dispatches through the durable coordinator (ADR-0169): the
    // child run, its lease and its checkpoints are what make pause, steer and
    // recovery possible, so there is no non-durable branch here.
    durableDispatch = await (async () => {
      const [{ beginDurableDispatch }, { getDurableTeamCoordinator }] = await Promise.all([
        import("../durable/durable-dispatch"),
        import("../durable/durable-runtime"),
      ])
      return beginDurableDispatch({
        coordinator: getDurableTeamCoordinator(),
        signal: combinedSignal,
        team: teamCtx.team,
        runId: teamCtx.runId,
        teammateId: teammate.id,
        taskId: args.taskId,
        access: teamCtx.workflowWorkspace ? "read" : (args.access ?? "write"),
        ...(args.taskKind ? { taskKind: args.taskKind } : {}),
        repositoryId: durableRepositoryId,
        ...(args.fileOwnership ? { fileOwnership: args.fileOwnership } : {}),
        runtime: effectiveRuntime,
        // A preset/channel is not ownership: connection can await, switch
        // Hosts, use a network adapter or be replaced by a Fusion turn.
        // Bind only after observing the actual process/active-turn registry.
        executorRegistry: "unconfirmed",
      })
    })()

    // Keep the scheduler's ownership until durable admission succeeds. A pause
    // or refusal before then must not strand a task under a teammate's id.
    if (args.recordToStore) {
      if (teamCtx.storeWriter.getTaskStatus?.(teamCtx.teamId, args.taskId) === "cancelled") {
        throw Object.assign(new Error(`dispatchTeammate: task "${args.taskId}" was cancelled`), {
          retryable: false,
        })
      }
      teamCtx.storeWriter.updateTask?.(args.taskId, {
        status: "in_progress",
        claimedBy: teammate.id,
      })
    }
    if (durableDispatch?.signal)
      combinedSignal = AbortSignal.any([combinedSignal, durableDispatch.signal])

    // Live progress streaming → workspace activity panel. Built only when the
    // store exposes an `addEvent` sink (UI runs; eval/plan fixtures omit it).
    // `streamProgress !== false` (default ON) threads the sidecar capture stream
    // for live frames; when disabled, only the start/done/failed markers fire so
    // the panel still reflects completion without per-token churn.
    const progressSink = teamCtx.storeWriter.addEvent
    const streamFull = teamCtx.team.config?.streamProgress !== false
    reporter = progressSink
      ? createTeammateProgressReporter(
          {
            teamId: teamCtx.teamId,
            teammateId: teammate.id,
            teammateName: teammate.name,
            taskId: args.taskId,
            channel,
          },
          (event) => progressSink(event)
        )
      : null
    reporter?.start()
    let pluginStepNumber = 0
    const onTurnCapture =
      durableDispatch || (streamFull && reporter) || hooks.hasAnyHook("onAgentStep")
        ? (event: CaptureStreamEvent) => {
            if (hooks.hasAnyHook("onAgentStep")) {
              const step =
                event.type === "tool-call"
                  ? { type: "tool_call" as const, tool: event.toolName, toolArgs: event.input }
                  : event.type === "tool-result"
                    ? {
                        type: "tool_result" as const,
                        tool: event.toolName,
                        toolResult: event.result,
                      }
                    : event.type === "thinking-delta"
                      ? { type: "thinking" as const, content: event.delta }
                      : event.type === "text-delta"
                        ? { type: "response" as const, content: event.delta }
                        : undefined
              if (step)
                hooks.dispatchOnAgentStep(teammate.id, { stepNumber: ++pluginStepNumber, ...step })
            }
            if (streamFull) reporter?.onCaptureEvent(event)
            durableDispatch?.capture(event)
          }
        : undefined

    // Emit one `invoke_agent` span per dispatch so eval (and observability) can
    // assemble the run. The eval team target threads `teamCtx.traceId` so all
    // dispatch spans share one trace; normal runs fall back to a generated one.
    span = startSpan({
      operationName: "invoke_agent",
      providerName: "cognia.team",
      surface: "agent-team",
      sessionId: teamCtx.runId,
      ...(teamCtx.traceId ? { traceId: teamCtx.traceId } : {}),
      agentId: teammate.id,
      agentName: teammate.name,
      ...(requestedModel ? { requestModel: requestedModel } : {}),
    })

    // ADR-0090 Phase 7: draw this dispatch through the run's budget governor
    // (per-child ledger of usage/attempts/failures on the SAME root pool).
    // Contexts without a governor keep the legacy guard path.
    turnOver = teamCtx.turns?.enter()
    budgetAccount = teamCtx.governor?.allocate(`${teamCtx.runId}:${teammate.id}:${args.taskId}`)
    budgetAccount?.recordAttempt()
    const account = budgetAccount ?? teamCtx.budget
    const turnMeter = openTurnMeter({
      runId: agentTeamExecutionRunId(teamCtx.runId),
      phase: args.phase ?? "work",
      taskId: args.taskId,
      memberId: teammate.id,
      ...(durableDispatch ? { attemptId: durableDispatch.childRunId } : {}),
      traceparent: toTraceparent({ traceId: span.traceId, rootSpanId: span.spanId }),
      draw: (tokens) => account.add(tokens),
    })
    meter = turnMeter

    const activeDispatch = durableDispatch
    const activeSpan = span
    const executeTurn = async (admissionSignal?: AbortSignal): Promise<TeammateTurnOutcome> => {
      // Once admitted, remote pause/terminate is governed by its control
      // receipt. The coordinator aborts admission before invoking that control.
      const dispatchLifetimeSignal = combinedSignal
      if (admissionSignal) combinedSignal = AbortSignal.any([combinedSignal, admissionSignal])
      combinedSignal.throwIfAborted()
      const durableTurnContext = await activeDispatch?.prepareTurnContext()
      if (durableTurnContext) {
        promptText = [
          "Durable run recovery and steering context:",
          durableTurnContext,
          "",
          promptText,
        ].join("\n")
      }
      promptText = await visibleTeamDerivedText(
        teamCtx,
        promptText,
        `teammate-prompt:${args.taskId}`
      )
      if (executionTarget.mode !== "colocate") {
        // Recheck after admission: turning rollout off while a child waits
        // must not send that child down a local runtime branch.
        await assertRemoteDispatchAvailable(Boolean(activeDispatch && frozenExecutionSpec))
      }
      if (activeDispatch && frozenExecutionSpec && executionTarget.mode !== "colocate") {
        // Preserve the versioned remote enforcement surface. Authority adds
        // inherited caps without replacing limits older workers already enforce.
        const inheritedRemoteCeiling = deriveExternalSessionPermission(
          teamCtx.parentPermissionCeiling ?? {},
          teamPermissionCeiling(teamCtx.team.config)
        )
        const remoteCeiling = deriveExternalSessionPermission(inheritedRemoteCeiling, {
          ...(teammate.config?.tools !== undefined ? { allowedTools: teammate.config.tools } : {}),
          ...(teammate.config?.sandboxPolicy
            ? { sandboxPolicy: teammate.config.sandboxPolicy }
            : {}),
          ...(teammate.config?.permissionMode
            ? { permissionMode: teammateCeilingPermissionMode(teammate.config.permissionMode) }
            : {}),
        })
        const { resolveRunAuthority } = await import("@/lib/execution/run-authority")
        const remoteAuthority = await resolveRunAuthority({
          parentRunId: teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}`,
        })
        const remotePolicy = encodeRemoteWorkerPolicy(
          remoteCeiling,
          Boolean(
            requiresSandbox || teammate.config?.sandboxEnabled || teamCtx.team.config.sandboxEnabled
          ),
          teamCtx.team.config.workingDir,
          remoteAuthority.authority,
          remoteAuthority.authority?.mcpServers?.only
            ? Object.fromEntries(
                (
                  await Promise.all(
                    remoteAuthority.authority.mcpServers.only.map((id) =>
                      import("@/lib/db/mcp-servers").then(({ getMcpServer }) => getMcpServer(id))
                    )
                  )
                ).flatMap((server) => (server ? [[server.name, server.id]] : []))
              )
            : {}
        )
        const remoteRuntime = getRemoteWorkerRuntime()
        if (!remoteRuntime) throw new RemoteWorkerWaitingError("no_compatible_capacity")
        if (!teamCtx.team.projectId) {
          throw new Error("Remote AgentTeam dispatch requires a stable projectId")
        }
        const repositoryRef = `repository:${teamCtx.team.projectId}:${durableRepositoryId}`
        const remotePrompt = redactText(promptText).redacted
        if (!hasNoLeakingPii(remotePrompt)) {
          throw new Error("Remote AgentTeam prompt still contains PII after redaction")
        }
        const selectedExecutionTarget = activeDispatch.retryTargetHostRef
          ? ({ mode: "pinned", hostRef: activeDispatch.retryTargetHostRef } as const)
          : executionTarget
        const placementRequirements = {
          ...(remotePolicy ? { requiredPolicyCapability: REMOTE_WORKER_POLICY_CAPABILITY } : {}),
          spec: frozenExecutionSpec,
          workspaceBindingRef: repositoryRef,
          requiredSandboxCapabilities: remotePolicy?.sandboxRequired ? ["filesystem"] : [],
        }
        let target: RemoteWorkerDescriptor
        try {
          target = selectRemoteWorker(
            remoteRuntime.listWorkers(),
            selectedExecutionTarget,
            placementRequirements
          )
        } catch (error) {
          // A worker that is merely asleep is indistinguishable from one that
          // is gone, and waiting alone never changes that. Ask the host to send
          // a magic packet, then rethrow so the caller's existing wait/retry
          // path runs — the machine cannot boot inside this frame.
          if (shouldAttemptWake(error) && selectedExecutionTarget.mode === "pinned") {
            const hostRef = selectedExecutionTarget.hostRef
            // Imported lazily: the account module reaches into Dexie, and this
            // file is on the import path of pure planning code that must stay
            // loadable without a database.
            void import("@/lib/accounts/active-account-id").then(({ getActiveAccountId }) =>
              requestWorkerWake({ tenantId: getActiveAccountId(), hostRef })
            )
          }
          throw error
        }
        const remoteExecutionSpec = rebindResolvedAgentExecutionHost(
          frozenExecutionSpec,
          target.hostRef
        )
        const {
          advanceAgentTeamRemoteEvent,
          projectAgentTeamDispatchEpoch,
          projectAgentTeamDispatchEvent,
          getAgentTeamRun,
          renewAgentTeamDispatchLease,
          settleAgentTeamDispatchLease,
          updateAgentTeamChildRun,
        } = await import("@/lib/db/agent-team-runtime")
        const leaseId = `dispatch:${activeDispatch.childRunId}:${globalThis.crypto.randomUUID()}`
        const leaseClaimedAt = Date.now()
        const declaredFenceGraceMs: unknown = Reflect.get(target.manifest, "fenceGraceMs")
        const claimed = await activeDispatch.claimRemoteLease({
          childRunId: activeDispatch.childRunId,
          expectedEpoch: activeDispatch.dispatchEpoch,
          leaseId,
          hostRef: target.hostRef,
          fenceCapable: (target.manifest.hardCapabilities as readonly string[]).includes(
            "worker-self-fence-v1"
          ),
          fenceGraceMs:
            typeof declaredFenceGraceMs === "number" &&
            Number.isFinite(declaredFenceGraceMs) &&
            declaredFenceGraceMs >= 0
              ? declaredFenceGraceMs
              : 30_000,
          executionFingerprint: remoteExecutionSpec.executionFingerprint,
          now: leaseClaimedAt,
        })
        if (!claimed) throw new RemoteWorkerWaitingError("no_compatible_capacity", target.hostRef)
        const dispatchEpoch = claimed.dispatchEpoch ?? 0
        activeDispatch.bindDispatchEpoch(dispatchEpoch)
        const projectCurrent = async (project: () => Promise<void>) => {
          if (
            !(await projectAgentTeamDispatchEpoch(
              activeDispatch.childRunId,
              dispatchEpoch,
              Date.now(),
              project
            ))
          )
            throw new Error("Dispatch epoch no longer owns projection")
        }
        settleRemoteDispatchLease = async () => {
          await settleAgentTeamDispatchLease(
            activeDispatch.childRunId,
            leaseId,
            Date.now(),
            dispatchEpoch
          )
        }
        const sourceRun = await getAgentTeamRun(teamCtx.runId)
        if (!sourceRun) throw new Error(`Unknown durable AgentTeam run: ${teamCtx.runId}`)
        const retainedRecoverySessionId =
          sourceRun.status === "recovering" ? claimed.remoteSessionId : undefined
        if (retainedRecoverySessionId) {
          const { getLatestAgentTeamCheckpoint } = await import("@/lib/db/agent-team-runtime")
          const checkpoint = await getLatestAgentTeamCheckpoint(activeDispatch.childRunId)
          const [{ isStoredChildReplaySafe }, { getDurableTeamCoordinator }] = await Promise.all([
            import("@cognia/agent-orchestration/coordinator"),
            import("../durable/durable-runtime"),
          ])
          if (
            !(await isStoredChildReplaySafe(
              getDurableTeamCoordinator().store,
              activeDispatch.childRunId,
              checkpoint
            ))
          ) {
            throw new Error("Remote session recovery requires a safe checkpoint")
          }
        }
        const recoverySessionId = claimed.fenceCapable ? undefined : retainedRecoverySessionId
        const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
        const { semanticRunEvent } = await import("@/lib/db/execution-runs")
        const projectAgentTeamChildLifecycle = async (
          input: Parameters<
            typeof import("@/lib/execution/agent-team-bridge").projectAgentTeamChildLifecycle
          >[0]
        ) => {
          const type =
            input.state === "started"
              ? "step.started"
              : input.state === "completed"
                ? "step.completed"
                : input.state === "failed"
                  ? "step.failed"
                  : input.state === "recovery_required"
                    ? "run.recovery_required"
                    : "step.progress"
          const accepted = await projectAgentTeamDispatchEvent(
            activeDispatch.childRunId,
            dispatchEpoch,
            Date.now(),
            semanticRunEvent(
              type,
              {
                stepId: input.taskId,
                childRunId: input.childRunId,
                ...(input.state === "waiting" ? { status: "blocked" } : {}),
              },
              { ts: input.ts ?? Date.now(), sourceEventId: input.sourceEventId }
            )
          )
          if (!accepted) throw new Error("Dispatch epoch no longer owns lifecycle projection")
        }
        const projectRemoteAgentTeamEvent = async (
          input: Parameters<
            typeof import("@/lib/execution/agent-team-bridge").projectRemoteAgentTeamEvent
          >[0]
        ) => {
          const event = input.envelope.event
          const type =
            event.kind === "tool-call"
              ? "tool.started"
              : event.kind === "tool-result"
                ? event.isError === true
                  ? "tool.failed"
                  : "tool.completed"
                : "step.progress"
          const toolName = typeof event.toolName === "string" ? event.toolName : undefined
          const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined
          const accepted = await projectAgentTeamDispatchEvent(
            activeDispatch.childRunId,
            dispatchEpoch,
            Date.now(),
            semanticRunEvent(
              type,
              {
                stepId: input.taskId,
                activityId: toolCallId ?? input.envelope.eventId,
                hostRef: input.hostRef,
                childRunId: input.childRunId,
                ...(toolName ? { toolName, safeToolName: true } : {}),
              },
              {
                ts: input.ts ?? Date.now(),
                sourceEventId: `agent-team:${input.sourceRun.id}:remote:${input.envelope.eventId}`,
              }
            )
          )
          if (!accepted) throw new Error("Dispatch epoch no longer owns event projection")
        }
        const { preflightCrossHostDispatch } =
          await import("@/lib/ai/agent/execution/cross-host-preflight")
        const handoff = preflightCrossHostDispatch({
          envelope: {
            envelopeVersion: 1,
            identity: {
              parentRunId: teamCtx.runId,
              childRunId: activeDispatch.childRunId,
              teamId: teamCtx.teamId,
              taskId: args.taskId,
              depth: 1,
              parentChain: [teamCtx.runId],
            },
            task: { title: args.taskId, prompt: remotePrompt },
            execution: {
              ...(remotePolicy ? { policy: remotePolicy } : {}),
              mode: "orchestrated",
              executionFingerprint: remoteExecutionSpec.executionFingerprint,
              runtimeAdapter: remoteExecutionSpec.runtimeAdapter,
              ...(remoteExecutionSpec.deploymentRef
                ? { deploymentRef: remoteExecutionSpec.deploymentRef }
                : {}),
              ...(remoteExecutionSpec.credential?.profileRef
                ? { credentialProfileRef: remoteExecutionSpec.credential.profileRef }
                : {}),
              hostRef: target.hostRef,
              // The role the binding asked for; the model it resolved to is
              // the binding ref the worker checks against what it serves.
              modelRole: memberTarget?.modelRole ?? "primary",
              modelBindingRef: remoteExecutionSpec.modelBindings.primary,
              requiredCapabilities: remoteExecutionSpec.capabilities.effective,
              requiredSandboxCapabilities: remotePolicy?.sandboxRequired ? ["filesystem"] : [],
            },
            ...(teamCtx.team.config.resourcePolicy?.maxTokens
              ? { budget: { maxTokens: teamCtx.team.config.resourcePolicy.maxTokens } }
              : {}),
            resources: [{ kind: "repository", ref: repositoryRef }],
            createdAt: new Date().toISOString(),
          },
          target: {
            hostRef: target.hostRef,
            capabilities: target.manifest.hardCapabilities as never,
            localCredentialProfileRefs: target.manifest.credentialProfileRefs,
          },
          requiredCapabilities: remoteExecutionSpec.capabilities.effective,
          leaseHeld: true,
        }).envelope
        await projectAgentTeamChildLifecycle({
          sourceRun,
          childRunId: activeDispatch.childRunId,
          taskId: args.taskId,
          state: "started",
          sourceEventId: `agent-team:${teamCtx.runId}:${leaseId}:started`,
        })
        let lastRemoteEventId = recoverySessionId ? claimed.lastRemoteEventId : undefined
        let projectedRemoteSessionId = claimed.remoteSessionId
        let remoteActive = true
        let fleetProjection = Promise.resolve()
        const { projectManagedFleetSession } =
          await import("@/lib/fleet/managed-session-projection")
        const projectFleet = async (status: import("@/lib/fleet/types").FleetStatus) => {
          if (!projectedRemoteSessionId) return
          const projection = {
            sessionId: projectedRemoteSessionId,
            hostRef: target.hostRef,
            status,
            agentTeamId: teamCtx.teamId,
            agentTeamRunId: teamCtx.runId,
            agentTeamChildRunId: activeDispatch.childRunId,
            executionRunId: agentTeamExecutionRunId(teamCtx.runId),
            projectName: teamCtx.team.name,
            startedAt: claimed.startedAt,
          }
          fleetProjection = fleetProjection.then(async () => {
            if (status === "working" && (!remoteActive || controlRequested)) return
            await projectManagedFleetSession(projection).catch(() => undefined)
          })
          await fleetProjection
        }
        const leaseController = new AbortController()
        let renew: ReturnType<typeof setInterval> | undefined
        let renewal: Promise<void> | undefined
        let controlOperation: Promise<unknown> | undefined
        let controlRequested = false
        let controlSettled = false
        let disposalConfirmed = false
        const recordCompletionProof = async (
          proof: import("@cognia/agent-orchestration").StopProof
        ) => {
          if (disposalConfirmed || proof.kind !== "ack" || proof.epoch !== dispatchEpoch) return
          await activeDispatch.recordRemoteDisposal(proof)
          disposalConfirmed = true
        }
        let remoteTurnCompleted = false
        const leaseTtlMs = claimed.leaseTtlMs ?? 60_000
        const startRenewing = (control: RemoteWorkerTurnControl) => {
          renew = setInterval(() => {
            if (renewal || leaseController.signal.aborted || controlSettled || remoteTurnCompleted)
              return
            const sentAt = Date.now()
            renewal = (async () => {
              try {
                const ok = await renewAgentTeamDispatchLease(
                  activeDispatch.childRunId,
                  leaseId,
                  sentAt,
                  leaseTtlMs,
                  dispatchEpoch
                )
                if (!ok) throw new Error("Remote dispatch lease was lost")
                if (remoteTurnCompleted) return
                if (claimed.fenceCapable) {
                  if (!control.renew) throw new Error("Remote worker lease renewal unavailable")
                  await control.renew({
                    childRunId: activeDispatch.childRunId,
                    dispatchEpoch,
                    lastRenewalSentAt: sentAt,
                    leaseTtlMs,
                  })
                }
              } catch (error) {
                // Preserve the order in which loss and turn completion were
                // observed. A late refusal after cleanup cannot erase a result.
                if (!remoteTurnCompleted) leaseController.abort(error)
              }
            })().finally(() => {
              renewal = undefined
            })
          }, 20_000)
        }
        try {
          combinedSignal.throwIfAborted()
          const outcome = await remoteRuntime.run({
            hostRef: target.hostRef,
            handoff,
            commandId: leaseId,
            dispatchEpoch,
            placementRequirements,
            ...(claimed.fenceCapable
              ? {
                  fence: {
                    childRunId: activeDispatch.childRunId,
                    dispatchEpoch,
                    lastRenewalSentAt: claimed.lastRenewalSentAt ?? leaseClaimedAt,
                    leaseTtlMs,
                  },
                }
              : {}),
            ...(recoverySessionId ? { recoverySessionId } : {}),
            ...(lastRemoteEventId ? { lastRemoteEventId } : {}),
            prompt: remotePrompt,
            ...(maxSteps ? { maxSteps } : {}),
            signal: AbortSignal.any([dispatchLifetimeSignal, leaseController.signal]),
            onTurnCompleted: () => {
              remoteTurnCompleted = true
              if (renew) clearInterval(renew)
            },
            onDisposalProof: recordCompletionProof,
            onSession: async (remoteSessionId) => {
              combinedSignal.throwIfAborted()
              projectedRemoteSessionId = remoteSessionId
              await projectCurrent(async () => {
                await updateAgentTeamChildRun(activeDispatch.childRunId, {
                  remoteSessionId,
                  sessionId: remoteSessionId,
                  // A fresh session has its own event sequence. Keep the DB
                  // CAS cursor aligned with the new stream, under this epoch.
                  ...(!recoverySessionId ? { lastRemoteEventId: undefined } : {}),
                  updatedAt: Date.now(),
                })
              })
              await projectFleet("working")
            },
            onControl: async (control) => {
              combinedSignal.throwIfAborted()
              const recordDisposal = async (
                proof: import("@cognia/agent-orchestration").StopProof
              ) => {
                await activeDispatch.recordRemoteDisposal(proof)
                disposalConfirmed = true
              }
              const durableControl = remoteTurnControl(control, leaseId, {
                checkpointPause: () => activeDispatch.checkpointPause(),
                recordRemoteDisposal: recordDisposal,
              })
              await activeDispatch.attachControl({
                ...durableControl,
                pause: () => {
                  controlRequested = true
                  controlOperation = (async () => {
                    const safe = await durableControl.pause?.()
                    controlSettled = true
                    await projectFleet("waiting-input")
                    return safe
                  })()
                  return controlOperation as Promise<boolean>
                },
                terminate: () => {
                  controlRequested = true
                  controlOperation = (async () => {
                    try {
                      const proof = await durableControl.terminate?.()
                      if (proof?.kind === "ack") await recordDisposal(proof)
                      await projectFleet(proof ? "ended" : "waiting-input")
                      return proof
                    } catch (error) {
                      await projectFleet("waiting-input")
                      throw error
                    } finally {
                      controlSettled = true
                    }
                  })()
                  return controlOperation as ReturnType<
                    NonNullable<typeof durableControl.terminate>
                  >
                },
              })
              combinedSignal.throwIfAborted()
              startRenewing(control)
            },
            onEvent: async (envelope) => {
              const safeEnvelope = redactText(JSON.stringify(envelope)).redacted
              if (!hasNoLeakingPii(safeEnvelope))
                throw new Error("Remote event failed the PII gate")
              const advanced = await advanceAgentTeamRemoteEvent(
                activeDispatch.childRunId,
                lastRemoteEventId,
                envelope.eventId,
                Date.now(),
                {
                  runId: teamCtx.runId,
                  event: JSON.parse(safeEnvelope),
                },
                dispatchEpoch
              )
              if (!advanced) return
              lastRemoteEventId = envelope.eventId
              await projectRemoteAgentTeamEvent({
                sourceRun,
                childRunId: activeDispatch.childRunId,
                taskId: args.taskId,
                hostRef: target.hostRef,
                envelope,
              })
              if (!controlRequested) await projectFleet("working")
              const event = envelope.event
              if (event.kind === "text-delta" && typeof event.delta === "string") {
                onTurnCapture?.({ type: "text-delta", delta: event.delta })
              } else if (event.kind === "thinking-delta" && typeof event.delta === "string") {
                onTurnCapture?.({ type: "thinking-delta", delta: event.delta })
              } else if (event.kind === "tool-call" && typeof event.toolName === "string") {
                onTurnCapture?.({
                  type: "tool-call",
                  toolName: event.toolName,
                  input:
                    event.input && typeof event.input === "object"
                      ? (event.input as Record<string, unknown>)
                      : {},
                  ...(typeof event.toolCallId === "string" ? { id: event.toolCallId } : {}),
                })
              } else if (event.kind === "tool-result" && typeof event.toolName === "string") {
                onTurnCapture?.({
                  type: "tool-result",
                  toolName: event.toolName,
                  result: event.result,
                  ...(typeof event.toolCallId === "string" ? { id: event.toolCallId } : {}),
                  ...(typeof event.isError === "boolean" ? { isError: event.isError } : {}),
                })
              }
            },
          })
          remoteTurnCompleted = outcome.status === "completed"
          if (renew) clearInterval(renew)
          // A current-epoch receipt is evidence even if the lease then lost
          // the race, so it is recorded before the lease check.
          if (outcome.disposalProof) await recordCompletionProof(outcome.disposalProof)
          await renewal
          leaseController.signal.throwIfAborted()
          await controlOperation?.catch(() => undefined)
          if (controlRequested)
            throw new DOMException("Remote child control requested", "AbortError")
          // The worker finished its turn but is still holding an unresolved
          // permission or elicitation. That is `needs_input`, not a failure, and
          // it now travels as an explicit flag rather than as the unreachable
          // `requires_action` turn status this used to branch on (ADR-0142).
          if (outcome.recoveryRequired === true) {
            await projectFleet("waiting-input")
            await projectCurrent(async () => {
              await updateAgentTeamChildRun(activeDispatch.childRunId, {
                status: "needs_input",
                waitingReason: "recovery_required",
                updatedAt: Date.now(),
              })
            })
            await projectAgentTeamChildLifecycle({
              sourceRun,
              childRunId: activeDispatch.childRunId,
              taskId: args.taskId,
              state: "recovery_required",
              sourceEventId: `agent-team:${teamCtx.runId}:${leaseId}:recovery-required`,
            })
            throw new Error("Remote worker requires governed operator action")
          }
          if (outcome.status !== "completed") {
            await projectAgentTeamChildLifecycle({
              sourceRun,
              childRunId: activeDispatch.childRunId,
              taskId: args.taskId,
              state: "failed",
              sourceEventId: `agent-team:${teamCtx.runId}:${leaseId}:${outcome.status}`,
            })
            throw new Error(
              typeof outcome.result.error === "object" && outcome.result.error
                ? JSON.stringify(outcome.result.error)
                : `Remote worker turn ${outcome.status}`
            )
          }
          await projectAgentTeamChildLifecycle({
            sourceRun,
            childRunId: activeDispatch.childRunId,
            taskId: args.taskId,
            state: "completed",
            sourceEventId: `agent-team:${teamCtx.runId}:${leaseId}:completed`,
          })
          await projectFleet(disposalConfirmed ? "ended" : "waiting-input")
          // The worker's result is untyped JSON from another process: its usage
          // is validated here, and only the model it reports having run is
          // evidence of what served the turn (the spec's binding is a request).
          const usage = normalizeTeammateUsage(outcome.result.usage)
          const reportedModel =
            typeof outcome.result.model === "string" && outcome.result.model.trim()
              ? outcome.result.model.trim()
              : undefined
          return {
            text: outcome.result.text ?? "",
            ...(usage ? { usage } : {}),
            billing: {
              kind: "priced",
              ...(reportedModel ? { servedBy: { modelId: reportedModel } } : {}),
            },
          }
        } catch (error) {
          remoteActive = false
          await controlOperation?.catch(() => undefined)
          try {
            await activeDispatch.recordRemoteControlLoss(error)
            // The worker started nothing under this lease, which only a
            // checkpoint lets the next placement rely on.
            if (error instanceof RemoteWorkerWaitingError) await activeDispatch.checkpointPause()
          } finally {
            await projectFleet(disposalConfirmed ? "ended" : "waiting-input")
          }
          throw error
        } finally {
          remoteActive = false
          if (renew) clearInterval(renew)
        }
      }
      // Durable-v2 routes through the run-scoped environment adapter, whose
      // local implementation is backed by the same Registry controller.
      const taskWorkspaceRoot = dispatchWorkingDir
      if (activeDispatch && taskWorkspaceRoot) {
        const environment = teamCtx.durableEnvironment
        if (!environment) {
          throw new Error("Durable AgentTeam run is missing its prepared execution environment")
        }
        let prepared = environment.preparedByRepository.get(durableRepositoryId)
        if (!prepared) {
          prepared = await environment.adapter.prepare(
            environment.profile,
            taskWorkspaceRoot,
            {
              executionRunId: teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}`,
            },
            combinedSignal
          )
          environment.preparedByRepository.set(durableRepositoryId, prepared)
        }
        durableEnvironmentSession = await environment.adapter.openChild({
          runId: teamCtx.runId,
          childRunId: activeDispatch.childRunId,
          taskId: args.taskId,
          teammateId: teammate.id,
          repositoryPath: taskWorkspaceRoot,
          profile: prepared,
          signal: combinedSignal,
        })
        activeDispatch.attachEnvironment(environment.adapter)
        taskWorkspaceExecutionRoot = durableEnvironmentSession.executionRoot
        taskWorkspaceAdditionalRoots = [...(durableEnvironmentSession.additionalAliases ?? [])]
        await activeDispatch.setWorkspace({
          workspacePath: durableEnvironmentSession.executionRoot,
          ...(durableEnvironmentSession.branch ? { branch: durableEnvironmentSession.branch } : {}),
        })
      } else if (taskWorkspaceRoot && channel !== "text") {
        if (!teamCtx.workspaceController) {
          throw new Error("Agent Team writable execution requires a Registry workspace controller")
        }
        const lease = await teamCtx.workspaceController.openDispatch({
          taskId: args.taskId,
          teammateId: teammate.id,
          repositoryId: durableRepositoryId,
          ...(args.workspaceKey ? { workspaceKey: args.workspaceKey } : {}),
          traceId: activeSpan.traceId,
          traceSpanId: activeSpan.spanId,
        })
        taskWorkspaceLease = lease
        taskWorkspaceExecutionRoot = lease.primaryAlias
        taskWorkspaceAdditionalRoots = [...lease.additionalAliases]
        await activeDispatch?.setWorkspace({
          workspacePath: lease.primaryAlias,
        })
      }
      const executionRoot = taskWorkspaceExecutionRoot ?? dispatchWorkingDir
      // A member of a run in a lightweight SSH workspace is bound to its own
      // worktree on the host, which the run's folder trust covers; a plan's
      // teammate, which has no worktree, to the conversation's folder.
      const memberRemoteWorkspace: SessionSshWorkspaceBinding | undefined = teamCtx.remoteWorkspace
        ? taskWorkspaceExecutionRoot
          ? {
              kind: "ssh",
              profileId: teamCtx.remoteWorkspace.binding.profileId,
              remoteRoot: taskWorkspaceExecutionRoot,
            }
          : teamCtx.remoteWorkspace.binding
        : undefined
      // A member configured with a Router + Fusion action answers with a
      // fusion run instead of a model turn on any channel (ADR-0188 D3/D21).
      // `runMemberFusionTurn` returns null after one property read for every
      // teammate on `auto` — which is all of them by default — and while
      // Router + Fusion is switched off, so the channels below are untouched.
      await activeDispatch?.startLocalExecution()
      combinedSignal.throwIfAborted()
      // The member-fusion adapter intentionally carries only its parent run.
      // Bind its approval surface here, where the actual child attempt is owned.
      const fusionBinding =
        activeDispatch && teammate.config?.fusionAction === "delegate"
          ? { childRunId: activeDispatch.childRunId, dispatchEpoch: activeDispatch.dispatchEpoch }
          : undefined
      const memberFusion = await runMemberFusionTurn({
        runId: teamCtx.runId,
        teammate,
        taskId: args.taskId,
        prompt: promptText,
        systemPrompt,
        ...(teamCtx.team.projectId ? { projectId: teamCtx.team.projectId } : {}),
        ...(executionRoot ? { workingDir: executionRoot } : {}),
        signal: combinedSignal,
        ...(onTurnCapture ? { onCapture: onTurnCapture } : {}),
        ...(fusionBinding
          ? {
              loadHost: async () => {
                const { loadRouterFusionHost } =
                  await import("@/lib/router-fusion/gate/load-engine")
                const host = await loadRouterFusionHost()
                return {
                  ...host,
                  runAgentsWorkflowsFusion: (input) =>
                    host.runAgentsWorkflowsFusion(input, {
                      approvals: {
                        async raise(approval) {
                          const [
                            { createRunInterrupt },
                            { getExecutionRun },
                            { fusionApprovalInterrupt },
                          ] = await Promise.all([
                            import("@/lib/execution/run-control"),
                            import("@/lib/db/execution-runs"),
                            import("@/lib/router-fusion/db/outbox-appliers"),
                          ])
                          const parent = await getExecutionRun(approval.parentExecutionRunId)
                          if (
                            !parent ||
                            ["completed", "failed", "cancelled"].includes(parent.status)
                          )
                            return false
                          try {
                            await createRunInterrupt({
                              ...fusionApprovalInterrupt({
                                executionRunId: approval.parentExecutionRunId,
                                fusionRunId: approval.fusionRunId,
                                approvalId: approval.approval.approvalId,
                                kind: approval.approval.kind,
                                requestDigest: approval.approval.requestDigest,
                                revision: approval.approval.revision,
                                logicalStepId: approval.approval.logicalStepId,
                                summary: { ...approval.approval.summary },
                                expiresAt: approval.expiresAt,
                                createdAt: Date.now(),
                                projectId: approval.projectId,
                              }),
                              ...fusionBinding,
                            })
                          } catch (error) {
                            const { getDb } = await import("@/lib/db/schema")
                            const row = await getDb().executionRunInterrupts.get(
                              approval.approval.approvalId
                            )
                            if (
                              row?.runId !== approval.parentExecutionRunId ||
                              row.childRunId !== fusionBinding.childRunId ||
                              row.dispatchEpoch !== fusionBinding.dispatchEpoch
                            )
                              throw error
                          }
                          return true
                        },
                        async withdraw(approval) {
                          const { expireRunInterruptFromSource } =
                            await import("@/lib/execution/run-control")
                          await expireRunInterruptFromSource(
                            approval.parentExecutionRunId,
                            approval.approvalId
                          )
                        },
                      },
                    }),
                }
              },
            }
          : {}),
      })
      if (memberFusion) {
        // An answered Fusion outcome is a terminal result. A rejection has
        // no drain guarantee and deliberately supplies no stop proof.
        activeDispatch?.trackLocalStop?.(Promise.resolve())
        return memberFusion
      }
      combinedSignal.throwIfAborted()
      if (channel === "external" && externalAgentId) {
        const { getAgentTeamChildRun } = await import("@/lib/db/agent-team-runtime")
        const { parseGatewaySessionId } =
          await import("@/lib/ai/agent/external/config/gateway-task")
        const retained = activeDispatch
          ? await getAgentTeamChildRun(activeDispatch.childRunId)
          : undefined
        const retainedSessionId =
          retained?.sessionId && parseGatewaySessionId(retained.sessionId)
            ? retained.sessionId
            : undefined
        let runtimeVisibilityDigest: string | undefined
        gatewayBooksCalls = true
        return runExternalBacked(
          teamCtx,
          teammate,
          resolvedCaps,
          externalAgentId,
          promptText,
          systemPrompt,
          combinedSignal,
          onTurnCapture,
          executionRoot,
          // An external agent runs its own models: only the member's native
          // model id reaches it. A budget alias (`fast`) is a Cognia routing
          // name the agent cannot resolve.
          teammate.config?.model,
          retainedSessionId,
          activeDispatch
            ? async (sessionId) => {
                const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
                const { isKnownLocalExternalAgentProcess } =
                  await import("@/lib/ai/agent/external/agent-transport")
                const manager = getExternalAgentManager()
                const config = manager.getAgent(externalAgentId)?.config
                const task = parseGatewaySessionId(sessionId)
                const processId = task ? `gateway-task-${task.taskId}` : externalAgentId
                const processOwned =
                  config?.transport === "stdio" &&
                  ["acp", "codex-app-server"].includes(config.protocol) &&
                  Boolean(config.process?.command) &&
                  !config.network?.endpoint &&
                  isKnownLocalExternalAgentProcess(processId)
                return activeDispatch.attachControl(
                  externalSessionControl(manager, externalAgentId, sessionId, activeDispatch),
                  sessionId,
                  processOwned ? "external-process" : "unconfirmed",
                  runtimeVisibilityDigest
                )
              }
            : undefined,
          activeDispatch ? () => activeDispatch.trackLocalStop(Promise.resolve()) : undefined,
          activeDispatch
            ? { childRunId: activeDispatch.childRunId, dispatchEpoch: activeDispatch.dispatchEpoch }
            : undefined,
          retained?.personalVisibilityDigest,
          (digest) => {
            runtimeVisibilityDigest = digest
          },
          taskWorkspaceAdditionalRoots,
          memberEffort,
          args.taskId,
          turnMeter
        )
      }
      // A tool call is a side effect the turn cannot take back: once one ran, a
      // rate limit fails the turn rather than re-running it elsewhere.
      let toolActivity = false
      const markToolActivity = (event: CaptureStreamEvent) => {
        if (event.type === "tool-call" || event.type === "tool-result") toolActivity = true
      }
      const trackedCapture = (event: CaptureStreamEvent) => {
        markToolActivity(event)
        onTurnCapture?.(event)
      }
      /**
       * After a rate limit on a pool-picked deployment, bench it and move the
       * turn to the next candidate on the same engine. Never for a pinned
       * deployment, after a tool call, or once the turn is cancelled.
       */
      const rotateLocalPool = (error: unknown, tried: Set<string>): boolean => {
        const current = memberTarget
        if (!current?.pool || !current.deploymentRef || toolActivity || combinedSignal.aborted)
          return false
        const message = error instanceof Error ? error.message : String(error)
        const info = classifyProviderErrorInfo(message)
        if (info.errorClass !== "rate-limit") return false
        coolDownDeployment(current.deploymentRef, info.retryAfterMs)
        tried.add(current.deploymentRef)
        const engine = frozenExecutionSpec?.runtimeAdapter
        let next: ReturnType<typeof resolveMemberExecutionTarget>
        try {
          next = resolveMemberExecutionTarget({
            selection: initialSelection,
            binding,
            deployments: deploymentProfiles,
            catalog: catalog ?? teammateModelCatalog(null),
            exclude: tried,
            ...(providerAvailable ? { providerAvailable } : {}),
            ...(engine === "claude-agent-sdk" || engine === "ai-sdk"
              ? {
                  acceptsProvider: (provider: string) =>
                    defaultEngineForProvider(provider) === engine,
                }
              : {}),
          })
        } catch {
          // Every remaining candidate is cooling down: the original rate limit stands.
          return false
        }
        if (!next.ok || !next.target.deploymentRef) return false
        recordEvent(activeSpan.spanId, {
          name: "squad.pool.rotate",
          at: Date.now(),
          attributes: { from: current.deploymentRef, to: next.target.deploymentRef },
        })
        memberTarget = next.target
        member.selection = selectionFromTarget(next.target, member.selection)
        return true
      }
      const runLocalRail = async (): Promise<TeammateTurnOutcome> => {
        if (channel === "sidecar") {
          return runToolEnabled(
            teamCtx,
            teammate,
            resolvedCaps,
            promptText,
            systemPrompt,
            modelHint,
            combinedSignal,
            // Progress streaming off still needs tool activity seen when a pool
            // may rotate the turn.
            onTurnCapture || memberTarget?.pool ? trackedCapture : undefined,
            maxSteps,
            executionRoot,
            activeSpan.spanId,
            activeDispatch
              ? async (sessionId, personalVisibilityDigest) =>
                  activeDispatch.attachControl(
                    sidecarSessionControl(
                      {
                        steerSession: async (id, message, sourceMessageId) =>
                          (await import("@/lib/ai/agent/execution/sidecar-client")).steerSession(
                            id,
                            message,
                            sourceMessageId
                          ),
                        interruptSession: async (id) =>
                          (
                            await import("@/lib/ai/agent/execution/sidecar-client")
                          ).interruptSession(id),
                        closeSession: async (id) =>
                          (await import("@/lib/ai/agent/execution/sidecar-client")).closeSession(
                            id
                          ),
                      },
                      sessionId
                    ),
                    sessionId,
                    undefined,
                    personalVisibilityDigest
                  )
              : undefined,
            args.taskKind,
            baseAgent,
            activeDispatch?.trackLocalStop,
            activeDispatch
              ? (sessionId) => {
                  void activeDispatch.bindLocalSidecarSession(sessionId).catch(() => undefined)
                }
              : undefined,
            activeDispatch
              ? {
                  childRunId: activeDispatch.childRunId,
                  dispatchEpoch: activeDispatch.dispatchEpoch,
                }
              : undefined,
            taskWorkspaceAdditionalRoots,
            memberRemoteWorkspace,
            member,
            args.taskId,
            turnMeter
          )
        }

        // Twin-backed teammate on the text-only channel (web/mobile): executeAgent
        // bypasses resolveSendOptions, so pre-inject the twin's persona + per-task RAG.
        let textSystemPrompt = systemPrompt
        if (teammate.config?.twinId) {
          const injected = await applyTeammateTwinContext({
            actorName: teammate.name,
            baseSystemPrompt: systemPrompt,
            userPrompt: promptText,
            twinId: teammate.config.twinId,
            ...(teammate.config.twinSettings ? { twinSettings: teammate.config.twinSettings } : {}),
            ...(teamCtx.twinDeps ? { twinDeps: teamCtx.twinDeps } : {}),
            source: "team",
            personalContext: {
              executionRunId: teamCtx.personalExecutionRunId ?? `execution:team:${teamCtx.runId}`,
            },
          })
          textSystemPrompt = injected.systemPrompt
        }
        return runTextOnly(
          teamCtx,
          promptText,
          textSystemPrompt,
          modelHint,
          combinedSignal,
          maxSteps,
          teamCtx.knowledgeAccess,
          activeDispatch ? () => activeDispatch.trackLocalStop?.(Promise.resolve()) : undefined,
          memberRemoteWorkspace,
          member,
          // Should the host pick a tool rail, a pool rotation must see its tools.
          memberTarget?.pool ? markToolActivity : undefined,
          turnMeter
        )
      }
      // The local rails, retried on the pool's next deployment after a rate
      // limit that committed nothing (`rotateLocalPool`).
      const tried = new Set<string>()
      for (;;) {
        toolActivity = false
        try {
          return await runLocalRail()
        } catch (error) {
          if (!rotateLocalPool(error, tried)) throw error
        }
      }
    }
    const turn = durableDispatch
      ? await durableDispatch.run(executeTurn, combinedSignal, { deferExecutionStart: true })
      : await executeTurn()
    spentTurn = turn

    // The spend is booked as soon as the turn returns: a reply the checks
    // below reject, or a completion that fails, still cost what it cost. The
    // calls drew it from the budget as they ended; this settles the rest.
    const spent = turnMeter.settle(
      turn.usage,
      turn.billing.kind === "external" && turn.billing.payer === "cognia"
        ? "calls-are-complete"
        : undefined
    )
    // The money follows the evidence: the model that answered (never the
    // configured one), the agent's own figure, or the fusion ledger's booking.
    // An amount nobody can establish stays absent rather than a known zero.
    const turnCost = teammateTurnCost(turn)
    await durableDispatch?.recordSpend({
      ...(spent ? { tokens: spentTokens(spent) } : {}),
      ...(spent?.incomplete ? { incomplete: true } : {}),
      ...(turnCost?.known ? { costUsd: turnCost.costUsd } : {}),
    })
    // Shadow-write into the unified billing table so standalone team runs
    // (which otherwise only emit agent-trace spans) count toward Usage-tab
    // spend — unless another writer owns this turn's row (the gateway, the
    // fusion ledger). Keyed by the durable child, so a revision of the same
    // task books its own row instead of overwriting the first attempt's, and
    // a redelivered attempt overwrites its own.
    // Fire-and-forget — never let the billing mirror fail the turn.
    bookTurn(turn)

    const text = (turn.text ?? "").toString()
    const trimmed = text.trim()

    if (args.validateOutput !== false) {
      if (trimmed.length === 0) throw new Error("EMPTY_OUTPUT: teammate returned empty response")
      const minChars = args.minOutputChars ?? teamCtx.team.config?.minOutputChars ?? 0
      if (minChars > 0 && trimmed.length < minChars) {
        throw new Error(
          `EMPTY_OUTPUT: output below minOutputChars=${minChars} (got ${trimmed.length})`
        )
      }
    }

    if (taskWorkspaceLease) taskWorkspaceChanges = await taskWorkspaceLease.settle("ready")
    if (taskWorkspaceLease) {
      teamCtx.workspaceController?.recordDispatchResult(taskWorkspaceLease.bundleTurnId, {
        ok: true,
        output: text,
      })
    }
    if (durableEnvironmentSession && teamCtx.durableEnvironment) {
      taskWorkspaceChanges = await settleDurableEnvironment("ready", true)
      // The run's reconcile integrates or promotes only what succeeded.
      teamCtx.workspaceController?.recordChildResult(activeDispatch.childRunId, {
        ok: true,
        output: text,
      })
    }
    await durableDispatch?.complete({
      text,
      workspaceRevision: await workspaceEvidenceRevision(taskWorkspaceChanges as ResourceChange[]),
      ...(spent ? { usage: spentTokens(spent) } : {}),
      ...(taskWorkspaceChanges.length > 0
        ? { diffContent: JSON.stringify(taskWorkspaceChanges) }
        : {}),
      ...(environmentEvidence && environmentEvidence.length > 0 ? { environmentEvidence } : {}),
    })
    await settleRemoteDispatch()
    teamCtx.pool.recordSuccess(teammate.id)
    if (args.recordToStore) {
      teamCtx.storeWriter.addMessage({
        teamId: teamCtx.teamId,
        senderId: teammate.id,
        type: "result_share",
        content: text.length > 1200 ? `${text.slice(0, 1199)}…` : text,
        taskId: args.taskId,
      })
      // Blocking lead review (ADR-0071) owns the terminal status when it is on:
      // a dispatch that finished is NOT accepted yet, it is awaiting review, and
      // the review node writes `completed` / `review` / `failed` once it knows.
      // Writing `completed` here would make the board claim work is done while it
      // is still under review — and flip completed → failed when the lead rejects
      // it. The task stays `in_progress`, which is both true and the board's
      // runtime-owned column, so no one can hand-move it mid-review.
      if (!isTaskReviewEnabled(teamCtx.team?.config)) {
        // Acceptance gate (opt-in): route auto-success through the board's
        // human-owned `review` column instead of jumping straight to `completed`.
        // Board acceptance only — the wave runner's in-memory doneIds still
        // unblocks dependents, so this never stalls the run itself.
        const requireReview =
          teamCtx.team?.config?.governancePolicy?.approval?.requireResultReview === true
        const projectSuccess = () => {
          if (teamCtx.storeWriter.getTaskStatus?.(teamCtx.teamId, args.taskId) === "cancelled")
            return
          teamCtx.storeWriter.setTaskStatus(
            args.taskId,
            requireReview ? "review" : "completed",
            text
          )
        }
        if (durableDispatch) await durableDispatch.projectIfCurrent(projectSuccess)
      }
    }
    const responseModel = teammateResponseModel(turn.billing)
    endSpan(span.spanId, {
      ...(turn.usage ? { usage: teammateSpanUsage(turn.usage) } : {}),
      ...(responseModel ? { responseModel } : {}),
      outputPreview: (turn.text ?? "").slice(0, 200),
    })
    reporter?.finalize("done")
    release("success")

    return {
      text: await visibleTeamDerivedText(teamCtx, text, `teammate-result:${args.taskId}`),
      teammateId: teammate.id,
      teammateName: teammate.name,
      ...(turn.usage ? { usage: turn.usage } : {}),
      channel,
      ...(degradedReason ? { degradedReason } : {}),
    }
  } catch (err) {
    // A run in a lightweight SSH workspace whose host went away, can no longer
    // be vouched for, or whose folder became restricted waits for it: the
    // child goes back to the queue and the run parks with the reason.
    const sshWait = teamCtx.remoteWorkspace
      ? (await import("../workspace/ssh-workspace-controller")).sshSquadWaitReason(err)
      : null
    const waiting = err instanceof RemoteWorkerWaitingError || sshWait !== null
    // A turn that failed or was stopped still made the calls it made.
    const spent = spentTurn ? undefined : meter?.settle()
    if (spent) {
      await durableDispatch
        ?.recordSpend({
          tokens: spentTokens(spent),
          ...(spent.incomplete ? { incomplete: true } : {}),
        })
        .catch(() => undefined)
      if (!gatewayBooksCalls) {
        bookTurn({ usage: spent, billing: { kind: "priced", servedBy: meter?.servedBy() } })
      }
    }
    const cleanup = await Promise.allSettled([
      err instanceof RemoteWorkerWaitingError
        ? durableDispatch?.wait(err.waitingReason, err.hostRef)
        : sshWait
          ? durableDispatch?.wait(sshWait)
          : durableDispatch?.fail(err),
      settleRemoteDispatch(),
      settleDurableEnvironment(
        err instanceof Error && err.name === "AbortError" ? "cancelled" : "failed"
      ),
      taskWorkspaceLease?.settle(
        err instanceof Error && err.name === "AbortError" ? "cancelled" : "failed"
      ),
    ])
    const cleanupErrors = cleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : []
    )
    if (taskWorkspaceLease) {
      teamCtx.workspaceController?.recordDispatchResult(taskWorkspaceLease.bundleTurnId, {
        ok: false,
      })
    }
    if (durableDispatch && !waiting) {
      teamCtx.workspaceController?.recordChildResult(durableDispatch.childRunId, { ok: false })
    }
    if (sshWait) {
      // The recovery review offers to retry on the same host once it answers
      // (`ssh_host_*` / `ssh_workspace_untrusted` in `team-recovery.ts`).
      const { parkSquadRecovery } = await import("../squad/squad-lifecycle-runner")
      await parkSquadRecovery(teamCtx.runId, teamCtx.teamId, sshWait).catch(() => undefined)
    }
    if (!waiting) reporter?.finalize("failed")
    if (span) {
      // A turn that ran before the failure keeps its measured usage and model.
      const spentModel = spentTurn ? teammateResponseModel(spentTurn.billing) : undefined
      endSpan(span.spanId, {
        ...((spentTurn?.usage ?? spent)
          ? { usage: teammateSpanUsage((spentTurn?.usage ?? spent)!) }
          : {}),
        ...(spentModel ? { responseModel: spentModel } : {}),
        errorType: err instanceof Error ? err.name : "Error",
        errorMessage: err instanceof Error ? err.message : String(err),
      })
    }
    if (!waiting) {
      teamCtx.pool.recordFailure(teammate.id, err)
      budgetAccount?.recordFailure()
    }
    if (args.recordToStore && !waiting) {
      const projectFailure = () => {
        if (teamCtx.storeWriter.getTaskStatus?.(teamCtx.teamId, args.taskId) === "cancelled") return
        teamCtx.storeWriter.setTaskStatus(
          args.taskId,
          "failed",
          undefined,
          err instanceof Error ? err.message : String(err)
        )
      }
      if (durableDispatch) await durableDispatch.projectIfCurrent(projectFailure)
    }
    const original = err instanceof Error ? err : new Error(String(err))
    const error = cleanupErrors.length
      ? new AggregateError([original, ...cleanupErrors], original.message, { cause: original })
      : original
    // Rate-limit auto-resume: when the failure is a provider rate limit with a
    // known cooldown, schedule a single guarded "continue" nudge (additive — the
    // wave's existing error handling still runs). No-op when nudges are disabled
    // (controller absent) or the error isn't a rate limit.
    // A pool-picked deployment that hit a rate limit (remote, or after a tool
    // call made an in-turn move unsafe) sits out, so the next dispatch picks
    // another candidate.
    if (memberTarget?.pool && memberTarget.deploymentRef && !waiting) {
      const info = classifyProviderErrorInfo(error.message)
      if (info.errorClass === "rate-limit")
        coolDownDeployment(memberTarget.deploymentRef, info.retryAfterMs)
    }
    const cooldown = waiting ? undefined : parseRateLimitCooldown(error.message)
    if (cooldown && teamCtx.rateLimitResume) {
      teamCtx.rateLimitResume.onRateLimit({
        memberId: teammate.id,
        fingerprint: agendaFingerprint([{ id: args.taskId, status: "failed" }]),
        retryAfterMs: cooldown.retryAfterMs,
      })
    }
    release("failure", error)
    throw error
  } finally {
    turnOver?.()
    durableDispatch?.dispose?.()
  }
}
