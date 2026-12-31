import {
  quiescePersonalEgress,
  releasePersonalEgressOperations,
} from "../../policy/personal-egress.ts"
import type { AnthropicTurnState, PumpContext, RuntimeEvent } from "./runtime-types.ts"
import { randomUUID } from "node:crypto"
import { runBudgetGuardFor, RunBudgetSpentError } from "../common/run-budget.ts"
import type { StepUsage } from "../../shared/usage-tokens.ts"
import { classifyTurnResult } from "@cognia/agent-config-types/turn-outcome"

import { PLUGIN_TOOLS_SERVER_NAME } from "../../policy/tool-catalog/names.ts"

import { restorePluginToolNamesInSdkMessage } from "../../policy/tool-catalog/plugin-aliases.ts"

import { extractHttpErrorMeta } from "../../providers/http-error-meta.ts"
import { sessionEndedFromResult } from "./result-terminal.ts"
import { sendExpectsStructuredOutput } from "./sdk-options.ts"
import { normalizeClaudeResultUsage } from "./usage.ts"
import { createProviderStreamLogger } from "../../providers/stream-log.ts"
import { createClaudeStepSpanRecorder } from "./step-spans.ts"
import { raceDeadline } from "../../shared/deadline.ts"

const CONTEXT_SNAPSHOT_TIMEOUT_MS = 500

function countOrZero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0
}

/**
 * Track the newest main-loop API call's single-step usage so `result.usage`
 * carries true context-window occupancy (`context_tokens`, `context_input_tokens`)
 * instead of forcing downstream consumers to mistake a multi-step cumulative
 * sum for the active window. Ignores subagent/sidechain messages.
 */
function createMainStepContextTracker() {
  let activeMessageId: string | undefined
  let latestId: string | undefined
  const byId = new Map<string, StepUsage>()
  return {
    observe(evt: RuntimeEvent) {
      if (evt.parent_tool_use_id || evt.agent_id) return
      const part = evt.type === "stream_event" ? (evt.event as RuntimeEvent) : undefined
      const message = (evt.type === "assistant" ? evt.message : part?.message) as
        { id?: string; usage?: StepUsage } | undefined
      if (message?.id && (part?.type === "message_start" || evt.type === "assistant")) {
        activeMessageId = message.id
      }
      if (part?.type === "message_stop") {
        activeMessageId = undefined
      }
      const isDelta = part?.type === "message_delta"
      const id = isDelta ? activeMessageId : message?.id
      const usage = isDelta ? (part?.usage as StepUsage | undefined) : message?.usage
      if (!usage || !id) return
      const prev = byId.get(id)
      const merged: StepUsage = {
        input_tokens: Math.max(
          prev?.input_tokens ?? 0,
          countOrZero(usage.input_tokens ?? usage.inputTokens)
        ),
        output_tokens: Math.max(
          prev?.output_tokens ?? 0,
          countOrZero(usage.output_tokens ?? usage.outputTokens)
        ),
        cache_read_input_tokens: Math.max(
          prev?.cache_read_input_tokens ?? 0,
          countOrZero(usage.cache_read_input_tokens)
        ),
        cache_creation_input_tokens: Math.max(
          prev?.cache_creation_input_tokens ?? 0,
          countOrZero(usage.cache_creation_input_tokens)
        ),
      }
      byId.set(id, merged)
      latestId = id
    },
    latest(): { contextInputTokens: number; contextTokens: number } | null {
      if (!latestId) return null
      const u = byId.get(latestId)
      if (!u) return null
      const contextInputTokens =
        (u.input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0)
      const output = u.output_tokens ?? 0
      if (contextInputTokens <= 0 && output <= 0) return null
      return {
        contextInputTokens,
        contextTokens: contextInputTokens + output,
      }
    },
  }
}

function extractContextWindowFromModelUsage(
  modelUsage: unknown,
  reportedModel: string | undefined
): number | undefined {
  if (!modelUsage || typeof modelUsage !== "object") return undefined
  const entries = Object.entries(modelUsage as Record<string, unknown>)
  const pick = (row: unknown): number | undefined => {
    const cw = (row as { contextWindow?: unknown } | null)?.contextWindow
    return typeof cw === "number" && Number.isFinite(cw) && cw > 0 ? cw : undefined
  }
  if (reportedModel) {
    const direct = pick((modelUsage as Record<string, unknown>)[reportedModel])
    if (direct !== undefined) return direct
  }
  if (entries.length === 1) return pick(entries[0]![1])
  return undefined
}

function hasPendingSteer(state: AnthropicTurnState, result: RuntimeEvent) {
  const pending = state.pendingPromptIds
  if (Array.isArray(result.user_message_uuids) && result.user_message_uuids.length) {
    for (const id of result.user_message_uuids) pending.delete(id)
  } else if (typeof result.user_message_uuid === "string") {
    pending.delete(result.user_message_uuid)
  } else {
    // A result without an echo can acknowledge only the current prompt.
    const first = pending.values().next().value
    if (first) pending.delete(first)
  }
  return pending.size > 0 && !state.stopCause && classifyTurnResult(result).kind !== "failed"
}

// The Agent SDK owns the in-flight generation. This is a between-step token
// budget, so charge each API message as soon as its final usage arrives.
function observeClaudeUsage(budget: NonNullable<ReturnType<typeof runBudgetGuardFor>>) {
  const streams = new Map<string, string>()
  const byId = new Map<string, StepUsage>()
  return (evt: RuntimeEvent) => {
    const parent = typeof evt.parent_tool_use_id === "string" ? evt.parent_tool_use_id : ""
    const part = evt.type === "stream_event" ? (evt.event as RuntimeEvent) : undefined
    const message = (evt.type === "assistant" ? evt.message : part?.message) as
      { id?: string; usage?: StepUsage } | undefined
    if (message?.id && (part?.type === "message_start" || evt.type === "assistant"))
      streams.set(parent, message.id)
    if (part?.type === "message_stop") streams.delete(parent)
    const delta = part?.type === "message_delta"
    const id = delta ? streams.get(parent) : message?.id
    const usage = delta ? (part.usage as StepUsage | undefined) : message?.usage
    if (!usage || (!id && evt.type !== "assistant")) return
    if (!id) return budget.observe(usage)
    const previous = byId.get(id)
    // Later assistant snapshots may still carry the initial token counts.
    const merged: StepUsage = {
      input_tokens: Math.max(
        previous?.input_tokens ?? 0,
        usage.input_tokens ?? usage.inputTokens ?? 0
      ),
      output_tokens: Math.max(
        previous?.output_tokens ?? 0,
        usage.output_tokens ?? usage.outputTokens ?? 0
      ),
      cache_read_input_tokens: Math.max(
        previous?.cache_read_input_tokens ?? 0,
        usage.cache_read_input_tokens ?? 0
      ),
      cache_creation_input_tokens: Math.max(
        previous?.cache_creation_input_tokens ?? 0,
        usage.cache_creation_input_tokens ?? 0
      ),
    }
    byId.set(id, merged)
    budget.observe(merged, id)
  }
}

export function startAnthropicPump({
  sessionId,
  sendOptions,
  emit,
  log,
  q,
  mcpAutoReconnect,
  pluginToolNameAliases,
  session,
  state,
  mcpStderrSink,
  toolSession,
  waitForProcessExit,
  waitForLeaderExit,
  waitForOutput,
  releaseRuntimeFiles,
}: PumpContext) {
  const closeInput = session.closeInput
  const executorId = randomUUID()
  emit({ type: "executor_started", sessionId, executorId })
  // Pipe SDK events to the parent. Captures the SDK-issued session id on the
  // first event that carries one (powers resume continuity).
  let sdkSessionIdSeen = false
  // Separates "the provider never answered" from "the stream broke mid-flight"
  // when a turn stalls — see `../src/providers/stream-log.ts`.
  const streamLog = createProviderStreamLogger({ sessionId, turnId: sendOptions.turnId, log })
  // Each model call of the Claude SDK turn, as a local `chat` child span under
  // the turn root (audit F05).
  const stepSpans = createClaudeStepSpanRecorder({
    emit,
    sessionId,
    traceparent: sendOptions.traceparent,
    provider: sendOptions.provider ?? "anthropic",
    requestModel: () => sendOptions.model,
  })
  // `session_ended` is emitted exactly once per turn, from whichever of the
  // three exits below is reached first (the `result` frame, the iterator
  // draining, or a throw).
  let turnEnded = false
  let liveSdkTasks = new Set<string>()
  let lastAssistantModel: string | undefined
  const mainStepContext = createMainStepContextTracker()
  Object.assign(session, {
    fencePersonalEgress: async (excludedToolUseIds: readonly string[] = []) => {
      await quiescePersonalEgress(sendOptions, excludedToolUseIds)
      await toolSession.disposeProcesses()
      if ((await toolSession.hasLiveProcesses()) || liveSdkTasks.size > 0)
        throw new Error("Personal process isolation unconfirmed; private content withheld")
    },
  })
  const endTurn = (event: Record<string, unknown>) => {
    if (turnEnded) return
    releasePersonalEgressOperations(sendOptions)
    turnEnded = true
    emit(event)
  }
  // ADR-0243 hold: the SDK sizes its own requests, so a spent hold or a passed
  // deadline interrupts the query before it takes another step.
  const budget = runBudgetGuardFor(sendOptions)
  const observeUsage = budget && observeClaudeUsage(budget)
  const expectStructuredOutput = sendExpectsStructuredOutput(sendOptions)
  // The SDK answers this interrupt with the same `aborted_*` frame as a Stop,
  // so the reason is recorded first: the turn then ends on the spent budget,
  // as the AI SDK rail's `RunBudgetSpentError` ends it.
  const stopForBudget = (reason: "budget_exhausted" | "deadline_exceeded") => {
    if (state.stopCause || turnEnded) return
    state.stopCause = { error: new RunBudgetSpentError(reason).message, code: reason }
    void Promise.resolve()
      .then(() => q.interrupt())
      .catch((error: unknown) => log("warn", `budget interrupt failed: ${String(error)}`))
  }
  const deadlineTimer =
    sendOptions.runBudget?.deadlineAt === undefined
      ? undefined
      : setTimeout(
          () => stopForBudget("deadline_exceeded"),
          Math.max(0, sendOptions.runBudget.deadlineAt - Date.now())
        )
  const settleWithoutResult = (error?: unknown) => {
    if (turnEnded) return
    const cause = state.stopCause
    const failure =
      cause && cause !== "interrupted"
        ? Object.assign(new Error(cause.error), { code: cause.code })
        : error
    stepSpans.settle({ cancelled: cause === "interrupted", error: failure })
    if (cause === "interrupted" || failure === undefined) streamLog.onEnd()
    else streamLog.onError(failure)
    endTurn(endedWithoutResult(sessionId, state, error))
  }
  void (async () => {
    try {
      for await (const evt of q) {
        if (evt.type === "assistant" && !evt.parent_tool_use_id && !evt.agent_id) {
          const message = evt.message as { model?: unknown } | undefined
          if (typeof message?.model === "string" && message.model.trim()) {
            lastAssistantModel = message.model.trim()
          }
        }
        mainStepContext.observe(evt)
        if (budget && !state.stopCause) {
          observeUsage?.(evt)
          if (budget.spent())
            stopForBudget(
              budget.deadlineAt !== undefined && Date.now() >= budget.deadlineAt
                ? "deadline_exceeded"
                : "budget_exhausted"
            )
        }
        stepSpans.observe(evt)
        streamLog.onEvent()
        if (!sdkSessionIdSeen && evt && typeof evt.session_id === "string") {
          sdkSessionIdSeen = true
          emit({
            type: "sdk_session_id",
            sessionId,
            sdkSessionId: evt.session_id,
            runtimeAdapter: "claude-agent-sdk",
          })
        }
        mcpAutoReconnect.onEvent(evt)
        // The SDK's level signal covers native background Bash and Task jobs.
        // Keep observing after result until input EOF reaps those jobs.
        if (evt.type === "system" && evt.subtype === "background_tasks_changed") {
          const tasks = evt.tasks
          if (Array.isArray(tasks))
            liveSdkTasks = new Set(tasks.map((task) => String(task.task_id)))
        }
        const isResult = evt?.type === "result"
        if (
          evt.type === "stream_event" &&
          sendOptions.runBudget?.tokens !== undefined &&
          !sendOptions.includePartialMessages
        )
          continue
        let intermediateSteerResult = isResult && hasPendingSteer(state, evt)
        const restoredEvent = restorePluginToolNamesInSdkMessage(
          pluginToolNameAliases,
          PLUGIN_TOOLS_SERVER_NAME,
          evt
        )
        let emittedEvent: RuntimeEvent = restoredEvent
        if (evt.type === "assistant") emittedEvent = { ...restoredEvent, __cogniaClaudeBlock: true }
        if (isResult) {
          // Capture a local, zero-network summary breakdown before closeInput()
          // tears down the subprocess — post-turn control RPCs arrive after
          // session_ended has already deleted this session from sessionsMap.
          let contextSnapshot: Record<string, unknown> | null = null
          const canCaptureSnapshot =
            !intermediateSteerResult &&
            !state.stopCause &&
            restoredEvent.is_error !== true &&
            classifyTurnResult(restoredEvent).kind === "completed" &&
            typeof q.getContextUsage === "function"
          if (canCaptureSnapshot) {
            const rawSnap = await raceDeadline(
              Promise.resolve()
                .then(() => q.getContextUsage!({ detail: "summary" }))
                .catch(() => null),
              CONTEXT_SNAPSHOT_TIMEOUT_MS,
              () => null,
              { ref: false }
            )
            // A prompt can arrive while the SDK is measuring context. The current
            // result was acknowledged above, so do not consume another prompt.
            if (state.pendingPromptIds.size > 0 && !state.stopCause) {
              intermediateSteerResult = true
            } else if (
              rawSnap &&
              typeof rawSnap === "object" &&
              typeof (rawSnap as { maxTokens?: unknown }).maxTokens === "number" &&
              (rawSnap as { maxTokens: number }).maxTokens > 0
            ) {
              contextSnapshot = rawSnap as unknown as Record<string, unknown>
            }
          }
          const record = normalizeClaudeResultUsage(
            {
              ...restoredEvent,
              ...(intermediateSteerResult
                ? { __cogniaIntermediateSteerResult: true }
                : expectStructuredOutput
                  ? { __cogniaExpectStructuredOutput: true }
                  : {}),
            },
            sendOptions
          )
          emittedEvent = record
          const modelUsageKeys =
            record.modelUsage && typeof record.modelUsage === "object"
              ? Object.keys(record.modelUsage as Record<string, unknown>).filter(Boolean)
              : []
          const reportedModel =
            lastAssistantModel ?? (modelUsageKeys.length === 1 ? modelUsageKeys[0] : undefined)
          if (reportedModel && !record.served_by) {
            emittedEvent = {
              ...record,
              served_by: {
                provider_id: sendOptions.provider ?? "anthropic",
                model_id: reportedModel,
              },
            }
          }
          const lastStep = mainStepContext.latest()
          const modelContextWindow =
            extractContextWindowFromModelUsage(record.modelUsage, reportedModel) ??
            (typeof contextSnapshot?.maxTokens === "number" && contextSnapshot.maxTokens > 0
              ? contextSnapshot.maxTokens
              : undefined)
          if (lastStep || modelContextWindow !== undefined) {
            const existingUsage =
              emittedEvent.usage && typeof emittedEvent.usage === "object"
                ? (emittedEvent.usage as Record<string, unknown>)
                : {}
            emittedEvent = {
              ...emittedEvent,
              usage: {
                ...existingUsage,
                ...(lastStep && lastStep.contextInputTokens > 0
                  ? {
                      context_input_tokens: lastStep.contextInputTokens,
                      context_tokens: lastStep.contextTokens,
                    }
                  : {}),
                ...(modelContextWindow !== undefined ? { context_window: modelContextWindow } : {}),
              },
            }
          }
          if (contextSnapshot) {
            emittedEvent = { ...emittedEvent, context_usage: contextSnapshot }
          }
        }
        emit({ type: "event", sessionId, event: emittedEvent })
        // THE turn boundary. `query()` is driven by a streaming input iterable,
        // so the SDK keeps the query open for another prompt after the `result`
        // frame and this `for await` does not end on its own — it ends when the
        // input stream closes, which for this rail only happens at session
        // teardown. Waiting for that meant `session_ended` never fired per
        // turn, and `run-and-capture` (CLI, connectors, goal runner) completes
        // on nothing else: every turn ran to its wall-clock deadline, and an
        // upstream failure carried on this frame — a 404 from a mistyped
        // `ANTHROPIC_BASE_URL` — never reached the caller at all.
        //
        // The desktop adapter has always treated `result` as the end of the
        // turn (`turnComplete: true` in `lib/chat/sdk-message-adapter.ts`); this makes
        // the sidecar say the same thing to everyone else.
        if (isResult && !intermediateSteerResult) {
          streamLog.onEnd()
          endTurn(endedByResult(sessionId, emittedEvent, state))
          // Every prompt has been answered. Context is rebuilt next turn via
          // SDK `resume` (see `restartReason` in agent-host.mjs, which retires
          // an Anthropic session on every `session_ended`), so close the input
          // and let the subprocess exit instead of idling until teardown.
          closeInput()
        }
        const drain = waitForOutput?.()
        if (drain) await drain
      }
      // Reached when the iterator drained without a `result` frame (input
      // closed, or the query was torn down). Already-ended turns skip it.
      settleWithoutResult()
    } catch (err) {
      settleWithoutResult(err)
    } finally {
      session.finishRuntime?.()
      session.drainPending("Claude invocation ended")
      session._ended = true
      // Flush any trailing partial stderr line so the last unterminated MCP log
      // isn't dropped at session end.
      mcpStderrSink.end()
      clearTimeout(deadlineTimer)
      // Close the per-session LSP servers and code-graph store + file watcher.
      toolSession.disposeResolvers()

      // Closing a Query can precede the CLI's real exit, and SDK-native Bash /
      // Task jobs are separate from Cognia's tool-session process registry.
      q.close?.()
      const proof = waitForProcessExit()
      const [cliExit, disposal, leaderExit] = await Promise.allSettled([
        proof,
        toolSession.disposeProcesses(),
        waitForLeaderExit ? waitForLeaderExit() : proof,
      ])
      // Every turn ends here, and most conversations go on.
      toolSession.releaseOutput()
      // After the CLI's exit, never before: a live CLI would recreate the
      // files. The turn settles only once they are gone.
      if (releaseRuntimeFiles) {
        try {
          await releaseRuntimeFiles()
        } catch (error) {
          log("error", `Claude runtime files not removed: ${String(error)}`)
        }
      }
      // Leader-settled signal: the executor's power and turn lifecycle follow
      // the CLI and the leaders of its jobs, never stop proof (ADR-0244). It
      // releases the wake hold even where proof stays unconfirmed (Windows).
      let backgroundProcessesRunning = true
      try {
        backgroundProcessesRunning =
          leaderExit.status === "rejected" ||
          liveSdkTasks.size > 0 ||
          (await toolSession.hasRunningProcesses())
      } catch {
        // An unreadable process registry must not look idle.
      }
      emit({ type: "turn_settled", sessionId, executorId, backgroundProcessesRunning })
      try {
        if (cliExit.status === "rejected") throw cliExit.reason
        if (disposal.status === "rejected") throw disposal.reason
        if (await toolSession.hasLiveProcesses())
          throw new Error("session process group stop unconfirmed")
        if (liveSdkTasks.size > 0)
          throw new Error("Claude runtime still reports live background tasks")
        // WP1 proves the Claude CLI and Cognia Bash/jobs/PTY TOOL groups;
        // MCP/hooks/LSP and other helper processes are deferred (ADR-0244).
        emit({ type: "session_disposed", sessionId, executorId })
      } catch (error) {
        log("error", `Claude runtime disposal unconfirmed: ${String(error)}`)
      }
    }
  })()
}

const ABORTED_TERMINAL_REASONS = new Set(["aborted_streaming", "aborted_tools"])

/**
 * The `session_ended` for a turn its last `result` frame closes.
 *
 * A finished frame ends the turn as reported, even if a stop was asked for
 * too late to matter. An unfinished one after this process stopped the turn
 * carries the stop's cause — a spent budget, a fence denial or a ledger
 * refusal is an error, a Stop is an interruption — and an `aborted_*` frame
 * nobody here asked for is an interruption too.
 */
export function endedByResult(
  sessionId: string,
  result: Record<string, unknown>,
  state: AnthropicTurnState
): Record<string, unknown> {
  const ended = sessionEndedFromResult(sessionId, result)
  if (ended.error || classifyTurnResult(result).kind === "completed") return ended
  const cause = state.stopCause
  if (cause && cause !== "interrupted") return { ...ended, ...cause }
  if (cause === "interrupted" || ABORTED_TERMINAL_REASONS.has(String(result.terminal_reason))) {
    return { ...ended, interrupted: true }
  }
  return ended
}

/**
 * The `session_ended` for a turn whose query ended without a `result` frame.
 *
 * After a stop this process asked for, that is the stop (interrupted, or its
 * failure). Without one, the runtime went away without saying how the turn
 * ended, and calling that a clean end reported unfinished work as done.
 */
export function endedWithoutResult(
  sessionId: string,
  state: AnthropicTurnState,
  error?: unknown
): Record<string, unknown> {
  const cause = state.stopCause
  if (cause === "interrupted") return { type: "session_ended", sessionId, interrupted: true }
  if (cause) return { type: "session_ended", sessionId, ...cause }
  if (error !== undefined)
    return {
      type: "session_ended",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
      ...extractHttpErrorMeta(error),
    }
  return {
    type: "session_ended",
    sessionId,
    error: "The Claude runtime ended the turn without reporting a result.",
    code: "runtime_ended_without_result",
  }
}
