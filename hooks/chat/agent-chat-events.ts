"use client"

/**
 * Streaming event handler (`handleEvent`) and turn-coordination helpers for
 * active chat sessions.
 *
 * Processes runtime stream events, coalesces UI message updates, coordinates
 * tool approvals and auto-mode decisions, and drains queued steering turns.
 */
import { bindPersonalMessageChanges } from "@/lib/execution/personal-marks"

import { classifyTurnResult } from "@cognia/agent-config-types/turn-outcome"

import { hasCaptureResponder } from "@/lib/ai/agent/execution/hitl/approval-registry"
import { mergeInboundMessagesForStream } from "@/lib/db/inbound-stored-parts"
import { startTransition } from "react"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { revealArtifactInWorkspace } from "@/lib/artifacts/reveal"
import {
  applySdkEvent,
  extractUsage,
  mergeMemorySourcesIntoLastAssistant,
  mergeProjectClaimSourcesIntoLastAssistant,
  mergeProjectHistorySourcesIntoLastAssistant,
  mergeRetrievalSourcesIntoLastAssistant,
  mergeTwinSourcesIntoLastAssistant,
  mergeWebSearchSourcesIntoLastAssistant,
} from "@/lib/chat/sdk-message-adapter"
import { createDiagnostic } from "@cognia/diagnostics"
import { toDiagnostic } from "@/lib/diagnostics/to-diagnostic"
import { getGoalRuntime } from "@/lib/goal/runtime"
import { handleTurnComplete } from "@/lib/goal/turn-driver"
import { defaultLifecycleFirer } from "@/lib/ai/agent/execution/hooks/lifecycle-firer"
import { runAutoModeForTool } from "@/lib/ai/agent/execution/permissions/auto-mode-runner"
import { getPluginCommandRulesets } from "@/lib/plugin/registries/command-safety-registry"
import { parseSuggestedDelay } from "@/lib/goal/prompts"
import { getLoopRuntime } from "@/lib/loop/runtime"
import { useFusionCollabStore } from "@/stores/chat/fusion-collab-store"
import { handleLoopTurnComplete } from "@/lib/loop/turn-driver"
import { attemptRoutingFallback } from "@/lib/claude/routing-fallback"
import {
  finishAllRouterFusionTurns,
  finishRouterFusionTurn,
  handleRouterFusionSidecarFrame,
  routerFusionOutcomeOfResult,
  routerFusionOutcomeOfSessionEnd,
  routerFusionTurnActive,
} from "@/lib/router-fusion/gate/chat-events"
import { routerFusionRefusalDiagnostic } from "@/lib/router-fusion/gate/refusal-diagnostic"
import {
  applyArmedBranchReply,
  disarmBranchReply,
  stampBranchReply,
} from "@/lib/chat/branch-arming"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import {
  isHeldInBackgroundOnly,
  isSessionOpen,
  markPendingSteersFailed,
  maybeDrainSteer,
  sessionExternalLane,
  steerArmed,
} from "@/lib/chat/steer-runtime"
import {
  clearSidecarLogTrail,
  lastSidecarError,
  recordSidecarLog,
  type SidecarLogFrame,
} from "@/lib/chat/sidecar-log-trail"
import { drainProjectHistoryEvidence } from "@/lib/chat/history-evidence-registry"
import { drainSessionPeerMessages } from "@/lib/chat/session-peer-messaging"
import { settleAttachedSessionTurn } from "@/lib/chat/attached-session"
import { maybeDrainBackgroundResults, onBackgroundJobSettled } from "./background-result-runtime"
import {
  jobExitFromSettledFrame,
  outboxRecordFromJobExit,
} from "@/lib/background-tasks/job-settlement"
import { getSubagentApprovalRoute } from "@/lib/ai/agent/execution/delegation/subagent-approval-routes"
import { resolveRootSessionId } from "@/lib/ai/agent/team/root-session"
import {
  approveTool as dispatchApproveTool,
  toolResultDecision,
} from "@/lib/ai/agent/execution/sidecar-client"
import { answerPermission } from "./permission-answer-span"
import type { RemoteExecutionContext } from "@/lib/ai/agent/execution/remote-execution"
import { releaseSkillLoadContext } from "@/lib/skills/runtime-loader"
import { attachTwinProvenanceToLastAssistant } from "@/lib/twin/export-provenance"
import {
  armApprovalBackstop,
  clearApprovalBackstop,
  clearApprovalBackstops,
  releaseApprovalBackstops,
  isSessionAttached,
} from "@/lib/companion/remote-attach-registry"
import { notifyRemoteNeedsInput } from "@/lib/companion/needs-input-notifier"
import { approvalFromRequest, isCallerBoundRequest } from "@/lib/chat/approval-routing"
import { toolResultCallIds } from "@/lib/chat/canonical-projection"
import { listMessages, persistMessages, type MessagePersistOptions } from "@/lib/db/messages"
import { driveInSessionPlanAfterTurn, takePlanStepTurn } from "./plan-turn-settle"
import { SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import { getSession, recordSidecarConversation } from "@/lib/db/sessions"
import { takeRewindableStart } from "@/lib/chat/native-rewind"
import { resolveEffectiveCwdForSession } from "@/lib/chat/session-effective-cwd"
import {
  acknowledgeTranscriptRuntime,
  withTranscriptRuntimeLock,
  type TranscriptRuntimeFence,
} from "@/lib/chat/transcript/revision-events"
import { recordResultUsage } from "@/lib/db/session-usage"
import { useSessionContextStore } from "@/stores/chat/session-context-store"
import { isTurnOutcomeClaimed, isTurnUsageClaimed } from "@/lib/usage/claimed-turn-usage"
import { turnCostAuthority } from "@/lib/usage/turn-cost-authority"
import { recordProviderOutcome } from "@/lib/claude/provider-telemetry"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { useInFlightStore } from "@/stores/settings/in-flight-store"
import { annotateSpan, endSpan, recordEvent } from "@cognia/agent-trace/emitter"
import {
  clearToolSpansForSession,
  handleSdkEventForToolSpans,
  noteToolPermissionRequested,
  noteToolPermissionResolved,
} from "@cognia/agent-trace/chat-tool-spans"
import { attemptFailureOf, sessionEndError } from "@/lib/ai/routing/attempt-failure"
import { credentialOfSend } from "@/lib/ai/routing/provider-credential"
import { answeredDeployment, answeredRunMetadata } from "@/lib/chat/answered-deployment"
import { turnReplyOf, unansweredTurnUsageId, writesTurnReply } from "@/lib/chat/turn-reply"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import { bumpUnread } from "@/lib/db/session-state"
import {
  attachRunMetadataToLastAssistant,
  buildCompletedRunMetadata,
  buildRouterFusionRunMetadata,
  buildRoutingRunMetadata,
} from "@/lib/chat/message-run-metadata"
import { turnAgentStamp } from "@/lib/agent/composition/turn-agent-mode"
import { type AgentExecutionHandle } from "@/lib/ai/agent/execution/agent-execution-handle"
import { attachInteractiveGrounding } from "@/lib/rag/chat-grounding"
import { attachCheckpointCapture, captureCompactionCheckpoint } from "@/lib/rag/compaction-runtime"
import {
  dispatchTokenUsage as dispatchPluginTokenUsage,
  dispatchPostChatReceive as dispatchPluginPostChatReceive,
  dispatchPreToolUse as dispatchPluginPreToolUse,
  dispatchPostToolUse as dispatchPluginPostToolUse,
  dispatchOnAssistantMessage as dispatchPluginAssistantMessage,
} from "@/lib/plugin/messaging/agent-hook-dispatch"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import type {
  ClaudeEvent,
  PendingApproval,
  PermissionRequestEvent,
  SDKEventEnvelope,
  SDKPartialAssistantMessage,
} from "@cognia/agent-config-types"
import { mayBeOutboundCall } from "@/lib/policy/risk/outbound-tools"
import { isSubSessionId } from "@/lib/ai/agent/team/session-id"
import { useChatStore } from "@/stores/chat"
import { sdkSessionStorageFromOptions } from "@/lib/ai/agent/execution/claude-sdk-options"
import { useSettingsStore } from "@/stores/settings"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { routeAiRevision } from "@/lib/artifacts/route-ai-revision"
import { chatTurnPerformance } from "@/lib/perf/chat-turn-performance"
import { runtimeFailureSource } from "@/lib/perf/turn-failure-class"
import { partsHaveText } from "@/lib/chat/message-text"
import {
  finishDirectChatExecutionRun,
  projectDirectChatSdkMessage,
} from "@/lib/execution/direct-chat-run"
import { recordChatCanonicalEvents } from "@/lib/chat/canonical-sink"
import { settleChatTurnForSession } from "@/lib/work-submission/chat-adapter"
import { unfinishedSessionEnd } from "@/lib/work-submission/session-end"
import type { UIMessage } from "ai"
import {
  chatToolCallsById,
  behaviorTurnStartedAt,
  finishBehaviorTurn,
  rememberChatToolCall,
  rememberToolCallsFromSdkEvent,
} from "./agent-chat-tool-hooks"
import {
  SIDECAR_EXITED_TRACE_MESSAGE,
  extractAssistantText,
  goalJudgeClientWarned,
  renderGoalExitCard,
  renderLoopExitCard,
  runMemoryTasks,
  runUtilityModelTasks,
  scheduleGoalContinuation,
  scheduleLoopContinuation,
} from "./agent-chat-turn-tasks"
import type { SendFn } from "./agent-chat-turn-tasks"
import { closeOpenToolParts, hasOpenToolParts } from "@/lib/chat/phantom-run"
import { toolCallExecutionRunId, toolCallEgressRunId } from "@/lib/execution/acting-authority"
import { contextSourcesOf } from "@/lib/ai/agent/execution/contributions/context-sources"
import { randomIdPart } from "@/lib/db/row-id"

const chatLog = loggers.chat

async function settleChatTranscript(
  sessionId: string,
  terminalMessages: UIMessage[] | undefined,
  outcome: "completed" | "failed" | "cancelled",
  errorCode?: string,
  options?: MessagePersistOptions
): Promise<void> {
  if (options?.shouldPersist?.() === false) return
  // A failed turn delivers no further tool results: a call it left open would
  // render as "running" forever, across every reload. Close those as
  // interrupted in the slice and in the transcript written below.
  let messages = terminalMessages
    ? mergeInboundMessagesForStream(terminalMessages, sliceMessages(sessionId))
    : undefined
  if (outcome !== "completed" && messages && hasOpenToolParts(messages)) {
    messages = closeOpenToolParts(messages).messages
  }
  if (messages && messages !== terminalMessages && useChatStore.getState().sessions[sessionId]) {
    useChatStore.getState().replaceSessionMessages(sessionId, messages)
  }
  const settled = await settleChatTurnForSession(sessionId, {
    outcome,
    ...(errorCode ? { errorCode } : {}),
    ...(messages
      ? {
          writeTranscript: () => persistMessages(sessionId, messages, options),
        }
      : {}),
  })
  if (!settled && messages) {
    await persistMessages(sessionId, messages, options)
  }
}

/** Sub-session ids used by team chat embed `::char::` between the team
 * session id and the character id (see hooks/use-team-chat.ts). The direct
 * chat handler should ignore those — useTeamChat handles them. */
export function isTeamSubSession(sessionId: string): boolean {
  return isSubSessionId(sessionId)
}

/**
 * Per-session coalescing registry + authoritative mirror threaded in from the
 * hook. Every *open* session (active or a background pane) coalesces through
 * the registry so it streams live into its own slice; sessions with no open
 * pane persist immediately to Dexie and surface via unread badges as before.
 */
export interface StreamCoalescing {
  messagesMirrorRef: React.MutableRefObject<Map<string, UIMessage[]>>
  registry: SessionCoalescingRegistry
  getExecutionHandle: (sessionId: string) => AgentExecutionHandle | undefined
  transcriptFence?: TranscriptRuntimeFence
  /** Adjacent text or thinking deltas already waiting on this same block. */
  queuedDeltas?: readonly SDKPartialAssistantMessage[]
  /**
   * Continuations decided while the emitting turn settles (steer drain, the
   * next plan/goal/loop step) go through this ref, bound to the lease that held
   * the session when the frame was handled: they join it only while it is still
   * the owner and no Stop is pending. Deferred ones (timers, manual "Continue")
   * re-enter admission through `sendRef`.
   */
  ownedContinuationRef?: React.MutableRefObject<SendFn | null>
  /** Keeps that lease registered across a synchronous drain (never an await). */
  holdTurnLease?: (work: () => void) => void
}

/**
 * Upper bound on how long the renderer waits for Auto-mode's optional model
 * judge before giving up and showing the manual approval modal. Prevents a
 * wedged utility-LLM call from freezing a turn with no visible dialog.
 */
export const AUTO_MODE_DECISION_TIMEOUT_MS = 12_000

export function isArtifactAutoCreateEnabled(
  artifacts: { autoCreate?: boolean; agentAuthoring?: boolean } | null | undefined
): boolean {
  return artifacts?.autoCreate !== false && artifacts?.agentAuthoring !== false
}

/** Read a session's current slice messages (its streaming base). */
export function sliceMessages(sessionId: string): UIMessage[] {
  return useChatStore.getState().sessions[sessionId]?.messages ?? []
}

/**
 * Drain a session's queued steer through this hook's send (direct replay).
 *
 * `throwOnError` turns the send path's admission refusals into a rejection, so
 * the drain can tell a refused replay from an accepted one: the entries have
 * already left the queue, and only their bubbles can still carry them back.
 */
/**
 * Tracks turns whose attached-child completion already settled inside `case "event"`
 * (`result`) so the trailing `case "session_ended"` frame does not settle the same
 * turn a second time and overwrite `lastCompletedTurnAt`.
 */
const settledAttachedByResult = new Set<string>()
/** Sessions whose running turn has written into its reply. */
const repliedTurns = new Set<string>()
const attachedSettleKey = (sessionId: string, turnId?: string) => `${sessionId}:${turnId ?? ""}`

export function drainSteerVia(
  sessionId: string,
  sendRef: React.MutableRefObject<SendFn | null>
): boolean {
  return maybeDrainSteer(sessionId, (payload, webSearchContext, replyTo, references) => {
    const send = sendRef.current
    if (!send) return Promise.resolve(false)
    return send(payload, undefined, {
      sessionId,
      steerDrain: true,
      ...(references?.submittedAt !== undefined ? { submittedAt: references.submittedAt } : {}),
      ...(references?.localAuthorization
        ? { localAuthorization: references.localAuthorization }
        : {}),
      throwOnError: true,
      webSearchContext,
      ...(replyTo ? { replyTo } : {}),
      ...(references?.attachmentManifest
        ? { attachmentManifest: references.attachmentManifest }
        : {}),
      ...(references?.citations ? { citations: references.citations } : {}),
      ...(references?.promptPreamble ? { promptPreamble: references.promptPreamble } : {}),
      // A derived brief replays as the automation's turn (ADR-0239).
      ...(references?.automatedTurn ? { automatedTurn: references.automatedTurn } : {}),
    }).then(() => true)
  })
}

/**
 * Every permission answer this module gives — a plugin's firewall, the allow
 * list, auto-mode, an outbound plan, the unanswered-ask backstops — goes out
 * through here, so the call's tool span learns the answer (and a backstop's
 * `timeout`) the moment it is made, before the reply's round trip (audit F07).
 */
function approveTool(...args: Parameters<typeof dispatchApproveTool>): Promise<void> {
  const [sessionId, requestId, decision, , , , attribution] = args
  return answerPermission(
    { sessionId, requestId, decision, authority: attribution?.authority },
    () => dispatchApproveTool(...args)
  )
}

/**
 * Run Auto-mode command-safety evaluation for a permission request and resolve
 * it when the decision is definitive. Returns `true` when the ask was answered
 * (allow/deny), `false` when it should fall through to the manual approval
 * modal. Fail-open: any error is treated as undecided (`false`). Shared by the
 * subagent-ask routing branch and the normal open-pane branch.
 */
export async function tryAutoModeDecision(
  evt: {
    sessionId: string
    requestId: string
    toolName: string
    input: unknown
    /** ADR-0201: approve-every-call — auto mode may deny it, never allow it. */
    requiresPerCallApproval?: boolean
  },
  respond?: (decision: "allow" | "deny", message?: string) => Promise<void>
): Promise<boolean> {
  try {
    const settings = useSettingsStore.getState().settings
    const { buildUtilityLlmClient } = await import("@/lib/ai/generation/utility-client")
    const judgeClient = buildUtilityLlmClient({
      session: null,
      appSettings: settings,
      override: settings?.agentPermissions?.autoApprove?.judgeModel,
      featureId: "command-safety",
    })
    // The model judge tier (`rules+model`) has no internal timeout, so a wedged
    // utility-LLM fetch would otherwise hang this handler forever with NO
    // approval dialog shown. Bound it: on timeout fall through to the manual
    // modal (treat as undecided) instead of swallowing the request.
    const decision = await Promise.race([
      runAutoModeForTool({
        toolName: evt.toolName,
        input: evt.input,
        settings,
        client: judgeClient,
        locale: settings?.language,
        pluginRules: getPluginCommandRulesets(),
        // Where the command starts: the session's effective working directory,
        // the same chain the send path resolves. Read only when the
        // request is a shell command under Auto-mode.
        resolveCwd: async () => {
          const session = await getSession(evt.sessionId)
          return session ? resolveEffectiveCwdForSession(session) : undefined
        },
        // The judge cache is scoped to this session's instruction epoch — a
        // mid-turn steer bumps it, so a verdict reached under the instruction
        // the user just redirected away from is never reused.
        contextKey: evt.sessionId,
        promptContext: { sessionId: evt.sessionId },
      }),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), AUTO_MODE_DECISION_TIMEOUT_MS)
      }),
    ])
    if (decision && decision.decision === "allow") {
      // A per-call tool is a person's decision every time: fall through to
      // the prompt instead of letting a rule or the judge answer for them.
      if (evt.requiresPerCallApproval === true) return false
      if (respond) await respond("allow")
      else
        await approveTool(evt.sessionId, evt.requestId, "allow", undefined, undefined, undefined, {
          authority: "policy-rule",
        })
      return true
    }
    if (decision && decision.decision === "deny") {
      if (respond) await respond("deny", `auto-denied (${decision.source}): ${decision.reason}`)
      else
        await approveTool(
          evt.sessionId,
          evt.requestId,
          "deny",
          `auto-denied (${decision.source}): ${decision.reason}`,
          undefined,
          undefined,
          { authority: "policy-deny" }
        )
      return true
    }
  } catch (err) {
    chatLog.error("auto-mode evaluation failed", err)
  }
  return false
}

/**
 * A background-held session (a project thread, ADR-0204) waits this long for a
 * person before its ask is denied: nobody is looking at it, so the visible-pane
 * window would deny every ask before its owner could come back to it.
 */
export const HELD_SESSION_APPROVAL_BACKSTOP_MS = 24 * 60 * 60 * 1000

/** An awaiting tool remains bounded even if its only pane is later hidden/closed. */
function pushInteractiveApproval(
  approval: PendingApproval,
  callerBound: boolean,
  ownerSessionId = approval.sessionId
) {
  useChatStore.getState().pushApproval(approval)
  armApprovalBackstop(
    approval.sessionId,
    approval.requestId,
    () => denyTimedOutApproval(approval, ownerSessionId),
    {
      ...(isHeldInBackgroundOnly(ownerSessionId)
        ? { timeoutMs: HELD_SESSION_APPROVAL_BACKSTOP_MS }
        : {}),
      ...(approval.toolUseID ? { toolUseId: approval.toolUseID } : {}),
      // A device attached to this conversation may answer it too.
      ...(callerBound ? {} : { ask: { requestedAt: Date.now(), ...approval } }),
    }
  )
}

function denyTimedOutApproval(approval: PendingApproval, ownerSessionId: string) {
  const owner = useChatStore.getState().sessions[ownerSessionId]
  // A decision already removed the request. A missing slice, however, means
  // the pane closed; the sidecar still needs its timeout denial.
  if (
    owner &&
    !owner.pendingApprovals.some(
      (pending) => pending.requestId === approval.requestId && pending.status !== "interrupted"
    )
  )
    return
  void approveTool(
    approval.sessionId,
    approval.requestId,
    "deny",
    "auto-denied: approval timed out",
    undefined,
    undefined,
    // Nobody answered: not a refusal, so it fences nothing (ADR-0239).
    { authority: "timeout" }
  )
    .then(() => {
      useChatStore
        .getState()
        .markApprovalInterrupted(approval.requestId, approval.sessionId, "approval timed out")
    })
    .catch((error) => chatLog.error("approval backstop deny failed", error))
}

/**
 * Plan an outbound tool call before any allow list, auto-mode answer or card
 * sees it (ADR-0239); see `planOutboundAsk` for what each answer means.
 */
async function planOutboundAsk(
  evt: PermissionRequestEvent,
  unattended: boolean,
  executionRunId: string
) {
  // A GitHub write (ADR-0239) is told apart by its arguments there.
  if (!mayBeOutboundCall(evt.toolName, evt.input)) return null
  const { planOutboundAsk: plan } = await import("@/lib/policy/action-review/plan-tool-call")
  return plan(
    evt,
    { unattended, executionRunId, settings: () => useSettingsStore.getState().settings },
    (decision, message, attribution) =>
      approveTool(
        evt.sessionId,
        evt.requestId,
        decision,
        message,
        undefined,
        undefined,
        attribution
      )
  )
}

export async function handleEvent(
  evt: ClaudeEvent,
  activeRef: React.MutableRefObject<string | null>,
  allowListRef: React.MutableRefObject<string[]>,
  pendingBranchTagRef: React.MutableRefObject<Map<string, { groupId: string; index: number }>>,
  pendingBranchOwnerRef: React.MutableRefObject<Map<string, string>>,
  sendRef: React.MutableRefObject<SendFn | null>,
  coalescing: StreamCoalescing
) {
  // An in-process background shell ended (a sidecar with no job supervisor):
  // the same outbox entry `jobs://exited` writes (ADR-0249). Not a turn event.
  const jobExit = jobExitFromSettledFrame(evt)
  if (jobExit) {
    const record = outboxRecordFromJobExit(jobExit, "renderer")
    if (record) void onBackgroundJobSettled(record)
    return
  }
  // Captures own response commands; durable Bot/plugin drivers also claim
  // transcript ingestion so an open desktop pane cannot persist it twice.
  if (hasCaptureResponder(evt)) return
  const { messagesMirrorRef, registry, getExecutionHandle } = coalescing
  const continuationRef = coalescing.ownedContinuationRef ?? sendRef
  const frame = evt as ClaudeEvent & {
    sessionId?: string
    turnId?: string
    attemptId?: string
    transcriptInvalidationId?: string
  }
  const fenceTranscript = [
    "event",
    "sdk_session_id",
    "sdk_option_warning",
    "session_ended",
    "permission_request",
    "permission_interrupted",
    "tool_result_review",
  ].includes(evt.type)
  const capturedWriteOptions =
    fenceTranscript && frame.sessionId && coalescing.transcriptFence
      ? await coalescing.transcriptFence.capture(frame.sessionId, frame.transcriptInvalidationId)
      : undefined
  const isCurrentEvent = () => {
    if (capturedWriteOptions?.shouldPersist?.() === false) return false
    const currentTurn = frame.sessionId
      ? useChatStore.getState().lastSendBySession[frame.sessionId]?.options.turnId
      : undefined
    return !frame.turnId || !currentTurn || frame.turnId === currentTurn
  }
  const writeOptions = capturedWriteOptions
    ? { ...capturedWriteOptions, shouldPersist: isCurrentEvent }
    : undefined
  if (fenceTranscript && !isCurrentEvent()) return
  // Skip events for team sub-sessions outright — useTeamChat handles them.
  if (
    (evt.type === "event" ||
      evt.type === "session_ended" ||
      evt.type === "permission_request" ||
      evt.type === "sdk_session_id") &&
    typeof evt.sessionId === "string" &&
    isTeamSubSession(evt.sessionId)
  ) {
    return
  }
  switch (evt.type) {
    case "call_reserve_request":
    case "call_attempt_result":
    case "ledger_bypassed":
      // Router + Fusion ledger frames (ADR-0188). Only a turn sent with a ledger
      // stamp produces them; handled on the session's queue so a call's result
      // is booked before the turn's `result` seals the run.
      await handleRouterFusionSidecarFrame(evt)
      return
    case "ready":
      // A fresh sidecar: every line the trail holds was printed by a process
      // that no longer exists, so none of them can explain anything this one
      // goes on to do. Without this the buffer only ever grew for the life of
      // the renderer and a pre-restart warning outlived the crash it followed.
      clearSidecarLogTrail()
      return
    case "log": {
      // Kept, never rendered. A log line is not a turn outcome — a warning
      // mid-stream would show as a failure on a turn that goes on to succeed,
      // and the terminal state belongs to the lifecycle events. What the trail
      // is for is the `sidecar_exited` case below, which until now raised
      // "the backend stopped" with the stderr line that explains it discarded.
      recordSidecarLog(evt as unknown as SidecarLogFrame, Date.now())
      return
    }
    case "command_ack": {
      // ADR-0127: the host dropped a retried idempotent command (interrupt /
      // approve / compact / set-model / close) as a duplicate. The first
      // delivery already had its effect and produced its own events, so the
      // only correct reaction is to record the collision — never to re-run
      // the command's optimistic state change. Previously this frame fell
      // through unhandled.
      chatTurnPerformance.markCommandDeduped(evt.sessionId)
      return
    }
    case "sidecar_exited": {
      // The sidecar process died. It will NOT emit the per-session
      // `session_ended` events for the turns it was serving, so every
      // streaming / awaiting-approval session would otherwise freeze forever
      // (composer disabled, chat lease + in-flight counter stuck). Settle each
      // one exactly as a terminal errored `session_ended` would: stop the
      // in-flight counter, drop backstops / open tool spans, interrupt any live
      // approval, seal the slice, and surface a retryable error (which also
      // releases the chat lease via the status→error subscription). Mirrors the
      // mobile transport's sidecar_exited handling (use-remote-session-stream).
      // Router + Fusion (ADR-0188): every ledgered turn of this window ends
      // with the process — including one whose pane is closed.
      repliedTurns.clear()
      const sealingFusionTurns = finishAllRouterFusionTurns({
        code: "SIDECAR_EXITED",
        message: SIDECAR_EXITED_TRACE_MESSAGE,
      })
      if (sealingFusionTurns) await sealingFusionTurns
      const chat = useChatStore.getState()
      for (const [sid, slice] of Object.entries(chat.sessions)) {
        if (slice.status !== "streaming" && slice.status !== "awaiting_approval") continue
        const activeRail = chatTurnPerformance.getRail(sid)
        if (
          sessionExternalLane(sid) !== null ||
          activeRail === "external" ||
          activeRail === "standalone" ||
          activeRail === "router-fusion" ||
          activeRail === "squad"
        ) {
          continue
        }
        const terminalWriteOptions = await coalescing.transcriptFence?.capture(
          sid,
          chat.lastSendBySession[sid]?.options.transcriptInvalidationId
        )
        if (terminalWriteOptions?.shouldPersist?.() === false) continue
        const terminalMessages = messagesMirrorRef.current.get(sid) ?? slice.messages
        useInFlightStore.getState().settle(sid)
        clearApprovalBackstops(sid)
        clearToolSpansForSession(sid, "sidecar_exited")
        // A dead sidecar can't emit `permission_interrupted`, so interrupt any
        // pending approval here — the same honest "interrupted" treatment.
        for (const approval of slice.pendingApprovals) {
          chat.markApprovalInterrupted(approval.requestId, sid, "sidecar exited")
        }
        // Open panes flush their coalesced React commit; closed panes have no
        // commit pending but (ADR-0127) may hold a debounced Dexie write and an
        // in-flight mirror — flush + drop those for every streaming session.
        registry.get(sid).commit.flush()
        registry.get(sid).persist.cancel()
        registry.release(sid)
        messagesMirrorRef.current.delete(sid)
        // The last error line the dying process printed, redacted and capped.
        // `message` is the diagnostic's documented slot for raw technical
        // detail, so this reaches the card as supporting text without becoming
        // the label — the code still decides what this failure *is*.
        const cause = lastSidecarError(sid)
        for (const key of [...settledAttachedByResult]) {
          if (key.startsWith(`${sid}:`)) settledAttachedByResult.delete(key)
        }
        await settleAttachedSessionTurn(sid, {
          outcome: "error",
          error: cause?.message ?? "Sidecar exited",
        }).catch((error) => chatLog.warn("attached session sidecar-exit state failed", { error }))
        chat.setSessionDiagnostic(
          sid,
          createDiagnostic("sidecarExited", {
            source: "chat",
            ...(cause ? { message: cause.message } : {}),
            meta: { sessionId: sid },
          })
        )
        const cached = chat.lastSendBySession[sid] as
          { options?: { spanId?: string; provider?: string } } | undefined
        if (cached?.options?.spanId) {
          endSpan(cached.options.spanId, {
            errorType: "turn_error",
            errorMessage: SIDECAR_EXITED_TRACE_MESSAGE,
          })
        }
        chatTurnPerformance.finish(sid, "failed", {
          failure: { from: "cognia", code: "sidecar_exited" },
        })
        const durationMs = finishBehaviorTurn(sid)
        if (durationMs !== undefined) {
          void trackEvent("chat.turn.failed", {
            sessionId: sid,
            surface: "chat",
            errorType: "sidecar_exited",
            durationMs,
            ...(cached?.options?.provider ? { provider: cached.options.provider } : {}),
          })
        }
        chat.clearLastSend(sid)
        await finishDirectChatExecutionRun(sid, "failed", Date.now(), "Sidecar exited")
        await settleChatTranscript(
          sid,
          terminalMessages,
          "failed",
          "sidecar_exit",
          terminalWriteOptions
        )
      }
      return
    }
    case "sdk_session_id": {
      // Point the thread at the rail's conversation so the next send on that
      // rail can pass it as `resumeSessionId` after a sidecar restart or reload.
      try {
        const rail = evt.runtimeAdapter ?? "claude-agent-sdk"
        const sent = useChatStore.getState().lastSendBySession[evt.sessionId]?.options
        const startedTurn = (evt as typeof evt & { turnId?: string }).turnId ?? frame.turnId
        await recordSidecarConversation(evt.sessionId, rail, evt.sdkSessionId, {
          // Claude Code keeps its transcript where this send told it to.
          ...(rail === "claude-agent-sdk" && sent
            ? { storage: sdkSessionStorageFromOptions(sent) }
            : {}),
          // A conversation opened on an empty thread or as a rewind's cut
          // holds exactly the transcript: a later rewind may cut it too.
          ...(rail === "claude-agent-sdk" && takeRewindableStart(evt.sessionId, startedTurn)
            ? { rewindable: true }
            : {}),
        })
      } catch (err) {
        chatLog.error("recordSidecarConversation failed", err)
        return
      }
      if (!isCurrentEvent()) return
      const options = useChatStore.getState().lastSendBySession[evt.sessionId]?.options
      const turnId = (evt as typeof evt & { turnId?: string }).turnId
      const initializedGeneration = frame.transcriptInvalidationId
      if (
        initializedGeneration ||
        (options?.transcriptInvalidationId &&
          typeof turnId === "string" &&
          turnId === options.turnId)
      ) {
        await acknowledgeTranscriptRuntime(
          evt.sessionId,
          initializedGeneration ?? options!.transcriptInvalidationId!
        )
      }
      return
    }
    case "session_ended": {
      // The turn is over — settle the in-flight counter FIRST (idempotent;
      // success, error, and abort all land here). A fallback retry below
      // re-begins against the next provider in the chain.
      useInFlightStore.getState().settle(evt.sessionId)
      repliedTurns.delete(evt.sessionId)
      useFusionCollabStore
        .getState()
        .settle(evt.sessionId, evt.error ? "failed" : "aborted", evt.error ? "error" : "aborted")
      // Turn-scoped branch bookkeeping dies with the turn — even one that
      // ended without a `result` to consume it. A stale entry would stamp the
      // NEXT unrelated turn's first message.
      pendingBranchTagRef.current.delete(evt.sessionId)
      pendingBranchOwnerRef.current.delete(evt.sessionId)
      disarmBranchReply(evt.sessionId)
      // Cancel any backstop deny still pending for a remote-routed approval
      // on this session (Remote Session Control).
      clearApprovalBackstops(evt.sessionId)
      // Close any tool span still open for this turn — every tool_use should
      // have already paired with its tool_result, but a call cut off by an
      // error or a Stop ends now, with how the turn ended, instead of staying
      // `pending` until the reaper calls it abandoned half an hour later.
      clearToolSpansForSession(
        evt.sessionId,
        evt.error
          ? "turn_failed"
          : unfinishedSessionEnd(evt)?.outcome === "cancelled"
            ? "interrupted"
            : "turn_ended"
      )
      // Router + Fusion (ADR-0188): a ledgered turn with a `result` was sealed
      // there. One that ended without one — an error, a refusal, a stop — is
      // sealed here, before a routing fallback may start the next run.
      if (routerFusionTurnActive(evt.sessionId)) {
        await finishRouterFusionTurn(evt.sessionId, routerFusionOutcomeOfSessionEnd(evt))
      }
      // A refusal ended the turn: the provider did not fail, so neither its
      // breaker nor a routing fallback may react.
      const routerFusionRefusal = evt.routerFusionRefusal
      // Nothing was sent at all — no provider resolved. Same rule: the
      // provider did not fail, so its breaker and the fallback stay out of it.
      const providerUnresolved = evt.providerUnresolved
      const terminalMessages =
        messagesMirrorRef.current.get(evt.sessionId) ??
        useChatStore.getState().sessions[evt.sessionId]?.messages
      // A hidden retained pane has no decision owner but still has a live
      // slice. Settle it as well, so revealing it cannot revive stale streaming
      // state or strand an already-queued user turn.
      const sealOpen =
        isSessionOpen(evt.sessionId) || Boolean(useChatStore.getState().sessions[evt.sessionId])
      // How a clean end ended, from the frame it carries: both built-in rails
      // attach the turn's `result` (or mark a Stop `interrupted`).
      const unfinished = unfinishedSessionEnd(evt)
      const sealSession = (sid: string) => {
        registry.get(sid).commit.flush()
        registry.get(sid).persist.cancel()
        registry.release(sid)
        messagesMirrorRef.current.delete(sid)
        releaseSkillLoadContext(sid)
      }
      if (sealOpen) {
        if (evt.error) {
          const failedSend = useChatStore.getState().lastSendBySession[evt.sessionId]
          const failedProvider = failedSend?.options.provider
          const failure =
            routerFusionRefusal || providerUnresolved
              ? ({ kind: "ended", message: evt.error } as const)
              : attemptFailureOf(sessionEndError(evt))
          // An engine that routes the turn itself records every attempt against
          // the candidate it went to, and has asked the others already.
          const ownAttempts = isTurnOutcomeClaimed(
            evt.sessionId,
            frame.turnId ?? failedSend?.options.turnId
          )
          // Recorded before a fallback takes the turn to the next candidate,
          // which replaces the cached send.
          if (failedProvider && failure.kind === "provider" && !ownAttempts) {
            recordProviderOutcome({
              providerId: failedProvider,
              ok: false,
              latencyMs:
                failedSend.startedAt === undefined
                  ? undefined
                  : Math.max(0, Date.now() - failedSend.startedAt),
              errorMessage: failure.message,
              errorClass: failure.errorClass,
              httpStatus: failure.httpStatus,
              retryAfterMs: failure.retryAfterMs,
              credential: credentialOfSend(failedSend.options),
              modelId: failedSend.options.model,
              sessionId: evt.sessionId,
              // Provider child span nests under this turn's root span.
              traceId: failedSend.options.traceId,
              parentSpanId: failedSend.options.spanId,
              surface: "chat",
            })
          }
          // `true` when the next candidate has the turn: the UI stays in
          // `streaming` and shows no error.
          const retried =
            failure.kind === "provider" &&
            !ownAttempts &&
            (await attemptRoutingFallback(evt.sessionId, failure.errorClass))
          if (!retried) {
            // Permanent failure — commit + persist the final partial and drop
            // the mirror. (A retry re-issues `send`, which clears it itself.)
            sealSession(evt.sessionId)
            settledAttachedByResult.delete(attachedSettleKey(evt.sessionId, evt.turnId))
            await settleAttachedSessionTurn(evt.sessionId, {
              outcome: "error",
              error: evt.error,
            }).catch((error) => chatLog.warn("attached session error state failed", { error }))
            useChatStore.getState().setSessionDiagnostic(
              evt.sessionId,
              routerFusionRefusal
                ? await routerFusionRefusalDiagnostic({
                    code: routerFusionRefusal.code,
                    reasons: routerFusionRefusal.message ? [routerFusionRefusal.message] : [],
                    sessionId: evt.sessionId,
                    ...(failedSend?.options.spanId ? { spanId: failedSend.options.spanId } : {}),
                  })
                : toDiagnostic(
                    providerUnresolved
                      ? new ProviderResolutionError({ reason: evt.error, ...providerUnresolved })
                      : evt.error,
                    {
                      source: "provider",
                      meta: {
                        sessionId: evt.sessionId,
                        ...(typeof evt.httpStatus === "number"
                          ? { httpStatus: evt.httpStatus }
                          : {}),
                        ...(typeof evt.retryAfterMs === "number"
                          ? { retryAfterMs: evt.retryAfterMs }
                          : {}),
                        ...(failedProvider ? { providerId: failedProvider } : {}),
                      },
                    }
                  )
            )
            // End the agent-trace span on permanent failure (no retry). The
            // success path closes the span via the `sdkResult` branch in
            // case "event" instead.
            const spanId = failedSend?.options.spanId
            if (spanId) {
              endSpan(spanId, {
                errorType: "turn_error",
                errorMessage: evt.error,
              })
            }
            chatTurnPerformance.finish(evt.sessionId, "failed", {
              failure: runtimeFailureSource("turn_error", evt.error),
            })
            const durationMs = finishBehaviorTurn(evt.sessionId)
            if (durationMs !== undefined) {
              void trackEvent("chat.turn.failed", {
                sessionId: evt.sessionId,
                surface: "chat",
                durationMs,
                errorType: routerFusionRefusal
                  ? "router_fusion_refused"
                  : providerUnresolved
                    ? "provider_unresolved"
                    : typeof evt.httpStatus === "number"
                      ? `http_${evt.httpStatus}`
                      : "provider_error",
                ...(failedProvider ? { provider: failedProvider } : {}),
              })
            }
            useChatStore.getState().clearLastSend(evt.sessionId)
            await finishDirectChatExecutionRun(evt.sessionId, "failed", Date.now(), evt.error)
            await settleChatTranscript(
              evt.sessionId,
              terminalMessages,
              "failed",
              "turn_error",
              writeOptions
            )
          }
        } else if (unfinished) {
          // A clean end of a turn that did not finish: a ceiling, a reply cut
          // at the token limit, a refusal, or a Stop. The partial reply stays
          // visible; the run, its plan handoff and its submission end as
          // failed (or cancelled), so nothing that waits on the work reads it
          // as done.
          sealSession(evt.sessionId)
          settledAttachedByResult.delete(attachedSettleKey(evt.sessionId, evt.turnId))
          await settleAttachedSessionTurn(evt.sessionId, {
            outcome: "error",
            error: unfinished.reason,
          }).catch((error) => chatLog.warn("attached session unfinished state failed", { error }))
          useChatStore.getState().setSessionStatus(evt.sessionId, "idle", {
            turnOutcome: unfinished.outcome === "cancelled" ? "interrupted" : "failed",
          })
          chatTurnPerformance.finish(
            evt.sessionId,
            unfinished.outcome === "cancelled" ? "cancelled" : "failed",
            unfinished.outcome === "cancelled"
              ? undefined
              : { failure: runtimeFailureSource(unfinished.reason) }
          )
          const cached = useChatStore.getState().lastSendBySession[evt.sessionId]
          if (cached?.options.spanId) {
            // A turn settled as failed ends its trace root as an error, so
            // trace views count it as one; a Stop keeps its finish reason
            // and stays a cancellation, not a failure.
            endSpan(
              cached.options.spanId,
              unfinished.outcome === "cancelled"
                ? { finishReasons: [unfinished.reason] }
                : {
                    finishReasons: [unfinished.reason],
                    errorType: "turn_error",
                    errorMessage: unfinished.reason,
                  }
            )
          }
          finishBehaviorTurn(evt.sessionId)
          useChatStore.getState().clearLastSend(evt.sessionId)
          await finishDirectChatExecutionRun(
            evt.sessionId,
            unfinished.outcome,
            Date.now(),
            unfinished.reason
          )
          await settleChatTranscript(
            evt.sessionId,
            terminalMessages,
            unfinished.outcome,
            unfinished.reason,
            writeOptions
          )
        } else {
          // Clean end without a content-bearing result event (e.g. tool-only
          // turn): flush pending streaming work and drop the mirror.
          sealSession(evt.sessionId)
          chatTurnPerformance.finish(evt.sessionId, "completed")
          const cached = useChatStore.getState().lastSendBySession[evt.sessionId]
          if (cached?.options.spanId) endSpan(cached.options.spanId, { finishReasons: ["stop"] })
          const durationMs = finishBehaviorTurn(evt.sessionId)
          if (durationMs !== undefined) {
            void trackEvent("chat.turn.completed", {
              sessionId: evt.sessionId,
              provider: cached?.options.provider ?? "unknown",
              surface: "chat",
              durationMs,
            })
          }
          useChatStore.getState().clearLastSend(evt.sessionId)
          await finishDirectChatExecutionRun(evt.sessionId, "completed")
          await settleChatTranscript(
            evt.sessionId,
            terminalMessages,
            "completed",
            undefined,
            writeOptions
          )
          const settleKey = attachedSettleKey(evt.sessionId, evt.turnId)
          if (!settledAttachedByResult.delete(settleKey)) {
            const finalAssistant = terminalMessages?.findLast((m) => m.role === "assistant")
            const summary = finalAssistant
              ? (extractAssistantText(finalAssistant) ?? "").trim()
              : ""
            await settleAttachedSessionTurn(evt.sessionId, {
              outcome: "completed",
              summary,
              messageId: finalAssistant?.id,
            }).catch((error) => chatLog.warn("attached session completion state failed", { error }))
          }
          // Only let the verifier append its running card after this transcript is committed.
          if (isCurrentEvent()) useChatStore.getState().setSessionStatus(evt.sessionId, "idle")
        }
        // Turn settled — replay any steer the user queued mid-run. A clean end
        // always drains; an errored end drains only when an explicit
        // "interrupt & steer" armed it (a natural error keeps the queue).
        let drainedSteer = false
        if (!evt.error || steerArmed.has(evt.sessionId)) {
          const holdTurnLease = coalescing.holdTurnLease ?? ((work: () => void) => work())
          holdTurnLease(() => {
            drainedSteer = drainSteerVia(evt.sessionId, continuationRef)
          })
        } else {
          // Errored end with nothing armed: the queue is deliberately preserved,
          // but no settle is coming to deliver it. Say so on the bubbles so the
          // user gets retry / discard instead of a message stuck on "queued".
          markPendingSteersFailed(evt.sessionId, evt.error)
        }
        // Then deliver any settled background-run results. Steer wins: if the
        // steer replay just started a new turn, defer these to the NEXT settle.
        if (!drainedSteer) {
          maybeDrainBackgroundResults(evt.sessionId, { turnSettled: true })
          void drainSessionPeerMessages(evt.sessionId).catch(() => undefined)
        }
      }
      if (!sealOpen) {
        // ADR-0127: a closed pane now debounces its Dexie writes too, so its
        // end-of-turn must flush whatever is pending and drop the in-flight
        // mirror — otherwise the last delta of a background turn could sit in
        // the debouncer past the session's end.
        registry.get(evt.sessionId).persist.cancel()
        registry.release(evt.sessionId)
        messagesMirrorRef.current.delete(evt.sessionId)
        const outcome = evt.error ? "failed" : (unfinished?.outcome ?? "completed")
        const detail = evt.error ?? unfinished?.reason
        await finishDirectChatExecutionRun(evt.sessionId, outcome, Date.now(), detail)
        await settleChatTranscript(
          evt.sessionId,
          terminalMessages,
          outcome,
          evt.error ? "turn_error" : unfinished?.reason,
          writeOptions
        )
        const settleKey = attachedSettleKey(evt.sessionId, evt.turnId)
        if (!settledAttachedByResult.delete(settleKey)) {
          const finalAssistant = terminalMessages?.findLast((m) => m.role === "assistant")
          const summary = finalAssistant ? (extractAssistantText(finalAssistant) ?? "").trim() : ""
          await settleAttachedSessionTurn(
            evt.sessionId,
            outcome === "completed"
              ? { outcome: "completed", summary, messageId: finalAssistant?.id }
              : { outcome: "error", error: detail }
          ).catch((error) => chatLog.warn("attached session background settle failed", { error }))
        }
      }
      return
    }
    case "permission_interrupted": {
      // The sidecar waiter died (turn aborted / session closed) — the tool was
      // already denied SDK-side. Mark the approval instead of dropping it so
      // the dialog shows an honest "interrupted" notice with Dismiss. Team
      // sub-session ids are re-bucketed inside the store action (same routing
      // as pushApproval), so this handles direct and team sessions alike.
      useChatStore.getState().markApprovalInterrupted(evt.requestId, evt.sessionId, evt.reason)
      // Nothing is left to deny once the waiter is gone.
      clearApprovalBackstop(evt.sessionId, evt.requestId)
      // The tool span's permission wait ended unanswered (audit F07).
      noteToolPermissionResolved({
        sessionId: evt.sessionId,
        requestId: evt.requestId,
        decision: "interrupted",
      })
      return
    }
    case "explicit_tool_allowed": {
      // ADR-0239 shadow mode: an outbound call a permission shortcut let
      // through without asking. Recorded with what the policy would have done.
      void import("@/lib/policy/action-review/plan-tool-call")
        .then(({ recordOutboundShadowObservation }) =>
          recordOutboundShadowObservation(evt, {
            unattended: !isSessionOpen(evt.sessionId),
            settings: () => useSettingsStore.getState().settings,
          })
        )
        .catch((err) => chatLog.error("outbound shadow record failed", err))
      return
    }
    case "permission_request": {
      // Canonical event log: recorded at the TOP of the case so every exit path
      // below (plugin deny, plugin modify, allowlist auto-approve, subagent
      // auto-deny, remote routing, the modal) leaves the same record that the
      // gate was reached. The matching `permission-resolved` is emitted by
      // `approveTool`. Tool ARGUMENTS stay out unless the `toolDetails` debug
      // tier is armed — they are the payload, not the decision.
      recordChatCanonicalEvents(evt.sessionId, [
        {
          kind: "permission-request",
          requestId: evt.requestId,
          toolName: evt.toolName,
          defaultToNo: evt.defaultToNo,
          suppressAlwaysAllowRule: evt.suppressAlwaysAllowRule,
        },
      ])
      // The call's tool span starts waiting here (audit F07); every exit
      // below journals the answer, which closes the wait on the span.
      if (evt.toolUseID) {
        noteToolPermissionRequested({
          sessionId: evt.sessionId,
          requestId: evt.requestId,
          toolUseId: evt.toolUseID,
        })
      }
      // Remember the call for the post-tool (`tool_result_review`) hook.
      rememberChatToolCall(
        evt.toolUseID ?? "",
        evt.toolName,
        (evt.input as Record<string, unknown>) ?? {}
      )
      // Plugin tool firewall (`onPreToolUse`, W3.1): a deny short-circuits
      // before every user-facing approval flow (allowlist, auto-mode, modal);
      // a modify approves with the plugin's rewritten args (same semantics as
      // the agent-executor responder). Fail-open — adapter-hooks swallows
      // dispatcher errors and returns `allow`.
      //
      // ADR-0201: an approve-every-call tool (`requiresPerCallApproval`) is a
      // person's decision on EVERY call. A plugin may still deny it, but its
      // "modify" never approves it and the always-allow list never applies —
      // the request falls through to the user with its original input.
      const perCall = evt.requiresPerCallApproval === true
      {
        const pre = await dispatchPluginPreToolUse(
          evt.toolName,
          evt.input,
          evt.sessionId,
          evt.nativeTool,
          {
            sessionId: evt.sessionId,
            executionRunId: toolCallEgressRunId(evt.sessionId, frame.turnId, frame.attemptId),
          }
        )
        if (pre.action === "deny") {
          try {
            await approveTool(
              evt.sessionId,
              evt.requestId,
              "deny",
              pre.reason ?? "denied by plugin onPreToolUse",
              undefined,
              undefined,
              { authority: "policy-deny" }
            )
          } catch (err) {
            chatLog.error("plugin pre-tool deny failed", err)
          }
          return
        }
        if (
          !perCall &&
          !mayBeOutboundCall(evt.toolName, evt.input) &&
          pre.action === "modify" &&
          !mayBeOutboundCall(evt.toolName, pre.modifiedArgs) &&
          pre.modifiedArgs
        ) {
          try {
            await approveTool(
              evt.sessionId,
              evt.requestId,
              "allow",
              undefined,
              pre.modifiedArgs,
              undefined,
              {
                authority: "policy-rule",
              }
            )
          } catch (err) {
            chatLog.error("plugin pre-tool modify failed", err)
          }
          return
        }
      }
      // ADR-0239: an outbound call is planned before any shortcut answers it.
      // Nobody watches a session that is neither open, attached nor routed to
      // a parent, so it is planned as unattended.
      const outbound = await planOutboundAsk(
        evt,
        !getSubagentApprovalRoute(evt.sessionId) &&
          !isSessionOpen(evt.sessionId) &&
          !isSessionAttached(evt.sessionId),
        toolCallEgressRunId(evt.sessionId, frame.turnId, frame.attemptId) ?? ""
      )
      if (outbound?.answered) return
      const personOnly = outbound?.personOnly === true
      const outboundFields: Pick<
        PendingApproval,
        "outbound" | "suppressAlwaysAllowRule" | "requiresPerCallApproval"
      > = {
        ...(outbound?.review ? { outbound: outbound.review } : {}),
        ...(personOnly ? { suppressAlwaysAllowRule: true, requiresPerCallApproval: true } : {}),
      }
      // Auto-approve if the user has previously allowed this tool.
      if (!perCall && !personOnly && allowListRef.current.includes(evt.toolName)) {
        try {
          await approveTool(
            evt.sessionId,
            evt.requestId,
            "allow",
            undefined,
            undefined,
            undefined,
            {
              authority: "policy-rule",
            }
          )
        } catch (err) {
          chatLog.error("auto-approve failed", err)
        }
        return
      }
      // Dispatched-subagent ask: the run is on an ephemeral (never-open)
      // session, so the legacy `!isOpen` branch below would silently
      // auto-deny it. Route it to the PARENT chat session instead (Claude Code
      // v2.1.186 parity) — unless the user opted back into auto-deny. The ask
      // still runs through the auto-mode command-safety evaluation.
      const subagentRoute = getSubagentApprovalRoute(evt.sessionId)
      if (subagentRoute) {
        const mode = useSettingsStore.getState().settings?.agentPermissions?.subagentAsks
        if (mode === "auto-deny") {
          try {
            await approveTool(
              evt.sessionId,
              evt.requestId,
              "deny",
              "auto-denied: subagent asks disabled",
              undefined,
              undefined,
              { authority: "system" }
            )
          } catch (err) {
            chatLog.error("subagent auto-deny failed", err)
          }
          return
        }
        const decided = !personOnly && (await tryAutoModeDecision(evt))
        if (decided) return
        pushInteractiveApproval(
          {
            sessionId: evt.sessionId,
            requestId: evt.requestId,
            toolUseID: evt.toolUseID,
            toolName: evt.toolName,
            input: evt.input,
            title: evt.title,
            displayName: evt.displayName,
            description: evt.description,
            blockedPath: evt.blockedPath,
            decisionReason: evt.decisionReason,
            defaultToNo: evt.defaultToNo,
            // A per-call tool never becomes a standing grant, whichever flag
            // the request arrived with — every surface reads this one field.
            suppressAlwaysAllowRule:
              evt.suppressAlwaysAllowRule || evt.requiresPerCallApproval || undefined,
            ...(evt.requiresPerCallApproval ? { requiresPerCallApproval: true } : {}),
            ...outboundFields,
            origin: "subagent",
            subagentId: subagentRoute.subagentId,
            subagentRunId: subagentRoute.runId,
          },
          isCallerBoundRequest(evt),
          // The session the user looks at; a nested subagent's parent is ephemeral.
          resolveRootSessionId(evt.sessionId)
        )
        return
      }
      // An open pane (focused OR background tab/split) surfaces the approval
      // inline in *its* pane — `pushApproval` routes by `approval.sessionId`,
      // so a gate in session B never blocks or is confused with session A's.
      const isOpen = isSessionOpen(evt.sessionId)
      if (!isOpen) {
        // Remote Session Control: if a remote device holds a CONTROL lease on
        // this (non-open) session, route the approval to it instead of
        // auto-denying. The remote already received this permission_request
        // frame over its event stream and will resolve it via agent_resolve_permission.
        // Observers do not count — holding a prompt open for a device that may
        // only watch stalls the turn until the backstop denies it.
        // The sidecar's canUseTool has no timeout of its own, so arm a
        // backstop deny that fires only if the remote never answers — the
        // next SDK event for this session (the turn proceeding) cancels it.
        if (isSessionAttached(evt.sessionId)) {
          armApprovalBackstop(
            evt.sessionId,
            evt.requestId,
            () => {
              void approveTool(
                evt.sessionId,
                evt.requestId,
                "deny",
                "auto-denied: remote approval timed out",
                undefined,
                undefined,
                { authority: "timeout" }
              ).catch((err) => chatLog.error("remote backstop deny failed", err))
            },
            {
              ...(evt.toolUseID ? { toolUseId: evt.toolUseID } : {}),
              ...(isCallerBoundRequest(evt)
                ? {}
                : {
                    ask: {
                      ...approvalFromRequest(evt),
                      ...outboundFields,
                      requestedAt: Date.now(),
                    },
                  }),
            }
          )
          // Notify a backgrounded (WS-closed) watcher via push so it can come
          // back and decide before the backstop denies.
          // Ids only — the notifier resolves which attached devices to wake and
          // never puts the tool name on a push.
          void notifyRemoteNeedsInput({
            sessionId: evt.sessionId,
            requestId: evt.requestId,
          })
          return
        }
        // No remote watcher — default-deny rather than block silently.
        try {
          await approveTool(
            evt.sessionId,
            evt.requestId,
            "deny",
            "auto-denied: session not open",
            undefined,
            undefined,
            { authority: "system" }
          )
        } catch (err) {
          chatLog.error("non-open deny failed", err)
        }
        return
      }
      // Auto mode: auto-decide shell-command safety (deterministic rules +
      // optional small-model judge). A non-"ask" decision short-circuits the
      // approval modal; anything uncertain falls through to the manual prompt.
      if (!personOnly && (await tryAutoModeDecision(evt))) return
      const approval: PendingApproval = {
        sessionId: evt.sessionId,
        requestId: evt.requestId,
        toolUseID: evt.toolUseID,
        toolName: evt.toolName,
        input: evt.input,
        title: evt.title,
        displayName: evt.displayName,
        description: evt.description,
        blockedPath: evt.blockedPath,
        decisionReason: evt.decisionReason,
        defaultToNo: evt.defaultToNo,
        suppressAlwaysAllowRule:
          evt.suppressAlwaysAllowRule || evt.requiresPerCallApproval || undefined,
        ...(evt.requiresPerCallApproval ? { requiresPerCallApproval: true } : {}),
        ...(evt.toolAnnotations ? { toolAnnotations: evt.toolAnnotations } : {}),
        ...outboundFields,
      }
      pushInteractiveApproval(approval, isCallerBoundRequest(evt))
      return
    }
    case "tool_result_review": {
      // Plugin PostToolUse rewrite (W3.1): the sidecar paused before feeding
      // this tool result to the model. Dispatch to plugins; a returned
      // `modifiedResult` becomes the model-visible output. Always answer —
      // the sidecar is blocked on `claude_tool_result_decision`.
      const call = evt.toolUseId ? chatToolCallsById.get(evt.toolUseId) : undefined
      let updatedToolOutput: unknown
      try {
        const post = await dispatchPluginPostToolUse(
          evt.toolName || call?.name || "",
          call?.input ?? {},
          evt.result,
          evt.sessionId,
          { isError: evt.isError, ...(frame.turnId ? { turnId: frame.turnId } : {}) },
          {
            sessionId: evt.sessionId,
            executionRunId: toolCallEgressRunId(evt.sessionId, frame.turnId, frame.attemptId),
          }
        )
        updatedToolOutput = post.modifiedResult
      } catch {
        updatedToolOutput = undefined
      }
      try {
        await toolResultDecision(
          evt.sessionId,
          evt.reviewId,
          updatedToolOutput,
          (evt as typeof evt & { remoteExecutionContext?: RemoteExecutionContext })
            .remoteExecutionContext
        )
      } catch (err) {
        chatLog.error("tool result decision failed", err)
      }
      return
    }
    case "sdk_option_warning": {
      if (activeRef.current === evt.sessionId) {
        const t = await getRuntimeTranslator("chat.composer.toolbar")
        if (isCurrentEvent())
          toast.warning(t("sdkOptionWarning"), {
            description: evt.message,
            id: "sdk-option-" + evt.sessionId + "-" + evt.message,
          })
      }
      return
    }
    case "event": {
      let env = evt as SDKEventEnvelope
      const sessionId = env.sessionId
      if (env.event.type === "system") {
        const system = env.event as {
          subtype: string
          compact_outcome?: string
          content?: string
          attempt?: number
          max_retries?: number
          usage_limit?: { resets_at?: number }
          original_model?: string
          fallback_model?: string
          error?: string
          reason?: string
        }
        const isNotifiedSystemEvent =
          system.subtype === "session_writes_lost" ||
          system.compact_outcome === "failed" ||
          system.subtype === "mirror_error" ||
          system.subtype === "worker_shutting_down" ||
          (activeRef.current === sessionId &&
            (system.subtype === "api_retry" ||
              system.subtype === "model_refusal_fallback" ||
              system.subtype === "model_refusal_no_fallback"))
        if (isNotifiedSystemEvent) {
          const t = await getRuntimeTranslator("chat.composer.toolbar")
          if (!isCurrentEvent()) return
          if (system.subtype === "session_writes_lost") {
            toast.error(t("sdkHistoryLost"), { id: "sdk-history-" + sessionId })
          } else if (system.compact_outcome === "failed" && activeRef.current === sessionId) {
            toast.error(t("compactFailed", { reason: system.content ?? t("compactNothingYet") }), {
              id: "compact-" + sessionId,
            })
          } else if (system.subtype === "api_retry") {
            const attempt = typeof system.attempt === "number" ? system.attempt : 1
            const maxRetries = typeof system.max_retries === "number" ? system.max_retries : attempt
            const resetsAtSec = system.usage_limit?.resets_at
            const message =
              typeof resetsAtSec === "number" && Number.isFinite(resetsAtSec)
                ? t("sdkApiRetryUsageLimit", {
                    attempt,
                    maxRetries,
                    resetsAt: new Date(resetsAtSec * 1000).toLocaleTimeString(),
                  })
                : t("sdkApiRetry", { attempt, maxRetries })
            toast.warning(message, { id: "sdk-retry-" + sessionId })
          } else if (system.subtype === "model_refusal_fallback") {
            toast.warning(
              t("sdkModelRefusalFallback", {
                originalModel: system.original_model ?? "",
                fallbackModel: system.fallback_model ?? "",
              }),
              { id: "sdk-refusal-" + sessionId }
            )
          } else if (system.subtype === "model_refusal_no_fallback") {
            toast.error(
              t("sdkModelRefusalNoFallback", {
                originalModel: system.original_model ?? "",
              }),
              { id: "sdk-refusal-" + sessionId }
            )
          } else if (system.subtype === "mirror_error") {
            toast.warning(t("sdkMirrorError", { error: system.error ?? "" }), {
              id: "sdk-mirror-" + sessionId,
            })
          } else if (system.subtype === "worker_shutting_down") {
            toast.warning(t("sdkWorkerShuttingDown", { reason: system.reason ?? "" }), {
              id: "sdk-worker-" + sessionId,
            })
          }
        }
      }
      if (env.event.type === "prompt_suggestion") {
        // The SDK can emit this after `result`/session seal. It is composer
        // state, not a transcript mutation; the store fences its requested turn.
        if (isCurrentEvent() && frame.turnId) {
          useChatStore
            .getState()
            .receiveSessionPromptPrediction(
              sessionId,
              frame.turnId,
              (env.event as unknown as { suggestion: string }).suggestion
            )
        }
        return
      }
      await projectDirectChatSdkMessage(sessionId, env.event)
      if (!isCurrentEvent()) return
      if (coalescing.queuedDeltas?.length) {
        // Keep every original frame (including its UUID) in the canonical
        // log. Only the immutable UI snapshot needs a single combined delta.
        const first = env.event as SDKPartialAssistantMessage
        const block = first.event
        const delta = block.delta!
        const field = delta.type === "text_delta" ? "text" : "thinking"
        let text = delta[field]!
        for (const next of coalescing.queuedDeltas) {
          await projectDirectChatSdkMessage(sessionId, next)
          if (!isCurrentEvent()) return
          text += next.event.delta![field]!
        }
        env = {
          ...env,
          event: { ...first, event: { ...block, delta: { ...delta, [field]: text } } },
        }
      }
      // A call with a result is past its approval, however it was answered:
      // stand its backstop deny down (Remote Session Control). Other progress
      // is not an answer — parallel calls and subagents keep streaming while
      // one call waits on a phone.
      releaseApprovalBackstops(sessionId, toolResultCallIds(env.event))
      const isActive = sessionId === activeRef.current
      // Retained hidden panes keep their runtime slice current too. Visibility
      // controls approval ownership, not the lifetime of an accepted turn.
      // Sessions never opened in this renderer still use the Dexie-only path.
      const isOpen =
        isSessionOpen(sessionId) || Boolean(useChatStore.getState().sessions[sessionId])

      // Source of truth lives in Dexie. Load → apply → save → maybe sync store.
      // Mirror-first for an open session: the store commit may be a frame
      // behind (coalesced), so the mirror holds the true latest base. The base
      // is that session's *own* slice — never the focused session's — so a
      // background pane accumulates its own stream.
      // A closed pane used to re-read Dexie for every event, which is what
      // forced it to write Dexie for every event too (ADR-0127 §1). It now
      // keeps the same in-flight mirror as an open pane, so its writes can
      // ride the debounced persist path; the mirror is dropped once the turn
      // has been durably persisted.
      const base = isOpen
        ? (messagesMirrorRef.current.get(sessionId) ?? sliceMessages(sessionId))
        : (messagesMirrorRef.current.get(sessionId) ?? (await listMessages(sessionId)))
      if (!isCurrentEvent()) return
      const current = isOpen ? mergeInboundMessagesForStream(base, sliceMessages(sessionId)) : base
      if (current !== base) messagesMirrorRef.current.set(sessionId, current)

      // Track assistant tool_use blocks so the post-tool hook can correlate
      // `tool_result_review` events with the call's name + input.
      rememberToolCallsFromSdkEvent(env.event)

      if (
        env.event.type === "system" &&
        (env.event as { subtype?: string }).subtype === "fusion_collab"
      ) {
        useFusionCollabStore
          .getState()
          .applyEvent(sessionId, env.event as unknown as Record<string, unknown>)
      }

      const {
        messages: appliedMessages,
        turnComplete,
        result: sdkResult,
      } = applySdkEvent(current, env.event)
      // A `result` frame ends the stream, not necessarily the work. Only a
      // finished turn seals as completed here and drives what waits on it (the
      // plan step, the bus, post-receive hooks, artifacts). A failed frame is
      // settled by the `session_ended` that follows it with the error; a
      // ceiling, a truncated reply or a stop keeps its partial output and is
      // settled there as unfinished, while a goal or loop may still continue.
      // The adapter hands the frame back as `result`; the event is that frame.
      const turnOutcome = turnComplete ? classifyTurnResult(sdkResult ?? env.event) : undefined
      const turnFinished = turnOutcome?.kind === "completed"
      const turnFailed = turnOutcome?.kind === "failed"
      const writesReply = writesTurnReply(env.event, current, appliedMessages)
      if (writesReply) repliedTurns.add(sessionId)
      const reply = turnComplete
        ? turnReplyOf(appliedMessages, {
            wrote: repliedTurns.delete(sessionId),
            finished: turnFinished,
          })
        : undefined
      // A stream delta edits just the active assistant. Bind the changed row
      // without indexing the full transcript on every coalesced text batch.
      const stream = env.event.type === "stream_event"
      const tailEdit = stream && current.at(-1) !== appliedMessages.at(-1)
      if (current !== appliedMessages && !(turnComplete && !reply)) {
        bindPersonalMessageChanges(
          tailEdit ? [] : current,
          tailEdit ? appliedMessages.slice(-1) : appliedMessages,
          toolCallExecutionRunId(sessionId, frame.turnId, frame.attemptId)
        )
      }
      const deleteIds = stream ? [] : deletedMessageIds(current, appliedMessages)

      // Emit `execute_tool` child spans for every `tool_use` / `tool_result`
      // pair in this SDK event. The parent invoke_agent span was opened by
      // `send()` and its ids live on the cached SendOptions — we read them
      // here so child spans nest correctly under the same trace.
      const turnSpanForTools = useChatStore.getState().lastSendBySession[sessionId]?.options
      if (turnSpanForTools?.spanId && turnSpanForTools.traceId) {
        handleSdkEventForToolSpans({
          sessionId,
          traceId: turnSpanForTools.traceId,
          parentSpanId: turnSpanForTools.spanId,
          event: env.event as unknown as Parameters<typeof handleSdkEventForToolSpans>[0]["event"],
        })
      }

      // A turn that ended before it wrote anything changes no message.
      let nextMessages = turnComplete && !reply ? current : appliedMessages
      const systemEvent = env.event as {
        type?: string
        subtype?: string
        compact_metadata?: { pre_tokens?: number; post_tokens?: number }
      }
      if (systemEvent.type === "system" && systemEvent.subtype === "compact_boundary") {
        const postTokens = systemEvent.compact_metadata?.post_tokens
        if (typeof postTokens === "number" && Number.isSafeInteger(postTokens) && postTokens >= 0) {
          useSessionContextStore.getState().recordSnapshot(sessionId, {
            sdkUsage: null,
            windowUsage: { contextTokens: postTokens },
          })
        }
        const boundary = appliedMessages.findLast(
          (message) =>
            message.role === "system" &&
            (message.parts[0] as { type?: string } | undefined)?.type === "compact-boundary"
        )
        if (boundary) {
          const checkpoint = await withTranscriptRuntimeLock(sessionId, async () => {
            if (!isCurrentEvent()) return undefined
            // The checkpoint can contain the full pre-compaction transcript.
            // Read the authority while holding the mutation lock, including
            // edits from another window whose notification is still in flight.
            const session = await getSession(sessionId)
            if (
              !isCurrentEvent() ||
              session?.engineSession?.generation !== frame.transcriptInvalidationId
            )
              return undefined
            return captureCompactionCheckpoint({
              boundaryId: boundary.id,
              sessionId,
              metadata: systemEvent.compact_metadata ?? {},
              options: useChatStore.getState().lastSendBySession[sessionId]?.options,
            })
          })
          if (!checkpoint || !isCurrentEvent()) return
          nextMessages = attachCheckpointCapture(nextMessages, checkpoint)
          if (checkpoint.state === "stored") {
            // The `compact` event says the context was compacted; this says
            // which checkpoint it can be recovered from. Only a STORED one —
            // recording a locked/failed capture would name a checkpoint that
            // cannot be read back.
            recordChatCanonicalEvents(sessionId, [
              { kind: "checkpoint", checkpointId: checkpoint.checkpointId },
            ])
          }
        }
      }
      if (!isCurrentEvent()) return
      // Branch stamps (`lib/chat/branch-arming.ts`). A regenerate's reply
      // takes the slot its send armed, and is selected; an edit's replacement
      // owns every message its turn appends, so flipping the navigator back to
      // the original hides the new turn's replies along with the variant they
      // answer (`selectVisibleMessages` rule 2). This controller arms its own
      // sends in its refs; a turn the Host runs for a paired device is armed
      // by the HostState dispatcher instead.
      const pendingTag = pendingBranchTagRef.current.get(sessionId)
      const pendingOwner = pendingBranchOwnerRef.current.get(sessionId)
      if (pendingOwner && turnComplete) pendingBranchOwnerRef.current.delete(sessionId)
      const ownStamp = stampBranchReply(current, nextMessages, {
        tag: pendingTag,
        owner: pendingOwner,
      })
      const hostStamp = applyArmedBranchReply(
        sessionId,
        frame.turnId,
        current,
        ownStamp.messages,
        turnComplete
      )
      nextMessages = hostStamp.messages
      if (ownStamp.tagged) pendingBranchTagRef.current.delete(sessionId)
      const tagged = ownStamp.tagged ?? hostStamp.tagged
      if (tagged && isOpen) {
        useChatStore.getState().setSessionActiveBranch(sessionId, tagged.groupId, tagged.messageId)
      }

      // Plan-mode → tasks bridge: forward TodoWrite / TaskCreate / TaskUpdate
      // / TaskList / ExitPlanMode tool_use blocks to the agent-team store so
      // the workspace tasks panel surfaces the agent's own plan. Wrapped so
      // a bridge throw never breaks the chat event loop.
      //
      // Skipped for `stream_event` (token-delta) envelopes: every bridge below
      // consumes only assistant / user / system frames and would no-op — but
      // only AFTER this block paid a Dexie `getSession` read per token batch.
      // Gating here keeps the streaming hot path free of per-token IO.
      if (env.event.type !== "stream_event") {
        try {
          const session = await getSession(sessionId)
          // Bridge SDK-native subagents (the `opts.agents` / Task-tool path used by
          // workflow-editor and direct chat) into the runtime store so they render
          // in the chat subagent tree alongside `dispatch_agent` runs.
          const { applySdkSubagentBridge } = await import("@/lib/chat/sdk-subagent-bridge")
          const handle = getExecutionHandle(sessionId)
          if (handle) applySdkSubagentBridge(env.event, sessionId, handle)
          else applySdkSubagentBridge(env.event, sessionId)
          // ExitPlanMode capture (ADR-0045): project the SDK plan-mode plan into
          // a structured draft AgentPlan so it can be approved + executed through
          // the unified plan pipeline. Runs once per turn (turnComplete). Lazy
          // import keeps the plan runtime out of the hot path until used.
          const { captureExitPlanMode } = await import("@/lib/agent/plan/exit-plan-capture")
          await captureExitPlanMode(env.event, sessionId, session?.characterId)
          // create_plan / update_plan commit through plugin_tool_exec. These
          // replayable snapshots can arrive before execution or after failure.
        } catch (err) {
          chatLog.warn("plan capture failed", { error: err })
        }
      }

      // Twin sources injection — runs once per turn at `turnComplete`. The
      // twin module's identity section reported its chunks and style samples
      // under `contextSources["twin.identity"]` during `resolveSendOptions`;
      // we read them back from the lastSend cache (the same place
      // routing-fallback uses) and merge twin + style sources onto the last
      // assistant message's SourcesPart.
      let routerFusionSummary: Awaited<ReturnType<typeof finishRouterFusionTurn>> = null
      if (turnComplete) {
        // Router + Fusion (ADR-0188): seal a ledgered turn at its result, not at
        // `session_ended` — a goal, loop or steer continuation can start the
        // session's next run first. What it booked goes on the message and
        // into the usage row below.
        if (routerFusionTurnActive(sessionId)) {
          routerFusionSummary = await finishRouterFusionTurn(
            sessionId,
            routerFusionOutcomeOfResult(sdkResult)
          )
        }
      }
      if (turnComplete && reply) {
        const last = useChatStore.getState().lastSendBySession[sessionId]
        const webSearchCtx = last?.options.webSearchContext
        if (webSearchCtx) {
          const withWebSearch = mergeWebSearchSourcesIntoLastAssistant(nextMessages, webSearchCtx)
          if (withWebSearch !== nextMessages) {
            nextMessages = withWebSearch
          }
        }
        const twinCtx = contextSourcesOf(last?.options.contextSources, "twin.identity")
        if (twinCtx) {
          const withTwin = mergeTwinSourcesIntoLastAssistant(nextMessages, twinCtx)
          if (withTwin !== nextMessages) {
            nextMessages = withTwin
          }
          nextMessages = attachTwinProvenanceToLastAssistant(nextMessages, twinCtx.twinId)
        }
        // Long-term memory sources — same lastSend-cache read as twin, reported
        // by the memory module's `recall` context contribution.
        const memoryCtx = contextSourcesOf(last?.options.contextSources, "memory.recall")
        if (memoryCtx) {
          const withMemory = mergeMemorySourcesIntoLastAssistant(nextMessages, memoryCtx)
          if (withMemory !== nextMessages) {
            nextMessages = withMemory
          }
        }
        // Mined project claims — the same lastSend-cache read, reported by the
        // memory module's `continuity` context contribution.
        const projectClaimCtx = contextSourcesOf(last?.options.contextSources, "memory.continuity")
        if (projectClaimCtx) {
          const withClaims = mergeProjectClaimSourcesIntoLastAssistant(
            nextMessages,
            projectClaimCtx
          )
          if (withClaims !== nextMessages) nextMessages = withClaims
        }
        // History the model went and READ mid-turn. Unlike every merge above
        // it has no `options.*` slot — a tool call happens long after the
        // options were built — so it is drained from the renderer registry the
        // tool deposits into. The drain CLEARS: leaving it would re-cite these
        // sources on the next turn, which never opened them.
        const historyEvidence = drainProjectHistoryEvidence(sessionId)
        if (historyEvidence.length > 0) {
          const withHistory = mergeProjectHistorySourcesIntoLastAssistant(
            nextMessages,
            historyEvidence
          )
          if (withHistory !== nextMessages) nextMessages = withHistory
        }
        // The workspace and knowledge-base excerpts of the turn's one search.
        const withRetrieval = mergeRetrievalSourcesIntoLastAssistant(
          nextMessages,
          contextSourcesOf(last?.options.contextSources, "retrieval.search")
        )
        if (withRetrieval !== nextMessages) nextMessages = withRetrieval
        const completedAt = Date.now()
        const startedAt = behaviorTurnStartedAt.get(sessionId)
        const result = sdkResult as
          | {
              duration_ms?: number
              subtype?: string
            }
          | undefined
        nextMessages = attachRunMetadataToLastAssistant(
          nextMessages,
          buildCompletedRunMetadata({
            ...answeredRunMetadata(last?.options, answeredDeployment(last?.options, sdkResult), {
              requestedProviderId: last?.requestedProviderId,
              requestedModelId: last?.requestedModelId,
              attempts: last?.attemptIndex ?? 0,
              reason: last?.fallbackReason,
            }),
            startedAt,
            completedAt,
            reportedDurationMs: result?.duration_ms,
            finishReason: result?.subtype,
            routing: last?.options ? buildRoutingRunMetadata(last.options) : undefined,
            routerFusion: buildRouterFusionRunMetadata(last?.options, routerFusionSummary),
            // An engine-mode Claude Code turn ran without the session's
            // composition (ADR-0268 §9), so it carries no composition stamp.
            agent: turnAgentStamp(last?.options?.execution),
            // An addressed turn (`@claude`, a Squad member) names who answered;
            // the send path parked the stamp on the cached send.
            ...(last?.routeStamp ? { route: last.routeStamp } : {}),
          })
        )
        nextMessages = attachInteractiveGrounding(nextMessages, last?.options)
      }

      if (!isCurrentEvent()) return
      // Connector ingress can commit while the async source/metadata work above
      // is pending. Retain that canonical row at this event's final boundary.
      if (isOpen) {
        nextMessages = mergeInboundMessagesForStream(nextMessages, sliceMessages(sessionId))
      }
      let settledTranscriptInEvent = false
      if (nextMessages !== current) {
        const currentAssistant = current.findLast((message) => message.role === "assistant")
        const nextAssistant = nextMessages.findLast((message) => message.role === "assistant")
        // The first response is the first assistant text: a tool call,
        // reasoning or status frame arriving first is not something the
        // user can read (audit F01).
        if (
          nextAssistant &&
          nextAssistant !== currentAssistant &&
          chatTurnPerformance.awaitsFirstText(sessionId) &&
          partsHaveText(nextAssistant.parts)
        ) {
          chatTurnPerformance.markFirstTextArrived(sessionId)
        }
        const grewWithAssistant =
          nextMessages.length > current.length &&
          nextMessages[nextMessages.length - 1]?.role === "assistant"
        if (writesReply) {
          // The first visible assistant frame (including tool_use) is the
          // routing commit point. A later provider error must preserve the
          // partial turn instead of replaying user-visible or side-effecting
          // work against another deployment.
          const cachedSend = useChatStore.getState().lastSendBySession[sessionId]
          if (
            cachedSend?.options.spanId &&
            !cachedSend.routingCommitted &&
            !isTurnOutcomeClaimed(sessionId, frame.turnId ?? cachedSend.options.turnId)
          ) {
            recordEvent(cachedSend.options.spanId, {
              name: "routing.commit",
              at: Date.now(),
              attributes: {
                decisionId: cachedSend.options.routingPlan?.decisionId,
                attemptIndex: cachedSend.attemptIndex,
                trigger: env.event.type,
              },
            })
          }
          useChatStore.getState().markLastSendCommitted?.(sessionId)
        }
        if (isOpen) {
          // Mirror is the authoritative base for the next event (the slice
          // commit below may be coalesced a frame behind). Always write it
          // synchronously before scheduling any deferred work. Keyed per
          // session so concurrent streams never share a base.
          messagesMirrorRef.current.set(sessionId, nextMessages)
          const coalesce = registry.get(sessionId)
          if (turnComplete) {
            // End the stream phase at the terminal frame BEFORE any durable
            // write so foreground and background timings share one boundary (audit UI02).
            chatTurnPerformance.markStreamEnd(sessionId)
            // Seal the turn: drop any coalesced/debounced work from earlier
            // tokens and commit + durably persist the final state now. Use an
            // explicit synchronous commit (not commit.flush()) because the
            // twin-sources merge above may have rewritten `nextMessages` after
            // the last commit.call — flush would re-commit the pre-merge args.
            coalesce.commit.cancel()
            coalesce.persist.cancel()
            useChatStore.getState().replaceSessionMessages(sessionId, nextMessages)
            if (chatTurnPerformance.awaitsFirstVisibleCommit(sessionId)) {
              chatTurnPerformance.markFirstTextCommitted(sessionId)
            }
            // An unfinished turn keeps its partial output durably but is not
            // settled: the submission settles once, and its `session_ended`
            // says how it ended.
            if (turnFinished) {
              chatTurnPerformance.beginFinalPersistence(sessionId)
              await settleChatTranscript(
                sessionId,
                nextMessages,
                "completed",
                undefined,
                writeOptions
              )
              chatTurnPerformance.endFinalPersistence(sessionId)
              settledTranscriptInEvent = true
            } else {
              await persistMessages(sessionId, nextMessages, writeOptions)
            }
            if (!isCurrentEvent()) return
          } else {
            // Mid-stream: coalesce the React commit to ≤1/frame and debounce
            // the Dexie write. The mirror keeps the read path correct.
            coalesce.commit.call(nextMessages, writeOptions)
            if (deleteIds.length) {
              coalesce.persist.cancel()
              await persistMessages(sessionId, nextMessages, { ...writeOptions, deleteIds })
            } else coalesce.persist.call(nextMessages, writeOptions)
          }
        } else {
          // No open pane — no live slice to feed, but the Dexie write is still
          // debounced through the same per-session coalescer as an open pane
          // (ADR-0127 §1: one write policy for every rail). The mirror is the
          // base for the next event; the turn seal writes the canonical list
          // synchronously and drops the in-flight state.
          if (chatTurnPerformance.awaitsFirstVisibleCommit(sessionId)) {
            chatTurnPerformance.markFirstTextCommitted(sessionId, { paneOpen: false })
          }
          messagesMirrorRef.current.set(sessionId, nextMessages)
          const coalesce = registry.get(sessionId)
          if (turnComplete && turnFinished) {
            coalesce.persist.cancel()
            chatTurnPerformance.beginFinalPersistence(sessionId)
            await settleChatTranscript(
              sessionId,
              nextMessages,
              "completed",
              undefined,
              writeOptions
            )
            chatTurnPerformance.endFinalPersistence(sessionId)
            messagesMirrorRef.current.delete(sessionId)
            registry.release(sessionId)
          } else if (turnComplete) {
            // Kept for the `session_ended` that settles this unfinished turn:
            // its terminal write reads the mirror.
            coalesce.persist.cancel()
            await persistMessages(sessionId, nextMessages, writeOptions)
          } else {
            if (deleteIds.length) {
              coalesce.persist.cancel()
              await persistMessages(sessionId, nextMessages, { ...writeOptions, deleteIds })
            } else coalesce.persist.call(nextMessages, writeOptions)
          }
        }
        // A reply landing for any *non-focused* session (open background pane
        // or fully-backgrounded) bumps its unread badge.
        if (sessionId !== activeRef.current && grewWithAssistant) {
          await bumpUnread(sessionId).catch(() => {})
        }
      }

      // Persist per-turn usage + cost. Runs for every result event regardless
      // of `isActive` so background sessions still accumulate cost. Idempotent
      // on (messageId) — re-applying the same result overwrites the row.
      if (sdkResult) {
        // The actual provider/model sent to the sidecar may differ from the
        // session record when alias routing or preset model_mapping changed it.
        const lastSendForSpan = useChatStore.getState().lastSendBySession[sessionId]
        const turnId = frame.turnId ?? lastSendForSpan?.options.turnId
        const answered = answeredDeployment(lastSendForSpan?.options, sdkResult)
        const { providerId: servedProvider, modelId: servedModel } = answered
        // The browser engine is the AI SDK's mapper whatever engine the turn
        // was resolved for.
        const costAuthority = isStandaloneChatMode()
          ? undefined
          : turnCostAuthority(lastSendForSpan?.options)
        const usageMessageId =
          reply?.id ?? unansweredTurnUsageId(sdkResult, turnId, lastSendForSpan?.attemptIndex)
        // A headless caller that claimed this turn books it with the provider
        // and run it knows; a second row here would count the spend twice.
        if (usageMessageId && !isTurnUsageClaimed(sessionId, frame.turnId)) {
          const session = await getSession(sessionId).catch(() => undefined)
          await recordResultUsage({
            sessionId,
            messageId: usageMessageId,
            characterId: session?.characterId,
            model: servedModel ?? session?.model,
            providerId: servedProvider,
            costAuthority,
            // Per-workspace spend (ADR-0204 project budgets) sums on this.
            ...(session?.projectId ? { projectId: session.projectId } : {}),
            result: sdkResult,
            // The ledger is the one writer of a ledgered turn's money.
            ...(routerFusionSummary
              ? {
                  ledger: {
                    runId: routerFusionSummary.runId,
                    costUsd: routerFusionSummary.spentMicrousd / 1_000_000,
                  },
                }
              : {}),
          }).catch((err) => {
            chatLog.warn("recordResultUsage failed", { error: err })
          })
        }
        // Persist the turn's context snapshot (live SDK breakdown if captured
        // by pump.ts before closeInput, plus the main-loop window usage) so
        // conversation switches, reloads, and Companion clients keep displaying
        // accurate context statistics without needing a live sidecar session.
        const resultContextUsage = (sdkResult as { context_usage?: unknown }).context_usage as
          import("@cognia/agent-config-types").SdkContextUsage | undefined
        const mainWindowUsage = extractUsage(sdkResult, "main")
        if ((resultContextUsage && resultContextUsage.maxTokens > 0) || mainWindowUsage) {
          useSessionContextStore.getState().recordSnapshot(sessionId, {
            ...(resultContextUsage && resultContextUsage.maxTokens > 0
              ? { sdkUsage: resultContextUsage }
              : { sdkUsage: null }),
            ...(mainWindowUsage ? { windowUsage: mainWindowUsage } : {}),
            ...(servedModel ? { modelId: servedModel } : {}),
            ...(servedProvider ? { providerId: servedProvider } : {}),
          })
        }
        // Finalise the agent-trace span we opened in `send`. The spanId is
        // cached on `lastSendBySession.options` (set right after
        // `sendPrompt` in `send`). `endSpan` is idempotent — fallback retries
        // that reuse the same spanId are safe.
        // ADR-0043 — feed provider reliability telemetry on a clean
        // turn (drives the health-metrics + circuit-breaker stores the routing
        // engine reads). Best-effort; recordProviderOutcome never throws.
        const telemetryProvider = servedProvider
        const turnUsage = extractUsage(sdkResult, "accounting")
        // A failed frame is not a provider success: its `session_ended`
        // records the failure (and may fall back), so `ok: true` here would
        // feed the breaker a success and a failure for the same request. A
        // Stop (`aborted_*`) is neither: the caller cut the request short, so
        // its duration is not a latency sample.
        const stoppedTurn =
          turnOutcome?.kind === "incomplete" && turnOutcome.reason.startsWith("aborted")
        const { duration_ms: reportedDurationMs, total_cost_usd: totalCostUsd } =
          sdkResult as unknown as { duration_ms?: number; total_cost_usd?: number }
        const reportedCostUsd =
          typeof totalCostUsd === "number" && costAuthority !== false ? totalCostUsd : undefined
        if (
          telemetryProvider &&
          !turnFailed &&
          !stoppedTurn &&
          !isTurnOutcomeClaimed(sessionId, turnId)
        ) {
          recordProviderOutcome({
            providerId: telemetryProvider,
            ok: true,
            latencyMs: typeof reportedDurationMs === "number" ? reportedDurationMs : 0,
            estimatedCostUsd: reportedCostUsd,
            modelId: servedModel,
            ...(lastSendForSpan?.options.provider === telemetryProvider
              ? { credential: credentialOfSend(lastSendForSpan.options) }
              : {}),
            tokensUsed: turnUsage
              ? (turnUsage.inputTokens ?? 0) + (turnUsage.outputTokens ?? 0)
              : undefined,
            // Token breakdown lets the sink estimate cost when the SDK reports
            // none (ai-sdk / non-Anthropic path → total_cost_usd 0), keeping the
            // budget mirror + daily rollup accurate for those providers.
            inputTokens: turnUsage?.inputTokens,
            outputTokens: turnUsage?.outputTokens,
            cacheReadTokens: turnUsage?.cacheReadInputTokens,
            cacheCreationTokens: turnUsage?.cacheCreationInputTokens,
            sessionId,
            // Provider child span nests under this turn's root span, carrying
            // the resolved tokens + cost into the trace.
            traceId: lastSendForSpan?.options.traceId,
            parentSpanId: lastSendForSpan?.options.spanId,
            surface: "chat",
          })
        }
        if (telemetryProvider && !turnFailed && !stoppedTurn) {
          // An unfinished turn is counted by its `session_ended`.
          const durationMs = turnFinished ? finishBehaviorTurn(sessionId) : undefined
          if (durationMs !== undefined) {
            void trackEvent("chat.turn.completed", {
              sessionId,
              provider: telemetryProvider,
              surface: "chat",
              durationMs,
            })
          }
        }
        // Plugin token-usage observability (System-A onTokenUsage) — previously
        // dormant on the built-in chat path. Fail-open + no-op when no plugin
        // registered the hook; fires regardless of whether a trace span is open.
        if (turnUsage) {
          dispatchPluginTokenUsage(sessionId, {
            inputTokens: turnUsage.inputTokens ?? 0,
            outputTokens: turnUsage.outputTokens ?? 0,
            cacheCreationTokens: turnUsage.cacheCreationInputTokens,
            cacheReadTokens: turnUsage.cacheReadInputTokens,
          })
        }
        const turnSpanId = lastSendForSpan?.options.spanId
        if (turnSpanId) {
          const usage = turnUsage
          const sdkResultObj = sdkResult as unknown as { stop_reason?: string }
          const measured = {
            usage: usage
              ? {
                  inputTokens: usage.inputTokens ?? 0,
                  outputTokens: usage.outputTokens ?? 0,
                  cacheCreationTokens: usage.cacheCreationInputTokens ?? 0,
                  cacheReadTokens: usage.cacheReadInputTokens ?? 0,
                }
              : undefined,
            costUsdEstimate: reportedCostUsd,
            responseModel: answered.reportedModelId ?? servedModel,
            ...(servedProvider
              ? {
                  metadata: {
                    servedProviderId: servedProvider,
                    ...(lastSendForSpan?.options.provider
                      ? { preferredProviderId: lastSendForSpan.options.provider }
                      : {}),
                  },
                }
              : {}),
          }
          if (turnFinished) {
            endSpan(turnSpanId, {
              ...measured,
              // Only the final reply belongs to this turn. Each trace sink
              // applies its own capture consent, length and PII projection.
              outputPreview: extractAssistantText(nextMessages.at(-1)).slice(0, 4096),
              finishReasons:
                typeof sdkResultObj.stop_reason === "string"
                  ? [sdkResultObj.stop_reason]
                  : undefined,
            })
          } else {
            // Only a finished turn ends its root here. A failed or unfinished
            // one (a ceiling, a cut-off reply, a Stop) is settled by the
            // `session_ended` that follows, which knows whether it was a Stop
            // (cancelled) or a failure; ending it `ok` here first made that
            // later settle a no-op, so a step cap read as a success. Its
            // usage and cost are recorded now so they are not lost.
            annotateSpan(turnSpanId, measured)
          }
        }
      }

      if (turnComplete) {
        void import("@/lib/skills/runtime-loader").then((runtime) =>
          runtime.releaseSkillLoadContext(sessionId)
        )
      }

      // A failed turn has nothing to drive; its `session_ended` settles it.
      if (turnComplete && isOpen && !turnFailed) {
        if (!isCurrentEvent()) return
        // Idle releases the send lock, so retain this turn's target before any await.
        const editTarget = useChatStore.getState().pendingArtifactEditTarget?.[sessionId] ?? null
        // Pin the Host-correlated attempt before terminal persistence awaits.
        // An uncorrelated result cannot borrow a newer turn's authority.
        const hookCredentialContext = {
          sessionId,
          executionRunId: toolCallExecutionRunId(sessionId, frame.turnId, frame.attemptId) ?? "",
        }
        // Streaming sealed. Commit the last visual frame, cancel the
        // fire-and-forget debounced writer, and await one canonical durable
        // snapshot before exposing the idle state. A result envelope commonly
        // leaves `nextMessages === current`; merely flushing the debouncer in
        // that case launched an unobserved Dexie promise, so a reload could
        // terminate the page after the full reply appeared but before it was
        // stored.
        if (turnFinished) {
          registry.get(sessionId).commit.flush()
          registry.get(sessionId).persist.cancel()
          if (!settledTranscriptInEvent) {
            chatTurnPerformance.beginFinalPersistence(sessionId)
            await settleChatTranscript(
              sessionId,
              nextMessages,
              "completed",
              undefined,
              writeOptions
            )
            chatTurnPerformance.endFinalPersistence(sessionId)
          }
          registry.release(sessionId)
          messagesMirrorRef.current.delete(sessionId)
          chatTurnPerformance.finish(sessionId, "completed")
        }

        // Don't immediately flip to idle if this session's approvals are still
        // pending; the store helper handles the precedence. Read the session's
        // own slice so a background pane's approval doesn't gate the focused one.
        const sessionPending = useChatStore.getState().sessions[sessionId]?.pendingApprovals ?? []
        // The bus, the post-receive hooks and the idle flip belong to a sealed
        // turn; an unfinished one goes idle when its `session_ended` lands.
        if (turnFinished && sessionPending.length === 0) {
          // Plugin bus: SDK-path agent run sealed successfully (ids only).
          emitSystemBusEvent(SystemEvents.MESSAGE_RECEIVED, { sessionId })
          emitSystemBusEvent(SystemEvents.AGENT_COMPLETED, { sessionId })
          // Plugin post-turn hook (onPostChatReceive) — fires once the assistant
          // turn truly sealed (no pending approvals). This is the canonical
          // post-turn observation seam; it was previously dormant (no host call
          // site). In-process hook (not the ids-only bus), so it may carry the
          // assistant content. Fully guarded: a plugin-observability dispatch
          // must never break turn completion (mirrors the artifacts block below).
          try {
            const sealedAssistant = nextMessages.findLast((m) => m.role === "assistant")
            if (sealedAssistant) {
              // Content extraction is isolated so it can never prevent the
              // observability dispatch (the hook is fail-open by design).
              let content = ""
              try {
                content = extractAssistantText(sealedAssistant) ?? ""
              } catch {
                /* fall back to empty content */
              }
              void dispatchPluginPostChatReceive(
                {
                  sessionId,
                  message: { id: sealedAssistant.id, role: "assistant", content },
                  metadata: {
                    model: useChatStore.getState().lastSendBySession[sessionId]?.options.model,
                  },
                },
                hookCredentialContext
              )
              // Pipeline hook (W3.3): `onMessageReceive` — plugins may rewrite
              // the sealed assistant message. Applied asynchronously after the
              // seal (store + Dexie) so a slow plugin never blocks the turn.
              void (async () => {
                try {
                  const piped = await dispatchPluginAssistantMessage(
                    {
                      id: sealedAssistant.id,
                      role: "assistant",
                      content,
                    },
                    hookCredentialContext
                  )
                  if (!isCurrentEvent()) return
                  if (typeof piped?.content !== "string" || piped.content === content) return
                  const base = useChatStore.getState().sessions[sessionId]?.messages ?? []
                  const rewritten = base.map((m) =>
                    m.id === sealedAssistant.id
                      ? {
                          ...m,
                          parts: m.parts.map((p) =>
                            p.type === "text" ? { ...p, text: piped.content } : p
                          ),
                        }
                      : m
                  )
                  useChatStore.getState().setSessionMessages(sessionId, rewritten)
                  await persistMessages(sessionId, rewritten, writeOptions)
                } catch {
                  // Pipeline rewrite is best-effort — never break the seal.
                }
              })()
            }
          } catch {
            // onPostChatReceive is best-effort observability — never block the seal.
          }
          // Settle attached-child bookkeeping BEFORE flipping status to `idle`
          // so `watchProjectThreadTurns` observes an already-persisted
          // `lastCompletedTurnAt` and `session_ended` does not stamp it twice.
          const completedBeforeIdle = await getSession(sessionId).catch(() => undefined)
          if (completedBeforeIdle?.attachedChild) {
            const finalAssistant = nextMessages.findLast((m) => m.role === "assistant")
            const summary = finalAssistant
              ? (extractAssistantText(finalAssistant) ?? "").trim()
              : ""
            const settled = await settleAttachedSessionTurn(sessionId, {
              outcome: "completed",
              summary,
              messageId: finalAssistant?.id,
            }).catch((error) => {
              chatLog.warn("attached session completion state failed", { error })
              return false
            })
            if (settled) settledAttachedByResult.add(attachedSettleKey(sessionId, frame.turnId))
          }
          // Wrap the streaming→idle flip in `startTransition` so the heavy
          // commit it triggers — unmounting Streamdown, mounting react-markdown
          // + sanitize, and lazy-loading any Mermaid/Math/Diff blocks via
          // next/dynamic — lands at transition priority. The user's scroll
          // and keyboard input remain interruptible during the swap.
          startTransition(() => {
            useChatStore.getState().setSessionStatus(sessionId, "idle")
          })
        }

        // Artifact routing also handles background sessions. Utility-model jobs
        // and /goal + /loop auto-continuation below remain focused-session work.
        const completedSession = turnFinished
          ? await getSession(sessionId).catch(() => undefined)
          : undefined

        // Auto-detect artifacts in the assistant turn that just sealed.
        // Honors the artifacts settings block; off by default for
        // power-users that flip the toggle.
        // A newer send may own lastSend now; only transcript invalidation cancels this sealed reply.
        // A partial reply proposes nothing: its artifact would be cut short too.
        if (turnFinished && capturedWriteOptions?.shouldPersist?.() !== false) {
          try {
            const settings = useSettingsStore.getState().settings
            const artifactsCfg = settings?.artifacts
            const lastAssistant = nextMessages.findLast((m) => m.role === "assistant")
            const text = extractAssistantText(lastAssistant)
            if (text && lastAssistant) {
              const reviewEnabled = artifactsCfg?.reviewBeforeApply !== false
              // Codex-style review gate: when the user aimed this turn at an
              // existing artifact (via a selection chip) and review is on, stage
              // the revision as a pending diff proposal instead of auto-creating
              // a duplicate artifact.
              let routedToReview = false
              if (editTarget && reviewEnabled) {
                const { detectArtifacts, DEFAULT_DETECTION_CONFIG } =
                  await import("@/lib/ai/generation/artifact-detector")
                // Low line threshold so even a small targeted edit surfaces.
                const detected = detectArtifacts(text, {
                  ...DEFAULT_DETECTION_CONFIG,
                  autoCreate: true,
                  minLines: 1,
                })
                const targetArtifact = useArtifactStore
                  .getState()
                  .getArtifact(editTarget.artifactId)
                const route = routeAiRevision({
                  reviewEnabled,
                  target: editTarget,
                  targetArtifactType: targetArtifact?.type,
                  detected,
                })
                // Consume this turn's target without clearing a newer send's replacement.
                const chat = useChatStore.getState()
                if (chat.pendingArtifactEditTarget?.[sessionId] === editTarget) {
                  chat.setPendingArtifactEditTarget(sessionId, null)
                }
                if (route.action === "propose") {
                  const proposal = useArtifactStore
                    .getState()
                    .proposeArtifactUpdate(route.artifactId, route.content, {
                      requestId: route.requestId,
                    })
                  // A null proposal (artifact gone / identical content) falls
                  // through to the normal auto-create path below — no lost work.
                  routedToReview = proposal !== null
                }
              }

              const binding = completedSession?.surfaceBinding
              if (
                !routedToReview &&
                reviewEnabled &&
                completedSession?.kind === "resource-workbench" &&
                binding?.kind === "canvas-document"
              ) {
                const { detectArtifacts, DEFAULT_DETECTION_CONFIG } =
                  await import("@/lib/ai/generation/artifact-detector")
                const detected = detectArtifacts(text, {
                  ...DEFAULT_DETECTION_CONFIG,
                  autoCreate: true,
                  minLines: 1,
                })
                const proposed = detected[0]?.content ?? text
                routedToReview =
                  useArtifactStore.getState().proposeCanvasReview(binding.documentId, proposed, {
                    requestId: lastAssistant.id,
                  }) !== null
              }

              if (
                !routedToReview &&
                reviewEnabled &&
                completedSession?.kind === "resource-workbench" &&
                binding?.kind === "project-file"
              ) {
                const { detectArtifacts, DEFAULT_DETECTION_CONFIG } =
                  await import("@/lib/ai/generation/artifact-detector")
                const detected = detectArtifacts(text, {
                  ...DEFAULT_DETECTION_CONFIG,
                  autoCreate: true,
                  minLines: 1,
                })
                const { getProjectFileResourceKey, proposeProjectFileUpdate } =
                  await import("@/lib/context-workbench/project-file-proposals")
                routedToReview =
                  proposeProjectFileUpdate(
                    getProjectFileResourceKey(binding),
                    detected[0]?.content ?? text,
                    lastAssistant.id
                  ) !== null
              }

              // Auto-detect artifacts in the assistant turn that just sealed.
              // Honors the artifacts settings block; off by default for
              // power-users that flip the toggle.
              if (!routedToReview && isArtifactAutoCreateEnabled(artifactsCfg)) {
                const storageScope = useArtifactStore.persist.getOptions().name
                void useArtifactStore
                  .getState()
                  .autoCreateFromContent({
                    sessionId,
                    messageId: lastAssistant.id,
                    content: text,
                    config: {
                      autoCreate: true,
                      minLines: artifactsCfg?.minLines,
                      enabledTypes: artifactsCfg?.enabledTypes,
                      showNotification: artifactsCfg?.showNotification !== false,
                    },
                  })
                  .then(async (created) => {
                    const first = created[0]
                    if (!first || !isActive || artifactsCfg?.showNotification === false) return
                    const canNotify = () =>
                      activeRef.current === sessionId &&
                      useChatStore.getState().activeSessionId === sessionId &&
                      useArtifactStore.persist.getOptions().name === storageScope &&
                      useArtifactStore.getState().artifacts[first.id]?.sessionId === sessionId
                    if (!canNotify()) return
                    const t = await getRuntimeTranslator("artifacts")
                    if (!canNotify()) return
                    toast.success(
                      t("autoCreatedNotification", {
                        count: created.length,
                        title: first.title,
                      }),
                      {
                        action: {
                          label: t("autoCreatedOpen"),
                          onClick: () => {
                            if (canNotify()) revealArtifactInWorkspace(first.id)
                          },
                        },
                      }
                    )
                  })
                  .catch((error) => {
                    loggers.chat.warn("artifact turn-complete routing failed", { sessionId, error })
                  })
              }
            }
          } catch (err) {
            loggers.chat.warn("artifact turn-complete routing failed", { sessionId, error: err })
          }
        }

        if (!isActive) return

        // Background utility-model work: upgrade the auto title to an
        // LLM-generated one on the first turn, and (opt-in) generate a
        // timeline-minimap label. Fire-and-forget so it never blocks the
        // per-session event queue.
        runUtilityModelTasks(sessionId, nextMessages)
        // Long-term memory: extract + consolidate durable facts from this turn.
        runMemoryTasks(sessionId, nextMessages)

        // ── ADR-0019: drive the self-driving `/goal` loop forward ───────────
        // Runs once the turn truly sealed and no tool approval is pending.
        // `handleTurnComplete` is pure (no IPC) and returns a decision; we
        // own dispatch here. The per-session event queue serializes this with
        // the next turn's events; the generationId guard + AbortController
        // make a mid-turn pause/stop/update return `stale`/`aborted`.
        if (useChatStore.getState().pendingApprovals.length === 0) {
          // Set once a self-driving mechanism has queued the next turn, so the
          // plan driver below stands down instead of dispatching a second one.
          let selfDrivenContinuation = false
          // Self-paced /loop driver — mutually exclusive with an active goal
          // (enforced at create on both sides), so this only runs when the
          // goal block below finds nothing.
          try {
            const activeLoop = await getLoopRuntime().getActiveLoopForSession(sessionId)
            if (activeLoop?.mode === "self_paced") {
              const lastAssistant = nextMessages.findLast((m) => m.role === "assistant")
              const lastResponse = extractAssistantText(lastAssistant)
              const usage = sdkResult ? extractUsage(sdkResult) : null
              const tokensDelta = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)
              const capturedGenerationId = activeLoop.generationId
              const ac = new AbortController()
              const unregister = getLoopRuntime().registerAbortController(activeLoop.id, ac)
              let outcome: Awaited<ReturnType<typeof handleLoopTurnComplete>>
              try {
                outcome = await handleLoopTurnComplete({
                  loopId: activeLoop.id,
                  lastResponse,
                  tokensDelta,
                  signal: ac.signal,
                  capturedGenerationId,
                })
              } finally {
                unregister()
              }
              if (!isCurrentEvent()) return
              if (outcome.kind === "exit") {
                useChatStore.getState().appendMessageToSession(sessionId, {
                  id: `sys-loop-${Date.now()}-${randomIdPart()}`,
                  role: "system",
                  parts: [
                    {
                      type: "text",
                      text: renderLoopExitCard(outcome.resultingStatus, outcome.reason),
                    },
                  ],
                })
                await persistMessages(sessionId, sliceMessages(sessionId), writeOptions).catch(
                  () => {}
                )
              } else if (outcome.kind === "continue") {
                selfDrivenContinuation = true
                scheduleLoopContinuation(
                  activeLoop.id,
                  sessionId,
                  outcome.userMessage,
                  sendRef,
                  continuationRef
                )
              }
              // aborted | stale | no_loop → no-op; a pause/stop owns the next step.
            }
          } catch (err) {
            chatLog.warn("loop turn-driver failed", { error: err })
          }
          try {
            const goal = await getGoalRuntime().getActiveGoalForSession(sessionId)
            if (!isCurrentEvent()) return
            if (goal) {
              const appSettings = useSettingsStore.getState().settings
              const goalSession = await getSession(sessionId).catch(() => undefined)
              if (!isCurrentEvent()) return
              const { buildGoalJudgeClient } = await import("@/lib/goal/judge-client")
              const judgeClient = buildGoalJudgeClient(goalSession, appSettings, {
                // Per-goal judge model/provider (ADR-0019); undefined
                // → falls back to the session/app-default provider.
                model: goal.config.judgeModel,
                provider: goal.config.judgeProvider,
              })
              if (!judgeClient) {
                // Legacy env-key setup — can't judge from the renderer. Warn
                // once and pause so the loop doesn't appear to silently stall.
                if (!goalJudgeClientWarned.has(goal.id)) {
                  goalJudgeClientWarned.add(goal.id)
                  useChatStore.getState().appendMessageToSession(sessionId, {
                    id: `sys-goal-${Date.now()}-${randomIdPart()}`,
                    role: "system",
                    parts: [
                      {
                        type: "text",
                        text: "⚠️ **Goal paused — no judge model available.** Add a provider API key in Settings → Providers so the goal loop can evaluate progress. (A legacy ANTHROPIC_API_KEY environment variable alone can't drive the renderer-side judge.)",
                      },
                    ],
                  })
                  await getGoalRuntime().pauseGoal(goal.id)
                  await persistMessages(sessionId, sliceMessages(sessionId), writeOptions).catch(
                    () => {}
                  )
                }
              } else {
                const lastAssistant = nextMessages.findLast((m) => m.role === "assistant")
                const lastResponse = extractAssistantText(lastAssistant)
                const usage = sdkResult ? extractUsage(sdkResult) : null
                const tokensDelta = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)
                const capturedGenerationId = goal.generationId
                const ac = new AbortController()
                const unregister = getGoalRuntime().registerAbortController(goal.id, ac)
                let outcome: Awaited<ReturnType<typeof handleTurnComplete>>
                try {
                  outcome = await handleTurnComplete({
                    goalId: goal.id,
                    lastResponse,
                    tokensDelta,
                    // Its usage is this conversation's chat row above; the
                    // goal books nothing of its own.
                    budgetExceeded:
                      (sdkResult as unknown as { subtype?: string } | null)?.subtype ===
                      "error_max_budget_usd",
                    modelMessageId: lastAssistant?.id,
                    judgeClient,
                    signal: ac.signal,
                    capturedGenerationId,
                    firer: defaultLifecycleFirer,
                    hookContext: {
                      agentId: "goal-judge",
                      agentKind: "goal-judge",
                      sessionId: goal.id,
                    },
                  })
                } finally {
                  unregister()
                }
                if (!isCurrentEvent()) return
                if (outcome.kind === "exit") {
                  // Into this goal's own conversation: it may not be the one in
                  // front, now that its turns go on in the background.
                  useChatStore.getState().appendMessageToSession(sessionId, {
                    id: `sys-goal-${Date.now()}-${randomIdPart()}`,
                    role: "system",
                    parts: [
                      {
                        type: "text",
                        text: renderGoalExitCard(outcome.resultingStatus, outcome.reason),
                      },
                    ],
                  })
                  await persistMessages(sessionId, sliceMessages(sessionId), writeOptions).catch(
                    () => {}
                  )
                } else if (outcome.kind === "continue") {
                  // Pacing gate (ADR-0019): dispatch now / hold for a
                  // manual "Continue" / defer past quiet-hours or the interval.
                  // The scheduler re-reads the goal so a pause/stop in the tiny
                  // window after handleTurnComplete returned cancels cleanly.
                  // Adaptive pacing: the model's <next-delay/> trailer (opt-in)
                  // feeds the gate as a slow-down-only suggestion.
                  const suggested = goal.config.adaptivePacing
                    ? parseSuggestedDelay(lastResponse)
                    : null
                  selfDrivenContinuation = true
                  scheduleGoalContinuation(
                    goal.id,
                    sessionId,
                    outcome.userMessage,
                    sendRef,
                    suggested?.ms,
                    continuationRef
                  )
                }
                // aborted | stale | no_goal → no-op: a pause/stop/update owns
                // the next step and the live-query pill reflects the status.
              }
            }
          } catch (err) {
            chatLog.warn("goal turn-driver failed", { error: err })
          }

          // ── ADR-0045: drive an in-session plan forward ────────────────────
          // Same contract as the goal/loop drivers above: `handlePlanTurnComplete`
          // decides (marks the finished step done, picks the next runnable one)
          // and we dispatch. Skipped when a goal/loop already queued a
          // continuation for this turn — two drivers dispatching would double the
          // next turn. The strategy re-check is what keeps this off an
          // ORCHESTRATED plan: such a plan also sits at `executing` while the
          // workflow runtime owns its steps, and advancing it here would race
          // the orchestrator writing the same rows.
          // A plan step is done only when its turn finished: a ceiling, a cut
          // reply or a stop leaves it running for the chat handoff to pause.
          if (!selfDrivenContinuation && turnFinished) {
            const lastAssistant = nextMessages.findLast((m) => m.role === "assistant")
            // One implementation for every runtime (`plan-turn-settle.ts`): the
            // external-agent lane settles plan steps through the same call.
            // Only the step this turn was sent for moves, found by the ids the
            // sidecar stamped on the frame; an ordinary turn has none.
            const settledSend = useChatStore.getState().lastSendBySession[sessionId]?.options
            await driveInSessionPlanAfterTurn({
              sessionId,
              step: takePlanStepTurn({
                sessionId,
                turnId: frame.turnId ?? settledSend?.turnId,
                attemptId: frame.attemptId ?? settledSend?.execution?.identity?.attemptId,
              }),
              lastResponse: extractAssistantText(lastAssistant),
              isActiveSession: () => sessionId === activeRef.current,
              dispatchNextStep: (userMessage, planStep) =>
                void continuationRef
                  .current?.(userMessage, undefined, { skipUserAppend: true, planStep })
                  ?.catch(() => undefined),
            })
          }
        }
      }
      if (turnComplete && turnFinished && !isOpen) {
        chatTurnPerformance.finish(sessionId, "completed")
      }
      return
    }
  }
}

/**
 * Ids of `before` rows missing from `after`. The same list (identity) means no
 * row was dropped, which is the case for every in-place token update.
 */
export function deletedMessageIds(
  before: readonly UIMessage[],
  after: readonly UIMessage[]
): string[] {
  if (before === after) return []
  const kept = new Set<string>()
  for (const message of after) kept.add(message.id)
  const deleted: string[] = []
  for (const message of before) if (!kept.has(message.id)) deleted.push(message.id)
  return deleted
}
