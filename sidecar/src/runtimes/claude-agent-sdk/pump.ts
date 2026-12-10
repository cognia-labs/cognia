import {
  quiescePersonalEgress,
  releasePersonalEgressOperations,
} from "../../policy/personal-egress.ts"
import type { PumpContext } from "./runtime-types.ts"
import { randomUUID } from "node:crypto"
import { runBudgetGuardFor, RunBudgetSpentError } from "../common/run-budget.ts"
import type { StepUsage } from "../../shared/usage-tokens.ts"
import { classifyTurnResult } from "@cognia/agent-config-types/turn-outcome"

import { PLUGIN_TOOLS_SERVER_NAME } from "../../policy/tool-catalog/names.ts"

import { restorePluginToolNamesInSdkMessage } from "../../policy/tool-catalog/plugin-aliases.ts"

import { extractHttpErrorMeta } from "../../providers/http-error-meta.ts"
import { sessionEndedFromResult } from "./result-terminal.ts"
import type { AnthropicTurnState } from "./runtime-types.ts"
import { createProviderStreamLogger } from "../../providers/stream-log.ts"
import { createClaudeStepSpanRecorder } from "./step-spans.ts"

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
  // The SDK answers this interrupt with the same `aborted_*` frame as a Stop,
  // so the reason is recorded first: the turn then ends on the spent budget,
  // as the AI SDK rail's `RunBudgetSpentError` ends it.
  const stopForBudget = (reason: "budget_exhausted" | "deadline_exceeded") => {
    state.stopCause ??= { error: new RunBudgetSpentError(reason).message }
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
  void (async () => {
    try {
      for await (const evt of q) {
        if (evt.type === "assistant") {
          const message = evt.message as
            { id?: string; model?: unknown; usage?: StepUsage } | undefined
          if (typeof message?.model === "string" && message.model.trim()) {
            lastAssistantModel = message.model.trim()
          }
          if (budget) {
            // The SDK emits one assistant frame per content block, each
            // carrying its API message's usage.
            budget.observe(message?.usage ?? {}, message?.id)
            if (budget.spent()) stopForBudget("budget_exhausted")
          }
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
        let intermediateSteerResult = false
        if (isResult) {
          state.outstandingPrompts -= 1
          // A live steer pushed another prompt into this query; its `result` is
          // still pending, so mark this intermediate result so the renderer
          // does not prematurely seal the logical turn (audit UI19).
          intermediateSteerResult = state.outstandingPrompts > 0
        }
        const restoredEvent = restorePluginToolNamesInSdkMessage(
          pluginToolNameAliases,
          PLUGIN_TOOLS_SERVER_NAME,
          evt
        )
        let emittedEvent = restoredEvent
        if (isResult && restoredEvent && typeof restoredEvent === "object") {
          const record = restoredEvent as Record<string, unknown>
          const modelUsageKeys =
            record.modelUsage && typeof record.modelUsage === "object"
              ? Object.keys(record.modelUsage as Record<string, unknown>).filter(Boolean)
              : []
          const reportedModel =
            lastAssistantModel ??
            (modelUsageKeys.length === 1 ? modelUsageKeys[0] : modelUsageKeys.at(-1))
          if (reportedModel && !record.served_by) {
            emittedEvent = {
              ...record,
              served_by: {
                provider_id: sendOptions.provider ?? "anthropic",
                model_id: reportedModel,
              },
            }
          }
        }
        emit({
          type: "event",
          sessionId,
          event:
            intermediateSteerResult && emittedEvent && typeof emittedEvent === "object"
              ? { ...emittedEvent, __cogniaIntermediateSteerResult: true }
              : emittedEvent,
        })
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
        if (isResult) {
          if (intermediateSteerResult) continue
          streamLog.onEnd()
          endTurn(endedByResult(sessionId, evt, state))
          // Every prompt has been answered. Context is rebuilt next turn via
          // SDK `resume` (see `restartReason` in agent-host.mjs, which retires
          // an Anthropic session on every `session_ended`), so close the input
          // and let the subprocess exit instead of idling until teardown.
          closeInput()
        }
      }
      // Reached when the iterator drained without a `result` frame (input
      // closed, or the query was torn down). Already-ended turns skip it.
      if (!turnEnded) {
        stepSpans.settle({
          cancelled: state.stopCause === "interrupted",
          ...(state.stopCause && state.stopCause !== "interrupted"
            ? {
                error: Object.assign(new Error(state.stopCause.error), {
                  code: state.stopCause.code ?? "budget_stop",
                }),
              }
            : {}),
        })
        streamLog.onEnd()
        endTurn(endedWithoutResult(sessionId, state))
      }
    } catch (err) {
      stepSpans.settle({ cancelled: state.stopCause === "interrupted", error: err })
      streamLog.onError(err)
      endTurn({
        type: "session_ended",
        sessionId,
        error: err instanceof Error ? err.message : String(err),
        // Forward the real HTTP status + Retry-After so the renderer classifies
        // the failure and times the breaker cooldown off authoritative data
        // instead of string-matching the message.
        ...extractHttpErrorMeta(err),
      })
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
  state: AnthropicTurnState
): Record<string, unknown> {
  const cause = state.stopCause
  if (cause === "interrupted") return { type: "session_ended", sessionId, interrupted: true }
  if (cause) return { type: "session_ended", sessionId, ...cause }
  return {
    type: "session_ended",
    sessionId,
    error: "The Claude runtime ended the turn without reporting a result.",
    code: "runtime_ended_without_result",
  }
}
