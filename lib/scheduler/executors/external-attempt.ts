/**
 * One attempt at a board task whose conversation runs on an external agent
 * (ADR-0290 §3): Codex, Claude Code and the others a person connected. It is
 * the counterpart of the built-in engine's `runChatPrompt`: the same run, the
 * same workspace lease and the same parked approvals, with the turn driven by
 * the agent itself. What the agent is told, which tools it gets and how far it
 * may go is what the conversation's own chat would send.
 *
 * A stop ends the agent's turn. Whether the agent takes something said while it
 * works is the agent's to offer; one that does not answers `not-delivered`.
 */

import type { AppSettings, ChatSession, SendOptions } from "@cognia/agent-config-types"
import { classifyTurnResult, type TurnOutcome } from "@cognia/agent-config-types/turn-outcome"
import {
  isDeliveryUncertain,
  provesPromptAccepted,
} from "@cognia/agent-runtime-kit/turn-accumulator"
import type {
  AcpPermissionResponse,
  ExternalAgentEvent,
  ExternalAgentPermissionRequestEvent,
  ExternalAgentResult,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { loggers } from "@cognia/logging"
import type { AskUserAnswer, AskUserRequest } from "@/lib/ai/agent/execution/ask-user-tool"
import {
  canonicalEventFromExternalEvent,
  captureEventFromCanonical,
} from "@/lib/ai/agent/execution/event-envelope"
import {
  createUnattendedPermissionResponder,
  needsApprovalSummary,
} from "@/lib/ai/agent/execution/permissions/unattended-responder"
import type { UnattendedPark } from "@/lib/ai/agent/execution/permissions/unattended-park"
import { executeOnExternalAgent, getExternalAgentManager } from "@/lib/ai/agent/external/manager"
import {
  outboundCallOfExternalRequest,
  resolveExternalTurnPermission,
} from "@/lib/ai/agent/external/policy/native-call-gate"
import { isCogniaProjectedTool } from "@/lib/ai/agent/external/policy/tool-preapproval"
import { isCodexAppServerProtocol } from "@/lib/ai/agent/external/protocol-options"
import type { ConversationTools } from "@/lib/ai/agent/external/runtimes/remote/conversation-tools"
import {
  approvalInput,
  structuredQuestions,
  toPermissionResponse,
} from "@/lib/ai/agent/external/session/chat-decision-bridge"
import {
  bookExternalTurnUsage,
  externalReplyMessage,
  keepExternalConversation,
} from "@/lib/ai/agent/external/session/unattended-turn"
import { branchSeedBlock } from "@/lib/chat/branch-session"
import { externalLink } from "@/lib/chat/engine-session"
import { steerTextOf } from "@/lib/chat/steer"
import { getSettings } from "@/lib/db/settings"
import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"
import { AgentRunEventProducer } from "@/lib/execution/sources/agent-turn"
import { registerRemoteSessionSteerLane } from "@/lib/execution/steer"
import { readOutboundAuthorizationMode } from "@/lib/policy/action-review/policy"
import type { ScheduledTask, TaskExecution, TaskExecutorResult } from "@/types/scheduler"
import { holdExecutionClock } from "../execution-clock"
import { withPlannedTime } from "../planned-time"
import { resultNotSaved, type AgentSend } from "./agent-send"
import { answerTaskRequest, taskOutboundPolicy } from "./call-review"

const log = loggers.scheduler

/** The attempt's folder, leased for this turn. */
export interface AttemptWorkspace {
  lease: {
    primaryAlias: string
    settle(
      outcome: "ready" | "failed" | "cancelled",
      executorStop?: Promise<void>
    ): Promise<unknown>
  } | null
}

/** What the turn's options depend on in the agent that runs it. */
export interface AttemptAgent {
  /** An official engine shapes its own turn; no Cognia mode applies to it. */
  official: boolean
  /** It can call Cognia's tools, so skills need not be written out in the prompt. */
  takesTools: boolean
}

export interface ExternalAttemptInput<W extends AttemptWorkspace = AttemptWorkspace> {
  task: ScheduledTask
  execution: TaskExecution
  /** The workspace the work belongs to, which a person trusts. */
  project: Project | null
  /** The attempt's conversation, whose settings the agent runs with. */
  session: ChatSession
  agentId: string
  prompt: {
    /** For an agent that has not seen the task yet. */
    whole: string
    /** For one that goes on in its own conversation. */
    next: string
  }
  /** The execution run the attempt runs as. */
  runId: string
  /** The chat whose live voice call the work came from (ADR-0290 §6). */
  callChatId?: string
  send: AgentSend
  signal: AbortSignal
  park: UnattendedPark
  leaseWorkspace(): Promise<W | { error: string }>
  /** What the conversation's chat would send, for the leased folder. */
  resolveOptions(
    workspace: W,
    agent: AttemptAgent,
    settings: AppSettings | null
  ): Promise<SendOptions>
  /** Called with the model once it is known, before the agent is sent anything. */
  onModel?(model: string | undefined): Promise<void>
}

/** How long a stopped agent has to end before the attempt says it is not known. */
const STOP_PROOF_WAIT_MS = 60_000

/**
 * The longest timer there is. The Scheduler ends a run that takes too long, and
 * stops its clock while a person is asked, which the manager's own limit does
 * not.
 */
const NO_LIMIT_OF_ITS_OWN_MS = 2_147_483_647

/** How the agent said its turn ended, read like a turn of the built-in engine. */
function outcomeOf({ stopReason }: ExternalAgentResult): TurnOutcome {
  return classifyTurnResult({
    type: "result",
    subtype: stopReason === "max_turn_requests" ? "error_max_turns" : "success",
    ...(stopReason ? { stop_reason: stopReason } : {}),
  })
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Never fails the work: the conversation is a record of it. */
async function writeMessage(
  sessionId: string,
  message: Parameters<typeof import("@/lib/chat/upsert-message").upsertConversationMessage>[1]
): Promise<void> {
  try {
    const { upsertConversationMessage } = await import("@/lib/chat/upsert-message")
    await upsertConversationMessage(sessionId, message)
  } catch (error) {
    log.warn("Scheduler: could not write to a task's conversation", {
      sessionId,
      err: String(error),
    })
  }
}

export async function runExternalAttempt<W extends AttemptWorkspace>(
  input: ExternalAttemptInput<W>
): Promise<TaskExecutorResult> {
  const { task, execution, session, agentId, runId, send, signal, park } = input
  const sessionId = session.id
  const refused = (error: string): TaskExecutorResult => ({
    success: false,
    retryable: false,
    error,
  })
  const [
    { resolveExternalAgentModelSelection },
    { useExternalAgentStore },
    { ensureExternalAgentReady },
    { startTurnTools, toolTakingProfile },
    settings,
  ] = await Promise.all([
    import("@/lib/ai/agent/external/session/session-models"),
    import("@/stores/agent/external-agent-store"),
    import("@/lib/agent/ensure-external-agent-ready"),
    import("@/lib/ai/agent/external/runtimes/remote/conversation-tools"),
    getSettings().catch(() => null),
  ])

  const leased = await input.leaseWorkspace()
  if ("error" in leased) return { success: false, error: leased.error }
  const { lease } = leased
  const cwd = lease?.primaryAlias
  let confirmStopped!: () => void
  const executorStop = new Promise<void>((resolve) => {
    confirmStopped = resolve
  })
  const giveBack = async (outcome: "failed" | "cancelled") => {
    // Nothing worked in it, so there is nobody to wait for.
    if (!send.sent) confirmStopped()
    await lease?.settle(outcome, executorStop).catch(() => undefined)
  }
  /** What a stopped attempt answers: that it ended, or that this is not known. */
  const stopped = async (output: Record<string, unknown>): Promise<TaskExecutorResult> => {
    await giveBack("cancelled")
    let timer: ReturnType<typeof setTimeout> | undefined
    const unknown = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), STOP_PROOF_WAIT_MS)
    })
    // The app is closing: the next start-up settles what is still open.
    const known = signal.reason === "scheduler-stopped" ? Promise.resolve() : executorStop
    const stopUnconfirmed = await Promise.race([known.then(() => false as const), unknown])
    clearTimeout(timer)
    return {
      success: false,
      error: "The agent was stopped",
      output: { ...output, ...(stopUnconfirmed ? { stopUnconfirmed } : {}) },
    }
  }

  const selection = resolveExternalAgentModelSelection({
    agentId,
    session,
    agentDefault: useExternalAgentStore.getState().agents[agentId]?.cogniaModel,
    ...(settings ? { appDefaults: settings } : {}),
  })
  const { cogniaModel, model } = selection
  const context = session.executionContext
  const readiness = await ensureExternalAgentReady(agentId, {
    deferConnect: Boolean(cogniaModel) || selection.gatewayLink !== undefined,
    ...(input.project
      ? {
          environment: {
            projectId: input.project.id,
            project: input.project,
            ...(context?.environment ? { environment: context.environment } : {}),
            executionRoot: context?.projectRoot,
            ...(cwd ? { workingDirectory: cwd } : {}),
            surface: "unattended" as const,
          },
        }
      : {}),
  })
  const manager = getExternalAgentManager()
  const agent = readiness.ok ? manager.getAgent(agentId) : undefined
  if (!agent) {
    await giveBack("failed")
    return refused(
      readiness.ok || readiness.reason === "unknown-agent"
        ? `The agent "${agentId}" is not connected on this computer`
        : readiness.detail
    )
  }

  const { protocol } = agent.config
  const profile = toolTakingProfile(protocol)
  const responder = createUnattendedPermissionResponder("board task", { park })
  /** What the agent asked that only a person can say, and nobody did. */
  const unanswered: string[] = []
  const answer: Parameters<typeof startTurnTools>[0]["onPermissionRequest"] = async (request) => {
    // A request that waits for a person is their think-time, not the task running long.
    const releaseClock = holdExecutionClock(signal)
    try {
      return await answerTaskRequest(request, {
        outboundPolicy: taskOutboundPolicy(task, runId),
        callChatId: input.callChatId,
        settings,
        responder,
      })
    } finally {
      releaseClock()
    }
  }
  const leaveQuestion = async ({ question }: AskUserRequest): Promise<AskUserAnswer> => {
    unanswered.push(question)
    return { selected: [], text: "", cancelled: true }
  }

  const pointer = externalLink(session.engineSession)
  const resumed =
    selection.gatewayLink ?? (pointer?.agentId === agentId ? pointer.nativeId : undefined)
  let nativeId = resumed
  let accepted = false
  let over = false
  let keptId = resumed
  let kept: Promise<void> = Promise.resolve()
  /** The next attempt goes on in the agent's own conversation, however this one ends. */
  const keep = (id: string) => {
    if (id === keptId) return
    keptId = id
    kept = kept
      .then(() => keepExternalConversation(sessionId, agentId, id))
      .catch((error) =>
        log.warn("Scheduler: could not keep a task's conversation", {
          executionId: execution.id,
          err: String(error),
        })
      )
  }

  /** Answer one request of the agent, or end a turn that would wait for the answer forever. */
  const reply = async (
    event: ExternalAgentEvent,
    deliver: (native: string) => Promise<unknown>
  ) => {
    const native = event.sessionId ?? nativeId ?? ""
    try {
      await deliver(native)
    } catch (error) {
      if (over || signal.aborted) return
      log.warn("Scheduler: a task's agent did not take an answer", {
        executionId: execution.id,
        err: String(error),
      })
      await manager.cancel(agentId, native).catch(() => undefined)
    }
  }
  const decide = async ({
    request,
  }: ExternalAgentPermissionRequestEvent): Promise<AcpPermissionResponse> => {
    const requestId = request.requestId || request.id
    const response = (decision: "allow" | "deny", reason?: string): AcpPermissionResponse => ({
      ...toPermissionResponse(decision, {
        agentId,
        chatSessionId: sessionId,
        externalSessionId: request.sessionId ?? "",
        responseRequestId: requestId,
        options: request.options,
        ...(request.requiresHumanApproval ? { requiresHumanApproval: true } : {}),
      }),
      ...(reason ? { reason } : {}),
    })
    const questions = structuredQuestions(request)
    if (questions.length > 0) {
      unanswered.push(...questions)
      return response("deny", "Nobody is there to answer. Go on without the answer.")
    }
    // Cognia runs its own tools, and asks about them itself.
    if (isCogniaProjectedTool(request.toolInfo?.name)) return response("allow")
    const call = outboundCallOfExternalRequest(request)
    // Without arguments there is only what the agent said about them, which a
    // person can read and a rule cannot rely on.
    const described = Object.keys(request.rawInput ?? {}).length === 0
    const decision = await answer(
      {
        type: "permission_request",
        sessionId,
        requestId,
        toolUseID: request.toolCallId ?? requestId,
        toolName: request.toolInfo?.name ? call.toolName : (request.title ?? call.toolName),
        input: { ...approvalInput(request), ...(call.input as object | undefined) },
        ...(request.title ? { title: request.title } : {}),
        ...(described || request.requiresHumanApproval ? { requiresPerCallApproval: true } : {}),
        ...(request.requiresHumanApproval
          ? { requiresHumanApproval: true, suppressAlwaysAllowRule: true }
          : {}),
      },
      signal
    )
    return decision.decision === "deny" ? response("deny", decision.message) : response("allow")
  }

  const progress = new AgentRunEventProducer(runId, undefined, cwd ? { workspaceRoot: cwd } : {})
  let recorded: Promise<void> = Promise.resolve()
  const onEvent = (event: ExternalAgentEvent) => {
    if (event.sessionId) nativeId = event.sessionId
    if (provesPromptAccepted(event)) accepted = true
    if (accepted && nativeId) keep(nativeId)
    if (event.type === "permission_request") {
      void reply(event, async (native) =>
        manager.respondToPermission(agentId, native, await decide(event))
      )
    } else if (event.type === "elicitation_request") {
      unanswered.push(event.request.message)
      void reply(event, (native) =>
        manager.respondToElicitation(
          agentId,
          { requestId: event.request.id, action: "decline" },
          native
        )
      )
    } else if (event.type === "async_questions" && event.requestId) {
      const { requestId } = event
      unanswered.push(...event.questions.map(({ title }) => title))
      void reply(event, (native) =>
        manager.respondToPermission(agentId, native, {
          requestId,
          granted: false,
          reason: "Nobody is there to answer. Go on without the answer.",
        })
      )
    }
    const capture = captureEventFromCanonical(canonicalEventFromExternalEvent(event))
    if (!capture) return
    recorded = progress.onCaptureEvent(capture).catch((error) =>
      log.warn("Scheduler: could not record an agent turn's progress", {
        executionId: execution.id,
        err: String(error),
      })
    )
  }

  const releaseSteer = registerRemoteSessionSteerLane({
    async steer(target, request) {
      if (target !== sessionId) return null
      const text = steerTextOf(request.content)
      if (!text) return { status: "degraded", reason: "not_admitted" }
      if (!manager.supportsSteering(agentId)) {
        return { status: "degraded", reason: "provider_unsupported" }
      }
      try {
        await manager.steerSession(agentId, nativeId, text)
        return { status: "delivered", receiptIds: [] }
      } catch {
        return { status: "degraded", reason: "provider_unsupported" }
      }
    },
  })

  const startedAt = Date.now()
  // Another try of the same attempt says the same thing in the same place.
  const askedId = `${runId}:asked`
  const usedModel = model ?? cogniaModel?.modelId
  let tools: ConversationTools | undefined
  const attempt = async (): Promise<TaskExecutorResult> => {
    const resolved = await input.resolveOptions(
      leased as W,
      { official: isCodexAppServerProtocol(protocol), takesTools: profile !== null },
      settings
    )
    const permission = resolveExternalTurnPermission({
      sessionMode: resolved.permissionMode,
      protocol,
      capabilities: agent.capabilities,
      profile: manager.getAgentCapabilityProfile(agentId),
      // A workspace nobody trusts is refused before the attempt opens it.
      workspaceRestricted: false,
      outboundEnforced: readOutboundAuthorizationMode(settings, "github") === "enforce",
    })
    if (profile) {
      tools = await startTurnTools({
        chatSessionId: sessionId,
        executionRunId: runId,
        agentId,
        profile,
        resolved,
        settings,
        signal,
        onPermissionRequest: answer,
        askUser: leaveQuestion,
      })
      // An agent takes the address of its tools with its session. One that was
      // started with another address would call tools that are gone.
      const live = manager.resolveConversationSessionId(agentId, sessionId)
      if (tools.changed && live) await manager.closeSession(agentId, live)
    }
    const { resolvedMcpServerMapToAcpConfigs } =
      await import("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers")
    const mcpServers =
      tools?.mcpServers ?? resolvedMcpServerMapToAcpConfigs(resolved.mcpServers, resolved)
    const systemPrompt = [resolved.systemPrompt, resolved.appendSystemPrompt]
      .filter((part): part is string => typeof part === "string" && part.trim() !== "")
      .join("\n\n")

    await input.onModel?.(usedModel)
    await writeMessage(sessionId, {
      id: askedId,
      role: "user",
      parts: [{ type: "text", text: withPlannedTime(input.prompt.next, task, execution) }],
    })
    signal.throwIfAborted()
    await send.begin({ sessionId })
    let result: ExternalAgentResult | null
    try {
      result = await executeOnExternalAgent(
        input.prompt.next,
        bindPersonalEgressOptions(
          {
            agentId,
            contentSafety: resolved.contentSafety,
            // Only the manager knows whether the agent still has the
            // conversation. One that starts over is told the whole task, and
            // what it came from.
            completePrompt: async (next: string, { continued }: { continued: boolean }) => {
              if (continued) return withPlannedTime(next, task, execution)
              const seed = session.branchSeed
              const whole = withPlannedTime(input.prompt.whole, task, execution)
              return seed?.content ? `${branchSeedBlock(seed, seed.content)}\n\n${whole}` : whole
            },
            ...(selection.resetExternalSession
              ? { resetExternalSession: true }
              : resumed
                ? { sessionId: resumed }
                : {}),
            ...(selection.rebind ? { rebind: true } : {}),
            // Without a workspace it works where the chat itself would.
            ...((cwd ?? resolved.cwd) ? { workingDirectory: cwd ?? resolved.cwd } : {}),
            ...permission,
            ...(systemPrompt ? { systemPrompt } : {}),
            threadTurn: { ...(session.engineMode ? { engineMode: session.engineMode } : {}) },
            ...(resolved.allowedTools ? { allowedTools: resolved.allowedTools } : {}),
            ...(cogniaModel !== undefined ? { cogniaModel } : {}),
            ...(model ? { model } : {}),
            ...(session.effort ? { reasoningEffort: session.effort } : {}),
            context: {
              custom: {
                chatSessionId: sessionId,
                additionalDirectories: resolved.additionalDirectories ?? [],
                mcpServers,
                ...(resolved.env && Object.keys(resolved.env).length > 0
                  ? { layeredEnv: resolved.env }
                  : {}),
                ...(tools?.sandboxToolHostLeaseId
                  ? { sandboxToolHostLeaseIds: [tools.sandboxToolHostLeaseId] }
                  : {}),
              },
            },
            timeout: NO_LIMIT_OF_ITS_OWN_MS,
            signal,
            onEvent,
            onExecutorStopped: () => confirmStopped(),
          },
          { sessionId, executionRunId: runId }
        )
      )
    } catch (error) {
      if (!accepted && !signal.aborted && !isDeliveryUncertain(error)) send.withdraw()
      throw error
    } finally {
      over = true
    }
    await recorded
    if (!result) {
      send.withdraw()
      await giveBack("failed")
      return refused(`The agent "${agentId}" is not connected on this computer`)
    }

    const text = result.finalResponse?.trim() ?? ""
    const replyId = `${runId}:answered`
    if (text) {
      await writeMessage(
        sessionId,
        externalReplyMessage({
          id: replyId,
          text: result.finalResponse,
          agentId,
          startedAt,
          completedAt: Date.now(),
          ...(usedModel ? { model: usedModel } : {}),
          needsApproval: responder.needsApproval(),
        })
      )
    }
    if (result.success && result.sessionId) keep(result.sessionId)
    await kept
    if (result.tokenUsage) {
      await bookExternalTurnUsage({
        sessionId,
        messageId: replyId,
        usage: result.tokenUsage,
        externalSessionId: result.sessionId,
        ...(usedModel ? { model: usedModel } : {}),
        agentId,
        ...(task.projectId ? { projectId: task.projectId } : {}),
        durationMs: result.duration,
        at: Date.now(),
      }).catch(() => undefined)
    }

    const output: Record<string, unknown> = {
      sessionId,
      ...(text ? { text: result.finalResponse } : {}),
    }
    if (signal.aborted) return stopped(output)
    if (!result.success) {
      if (!accepted && !isDeliveryUncertain(result)) send.withdraw()
      await giveBack("failed")
      return {
        success: false,
        error: result.error ?? "The agent turn did not complete",
        ...(isDeliveryUncertain(result) ? { terminalReason: "delivery-uncertain" as const } : {}),
        output,
      }
    }
    const paused = result.taskPause
    if (paused || unanswered.length > 0 || responder.needsApproval()) {
      await giveBack("failed")
      return {
        success: false,
        terminalReason: "needs-approval",
        error: paused
          ? paused.message || `The agent is waiting for a person (${paused.reason}).`
          : unanswered.length > 0
            ? `The agent asked what only a person can answer: ${unanswered.join(" / ")}`
            : needsApprovalSummary(responder),
        output: { ...output, status: "needs_approval" },
      }
    }
    output.turnOutcome = outcomeOf(result)
    try {
      await send.finish(async () => lease?.settle("ready", executorStop))
    } catch (error) {
      return resultNotSaved(error, output)
    }
    return { success: true, output }
  }

  let ended: TaskExecutorResult
  try {
    ended = await attempt()
  } catch (error) {
    await recorded
    await kept
    if (signal.aborted) {
      ended = await stopped({ sessionId })
    } else {
      await giveBack("failed")
      ended = {
        success: false,
        error: errorText(error),
        ...(send.sent
          ? { terminalReason: "delivery-uncertain" as const, output: { sessionId } }
          : {}),
      }
    }
  } finally {
    releaseSteer()
    await tools?.release().catch(() => undefined)
  }
  // Nobody can answer a request of a turn that is over.
  await responder
    .finish(ended.success ? "completed" : signal.aborted ? "cancelled" : "failed", ended.error)
    .catch(() => undefined)
  return ended
}
