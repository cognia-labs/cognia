"use client"

/**
 * External agent turn runner (`runExternalAgentTurn`) and host thread system
 * prompt resolver.
 *
 * Drives a single turn against an external agent runtime, bridging local tool
 * host entries, approvals, steering queues, paired stop controls, and behavior
 * telemetry.
 */
import type React from "react"
import type { EngineMode } from "@cognia/agent-contracts/engine-mode"
import { drainSteerVia, tryAutoModeDecision } from "./agent-chat-events"
import { maybeDrainBackgroundResults } from "./background-result-runtime"
import type { RunRecord } from "@/lib/ai/agent/external/runtimes/remote/run-record"
import { registerPairedExternalRunStop } from "@/lib/ai/agent/external/runtimes/remote/paired-run-stops"
import { assertPersonalContextReaders } from "./agent-chat-send-options"
import { behaviorTurnStartedAt, finishBehaviorTurn } from "./agent-chat-tool-hooks"
import { settleAttachedSessionTurn } from "@/lib/chat/attached-session"
import { drainSessionPeerMessages } from "@/lib/chat/session-peer-messaging"
import {
  buildPersonalAsideContext,
  chatHookCredentialContext,
  executePersonalExternalTurn,
  externalSessionVisibilityMatches,
  localChatRunAuthorization,
  resolveNativeTurnTarget,
  type ExternalTurnOmissions,
  type AgentChatSendCallOptions,
  type externalTurnPrompt,
} from "./agent-chat-turn-helpers"
import {
  applyInstantTitle,
  extractAssistantText,
  guardGoalTurn,
  settleGoalTurn,
  type SendFn,
} from "./agent-chat-turn-tasks"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import { driveInSessionPlanAfterTurn, haltInSessionPlanOnTurnFailure } from "./plan-turn-settle"
import { holdPersonSpawn, holdSpawnRun } from "@/lib/sandbox/spawn-placement-registry"
import { turnAgentStamp } from "@/lib/agent/composition/turn-agent-mode"
import {
  canonicalEventFromExternalEvent,
  captureEventFromCanonical,
} from "@/lib/ai/agent/execution/event-envelope"
import { externalAgentPresetIdOf } from "@/lib/ai/agent/external/config/preset-identity"
import {
  createTurnUsageTracker,
  isDeliveryUncertain,
  provesPromptAccepted,
} from "@cognia/agent-runtime-kit/turn-accumulator"
import { presetIdsSharingEcosystem } from "@/lib/agent-ecosystem/runtime-link"
import { isCogniaProjectedTool } from "@/lib/ai/agent/external/policy/tool-preapproval"
import type {
  RemoteAttachmentsWithheld,
  RemoteExternalAgentResult,
} from "@/lib/ai/agent/external/runtimes/remote/remote-execute"
import {
  externalAgentProviderId,
  externalAgentRouteKey,
  gatewayLinkParts,
  isGatewaySessionLink,
  rememberGatewaySession,
  resolveExternalAgentModelSelection,
} from "@/lib/ai/agent/external/session/session-models"
import { type TurnImagesWithheld } from "@/lib/ai/agent/external/session/turn-images"
import {
  classifyExternalTurnFailure,
  piPackageTurnFailure,
  planHaltCauseForCode,
} from "@/lib/ai/agent/external/turn-failure"
import {
  attachRunMetadataToLastAssistant,
  attachUsageToLastAssistant,
  buildCompletedRunMetadata,
  buildRoutingRunMetadata,
  type MessageRunMetadata,
  type MessageRunRouteStamp,
} from "@/lib/chat/message-run-metadata"
import { closeOpenToolParts } from "@/lib/chat/phantom-run"
import { steerMetaOf } from "@/lib/chat/steer"
import {
  isSessionOpen,
  markPendingSteersFailed,
  setSessionExternalLane,
} from "@/lib/chat/steer-runtime"
import {
  invalidateTranscriptRuntime,
  withTranscriptRuntimeLock,
  type TranscriptRuntimeFence,
} from "@/lib/chat/transcript/revision-events"
import { markTurnAdmission, turnMessageId } from "@/lib/chat/turn-admission"
import {
  externalAgentHandoffText,
  externalLaneMemory,
  unseenForeignTurns,
  withForeignTurnsContext,
} from "@/lib/chat/turn-route/history"
import { gateWorkbenchProviderPayload } from "@/lib/context-workbench/provider-payload"
import { captureDatabaseScope } from "@/lib/db/schema"
import { commitMessageDelta, listMessages, persistMessages } from "@/lib/db/messages"
import { advanceResourceAsideExternalSession } from "@/lib/db/resource-workbench-sessions"
import { recordExternalAgentUsage } from "@/lib/db/session-usage"
import { invalidateSessionHistory } from "@/lib/sync/session-history"
import { useSessionContextStore } from "@/stores/chat/session-context-store"
import {
  clearBranchSeed,
  freezeImportedSession,
  getSession,
  touchSession,
  updateEngineSession,
} from "@/lib/db/sessions"
import {
  externalLink,
  externalLinks,
  rewindableConversations,
  withExternalConversation,
  withRewindableConversation,
  withoutExternalLinks,
} from "@/lib/chat/engine-session"
import { planNativeRewind, withEngineEntry, type EngineEntry } from "@/lib/chat/native-rewind"
import { isCodexAppServerProtocol } from "@/lib/ai/agent/external/protocol-options"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { toDiagnostic } from "@/lib/diagnostics/to-diagnostic"
import {
  finishDirectChatExecutionRun,
  projectDirectChatCaptureEvent,
} from "@/lib/execution/direct-chat-run"
import { bindPersonalMessageRun } from "@/lib/execution/personal-marks"
import * as personalSinkHost from "@/lib/execution/personal-sink"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import { chatTurnPerformance } from "@/lib/perf/chat-turn-performance"
import { runtimeFailureSource } from "@/lib/perf/turn-failure-class"
import { outcomeMessage } from "@/lib/sandbox/environment-outcome-message"
import { partsHaveText } from "@/lib/chat/message-text"
import { dispatchChatError as dispatchPluginChatError } from "@/lib/plugin/messaging/agent-hook-dispatch"
import { SystemEvents, emitSystemBusEvent } from "@/lib/plugin/messaging/message-bus"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { externalTokenUsageToUsageInfo } from "@/lib/usage/usage-info"
import { useExternalAgentStore } from "@/stores/agent"
import {
  externalSessionLinkForSession,
  useAgentRuntimeStore,
} from "@/stores/agent/agent-runtime-store"
import { chooseSessionComposition, sessionComposition } from "@/lib/agent/session-runtime-choice"
import { selectVisibleMessages, useChatStore } from "@/stores/chat"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import {
  type ExternalAgentImageContent,
  type ExternalAgentResult,
} from "@cognia/plugin-contract/types/agent/external-agent"
import { isCapabilityUsable } from "@cognia/agent-config-types/external-agent-capability"
import { createDiagnostic, type CogniaDiagnostic } from "@cognia/diagnostics"
import type { UIMessage } from "ai"
import { type useTranslations } from "next-intl"
import { type AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import { type SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import { type SendOptions, type SendContent, type ChatSession } from "@cognia/agent-config-types"
import { type SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import { type RoutingDecision } from "@/lib/ai/agent/external/delegation-router"
import { type AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { type RendererToolHost } from "@/lib/ai/agent/external/session/renderer-tool-host"
import { loggers } from "@cognia/logging"
import { randomIdPart } from "@/lib/db/row-id"

const chatLog = loggers.chat

/** A renderer tool host lent to an external agent's session (ADR-0217). */
export interface ExternalToolHostEntry {
  host: RendererToolHost
  agentId: string
  nativeSessionId?: string
  launchContextSignature?: string
}

/**
 * What the external-agent lane reads from the send that routed to it. The
 * send pipeline decides the lane, builds the user turn and admits its run;
 * every value here is final by the time the lane starts, except the armed
 * branch owner, which the send's `disarmBranch` still clears unless the lane
 * lets go of it (`releaseArmedOwner`).
 */
export interface ExternalAgentTurnContext {
  store: typeof useChatStore
  tDiagnostics: ReturnType<typeof useTranslations<"diagnostics">>
  tPiPackages: ReturnType<typeof useTranslations<"plugins.piPackages">>
  warnUndeliveredAttachments: (
    recipient: "external" | "squad",
    report: {
      omitted: ExternalTurnOmissions
      withheld: readonly TurnImagesWithheld[]
      agent?: string | null
    },
    manifest: readonly AttachmentManifestEntry[] | undefined
  ) => void
  activeRef: React.RefObject<string | null>
  ownedContinuationRef: React.RefObject<SendFn | null>
  goalTurn?: {
    source: Pick<Goal, "id" | "generationId">
    sendRef: React.RefObject<SendFn | null>
    instruction?: Goal
  }
  externalGatewayAbortRef: React.RefObject<Map<string, AbortController>>
  externalTurnSettlementsRef: React.RefObject<Map<string, Promise<void>>>
  externalToolHostsRef: React.RefObject<Map<string, ExternalToolHostEntry>>
  releaseExternalToolHost: (sessionId: string) => Promise<void>
  registry: SessionCoalescingRegistry
  transcriptFenceRef: React.RefObject<TranscriptRuntimeFence | null>
  opts: SendOptions | undefined
  callOptions: AgentChatSendCallOptions | undefined
  sessionId: string
  disarmBranch: () => void
  claimReplyBranch: (replyId: string) => Record<string, unknown>
  rejectSend: (error?: unknown) => boolean
  session: ChatSession | undefined
  isSessionAside: boolean
  chatRunId: number
  executionRunId: string
  sendOptions: SendOptions
  turnManifest: AttachmentManifestEntry[] | undefined
  previousMessages: UIMessage[]
  userMsg: UIMessage
  recordStartedMode?: () => void
  skipAppend: boolean
  next: UIMessage[]
  displayContent: SendContent
  personalAsideRequiresRebuild: boolean
  personalAsideSourceDigest: string | undefined
  externalTurn: ReturnType<typeof externalTurnPrompt>
  executionContext: SessionExecutionContext | undefined
  routeStamp: MessageRunRouteStamp | undefined
  delegation: RoutingDecision | null
  turnRuntimeRef: AgentRuntimeRef | null
  routedExternalAgentId: string | undefined
  refuseTurn: (input: {
    diagnostic: CogniaDiagnostic
    cause?: unknown
    errorCode: string
    finishRun?: boolean
  }) => Promise<boolean>
  boundWorkspaceRoot: string | undefined
  /** Reads and clears the edit's armed branch owner, which `disarmBranch` also clears. */
  releaseArmedOwner: () => void
  /** Settles an accepted durable work submission (e.g. external background delivery) on turn exit. */
  settleDurableTurn?: (
    outcome: "completed" | "failed" | "cancelled",
    errorCode?: string
  ) => Promise<void>
}

/**
 * The external-agent lane of a chat send: a turn the composer pointed at an
 * external agent (manual), or a delegation rule routed to one, runs on that
 * agent's manager instead of the built-in sidecar. The optimistic user message
 * is already in the store; the assistant reply is appended from the manager's
 * result. Resolves as `send` does: true once the turn was accepted.
 */
export async function runExternalAgentTurn(ctx: ExternalAgentTurnContext): Promise<boolean> {
  // ADR-0269 §4 (ADR-0248): a person sending from this composer is waiting on
  // whatever start the turn causes, so it queues as theirs. An automated turn
  // (a coordinator thread, a background delivery) holds nothing: derived.
  const release =
    ctx.routedExternalAgentId && localChatRunAuthorization(ctx.callOptions)
      ? holdPersonSpawn(ctx.routedExternalAgentId)
      : undefined
  // ADR-0269 C8: a sandbox the turn starts files its receipt under this run.
  const releaseRun = ctx.routedExternalAgentId
    ? holdSpawnRun(ctx.routedExternalAgentId, ctx.executionRunId)
    : undefined
  try {
    return await runHeldExternalAgentTurn(ctx)
  } finally {
    release?.()
    releaseRun?.()
  }
}

async function runHeldExternalAgentTurn(ctx: ExternalAgentTurnContext): Promise<boolean> {
  const {
    store,
    tDiagnostics,
    tPiPackages,
    warnUndeliveredAttachments,
    activeRef,
    ownedContinuationRef,
    externalGatewayAbortRef,
    externalTurnSettlementsRef,
    externalToolHostsRef,
    releaseExternalToolHost,
    registry,
    transcriptFenceRef,
    opts,
    callOptions,
    sessionId,
    disarmBranch,
    claimReplyBranch,
    rejectSend,
    session,
    isSessionAside,
    chatRunId,
    executionRunId,
    sendOptions,
    turnManifest,
    previousMessages,
    userMsg,
    skipAppend,
    next,
    displayContent,
    personalAsideRequiresRebuild,
    personalAsideSourceDigest,
    externalTurn,
    executionContext,
    routeStamp,
    delegation,
    turnRuntimeRef,
    routedExternalAgentId,
    refuseTurn,
    boundWorkspaceRoot,
    releaseArmedOwner,
  } = ctx
  // A configuration the paired HOST owns, when the composer points at one
  // instead of at a locally configured agent. Only the manual lane can
  // select one — a delegation rule names a local agent by id, and there
  // is no rule syntax for "whatever the host is called this week".
  const hostSelection =
    turnRuntimeRef?.kind === "host"
      ? {
          configId: turnRuntimeRef.configId,
          revision: turnRuntimeRef.revision,
          lifecycleGeneration: turnRuntimeRef.lifecycleGeneration,
        }
      : null
  const extAgentId = routedExternalAgentId
  // Fail-closed backstop, not a reachable path. `turnRuntimeRef` is built
  // from the composer's ref (which names its target) or from a delegation
  // decision (`routeDelegation` refuses one with no `targetAgentId`), so
  // reaching here means the two disagreed. Refusing beats dispatching a
  // turn to nothing.
  if (!extAgentId) {
    // The optimistic user message is rolled back before the refusal:
    // nothing was sent, so it must not stay in the transcript.
    store.getState().replaceSessionMessages(sessionId, previousMessages)
    return await refuseTurn({
      errorCode: "external_agent_not_selected",
      finishRun: true,
      diagnostic: createDiagnostic("externalAgentNotSelected", {
        source: "external-agent",
        meta: { sessionId },
      }),
    })
  }
  // Record the lane this session's turn is actually on, so a follow-up
  // typed while it runs steers this agent rather than whatever the
  // composer's global runtime selector happens to say (see
  // `sessionExternalLane`). Cleared when the turn settles, in
  // `maybeDrainSteer`.
  setSessionExternalLane(sessionId, extAgentId)
  // Which models this agent runs this turn on: its own, or a Cognia
  // provider/model through the gateway. The conversation's explicit
  // per-agent choice (`externalAgentModels`), never the built-in lane's
  // the built-in model, provider and provider-account fields. Reading those as a
  // binding is what sent a Kimi turn through a Claude model left over
  // from a built-in turn. Resolved once, for both executors.
  //
  // The configuration's own default is known only for a LOCAL agent; a
  // Host-owned configuration's default is the Host's to apply, which an
  // omitted `cogniaModel` asks it to do.
  const modelSelection = resolveExternalAgentModelSelection({
    agentId: extAgentId,
    session,
    ...(hostSelection
      ? {}
      : { agentDefault: useExternalAgentStore.getState().agents[extAgentId]?.cogniaModel }),
    appDefaults: useSettingsStore.getState().settings,
  })
  const cogniaModel = modelSelection.cogniaModel
  const managedGatewayTask = !!cogniaModel || modelSelection.gatewayLink !== undefined
  // The agent's own models, on its own session. A Cognia route resumes
  // only the gateway task its binding names; a native one resumes the
  // agent's own session and never a gateway link.
  const nativeRoute = !managedGatewayTask
  // A session remembers its lane across reloads; the manager does not.
  // Registering the config with the manager happens when the user picks
  // the agent, so a restored session sent without touching the picker
  // reached `ExternalAgentManager.execute` with an id it had never been
  // given and died on the manager-internal "Agent not found: <id>".
  //
  const runProjectId = session?.projectId ?? executionContext?.projectId
  // Local lanes only. A host lane names a configuration the Host owns and
  // runs; there is no local adapter to register, and asking the local
  // store for it would answer `unknown-agent` for a perfectly good agent.
  if (turnRuntimeRef?.kind === "external") {
    const { ensureExternalAgentReady } = await import("@/lib/agent/ensure-external-agent-ready")
    // ADR-0182: a project run is readied WHERE its runtime environment
    // puts it — resolved first, refused before any process starts, and
    // restarted if the agent is running somewhere else. A session with
    // no project has nothing to resolve and connects as before.
    const readiness = await ensureExternalAgentReady(extAgentId, {
      deferConnect: managedGatewayTask,
      ...(runProjectId
        ? {
            environment: {
              projectId: runProjectId,
              ...(executionContext?.environment
                ? { environment: executionContext.environment }
                : {}),
              project: useProjectStore
                .getState()
                .projects.find((candidate) => candidate.id === runProjectId),
              executionRoot: boundWorkspaceRoot ?? executionContext?.projectRoot,
              ...(sendOptions.cwd ? { workingDirectory: sendOptions.cwd } : {}),
              surface: "interactive" as const,
            },
          }
        : {}),
    })
    if (!readiness.ok) {
      store.getState().replaceSessionMessages(sessionId, previousMessages)
      return await refuseTurn({
        errorCode: "external_agent_unavailable",
        finishRun: true,
        diagnostic: createDiagnostic(
          readiness.reason === "no-place" ? "runPlaceRefused" : "externalAgentNotReady",
          {
            source: "external-agent",
            message:
              readiness.reason === "unknown-agent"
                ? undefined
                : (readiness as { detail: string }).detail,
            meta: { sessionId, agentId: extAgentId },
          }
        ),
      })
    }
  }
  // The session's mode reaches the agent on every local turn, the main
  // conversation as much as an aside (ADR-0268 §8): before, only asides
  // passed it and a main Codex thread ran on the agent's configured default
  // whatever the chip said. A restricted workspace runs read-only and an
  // enforced outbound policy holds full access at `acceptEdits`, so the
  // agent's own calls stay under the rules the Claude Code rail applies. An
  // adapter that cannot attest the mode keeps its own default; `plan` is
  // always a hard ceiling. A host lane runs under the Host's own policy.
  let externalTurnPermission:
    | import("@/lib/ai/agent/external/policy/permission-ceiling").PermissionBoundExternalExecutionOptions
    | undefined
  let externalWorkspaceRestricted = false
  if (!hostSelection) {
    const [
      { getExternalAgentManager },
      { resolveExternalTurnPermission },
      { resolveWorkspaceTrustForSend },
      { readOutboundAuthorizationMode },
    ] = await Promise.all([
      import("@/lib/ai/agent/external/manager"),
      import("@/lib/ai/agent/external/policy/native-call-gate"),
      import("@/lib/workspace/trust-gate"),
      import("@/lib/policy/action-review/policy"),
    ])
    const manager = getExternalAgentManager()
    const agent = manager.getAgent(extAgentId)
    externalWorkspaceRestricted = (
      await resolveWorkspaceTrustForSend(
        runProjectId
          ? useProjectStore.getState().projects.find((candidate) => candidate.id === runProjectId)
          : null
      )
    ).restricted
    if (agent) {
      externalTurnPermission = resolveExternalTurnPermission({
        sessionMode: sendOptions.permissionMode,
        protocol: agent.config.protocol,
        capabilities: agent.capabilities,
        profile: manager.getAgentCapabilityProfile(extAgentId),
        workspaceRestricted: externalWorkspaceRestricted,
        outboundEnforced:
          readOutboundAuthorizationMode(useSettingsStore.getState().settings, "github") ===
          "enforce",
      })
    }
  }
  // The text sent to the external agent: the PII-filtered prompt when
  // delegated by rule, else the turn as `externalTurnPrompt` reads it —
  // the typed question, behind any attachment text, never the file alone.
  const externalSendText = delegation ? delegation.filteredPrompt : externalTurn.prompt
  // Badge metadata so the assistant bubble can show "delegated to <rule>".
  const delegatedMeta = delegation
    ? {
        delegatedTo: {
          agentId: extAgentId,
          ruleId: delegation.matchedRuleId,
          ruleName: delegation.matchedRuleName,
        },
      }
    : undefined

  // B3 — failure fallback. A rule-delegated turn that fails falls back to
  // the built-in (trusted, in-process) path when `chatFailurePolicy` is
  // "fallback"; under "strict" it surfaces the error like a manual run.
  const chatFailurePolicy = useExternalAgentStore.getState().chatFailurePolicy
  /**
   * Take down every decision surface this session's external agent owns.
   *
   * One helper for two call sites that must NOT be collapsed into one:
   * the `finally` below runs after the whole turn, but the failure path
   * has to clear the surface BEFORE the sidecar fallback re-issues the
   * turn — `PaneApprovalGate` renders the first pending entry, so a dead
   * external card left in the queue would hide the fallback turn's own
   * approval behind a dialog nothing can answer, hanging that turn too.
   * Idempotent, so running it twice costs nothing.
   */
  let remoteRunDispatched = false
  let remoteOrigin: import("@/lib/task-workspace/types").TaskWorkspaceOrigin | undefined
  let remoteRunAccepted = !hostSelection
  let remoteOutcomeUnknown = false
  const releaseExternalDecisionSurfaces = async (): Promise<void> => {
    const { deliverExternalElicitation, releaseExternalApprovals, elicitationCancelResponse } =
      await import("@/lib/ai/agent/external/session/chat-decision-bridge")
    for (const requestId of releaseExternalApprovals(sessionId)) {
      store.getState().clearApproval(requestId, sessionId)
    }
    const { useExternalElicitationStore: elicitations } =
      await import("@/stores/agent/external-elicitation-store")
    const stranded = elicitations.getState().clearSession(sessionId)
    if (stranded.length === 0) return
    // If control was lost while the Host run may still be alive, do NOT send
    // cancel RPCs to the Host — the user can still reopen and answer them.
    if (remoteOutcomeUnknown) return
    // Best effort: the adapter is usually already gone, which is why the
    // question was stranded in the first place. Telling it the user
    // walked away costs nothing and lets an agent that IS still
    // listening stop waiting — over either local or remote channel.
    for (const entry of stranded) {
      void deliverExternalElicitation(entry, elicitationCancelResponse(entry)).catch(
        () => undefined
      )
    }
  }
  const assistantId = `assistant-${Date.now()}-${randomIdPart()}`
  bindPersonalMessageRun(assistantId, executionRunId)
  let durableOutcome: { outcome: "completed" | "failed" | "cancelled"; errorCode?: string } = {
    outcome: "failed",
    errorCode: "external_turn_failed",
  }
  /** The reply as far as it got; empty until the agent produced something. */
  let assistantParts: UIMessage["parts"] = [] as unknown as UIMessage["parts"]
  /** The agent showed that it took the prompt: nobody else may run it now. */
  let promptAccepted = false
  /**
   * Store the reply and what it cost, complete or not. Set once the turn is
   * about to be sent; before that there is nothing to keep.
   */
  let sealReply:
    ((end: { result?: ExternalAgentResult | null; failure?: string }) => Promise<void>) | undefined
  /** Book what the turn spent, also when there is no reply to show for it. */
  let bookUsage: ((result?: ExternalAgentResult | null) => Promise<void>) | undefined
  const streamedUsage = createTurnUsageTracker()
  /**
   * Stop what waits on this turn, however it broke off: a follow-up queued
   * behind it, the conversation it is attached to and the plan step it ran. A
   * plan goes on only from a turn that completed.
   */
  const stopDependents = async (code: string, message: string, detail = message) => {
    await settleAttachedSessionTurn(sessionId, { outcome: "error", error: message }).catch(
      (settleError: unknown) =>
        chatLog.warn("attached session error state failed", { error: settleError })
    )
    // Stop gives queued follow-ups back to the composer itself.
    if (code !== "aborted") markPendingSteersFailed(sessionId, message)
    if (callOptions?.planStep) {
      await haltInSessionPlanOnTurnFailure({
        sessionId,
        step: callOptions.planStep,
        cause: planHaltCauseForCode(code),
        detail: `${code}: ${detail}`,
      })
    }
  }
  const handleExternalFailure = async (
    message: string,
    {
      error,
      result,
    }: { error?: Error; result?: ExternalAgentResult & Partial<RemoteExternalAgentResult> } = {}
  ): Promise<void> => {
    const refused = result?.refused
    // The Host completed the turn but frames of it never reached this client
    // (audit F1).
    const incomplete = result?.failureReason === "incomplete"
    // Before the fallback re-issues this turn on the sidecar: the
    // external agent is gone, so its card is dead and would sit in front
    // of the fallback turn's own approval.
    await releaseExternalDecisionSurfaces()
    // ADR-0127: the external rail streams through the per-session
    // coalescer, so a failure must drop any pending frame / debounced
    // write (a late rAF commit would resurrect the partial over the
    // failure state) and re-pin Dexie to the user turn alone — the
    // debounced writer may already have stored a partial assistant.
    //
    // Unless there is something to keep. A turn that said or did anything
    // before it broke off stays as it stands: deleting it hid the edits it
    // had already made.
    const keepsReply = Boolean(sealReply) && assistantParts.length > 0
    if (!keepsReply) {
      const pending = registry.get(sessionId)
      pending.commit.cancel()
      pending.persist.cancel()
      registry.release(sessionId)
      await persistMessages(sessionId, next, { deleteIds: [assistantId] }).catch(() => undefined)
    }
    // The built-in agent takes the turn over only when the external one never
    // took it: once it may have run, running it again would repeat its tools
    // and side effects (A9 for a paired Host, which says so itself).
    const pairedRemoteAccepted = Boolean(hostSelection) && remoteRunAccepted
    if (
      delegation &&
      chatFailurePolicy === "fallback" &&
      !managedGatewayTask &&
      !pairedRemoteAccepted &&
      !promptAccepted &&
      !keepsReply &&
      !isDeliveryUncertain(error) &&
      !isDeliveryUncertain(result) &&
      !(result?.tokenUsage?.totalTokens || result?.toolCalls?.length)
    ) {
      await finishDirectChatExecutionRun(sessionId, "failed", Date.now(), "Fallback requested")
      // Keep the user turn, drop any partial external assistant, then
      // re-issue THIS turn through the SDK path (skipUserAppend so the
      // user message isn't duplicated; bypassDelegation so we don't
      // re-match the same rule and loop).
      store.getState().replaceSessionMessages(sessionId, next)
      store.getState().setSessionError(sessionId, null)
      // An edit's bookkeeping already ran on THIS send, for the row it
      // appended: carrying `branchTag` into the re-issue would stamp and
      // select the user message the fallback builds but never appends. The
      // fallback reads its replies' owner from the thread like any turn, so
      // this send lets go of its entry first: the `finally` below disarms
      // what this send still holds, and both entries name the same row.
      const { branchTag: _editTag, ...fallbackCallOptions } = callOptions ?? {}
      releaseArmedOwner()
      await ownedContinuationRef.current?.(displayContent, opts, {
        ...fallbackCallOptions,
        sessionId,
        ...(ctx.goalTurn ? { goalTurn: ctx.goalTurn.source } : {}),
        skipUserAppend: true,
        bypassDelegation: true,
      })
      // Disclose the substitution. The user routed this turn to a specific
      // external agent; it ran on the built-in one instead, which changes
      // cost, tooling and output. Silently succeeding looked identical to
      // the agent having worked.
      dispatchDiagnostic(
        createDiagnostic("fallbackToBuiltin", {
          source: "external-agent",
          message,
          meta: { sessionId, agentId: extAgentId },
        }),
        undefined,
        personalSinkHost.sessionPersonalSinkContext(sessionId)
      )
      return
    }
    await finishDirectChatExecutionRun(sessionId, "failed")
    const durationMs = finishBehaviorTurn(sessionId)
    if (durationMs !== undefined) {
      void trackEvent("chat.turn.failed", {
        sessionId,
        provider: "external",
        surface: "chat",
        errorType: incomplete ? "ExternalReplyIncomplete" : error?.name || "ExternalAgentError",
        durationMs,
      })
    }
    chatTurnPerformance.finish(sessionId, "failed", {
      failure: incomplete
        ? { from: "cognia", code: "incomplete_reply" }
        : runtimeFailureSource("external_error", message),
    })
    if (incomplete) durableOutcome = { outcome: "failed", errorCode: "incomplete_reply" }
    // Classified from the error's TYPE first: a Pi process that exited
    // during startup, a handshake that never arrived, an agent process id
    // still held by another process. Each has a code whose localized hint
    // says what happened and what to do; the runtime's English sentence
    // moves to `detail`. Anything untyped keeps the text classifier.
    const typedCode = incomplete
      ? "externalReplyIncomplete"
      : refused
        ? refused.place
          ? "runPlaceRefused"
          : "externalAgentNotReady"
        : error
          ? classifyExternalTurnFailure(error)
          : null
    // The Host words a refused place in its own language; its code is worded here.
    const refusedPlace =
      refused?.place &&
      (await outcomeMessage({ kind: "refused", notices: [], ...refused.place }).catch(
        () => undefined
      ))
    // A refused plugin Pi package says WHICH refusal in the user's
    // language (ADR-0210); the adapter's English stays in `detail`.
    const piPackageFailure =
      typedCode === "piPackageUnavailable" && error ? piPackageTurnFailure(error) : null
    const diagnostic = typedCode
      ? createDiagnostic(typedCode, {
          source: "external-agent",
          message: piPackageFailure
            ? tPiPackages(`errors.${piPackageFailure.messageKey}`, piPackageFailure.params)
            : (refusedPlace ?? tDiagnostics(`code.${typedCode}.hint`)),
          detail: message,
          meta: { sessionId, agentId: extAgentId },
        })
      : toDiagnostic(error ?? message, {
          source: "external-agent",
          meta: { sessionId, agentId: extAgentId },
        })
    if (keepsReply) {
      await sealReply!({ result, failure: message }).catch((sealError: unknown) =>
        chatLog.warn("failed external reply could not be saved", { error: sealError })
      )
    } else {
      await bookUsage?.(result)
      // The user's message STAYS, marked as a turn that did not run. It
      // used to be pulled out of the store while the copy persisted above
      // stayed in Dexie, so the row showed no failure now and reappeared
      // unmarked after a reload — and Retry regenerated the PREVIOUS turn,
      // because the failed one was no longer the last user message.
      const failedTurn = turnMessageId(next, skipAppend ? null : userMsg.id)
      const failedList = markTurnAdmission(
        closeOpenToolParts(store.getState().sessions[sessionId]?.messages ?? next, message)
          .messages,
        failedTurn,
        {
          state: "failed",
          code: diagnostic.code,
          detail: message,
          at: Date.now(),
        }
      )
      store.getState().replaceSessionMessages(sessionId, failedList)
      await persistMessages(sessionId, failedList).catch((persistError: unknown) =>
        chatLog.warn("failed external turn persist failed", { error: persistError })
      )
    }
    store.getState().setSessionDiagnostic(sessionId, diagnostic)
    store.getState().setSessionStatus(sessionId, "idle", { turnOutcome: "failed" })
    // A lease conflict or a start-up death halts the plan as `not_started`,
    // anything later as `turn_failed`.
    await stopDependents(diagnostic.code, diagnostic.message, message)
    if (error)
      void chatHookCredentialContext(
        sessionId,
        executionRunId,
        undefined,
        session?.projectThread?.parentExecutionRunId
      ).then((context) => dispatchPluginChatError(sessionId, error, context))
  }

  const gatewayController = new AbortController()
  // The run id a host turn is addressed by. Hoisted above `try` so both the
  // event handler and the catch-path outcome-unknown guard reference the exact
  // same run id.
  const remoteRunId = hostSelection
    ? `rer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    : null
  const remoteScope = hostSelection ? captureDatabaseScope() : undefined
  const markUnknownOutcome = async (detail: string) => {
    if (!hostSelection || !remoteRunId || !remoteScope?.isActive()) return
    remoteOutcomeUnknown = true
    const userId = turnMessageId(next, skipAppend ? null : userMsg.id)
    if (!userId) return
    const current = store.getState().sessions[sessionId]?.messages ?? next
    const marked = markTurnAdmission(closeOpenToolParts(current, detail).messages, userId, {
      state: "outcome_unknown",
      runId: remoteRunId,
      origin: remoteOrigin,
      configId: hostSelection.configId,
      revision: hostSelection.revision,
      lifecycleGeneration: hostSelection.lifecycleGeneration,
      detail,
      at: Date.now(),
    })
    store.getState().replaceSessionMessages(sessionId, marked)
    await commitMessageDelta(sessionId, {
      scope: remoteScope,
      requireSession: true,
      replyToUserId: userId,
      updateOnlyIds: [userId],
      upserts: marked.filter((row) => row.id === userId || row.id === assistantId),
    }).catch((error: unknown) =>
      chatLog.warn("Unconfirmed Host turn could not be saved", { error })
    )
  }
  let unregisterPairedStop: (() => void) | undefined
  let externalTurnCompleted = false
  let goalInstruction = ctx.goalTurn?.instruction
  const startGoalTurn = () => {
    if (!goalInstruction) return
    guardGoalTurn(goalInstruction)
    goalInstruction = undefined
  }
  let finishGoal: (() => Promise<boolean>) | undefined
  /** Stop was pressed: the same end whether the agent answered it or threw. */
  const settleAborted = async (message: string, outcomeKnown: boolean) => {
    durableOutcome = { outcome: "cancelled" }
    if (!outcomeKnown) await markUnknownOutcome(message)
    await stopDependents("aborted", message)
  }
  /**
   * Control was lost after the Host was asked: it may still be running, or have
   * finished. The partial reply stays, and nothing runs the turn again.
   */
  const settleUnknownOutcome = async (message: string) => {
    durableOutcome = { outcome: "failed", errorCode: "control_lost" }
    // Flush first, so a pending frame cannot overwrite the unknown-outcome mark.
    const pending = registry.get(sessionId)
    pending.commit.flush()
    pending.persist.cancel()
    registry.release(sessionId)
    await markUnknownOutcome(message)
    store.getState().setSessionStatus(sessionId, "idle", { turnOutcome: "failed" })
    await finishDirectChatExecutionRun(sessionId, "failed")
    chatTurnPerformance.finish(sessionId, "failed", {
      failure: runtimeFailureSource("external_error", message),
    })
    await stopDependents("control_lost", message)
  }
  let settleExternalTurn!: () => void
  const externalTurnSettlement = new Promise<void>((resolve) => {
    settleExternalTurn = resolve
  })
  externalTurnSettlementsRef.current.set(sessionId, externalTurnSettlement)
  try {
    await persistMessages(sessionId, next)
    await touchSession(sessionId)
    await applyInstantTitle(sessionId, displayContent)

    const { executeOnExternalAgent } = await import("@/lib/ai/agent/external/manager")
    const { executeOnRemoteHostAgent, remoteApprovalDecisionId } = hostSelection
      ? await import("@/lib/ai/agent/external/runtimes/remote/remote-execute")
      : { executeOnRemoteHostAgent: null, remoteApprovalDecisionId: null }
    const { remoteRunSupportsDecisionAnswers } = hostSelection
      ? await import("@/lib/ai/agent/external/runtimes/remote/remote-run-client")
      : { remoteRunSupportsDecisionAnswers: null }
    const { applyExternalAgentEventToParts, hasVisibleReply, withFinalAnswer } =
      await import("@/lib/ai/agent/external/session/event-to-parts")
    const {
      deliverExternalApproval,
      forgetSettledExternalApprovals,
      hasStructuredUserInput,
      registerExternalApproval,
      registerExternalElicitation,
      registerExternalQuestionTarget,
      registerExternalUserInputPermission,
      toPermissionResponse,
    } = await import("@/lib/ai/agent/external/session/chat-decision-bridge")
    const { useExternalElicitationStore } =
      await import("@/stores/agent/external-elicitation-store")
    const { gateExternalNativeCall } =
      await import("@/lib/ai/agent/external/policy/native-call-gate")
    const gateNativeCall = (
      request: import("@cognia/plugin-contract/types/agent/external-agent").AcpPermissionRequest,
      approval: import("@cognia/agent-config-types").PendingApproval
    ) =>
      gateExternalNativeCall(
        {
          approval,
          request,
          workspaceRestricted: externalWorkspaceRestricted,
          unattended: !isSessionOpen(sessionId),
          executionRunId,
        },
        {
          deliver: deliverExternalApproval,
          planOutbound: async (call, options, approve) => {
            const { planOutboundAsk } = await import("@/lib/policy/action-review/plan-tool-call")
            return planOutboundAsk(call, options, (decision) => approve(decision))
          },
        }
      )

    // Pre-allocate the assistant message so partial deltas land in it
    // without flickering the chat list. Parts start empty and grow as
    // ExternalAgentEvents arrive via the onEvent callback below.
    const externalStartedAt = behaviorTurnStartedAt.get(sessionId)
    const baseList = store.getState().sessions[sessionId]?.messages ?? []
    /**
     * What the person sent while the turn runs. The writes below take it along:
     * one made from `baseList` alone removed the message from the conversation.
     */
    const followUps = () => {
      const before = new Set(baseList.map((message) => message.id))
      return (store.getState().sessions[sessionId]?.messages ?? []).filter(
        (message) => !before.has(message.id) && steerMetaOf(message.metadata)
      )
    }

    // ADR-0127 §1: the external rail rides the same per-session
    // coalescer as the sidecar rail — ≤1 React commit per frame and a
    // debounced mid-stream Dexie write — instead of a synchronous full
    // `replaceSessionMessages` per delta and a Dexie write only at the
    // end (which lost the partial on a mid-turn crash).
    const coalesce = registry.get(sessionId)
    // The branch stamp is claimed by the first write of the reply (the
    // point `handleEvent` claims it for a sidecar reply) and carried by
    // every rewrite of the same message after it.
    let replyBranch: Record<string, unknown> | null = null
    let liveStepUsage: Record<string, unknown> | undefined
    const writeAssistant = () => {
      replyBranch ??= claimReplyBranch(assistantId)
      // Write into this session's *own* slice — a mid-run focus switch is
      // safe because the slice is keyed by session, so the in-flight
      // external turn lands in its pane (live in background or focused),
      // never clobbering whatever session is now focused.
      const assistantMsg: UIMessage = {
        id: assistantId,
        role: "assistant",
        parts: assistantParts,
        metadata: {
          ...(delegatedMeta ?? {}),
          ...replyBranch,
          ...(liveStepUsage ? { stepUsage: liveStepUsage } : {}),
          run: {
            providerId: "external",
            startedAt: externalStartedAt,
          },
        },
      }
      coalesce.commit.call(() => [...baseList, assistantMsg, ...followUps()])
      // The reply last: only the last row is written while the others stay.
      coalesce.persist.call(() => [...baseList, ...followUps(), assistantMsg])
    }
    /**
     * What the agent said when it refused this turn.
     *
     * Pi reports a failed turn on the assistant message it could not
     * produce (`stopReason: "error"` carrying the provider's own words),
     * and the adapter maps that to an `error` event. Nothing downstream
     * read it: `applyExternalAgentEventToParts` has no `error` case, so
     * "402 Insufficient Balance" was dropped and the turn settled as a
     * perfectly ordinary completion with an empty assistant bubble. The
     * user was told nothing at all.
     */
    let externalErrorDetail: string | null = null
    /** Seal the coalescer: apply the last frame now, drop the debounced write. */
    const sealCoalescer = () => {
      coalesce.commit.flush()
      coalesce.persist.cancel()
    }

    /**
     * One event handler for both lanes.
     *
     * `applyExternalAgentEventToParts` deliberately does not render a
     * permission request — its contract is that the caller routes it
     * "through dedicated UI channels (e.g. the existing pendingApprovals
     * store)". Nothing here did, so an external agent that asked for
     * permission on the chat surface got no dialog and no answer, and the
     * turn stalled until the adapter timed out. Pi hits this on its
     * ordinary path: its native edit/write/bash calls are intercepted
     * precisely so they can be asked about (ADR-0119).
     *
     * A host run mints a `remoteDecisionId` alongside, which is the only
     * thing that differs: the card, the store and the dialog are the same
     * ones the local lane uses.
     */
    let persistedExternalSessionId = externalLink(session?.engineSession)?.nativeId
    const externalPersonalHistory = await preparePersonalHistory(
      sessionId,
      selectVisibleMessages(
        await listMessages(sessionId),
        store.getState().sessions[sessionId]?.activeBranchByGroup ?? {}
      ),
      { executionRunId, session }
    )
    const currentTurnAnchorId = callOptions?.regenerateBranch?.anchorId ?? userMsg.id
    const currentTurnAnchorIdx = externalPersonalHistory.messages.findIndex(
      (message) => message.id === currentTurnAnchorId
    )
    const externalHistoryMessages =
      currentTurnAnchorIdx >= 0
        ? externalPersonalHistory.messages.slice(0, currentTurnAnchorIdx)
        : externalPersonalHistory.messages.filter((message) => message.id !== userMsg.id)
    const retainedExternalLink = externalLinks(session?.engineSession).find(
      (link) =>
        link.agentId === extAgentId &&
        (modelSelection.gatewayLink
          ? link.nativeId === modelSelection.gatewayLink
          : !isGatewaySessionLink(link.nativeId))
    )
    let persistedExternalVisibilityDigest = retainedExternalLink?.personalVisibilityDigest
    const externalVisibilityChanged = !externalSessionVisibilityMatches(
      retainedExternalLink,
      externalPersonalHistory.visibilityDigest,
      externalPersonalHistory.withheldMessageIds
    )
    if (
      externalVisibilityChanged &&
      (externalLinks(session?.engineSession).length > 0 ||
        session?.importRuntimeBinding?.nativeSessionId)
    ) {
      // Imported/native sessions without a persisted visibility identity
      // cannot prove they forgot content, even after an app restart.
      await withTranscriptRuntimeLock(sessionId, () => invalidateTranscriptRuntime(sessionId))
      await updateEngineSession(sessionId, withoutExternalLinks)
    }
    // The pointer as this turn last wrote it, so a second write in the
    // same turn builds on the first rather than on the stale row.
    let persistedEngineSession = externalVisibilityChanged
      ? withoutExternalLinks(session?.engineSession)
      : session?.engineSession
    // Capture after this turn's intentional visibility invalidations.
    // A concurrent parent clear still refuses the already-assembled prompt.
    const externalSessionSnapshot = isSessionAside ? await getSession(sessionId) : session
    if (
      isSessionAside &&
      externalSessionSnapshot?.asideParentClearedAt !== session?.asideParentClearedAt
    )
      throw new Error("personal_history_context_changed")
    const externalFence = isSessionAside
      ? await transcriptFenceRef.current?.capture(
          sessionId,
          externalSessionSnapshot?.engineSession?.generation
        )
      : undefined
    if (externalFence?.shouldPersist?.() === false) return true
    if (gatewayController) externalGatewayAbortRef.current.set(sessionId, gatewayController)
    let externalSessionWrite = Promise.resolve()
    let externalSessionWriteError: unknown
    // Streams can arrive before the start RPC returns. Keep the reset
    // pending until the Host acknowledges admission, including on retry.
    // A Host that cannot reset is refused before sending (audit F2), so an
    // accepted turn always ran on the session it asked for.
    remoteRunAccepted = !hostSelection
    let pendingRemoteSessionId: string | undefined
    /**
     * The thread this turn runs holds exactly the transcript (a Codex fork
     * through the last kept turn, or a new thread on an empty conversation),
     * so a later rewind may fork it too (ADR-0268 P2.5). Decided below.
     */
    let rewindableThread = false
    /** Where Codex wrote this turn: stamped on the reply when it is sealed. */
    let nativeTurnEntry: EngineEntry | undefined
    const persistExternalSession = (nativeId?: string) => {
      if (externalFence?.shouldPersist?.() === false) return
      if (!remoteRunAccepted) {
        pendingRemoteSessionId = nativeId ?? pendingRemoteSessionId
        return
      }
      const rememberNativeSession = () => {
        if (!nativeId) return
        useAgentRuntimeStore.getState().setSessionExternalLink(sessionId, {
          agentId: extAgentId,
          sessionId: nativeId,
          ...(hostSelection
            ? {
                host: {
                  configId: hostSelection.configId,
                  revision: hostSelection.revision,
                  lifecycleGeneration: hostSelection.lifecycleGeneration,
                },
              }
            : {}),
        })
        const hosted = externalToolHostsRef.current.get(sessionId)
        if (hosted?.agentId === extAgentId && !isGatewaySessionLink(nativeId))
          hosted.nativeSessionId = nativeId
      }
      // Aside links become visible only after their guarded DB write.
      // Ordinary conversations keep their existing immediate reconnect.
      if (!isSessionAside) rememberNativeSession()
      if (
        !nativeId ||
        (!isSessionAside &&
          nativeId === persistedExternalSessionId &&
          persistedExternalVisibilityDigest === externalPersonalHistory.visibilityDigest)
      )
        return
      persistedExternalSessionId = nativeId
      persistedExternalVisibilityDigest = externalPersonalHistory.visibilityDigest
      const link = {
        agentId: extAgentId,
        nativeId,
        personalVisibilityDigest: externalPersonalHistory.visibilityDigest,
      }
      // The task this conversation used before stays retained, so a
      // switch back to its binding resumes it rather than starting over.
      const { sessions: retained, evicted } = rememberGatewaySession(persistedEngineSession, link)
      const rewindable = rewindableThread && !isGatewaySessionLink(nativeId)
      const pointerOf = (current: typeof persistedEngineSession) => {
        const next = withExternalConversation(current, link, retained)
        return rewindable ? withRewindableConversation(next, nativeId) : next
      }
      persistedEngineSession = pointerOf(persistedEngineSession)
      externalSessionWrite = externalSessionWrite
        .then(async () => {
          if (isSessionAside) {
            const accepted = await advanceResourceAsideExternalSession(sessionId, link, retained, {
              generation: externalSessionSnapshot?.engineSession?.generation,
              asideParentClearedAt: externalSessionSnapshot?.asideParentClearedAt,
            })
            if (!accepted || externalFence?.shouldPersist?.() === false) return
            rememberNativeSession()
          } else await updateEngineSession(sessionId, pointerOf)
        })
        .catch((error: unknown) => {
          externalSessionWriteError = error
        })
      // A task that fell off the bounded list is named by nothing any
      // more, so its retained native history would outlive every way to
      // reach or delete it. Deleted here, best effort, where the local
      // manager owns it. A Host's tasks are the Host's to clean up.
      if (evicted.length > 0 && !hostSelection) {
        const retainedTaskKeys = new Set(
          retained.map((entry) => {
            const taskId = gatewayLinkParts(entry.nativeId)?.taskId
            return taskId
              ? `${entry.agentId}\u0000task:${taskId}`
              : `${entry.agentId}\u0000${entry.nativeId}`
          })
        )
        const toDelete = evicted.filter((stale) => {
          const taskId = gatewayLinkParts(stale.nativeId)?.taskId
          const key = taskId
            ? `${stale.agentId}\u0000task:${taskId}`
            : `${stale.agentId}\u0000${stale.nativeId}`
          return !retainedTaskKeys.has(key)
        })
        if (toDelete.length > 0) {
          void (async () => {
            const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
            for (const stale of toDelete) {
              await getExternalAgentManager()
                .deleteSession(stale.agentId, stale.nativeId)
                .catch((error: unknown) =>
                  chatLog.warn("Retired gateway task cleanup failed", { error })
                )
            }
          })()
        }
      }
    }
    let hostedServerNames: string[] = []
    const handleExternalEvent = (
      event: import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentEvent
    ) => {
      if (gatewayController?.signal.aborted || externalFence?.shouldPersist?.() === false) return
      if (provesPromptAccepted(event)) {
        promptAccepted = true
        if (!hostSelection) startGoalTurn()
      }
      streamedUsage.observe(event)
      if (event.type === "session_start") {
        if (!hostSelection) ctx.recordStartedMode?.()
        persistExternalSession(event.sessionId)
      }
      if (event.type === "done" && event.nativeTurnId && event.sessionId && !hostSelection) {
        nativeTurnEntry = {
          sessionId: event.sessionId,
          entryId: event.nativeTurnId,
          agentId: extAgentId,
        }
      }
      // First, before anything else in this handler can throw or return:
      // an agent that refused the turn has exactly one useful thing to
      // say, and remembering it must not depend on the projection or the
      // routing below succeeding. Remembered rather than rendered,
      // because an `error` can also arrive mid-turn on an agent that
      // recovers and answers anyway; it is promoted to a failure only
      // when the turn ends with nothing to show.
      if (event.type === "usage_update") {
        const nextStep: Record<string, unknown> = { ...(liveStepUsage ?? {}) }
        if (typeof event.used === "number" && Number.isFinite(event.used) && event.used >= 0) {
          nextStep.contextTokens = event.used
        }
        if (typeof event.size === "number" && Number.isFinite(event.size) && event.size > 0) {
          nextStep.contextWindow = event.size
        }
        if (Object.keys(nextStep).length > 0) {
          liveStepUsage = nextStep
          writeAssistant()
        }
      }
      if (event.type === "error") {
        externalErrorDetail = event.error ?? externalErrorDetail
      }
      const capture = captureEventFromCanonical(canonicalEventFromExternalEvent(event))
      if (capture) void projectDirectChatCaptureEvent(sessionId, capture)
      if (event.type === "permission_request") {
        const responseRequestId = event.request?.requestId || event.request?.id
        const nativePermissionSessionId = event.sessionId ?? event.request.sessionId
        const remoteDecisionId =
          remoteRunId && remoteApprovalDecisionId && responseRequestId
            ? remoteApprovalDecisionId(remoteRunId, responseRequestId)
            : undefined
        // Structured user-input / MCP elicitation forms (Codex blocking
        // requestUserInput, Codex MCP elicitation, OpenCode question.*) carry
        // fields and answers rather than an allow/deny capability decision.
        if (hasStructuredUserInput(event.request)) {
          const pending = registerExternalUserInputPermission({
            agentId: extAgentId,
            chatSessionId: sessionId,
            event,
            ...(remoteDecisionId ? { remoteDecisionId } : {}),
            ...(remoteRunId && !remoteRunSupportsDecisionAnswers?.(remoteRunId)
              ? { hostAnswersUnsupported: true }
              : {}),
          })
          if (pending) useExternalElicitationStore.getState().push(pending)
          return
        }
        if (
          !hostSelection &&
          nativePermissionSessionId &&
          isCogniaProjectedTool(event.request.toolInfo?.name, hostedServerNames)
        ) {
          void import("@/lib/ai/agent/external/manager")
            .then(({ getExternalAgentManager }) =>
              getExternalAgentManager().respondToPermission(
                extAgentId,
                nativePermissionSessionId,
                toPermissionResponse("allow", {
                  agentId: extAgentId,
                  chatSessionId: sessionId,
                  externalSessionId: nativePermissionSessionId,
                  responseRequestId: responseRequestId ?? event.request.id,
                  options: event.request.options,
                })
              )
            )
            .catch((error: unknown) => {
              // The agent still waits: ask the person, like any other call.
              chatLog.warn("[external-agent] projected tool approval was not delivered", { error })
              const approval = registerExternalApproval({
                agentId: extAgentId,
                chatSessionId: sessionId,
                event,
              })
              if (approval) store.getState().pushApproval(approval)
            })
          return
        }
        const approval = registerExternalApproval({
          agentId: extAgentId,
          chatSessionId: sessionId,
          event,
          ...(remoteDecisionId ? { remoteDecisionId } : {}),
        })
        if (!approval) return
        // Workspace Trust and the outbound policy see the call before a
        // person does, as the sidecar's PreToolUse gate does on the Claude
        // Code rail. A gate that fails leaves the call to a person.
        void gateNativeCall(event.request, approval)
          .then((verdict) => {
            if (verdict.kind === "ask") {
              store.getState().pushApproval({ ...approval, ...verdict.fields })
            } else if (verdict.kind === "denied") {
              store.getState().setSessionDiagnostic(
                sessionId,
                createDiagnostic("externalAgentWorkspaceRestricted", {
                  source: "external-agent",
                  meta: { sessionId, agentId: extAgentId },
                })
              )
            }
          })
          .catch((error: unknown) => {
            chatLog.warn("[external-agent] native call gate failed", { error })
            store.getState().pushApproval(approval)
          })
        return
      }
      // The other half of the same gap: a Pi `confirm` / `select` /
      // `input` / `editor` arrives as an elicitation, and it blocks the
      // agent exactly like a permission request does. It rides its own
      // store rather than `pendingApprovals` because it carries a
      // schema, not a tool call.
      if (event.type === "elicitation_request") {
        const pending = registerExternalElicitation({
          agentId: extAgentId,
          chatSessionId: sessionId,
          event,
          ...(remoteRunId && remoteApprovalDecisionId && event.request?.id
            ? { remoteDecisionId: remoteApprovalDecisionId(remoteRunId, event.request.id) }
            : {}),
        })
        if (pending) useExternalElicitationStore.getState().push(pending)
        return
      }
      // The agent withdrew or already resolved the question — take the
      // dialog down rather than leaving one nothing is waiting on.
      if (event.type === "elicitation_complete") {
        useExternalElicitationStore.getState().remove(sessionId, event.elicitationId)
        return
      }
      if (event.type === "permission_response" && event.response?.requestId) {
        useExternalElicitationStore.getState().remove(sessionId, event.response.requestId)
        for (const requestId of forgetSettledExternalApprovals(sessionId, extAgentId, event))
          store.getState().clearApproval(requestId, sessionId)
      }
      // `async_questions` is opt-in UI: off, the same event degrades
      // to a plain text part rather than rendering an answer card.
      // Read per event so a mid-turn settings flip takes effect.
      const inlineQuestions =
        useSettingsStore.getState().settings?.inlineQuestions?.enabled === true
      // An `async_questions` event with a `requestId` backs a pending
      // server request (Codex `requestUserInput` + `isBlocking:false`):
      // the card's answer must resolve that RPC, not arrive as a chat
      // message. Register the delivery target so the card can call
      // `resolveExternalQuestion` with the chat-side key stamped into
      // the part's data. On paired host-lane runs this requires Host support
      // for structured `answers` (`external_agent_resolve_decision_answers`).
      const canResolveRemoteQuestion =
        !remoteRunId ||
        Boolean(remoteApprovalDecisionId && remoteRunSupportsDecisionAnswers?.(remoteRunId))
      const questionRequestId =
        event.type === "async_questions" &&
        event.requestId &&
        inlineQuestions &&
        canResolveRemoteQuestion
          ? registerExternalQuestionTarget({
              agentId: extAgentId,
              chatSessionId: sessionId,
              event,
              ...(remoteRunId && remoteApprovalDecisionId
                ? { remoteDecisionId: remoteApprovalDecisionId(remoteRunId, event.requestId) }
                : {}),
            })
          : null
      const nextParts = applyExternalAgentEventToParts(assistantParts, event, {
        inlineQuestions,
        sessionId,
        ...(questionRequestId ? { questionRequestId } : {}),
      })
      if (nextParts !== assistantParts) {
        assistantParts = nextParts as UIMessage["parts"]
        // Only visible user-facing content (text or rendered media file) counts
        // as response arrival; a tool call or reasoning part does not (audit F01).
        const hasVisiblePart =
          partsHaveText(assistantParts) ||
          assistantParts.some((part) => (part as { type?: string }).type === "file")
        if (chatTurnPerformance.awaitsFirstText(sessionId) && hasVisiblePart) {
          chatTurnPerformance.markFirstTextArrived(sessionId)
        }
        writeAssistant()
      }
    }

    // The model and the thinking level this turn runs on, resolved once
    // for BOTH executors.
    //
    // The model is the one the picker persisted, replayed onto whatever
    // session the agent opens next. `select()` writes it through to a
    // session that already exists, but a catalog pick made before the
    // first turn has no session to write to, and every later turn opens
    // against an agent that was never told. The row was being written
    // and never read back, so the chip showed a model the turn did not
    // run on. `resolveExternalAgentModelSelection` owns every place the
    // choice can live, and never reads the built-in lane's model as the
    // agent's. `extAgentId` is the configuration id on the host lane,
    // which is also the id the picker keys the choice by, so one call
    // covers both lanes.
    //
    // The thinking level reached only the built-in runtime before this.
    // On an external agent the control was silently inert. Both fields
    // carry the same resolved precedence chain (IM override, then
    // session, then bot, then app default), and the adapter folds the
    // value onto whatever ladder its model publishes.
    //
    // `requestedEffort` rather than `effort`: the latter has already been
    // through the `modelSupportsEffort` gate against the SESSION's model,
    // which this rail does not run, because the external agent brings its
    // own. Reading the gated field made the control inert again whenever
    // the session happened to sit on a model that rejects the Anthropic
    // `effort` parameter (Haiku, Sonnet 4.5), even though the agent about
    // to run it honours the level fine.
    //
    // Shared rather than written out per branch: the host-owned lane had
    // no model axis at all, so a conversation bound to a host
    // configuration ran on the agent's own default however loudly the
    // chip promised otherwise.
    //
    // The native model is part of the same selection as the Cognia
    // binding (`resolveExternalAgentModelSelection` above), so the two
    // can never both be sent: a Cognia route carries no native model.
    const appSettings = useSettingsStore.getState().settings
    const externalModel = modelSelection.model
    const externalModelAxes = {
      ...(cogniaModel !== undefined ? { cogniaModel } : {}),
      ...(externalModel ? { model: externalModel } : {}),
      ...(sendOptions.requestedEffort || sendOptions.effort
        ? { reasoningEffort: sendOptions.requestedEffort ?? sendOptions.effort }
        : {}),
    }

    // Paired-host turns run on the remote Host's own workspace/MCP surface.
    // Local HTTP-MCP-capable turns proxy all Cognia-managed upstream MCP
    // servers through `RendererToolHost` (`/mcp/<name>`) so per-tool deny,
    // glob, allowlist and ask rules are enforced without exposing secrets;
    // only non-tool-host turns fall back to direct ACP forwarding (fail-closed).
    const externalMcpServers: import("@cognia/plugin-contract/types/agent/external-agent").AcpMcpServerConfig[] =
      []
    let sandboxToolHostLeaseIds: string[] | undefined
    let externalContinuationContext: string | undefined
    // A Cognia binding no retained task serves starts a new task, and
    // the conversation's previous session on this agent (native, or a
    // task bound to another model) must not be resumed into it.
    // A Host lane cannot rebind a task to another model, so there the
    // switch starts a new task and hands the transcript over instead.
    const previousHostLink = hostSelection ? externalSessionLinkForSession(sessionId) : undefined
    const switchingHostGatewayToNative = Boolean(
      hostSelection &&
      nativeRoute &&
      ((previousHostLink?.host && isGatewaySessionLink(previousHostLink.sessionId)) ||
        (externalLink(session?.engineSession)?.agentId === extAgentId &&
          isGatewaySessionLink(externalLink(session?.engineSession)?.nativeId)))
    )
    const replacesExternalHistory = Boolean(callOptions?.branchTag || callOptions?.regenerateBranch)
    let resetExternalSession =
      replacesExternalHistory ||
      switchingHostGatewayToNative ||
      personalAsideRequiresRebuild ||
      externalVisibilityChanged ||
      // The manager/tool host can retain a native session after its row
      // links were retired. A parent clear must start a fresh task too.
      (isSessionAside && session?.asideParentClearedAt !== undefined && !retainedExternalLink) ||
      modelSelection.resetExternalSession === true ||
      (modelSelection.rebind === true && Boolean(hostSelection))
    // The agent's own session this turn continues, decided once below; every
    // later step (images, the tool host, the hand-over, the send) reads it.
    let nativeTargetId: string | undefined
    // That session is the one the conversation was imported from, so its
    // history needs no hand-over.
    let verifiedNativeResume = false
    // A stale tool host belongs to the previous runtime, including when
    // the new target cannot host MCP and would otherwise skip cleanup.
    const previousHost = externalToolHostsRef.current.get(sessionId)
    if (previousHost && (hostSelection || previousHost.agentId !== extAgentId)) {
      await releaseExternalToolHost(sessionId)
    }
    if (!hostSelection) {
      const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
      const manager = getExternalAgentManager()
      const agentConfig = manager.getAgent(extAgentId)?.config
      const composition = sessionComposition(session)
      const boundPresetId = session?.importRuntimeBinding?.presetId
      const currentPresetId = agentConfig ? externalAgentPresetIdOf(agentConfig) : undefined
      const verifiedImport =
        sessionId.startsWith("import:") &&
        composition.verifiedNativeResume &&
        composition.verifiedNativeResumeAgentId === extAgentId &&
        session?.importOwnership === "native-bound" &&
        boundPresetId &&
        currentPresetId &&
        presetIdsSharingEcosystem(boundPresetId).includes(currentPresetId)
          ? session.importRuntimeBinding?.nativeSessionId
          : undefined
      const { buildDeclaredCapabilityProfile } =
        await import("@/lib/ai/agent/external/capability/capability-profile")
      const profile =
        manager.getAgentCapabilityProfile(extAgentId, sessionId) ??
        (agentConfig
          ? buildDeclaredCapabilityProfile({ protocol: agentConfig.protocol })
          : undefined)
      const canResumeStored = isCapabilityUsable(
        profile?.effective["session.resume"]?.level ?? "unknown"
      )
      if (nativeRoute && !resetExternalSession) {
        const target = await resolveNativeTurnTarget({
          chatSessionId: sessionId,
          agentId: extAgentId,
          hosted: externalToolHostsRef.current.get(sessionId),
          open: manager.resolveConversationSessionId(extAgentId, sessionId) ?? undefined,
          stored: retainedExternalLink?.nativeId,
          imported: verifiedImport,
          // A session the agent can no longer resume (deleted, or an A2A
          // context id kept for a limited time) gets the transcript instead.
          canResume: async (nativeId, binding) =>
            (binding === "live" || nativeId === verifiedImport || canResumeStored) &&
            (await manager.canResumeSession(extAgentId, nativeId)),
        })
        nativeTargetId = target.sessionId
        verifiedNativeResume = target.imported
      }
      // ADR-0268 P2.5: an edit or a regenerate forks Codex's own thread
      // through the last kept turn, when every kept reply came from a thread
      // that held exactly this transcript, instead of starting over with the
      // kept turns handed over as text. The reset was for the rewind alone.
      const codexThread =
        nativeRoute &&
        isCodexAppServerProtocol(agentConfig?.protocol) &&
        !isSessionAside &&
        externalPersonalHistory.withheldMessageIds.length === 0
      const rewindPoint =
        codexThread &&
        replacesExternalHistory &&
        !switchingHostGatewayToNative &&
        !personalAsideRequiresRebuild &&
        !externalVisibilityChanged &&
        modelSelection.resetExternalSession !== true &&
        modelSelection.rebind !== true
          ? planNativeRewind(
              externalHistoryMessages,
              rewindableConversations(session?.engineSession),
              { agentId: extAgentId }
            )
          : null
      if (rewindPoint) {
        try {
          const forked = await manager.forkSession(extAgentId, rewindPoint.sessionId, {
            forkAt: { kind: "turn", id: rewindPoint.entryId, boundary: "through" },
            includeHistory: false,
            ...(sendOptions.cwd ? { cwd: sendOptions.cwd } : {}),
            // The turn's own gated mode, as the turn itself runs under.
            ...(externalTurnPermission?.permissionMode
              ? { permissionMode: externalTurnPermission.permissionMode }
              : {}),
          })
          // The conversation is on the fork from here on, in the panel too.
          nativeTargetId = forked.id
          resetExternalSession = false
          rewindableThread = true
        } catch (error) {
          // An older Codex, a thread it no longer has: hand the kept turns
          // over as text, as before.
          chatLog.warn("[external-agent] Codex rewind fell back to a hand-over", { error })
        }
      }
      // A new thread on a conversation with nothing before this turn.
      if (
        codexThread &&
        !rewindableThread &&
        !externalLink(session?.engineSession) &&
        !nativeTargetId &&
        !externalHistoryMessages.some(
          (message) => message.role === "user" || message.role === "assistant"
        )
      ) {
        rewindableThread = true
      }
      if (agentConfig?.protocol === "dsh-sdk" && managedGatewayTask && modelSelection.gatewayLink) {
        const { renderTranscript } = await import("@/lib/chat/branch-session")
        externalContinuationContext = renderTranscript(externalHistoryMessages)
      }
      const mcpLevel = profile?.effective.mcp.level
      if (mcpLevel === "native" || mcpLevel === "equivalent") {
        const { createRendererToolHost } =
          await import("@/lib/ai/agent/external/session/renderer-tool-host")
        let entry = externalToolHostsRef.current.get(sessionId)
        if (entry?.host.isCurrentHost?.() === false) {
          // A replaced connection already revoked this renderer bridge.
          // Do not close an old native session through the new Host.
          externalToolHostsRef.current.delete(sessionId)
          await entry.host.close()
          entry = undefined
        }
        if (entry && entry.agentId !== extAgentId) {
          await releaseExternalToolHost(sessionId)
          entry = undefined
        }
        if (!entry) {
          entry = { host: createRendererToolHost(sessionId), agentId: extAgentId }
          externalToolHostsRef.current.set(sessionId, entry)
        }
        const { deduplicateExternalBridgeBuiltins } =
          await import("@/lib/ai/agent/external/capability/bridge-dedup")
        const bridgedSendOptions = {
          ...sendOptions,
          builtinTools: deduplicateExternalBridgeBuiltins(
            sendOptions.builtinTools,
            profile,
            appSettings?.externalAgentBridgeFullBuiltins === true
          ),
        }
        const hosted = await entry.host.start({
          agentId: extAgentId,
          // Session-scoped runtimes spawn after tools are prepared.
          deferSandbox: true,
          sendOptions: bridgedSendOptions,
          signal: gatewayController?.signal,
          // DSH publishes its own broker tool calls; duplicating them here
          // would render two calls for one execution.
          onToolEvent:
            isCapabilityUsable(profile?.effective["tools.ordinary"]?.level ?? "unknown") &&
            isCapabilityUsable(profile?.effective["tools.results"]?.level ?? "unknown")
              ? undefined
              : handleExternalEvent,
          onPermissionRequest: async (request, signal) => {
            const { awaitApproval, hasSessionBypass } =
              await import("@/lib/ai/agent/execution/hitl/approval-registry")
            if (hasSessionBypass(sessionId, request.toolName)) return { decision: "allow" }
            if (sendOptions.permissionMode === "auto") {
              let automatic: { decision: "allow" | "deny"; message?: string } | undefined
              await tryAutoModeDecision({ ...request, sessionId }, async (decision, message) => {
                automatic = { decision, message }
              })
              if (signal.aborted) return { decision: "deny", message: "Tool turn was cancelled" }
              if (automatic) return automatic
            }
            const pending = awaitApproval(sessionId, request.requestId, { signal })
            store.getState().pushApproval({ ...request, sessionId, status: "pending" })
            try {
              return await pending
            } finally {
              store.getState().clearApproval(request.requestId, sessionId)
            }
          },
        })
        if (hosted.sandboxToolHostLeaseId) sandboxToolHostLeaseIds = [hosted.sandboxToolHostLeaseId]
        // Upstream Cognia-managed MCP servers proxied via `/mcp/<name>`.
        // Fall back to fail-closed direct projection only when a legacy/mock
        // tool host omitted `proxiedMcpServers` while `sendOptions.mcpServers`
        // was populated.
        if (hosted.proxiedMcpServers !== undefined) {
          externalMcpServers.push(...hosted.proxiedMcpServers)
        } else if (sendOptions.mcpServers && Object.keys(sendOptions.mcpServers).length > 0) {
          const { resolvedMcpServerMapToAcpConfigs } =
            await import("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers")
          externalMcpServers.push(
            ...resolvedMcpServerMapToAcpConfigs(sendOptions.mcpServers, sendOptions)
          )
        }
        const launchContextSignature = JSON.stringify({
          catalog: hosted.catalogFingerprint,
          servers: [...hosted.mcpServers, ...externalMcpServers],
          cwd: sendOptions.cwd,
          additionalDirectories: sendOptions.additionalDirectories ?? [],
          systemPrompt: sendOptions.systemPrompt,
          appendSystemPrompt: sendOptions.appendSystemPrompt,
          permissionMode: sendOptions.permissionMode,
          allowedTools: sendOptions.allowedTools,
        })
        entry.nativeSessionId = nativeTargetId
        if (
          entry.launchContextSignature &&
          entry.launchContextSignature !== launchContextSignature &&
          entry.nativeSessionId
        ) {
          await manager.closeSession(extAgentId, entry.nativeSessionId)
          if (
            !canResumeStored ||
            !(await manager.canResumeSession(extAgentId, entry.nativeSessionId))
          ) {
            // A protocol without resume starts a fresh native session.
            // Preserve Cognia's transcript explicitly as task context.
            const { renderTranscript } = await import("@/lib/chat/branch-session")
            externalContinuationContext = renderTranscript(externalHistoryMessages)
            resetExternalSession = true
            verifiedNativeResume = false
            nativeTargetId = undefined
            entry.nativeSessionId = undefined
          }
        }
        entry.launchContextSignature = launchContextSignature
        manager.setSessionHostFacts(extAgentId, sessionId, {
          toolHostRunning: true,
          subagentDispatchProjected:
            sendOptions.pluginTools?.some((tool) => tool.name === "dispatch_agent") ?? false,
          hookRuntimeAvailable: true,
        })
        hostedServerNames = hosted.mcpServers.map((server) => server.name)
        externalMcpServers.unshift(...hosted.mcpServers)
      } else if (sendOptions.mcpServers && Object.keys(sendOptions.mcpServers).length > 0) {
        const { resolvedMcpServerMapToAcpConfigs } =
          await import("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers")
        externalMcpServers.push(
          ...resolvedMcpServerMapToAcpConfigs(sendOptions.mcpServers, sendOptions)
        )
      }
    }
    const turnComposition = sessionComposition(session)
    if (!verifiedNativeResume && turnComposition.verifiedNativeResume) {
      // Once another runtime takes a turn the original native history no
      // longer contains the full conversation. Returning to it needs a
      // fresh contextual handoff, not the stale verification marker.
      const {
        verifiedNativeResume: _verified,
        verifiedNativeResumeAgentId: _agentId,
        ...composition
      } = turnComposition
      await chooseSessionComposition(sessionId, composition)
    }
    if (resetExternalSession || (!hostSelection && nativeRoute && !nativeTargetId))
      useAgentRuntimeStore.getState().setSessionExternalLink(sessionId, undefined)
    // A session on THIS route: the gateway task the selection names, or
    // the agent's own session on a native turn. A session on the other
    // route is not one, however recently it ran: switching between the
    // agent's models and Cognia's hands the transcript over instead.
    const hasMatchingExternalSession =
      modelSelection.gatewayLink !== undefined || nativeTargetId !== undefined
    // The memory this route keeps, for the unseen-turns handoff below.
    const externalLane = externalLaneMemory(
      extAgentId,
      externalAgentRouteKey({ sessionId: modelSelection.gatewayLink, cogniaModel })
    )
    /** What the reply says about its turn from the start; how the turn went is added at its end. */
    const plannedRun = (): MessageRunMetadata => {
      const externalAgentName =
        useExternalAgentStore.getState().agents[extAgentId]?.name ??
        (turnRuntimeRef?.kind === "host" ? turnRuntimeRef.name : undefined)
      const externalRunModelId = externalModel ?? cogniaModel?.modelId
      const routing = buildRoutingRunMetadata(sendOptions)
      return {
        // Keep `providerId: "external"` — load-bearing for `laneMemoryOf` and
        // `getLatestRunProviderId` (external-agent compaction & handoff gates).
        providerId: "external",
        ...(externalRunModelId ? { modelId: externalRunModelId } : {}),
        ...(externalStartedAt !== undefined ? { startedAt: externalStartedAt } : {}),
        ...(routing ? { routing } : {}),
        // The agent that answered, not the conversation's agent mode: the
        // reply header named every Kimi Code turn "Standard".
        agent: externalAgentName
          ? { ...turnAgentStamp(sendOptions.execution), name: externalAgentName }
          : turnAgentStamp(sendOptions.execution),
        ...(routeStamp ? { route: routeStamp } : {}),
      }
    }
    /** The turn as the Host keeps it in its own copy of the conversation, where it keeps one. */
    let handedHistoryOver = false
    const recordForHost = async (): Promise<RunRecord | undefined> => {
      const questionId = turnMessageId(next, skipAppend ? null : userMsg.id)
      if (!questionId) return undefined
      const { prepareRunRecord } =
        await import("@/lib/ai/agent/external/runtimes/remote/run-record")
      const edited = callOptions?.branchTag?.edit?.messageId
      try {
        const prepared = await prepareRunRecord({
          chatSessionId: sessionId,
          questionId,
          ...(callOptions?.regenerateBranch
            ? { branch: { kind: "regenerate" as const } }
            : edited
              ? { branch: { kind: "edit" as const, editsMessageId: edited } }
              : {}),
          activeBranches: store.getState().sessions[sessionId]?.activeBranchByGroup,
          reply: {
            messageId: assistantId,
            metadata: { ...(delegatedMeta ?? {}), run: plannedRun() },
          },
        })
        handedHistoryOver = prepared?.wholeHistory ?? false
        return prepared?.record
      } catch (error) {
        // The turn goes on without it and stays on this device alone.
        chatLog.warn("the Host cannot keep this turn", { error })
        return undefined
      }
    }
    // A Host that keeps the turn holds the conversation, and it alone learns
    // whether the agent's session goes on. It tells the agent what is missing.
    const hostRecord = hostSelection ? await recordForHost() : undefined
    const startsAnew =
      resetExternalSession ||
      externalContinuationContext !== undefined ||
      !hasMatchingExternalSession
    if (!hostRecord && (startsAnew || !verifiedNativeResume)) {
      externalContinuationContext =
        (await externalAgentHandoffText(
          // An agent that resumes a session on this route never saw what any
          // other memory answered since it last did: an `@claude` turn, a
          // stretch on the conversation's own lane between two `@codex`
          // turns, or this same agent on its other route.
          startsAnew
            ? externalHistoryMessages
            : unseenForeignTurns(externalHistoryMessages, externalLane),
          {
            session,
            appSettings,
            sessionId,
            executionRunId,
            whole: startsAnew,
            ...(gatewayController ? { signal: gatewayController.signal } : {}),
          }
        )) || undefined
    }
    // All adapters consume prompt text. The custom context field alone
    // is only understood by some runtimes and cannot carry the handoff.
    const assembledExternalPrompt = withForeignTurnsContext(
      externalContinuationContext ?? "",
      externalSendText
    )
    const externalExecutionPrompt = gateWorkbenchProviderPayload({
      content: assembledExternalPrompt,
      messages: [],
      sendOptions,
    }).content as string
    // The turn's images (attached, or sampled from a video), in a format
    // agents read. The local lane asks this agent and its model what they
    // can see before sending; a Host lane hands them to the Host, which
    // answers the same question against its own agent when the turn
    // starts. Whatever stays behind is named, with what to do about it.
    const { prepareExternalTurnImages, withheldTurnImages } =
      await import("@/lib/ai/agent/external/session/turn-images")
    const turnImages = await prepareExternalTurnImages(externalTurn.images)
    const turnAgentName =
      useExternalAgentStore.getState().agents[extAgentId]?.name ??
      (turnRuntimeRef?.kind === "host" ? turnRuntimeRef.name : undefined)
    const warnExternalUndelivered = (
      omitted: ExternalTurnOmissions,
      withheld: TurnImagesWithheld[]
    ) =>
      warnUndeliveredAttachments(
        "external",
        { omitted, withheld, agent: turnAgentName },
        turnManifest
      )
    // What a local turn continues: the Cognia task its model binding names, or
    // the agent's own session.
    const executionSessionId = resetExternalSession
      ? undefined
      : (modelSelection.gatewayLink ?? nativeTargetId)
    let deliveredImages: ExternalAgentImageContent[] = []
    if (hostSelection) {
      deliveredImages = turnImages.ready.map((image) => image.content)
      warnExternalUndelivered(externalTurn.omitted, withheldTurnImages(turnImages, null))
    } else {
      const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
      const imageVerdict =
        turnImages.ready.length > 0
          ? await getExternalAgentManager().resolvePromptAttachments(
              extAgentId,
              turnImages.ready.map((image) => image.content),
              {
                ...(externalModel ? { model: externalModel } : {}),
                ...(cogniaModel !== undefined ? { cogniaModel } : {}),
                // The session the turn continues, whose model list names
                // the model it runs on.
                ...(executionSessionId ? { sessionId: executionSessionId } : {}),
              }
            )
          : null
      deliveredImages = imageVerdict?.delivered ?? []
      warnExternalUndelivered(
        externalTurn.omitted,
        withheldTurnImages(turnImages, imageVerdict?.withheld ?? null)
      )
    }
    // Reuse the completed instruction pipeline, including selected skills,
    // project context and per-turn additions, on the external lane too.
    const externalSystemPrompt = [sendOptions.systemPrompt, sendOptions.appendSystemPrompt]
      .filter((section): section is string => typeof section === "string" && !!section.trim())
      .join("\n\n")
    // An official engine replaces this thread prompt by the thread's engine
    // mode (ADR-0268 §2). A local agent's manager does it from `threadTurn`;
    // a Host forwards a run's prompt as given, so its configuration's turn
    // resolves it here from the configuration the Host reports.
    const threadTurn = { ...(session?.engineMode ? { engineMode: session.engineMode } : {}) }
    const hostThreadSystemPrompt = hostSelection
      ? await resolveHostThreadSystemPrompt(
          hostSelection.configId,
          externalSystemPrompt || undefined,
          threadTurn.engineMode
        )
      : undefined

    await assertPersonalContextReaders(sessionId, sendOptions, executionRunId)
    const currentExternalHistory = await preparePersonalHistory(
      sessionId,
      selectVisibleMessages(
        await listMessages(sessionId),
        store.getState().sessions[sessionId]?.activeBranchByGroup ?? {}
      ),
      { executionRunId, session }
    )
    if (currentExternalHistory.visibilityDigest !== externalPersonalHistory.visibilityDigest) {
      await invalidateTranscriptRuntime(sessionId)
      throw new Error("personal_visibility_changed")
    }
    if (isSessionAside && session?.surfaceBinding?.kind === "session") {
      const currentSource = await buildPersonalAsideContext(
        sessionId,
        session.surfaceBinding.sessionId,
        executionRunId
      )
      if (currentSource.visibilityDigest !== personalAsideSourceDigest) {
        await invalidateTranscriptRuntime(sessionId)
        throw new Error("personal_history_context_changed")
      }
    }

    const currentHostLink = hostSelection ? externalSessionLinkForSession(sessionId) : undefined
    const reusableHostNativeSessionId =
      nativeRoute && currentHostLink?.host && !isGatewaySessionLink(currentHostLink.sessionId)
        ? currentHostLink.sessionId
        : undefined
    const retainedExecutionSessionId = resetExternalSession
      ? undefined
      : hostSelection
        ? modelSelection.gatewayLink && !modelSelection.rebind
          ? modelSelection.gatewayLink
          : reusableHostNativeSessionId
        : executionSessionId
    // Existing sessions need the new digest even when the adapter does
    // not repeat their id in an event or in the completed result.
    persistExternalSession(retainedExecutionSessionId)
    await externalSessionWrite
    if (externalSessionWriteError) throw externalSessionWriteError

    // A turn that threw has no result; what it had reported by then counts.
    const spentOn = (result?: ExternalAgentResult | null) =>
      result ? result.tokenUsage : streamedUsage.current()
    bookUsage = async (result) => {
      const usage = spentOn(result)
      if (!usage) return
      useSessionContextStore.getState().recordSnapshot(sessionId, {
        sdkUsage: null,
        windowUsage: externalTokenUsageToUsageInfo(usage),
        ...((externalModel ?? cogniaModel?.modelId)
          ? { modelId: externalModel ?? cogniaModel?.modelId }
          : {}),
        providerId: externalAgentProviderId(extAgentId),
      })
      // On a Cognia model the gateway booked every request it served, under
      // this conversation and its workspace, so the turn books nothing more;
      // the message keeps the agent's own accounting. On the agent's own
      // models Cognia paid nothing, and the row says so.
      await recordExternalAgentUsage({
        sessionId,
        messageId: assistantId,
        usage,
        model: externalModel ?? cogniaModel?.modelId,
        payer: managedGatewayTask ? "cognia" : "agent",
        providerId: externalAgentProviderId(extAgentId),
        ...(runProjectId ? { projectId: runProjectId } : {}),
        durationMs: result?.duration,
        at: Date.now(),
      }).catch((error) => chatLog.warn("recordExternalAgentUsage failed", { error }))
    }
    sealReply = async ({ result, failure }) => {
      sealCoalescer()
      // Persist this session's final list. The slice already holds the
      // live writes (keyed by session), so read it back; fall back to a
      // locally-assembled list if the slice was somehow cleared.
      const finalAssistant: UIMessage = {
        id: assistantId,
        role: "assistant",
        parts: assistantParts,
        metadata: {
          ...(delegatedMeta ?? {}),
          ...(replyBranch ??= claimReplyBranch(assistantId)),
          run: { providerId: "external", startedAt: externalStartedAt },
        },
      }
      const withRun = attachRunMetadataToLastAssistant(
        store.getState().sessions[sessionId]?.messages ?? [...baseList, finalAssistant],
        buildCompletedRunMetadata({
          ...plannedRun(),
          completedAt: Date.now(),
          reportedDurationMs: result?.duration,
          ...(failure !== undefined ? { finishReason: "error_incomplete_stream" } : {}),
          // Which of the agent's memories answered, so the route resumed
          // next can be told what this one said.
          externalAgent: {
            agentId: extAgentId,
            route: externalAgentRouteKey({
              sessionId: result?.sessionId ?? modelSelection.gatewayLink,
              cogniaModel,
            }),
          },
        })
      )
      // The agent's own token accounting — including the context occupancy
      // and window size it reports (ACP `usage_update`, Codex
      // `modelContextWindow`). Without this the turn lands with no usage at
      // all and the context read-out shows an empty window for a session
      // that is anything but.
      const spent = spentOn(result)
      const withUsage = spent
        ? attachUsageToLastAssistant(
            withRun,
            externalTokenUsageToUsageInfo(spent) as unknown as Record<string, unknown>
          )
        : withRun
      // Where the agent wrote this turn in its own thread, for a later rewind.
      const sealedMessages = nativeTurnEntry
        ? withEngineEntry(withUsage, nativeTurnEntry)
        : withUsage
      // A tool whose result frame was lost would otherwise read as still running
      // after every reload.
      const finalMessages =
        failure !== undefined
          ? closeOpenToolParts(sealedMessages, failure).messages
          : sealedMessages
      store.getState().replaceSessionMessages(sessionId, finalMessages)
      chatTurnPerformance.beginFinalPersistence(sessionId)
      await persistMessages(sessionId, finalMessages, externalFence)
      await bookUsage?.(result)
      chatTurnPerformance.endFinalPersistence(sessionId)
      if (session?.branchSeed) {
        void clearBranchSeed(sessionId).catch((error) =>
          chatLog.error("clearBranchSeed failed", error)
        )
        if (sessionId.startsWith("import:") && session.importOwnership !== "native-bound") {
          void freezeImportedSession(sessionId).catch((error) =>
            chatLog.error("freezeImportedSession failed", error)
          )
        }
      }
      registry.release(sessionId)
      // Plugin bus: a reply is in the transcript (ids only).
      emitSystemBusEvent(SystemEvents.MESSAGE_RECEIVED, { sessionId })
    }

    // The turn reaches the agent here, after the history, the session link
    // and the personal-visibility checks above (perf audit UI25: marking it
    // before them counted that preparation as response time).
    chatTurnPerformance.markDispatched(sessionId, "external")
    // Two executors, one contract. `executeOnRemoteHostAgent` presents
    // the same `(prompt, { onEvent }) => ExternalAgentResult | null`
    // shape over the companion plane, so everything downstream of this
    // call — the coalescer, the parts, the failure and fallback paths —
    // is shared rather than duplicated per lane.
    const result =
      hostSelection && executeOnRemoteHostAgent && remoteRunId
        ? await executeOnRemoteHostAgent(externalExecutionPrompt, {
            contentSafety: sendOptions.contentSafety,
            // ADR-0269 §4: a person's own send queues its sandbox as theirs
            // on the Host too; automated turns are derived.
            ...(localChatRunAuthorization(callOptions)
              ? { executionOrigin: "person" as const }
              : {}),
            signal: gatewayController.signal,
            onCancelHandle: (cancel) => {
              unregisterPairedStop?.()
              unregisterPairedStop = registerPairedExternalRunStop(sessionId, cancel)
            },
            // The host's closed turn protocol has no permission override.
            // Read-only asides fall back before here; unlocked asides use
            // the same config stamp/default authority as their main chat.
            stamp: {
              configId: hostSelection.configId,
              revision: hostSelection.revision,
              lifecycleGeneration: hostSelection.lifecycleGeneration,
            },
            chatSessionId: sessionId,
            ...(resetExternalSession ? { resetExternalSession: true } : {}),
            onDispatching: (origin) => {
              remoteOrigin = origin
              remoteRunDispatched = true
            },
            onStarted: () => {
              remoteRunAccepted = true
              startGoalTurn()
              ctx.recordStartedMode?.()
              persistExternalSession(pendingRemoteSessionId)
              // The Host holds the conversation now: read it from there.
              if (handedHistoryOver) invalidateSessionHistory(sessionId)
            },
            ...(hostRecord ? { record: hostRecord } : {}),
            workspaceCapture: {
              runId: chatRunId,
              assistantMessageId: assistantId,
              userMessageId: turnMessageId(next, skipAppend ? null : userMsg.id),
            },
            // Only the gateway task the selection names, or a non-gateway native
            // Host session on a native turn. A native turn after a Cognia one
            // must never hand the Host that gateway task id.
            ...(!resetExternalSession && modelSelection.gatewayLink && !modelSelection.rebind
              ? { externalSessionId: modelSelection.gatewayLink }
              : !resetExternalSession && reusableHostNativeSessionId
                ? { externalSessionId: reusableHostNativeSessionId }
                : {}),
            newRunId: () => remoteRunId,
            ...externalModelAxes,
            systemPrompt: hostThreadSystemPrompt,
            allowedTools: sendOptions.allowedTools,
            mcpServers: externalMcpServers,
            ...(deliveredImages.length > 0
              ? {
                  attachments: deliveredImages,
                  // The Host's verdict, or the route's (an older Host, a
                  // failed upload), for the images it did not pass on.
                  onAttachmentsWithheld: (verdict: RemoteAttachmentsWithheld) =>
                    warnExternalUndelivered(
                      { attachments: [], unnamed: 0 },
                      withheldTurnImages({ ready: turnImages.ready, unreadable: [] }, verdict)
                    ),
                }
              : {}),
            onToolsUnavailable: () =>
              dispatchDiagnostic(
                createDiagnostic("externalToolsUnavailable", {
                  source: "external-agent",
                  message: tDiagnostics("code.externalToolsUnavailable.hint"),
                  meta: { sessionId, agentId: extAgentId },
                }),
                undefined,
                personalSinkHost.sessionPersonalSinkContext(sessionId)
              ),
            onEvent: handleExternalEvent,
          })
        : await executePersonalExternalTurn(
            executeOnExternalAgent,
            externalExecutionPrompt,
            {
              contentSafety: sendOptions.contentSafety,
              agentId: extAgentId,
              traceContext: {
                sessionId,
                turnId: executionRunId,
                ...(runProjectId ? { metadata: { projectId: runProjectId } } : {}),
              },
              ...externalTurnPermission,
              ...(gatewayController ? { signal: gatewayController.signal } : {}),
              ...(executionSessionId ? { sessionId: executionSessionId } : {}),
              // Cognia model A → B on the same task: the agent resumes its
              // own history on the new model (manager checks account,
              // device and runtime are unchanged).
              ...(!resetExternalSession && modelSelection.rebind ? { rebind: true } : {}),
              // Tells the manager not to fall back on the conversation's
              // previous session either: this turn starts a new task.
              ...(resetExternalSession ? { resetExternalSession: true } : {}),
              workingDirectory: sendOptions.cwd,
              systemPrompt: externalSystemPrompt || undefined,
              threadTurn,
              allowedTools: sendOptions.allowedTools,
              ...(deliveredImages.length > 0 ? { attachments: deliveredImages } : {}),
              ...externalModelAxes,
              context: {
                custom: {
                  additionalDirectories: sendOptions.additionalDirectories ?? [],
                  chatSessionId: sessionId,
                  mcpServers: externalMcpServers,
                  ...(sendOptions.env && Object.keys(sendOptions.env).length > 0
                    ? { layeredEnv: sendOptions.env }
                    : {}),
                  ...(sandboxToolHostLeaseIds ? { sandboxToolHostLeaseIds } : {}),
                  ...(externalContinuationContext
                    ? { conversationHistory: externalContinuationContext }
                    : {}),
                },
              },
              onEvent: handleExternalEvent,
            },
            { sessionId, executionRunId }
          )

    // Resumed local sessions may return their result without a session_start.
    if (!hostSelection && result?.success) ctx.recordStartedMode?.()
    if (result?.success) startGoalTurn()
    sealCoalescer()
    persistExternalSession(result?.sessionId)
    await externalSessionWrite
    if (externalSessionWriteError) throw externalSessionWriteError
    if (externalFence?.shouldPersist?.() === false) return true
    const failureReason =
      result && "failureReason" in result
        ? (result as Partial<RemoteExternalAgentResult>).failureReason
        : undefined
    const outcomeUnknown =
      remoteRunDispatched && (failureReason === "control_lost" || failureReason === "owner_aborted")
    if (gatewayController.signal.aborted) {
      if (!outcomeUnknown) await bookUsage(result)
      await settleAborted(result?.error ?? "Turn aborted", !outcomeUnknown)
      return true
    }

    if (!result) {
      await handleExternalFailure("No external agent available for this request")
      return true
    }

    if (outcomeUnknown || (hostSelection && failureReason === "control_lost")) {
      await settleUnknownOutcome(result.error ?? "control_lost")
      return true
    }

    // Failed, or frames of it never arrived. What did arrive is kept, and
    // nothing that waits for a complete turn goes on.
    if (!result.success) {
      await handleExternalFailure(result.error ?? "External agent execution failed", { result })
      return true
    }

    const hasVisibleContent = hasVisibleReply(assistantParts)

    // An agent that reported an error and produced nothing did not
    // complete: it was refused, and the provider's own words are the
    // only useful thing to show. Checked before the `finalResponse`
    // fallback below, which would otherwise paint an empty string over
    // the reason. Guarded on there being no visible content (text or media)
    // so a turn that recovered with a media-only reply is still a success.
    if (!hasVisibleContent && externalErrorDetail) {
      await handleExternalFailure(externalErrorDetail, { result })
      return true
    }

    // When the event stream never produced any visible text or media (some
    // agents only emit a single final response), fall back to the assembled
    // finalResponse to make sure the user always sees something.
    if (!hasVisibleContent) {
      const hasNonEmptyFinal =
        typeof result.finalResponse === "string" && result.finalResponse.trim().length > 0
      assistantParts = withFinalAnswer(assistantParts, result.finalResponse)
      if (hasNonEmptyFinal) {
        chatTurnPerformance.markFirstTextArrived(sessionId)
      }
      writeAssistant()
      sealCoalescer()
    }

    await sealReply({ result })
    const settledMessages = store.getState().sessions[sessionId]?.messages ?? []
    const settledAssistant = [...settledMessages]
      .reverse()
      .find((message) => message.role === "assistant")
    const goalTurn = ctx.goalTurn
    if (goalTurn && settledAssistant?.id === assistantId) {
      const tokensDelta = spentOn(result)?.totalTokens ?? 0
      finishGoal = () =>
        settleGoalTurn({
          sessionId,
          source: goalTurn.source,
          assistant: settledAssistant,
          tokensDelta,
          sendRef: goalTurn.sendRef,
          isCurrent: () =>
            !gatewayController.signal.aborted && externalFence?.shouldPersist?.() !== false,
          writeOptions: externalFence,
        })
    }
    await settleAttachedSessionTurn(sessionId, {
      outcome: "completed",
      summary: extractAssistantText(settledAssistant).trim(),
      messageId: settledAssistant?.id,
    }).catch((settleError: unknown) =>
      chatLog.warn("attached session completion state failed", { error: settleError })
    )
    store.getState().setSessionStatus(sessionId, "idle", { turnOutcome: "completed" })
    await finishDirectChatExecutionRun(sessionId, "completed")
    chatTurnPerformance.finish(sessionId, "completed")
    const durationMs = finishBehaviorTurn(sessionId)
    if (durationMs !== undefined) {
      void trackEvent("chat.turn.completed", {
        sessionId,
        provider: "external",
        surface: "chat",
        durationMs,
      })
    }
    // Plugin bus: external-agent run finished (ids only).
    emitSystemBusEvent(SystemEvents.AGENT_COMPLETED, { sessionId })
    durableOutcome = { outcome: "completed" }
    externalTurnCompleted = true
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err))
    if (gatewayController.signal.aborted) {
      await settleAborted(error.message || "Turn aborted", !remoteRunDispatched)
      return true
    }
    // If `startRemoteExternalTurn` was already dispatched over the wire and
    // failed with an ambiguous transport/timeout error (not a definitive
    // pre-dispatch capability/policy refusal), treat the outcome as unknown
    // instead of offering a blind Retry that could duplicate side effects.
    const { HostConfigTargetError, HostConfigsUnsupportedError } =
      await import("@/lib/ai/agent/external/runtimes/remote/remote-host-configs")
    const preDispatchRefusal =
      error instanceof HostConfigsUnsupportedError ||
      (error instanceof HostConfigTargetError && error.reason === "host-changed")
    if (hostSelection && remoteRunId && remoteRunDispatched && !preDispatchRefusal) {
      await settleUnknownOutcome(error.message)
      return true
    }
    await handleExternalFailure(error.message, { error })
  } finally {
    try {
      // A turn that wrote no reply (stopped, or failed before its first
      // frame) still has its regenerate slot and edit owner armed, and no
      // `session_ended` drops them on this lane. A sidecar fallback has
      // already armed its own by now, which this leaves alone.
      disarmBranch()
      const hosted = externalToolHostsRef.current.get(sessionId)
      if (hosted) {
        const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
        const manager = getExternalAgentManager()
        const link = externalSessionLinkForSession(sessionId)
        const backgroundTurns =
          link?.agentId === extAgentId && !isGatewaySessionLink(link.sessionId)
            ? await manager
                .getSessionOperationCapabilities(extAgentId, link.sessionId)
                .then((caps) => caps.backgroundTurns === "supported")
                .catch(() => false)
            : false
        // Runtime-advertised autonomous turns retain the session broker
        // and its per-call permission gate between explicit prompts.
        if (!backgroundTurns) {
          if (manager.getAgent(extAgentId)) manager.setSessionHostFacts(extAgentId, sessionId, null)
          await hosted.host
            .pause()
            .catch((error) => chatLog.error("external tool host pause failed", error))
        }
      }
      unregisterPairedStop?.()
      unregisterPairedStop = undefined
      if (externalGatewayAbortRef.current.get(sessionId) === gatewayController) {
        externalGatewayAbortRef.current.delete(sessionId)
      }
      // However this turn ended, the adapter's waiters are gone. An entry
      // left behind would be an unanswerable dialog pinned over the pane —
      // the approval dialog has no close button, because on the SDK path
      // closing it would orphan a live promise. Released here rather than
      // on each exit path so a throw between them cannot skip it.
      await releaseExternalDecisionSurfaces()
      await ctx.settleDurableTurn?.(durableOutcome.outcome, durableOutcome.errorCode)
    } finally {
      settleExternalTurn()
      if (externalTurnSettlementsRef.current.get(sessionId) === externalTurnSettlement)
        externalTurnSettlementsRef.current.delete(sessionId)
    }
  }
  // A clean end replays what the user queued behind this turn — the
  // sidecar does this on `session_ended`, and without it a follow-up
  // typed on an external lane with no live steering sat queued forever.
  // After the `finally`, so the next turn cannot race this one's
  // teardown of its decision surfaces.
  if (externalTurnCompleted) {
    if (finishGoal) {
      if (store.getState().sessions[sessionId]?.pendingApprovals.length) return true
      if (drainSteerVia(sessionId, ownedContinuationRef)) return true
      // A slow judge must not hold the external dispatch lease. Its next turn re-enters admission.
      void finishGoal()
        .then((continued) => {
          if (!continued) {
            maybeDrainBackgroundResults(sessionId, { turnSettled: true })
            void drainSessionPeerMessages(sessionId).catch(() => undefined)
          }
        })
        .catch((error) => chatLog.warn("goal turn-driver failed", { error }))
      return true
    }
    // Drive an in-session plan exactly as the sidecar's settle does
    // (`plan-turn-settle.ts`): mark the step done and send the next one.
    const lastAssistant = [...(store.getState().sessions[sessionId]?.messages ?? [])]
      .reverse()
      .find((message) => message.role === "assistant")
    const dispatchedNextStep = await driveInSessionPlanAfterTurn({
      sessionId,
      step: callOptions?.planStep,
      lastResponse: extractAssistantText(lastAssistant),
      isActiveSession: () => sessionId === activeRef.current,
      dispatchNextStep: (userMessage, planStep) =>
        void ownedContinuationRef.current?.(userMessage, undefined, {
          sessionId,
          skipUserAppend: true,
          planStep,
        }),
    })
    // Follow-ups queued behind this turn wait for the next settle when a
    // plan step or steer batch was just dispatched; two turns must never start at once.
    if (!dispatchedNextStep) {
      const drainedSteer = drainSteerVia(sessionId, ownedContinuationRef)
      if (!drainedSteer) {
        maybeDrainBackgroundResults(sessionId, { turnSettled: true })
        void drainSessionPeerMessages(sessionId).catch(() => undefined)
      }
    }
  }
  if (store.getState().sessions[sessionId]?.errorDiagnostic) return rejectSend()
  return true
}

/**
 * The prompt a thread turn sends a paired Host's configuration (ADR-0268 §2):
 * what that configuration's integration makes of the thread prompt, the same
 * rule the manager applies to a local agent. A configuration the Host cannot
 * report keeps the thread prompt, as every Host configuration did before.
 */
export async function resolveHostThreadSystemPrompt(
  configId: string,
  prompt: string | undefined,
  threadMode: EngineMode | undefined
): Promise<string | undefined> {
  const [{ getRemoteHostConfig }, { threadSystemPromptFor }] = await Promise.all([
    import("@/lib/ai/agent/external/runtimes/remote/remote-host-configs"),
    import("@/lib/ai/agent/external/integrations/register"),
  ])
  try {
    const record = await getRemoteHostConfig(configId)
    return record ? threadSystemPromptFor(record.config, prompt, threadMode) : prompt
  } catch (error) {
    chatLog.warn("[external-agent] host configuration unreadable; thread prompt sent as given", {
      configId,
      error: error instanceof Error ? error.message : String(error),
    })
    return prompt
  }
}
