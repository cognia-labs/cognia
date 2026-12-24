/**
 * What one agent turn of a run spends, call by call (ADR-0278).
 *
 * An engine reports a turn's tokens when the turn ends, which leaves three
 * holes: a run learns too late that its budget is gone, a turn that fails
 * reports nothing for the calls it made, and nobody can say what the tokens
 * were for. A meter hears of each call as it finishes, draws it from the run's
 * budget there and then, and records it under the task, member and phase the
 * turn was for.
 *
 * The engine's own total still decides at the end. What it holds beyond the
 * calls the meter heard of (an engine that reports only totals, a helper model
 * inside the turn) is recorded as the rest, so the calls and the turn agree.
 */

import type { CapturedModelCall } from "@/lib/ai/agent/execution/capture-types"
import {
  putRunModelCall,
  type RunCallPhase,
  type RunCallTokens,
  type RunModelCallRow,
} from "@/lib/db/run-model-calls"

/** A turn's tokens in the terms budgets are set in: cached input is apart. */
export interface TurnTokens {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Some call reported nothing: the counts are a floor. */
  incomplete?: boolean
}

export interface TurnMeterOptions {
  /** The execution run the turn belongs to. */
  runId: string
  phase: RunCallPhase
  taskId?: string
  memberId?: string
  attemptId?: string
  /** The span the turn's calls belong under; an engine measures none without it. */
  traceparent?: string
  /** Take tokens from the run's budget. */
  draw?: (tokens: Pick<TurnTokens, "promptTokens" | "completionTokens" | "totalTokens">) => void
  write?: (row: RunModelCallRow) => Promise<unknown>
}

export interface TurnMeter {
  readonly traceparent?: string
  onModelCall(call: CapturedModelCall): void
  /**
   * The turn is over. `reported` is the engine's total, absent when it failed
   * before giving one. Answers with what the turn spent, or `undefined` when
   * nobody measured anything. Asked again, it answers the same.
   *
   * `calls-are-complete`: the calls were measured by someone else than the one
   * who reports the total (the gateway, for an agent that keeps its own count),
   * so the two are not compared once a call was heard of.
   */
  settle(reported?: TurnTokens, basis?: "calls-are-complete"): TurnTokens | undefined
  /** Who answered the last call, for pricing a turn that never named its model. */
  servedBy(): { providerId?: string; modelId?: string } | undefined
  /** Resolves once everything heard so far is stored. */
  flush(): Promise<void>
}

const NONE: RunCallTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
}

export function openTurnMeter(options: TurnMeterOptions): TurnMeter {
  const { runId, phase, taskId, memberId, attemptId, traceparent, draw } = options
  const write = options.write ?? putRunModelCall
  const about = {
    runId,
    phase,
    ...(taskId ? { taskId } : {}),
    ...(memberId ? { memberId } : {}),
    ...(attemptId ? { attemptId } : {}),
  }
  const openedAt = Date.now()
  const restId = `rest:${crypto.randomUUID()}`
  const heard = new Set<string>()
  let sum = { ...NONE }
  let unmeasured = false
  let last: CapturedModelCall | undefined
  let settled: { spent: TurnTokens | undefined } | undefined
  let writes = Promise.resolve()

  // A record of spend never fails the work it records.
  const store = (row: RunModelCallRow) => {
    writes = writes
      .then(() => write(row))
      .then(
        () => undefined,
        () => undefined
      )
  }
  const take = (
    promptTokens: number,
    completionTokens: number,
    totalTokens = promptTokens + completionTokens
  ) => {
    if (totalTokens > 0) draw?.({ promptTokens, completionTokens, totalTokens })
  }

  return {
    ...(traceparent ? { traceparent } : {}),
    onModelCall(call) {
      if (heard.has(call.id)) return
      heard.add(call.id)
      last = call
      const usage = call.usage
      // A refused request is not billed; one cut off may have been.
      const missing = !usage && call.outcome !== "error"
      unmeasured ||= missing
      const tokens: RunCallTokens = usage
        ? {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheCreationTokens: usage.cacheCreationTokens,
          }
        : NONE
      sum = {
        inputTokens: sum.inputTokens + tokens.inputTokens,
        outputTokens: sum.outputTokens + tokens.outputTokens,
        cacheReadTokens: sum.cacheReadTokens + tokens.cacheReadTokens,
        cacheCreationTokens: sum.cacheCreationTokens + tokens.cacheCreationTokens,
      }
      take(tokens.inputTokens, tokens.outputTokens)
      store({
        id: call.id,
        ...about,
        ...tokens,
        at: call.endedAt,
        durationMs: Math.max(0, call.endedAt - call.startedAt),
        ...(call.providerId ? { providerId: call.providerId } : {}),
        ...(call.model ? { model: call.model } : {}),
        outcome: call.outcome,
        ...(missing ? { unmeasured: true as const } : {}),
      })
    },
    settle(reported, basis) {
      if (settled) return settled.spent
      const compare = reported && !(basis === "calls-are-complete" && heard.size > 0)
      if (compare) {
        const rest: RunCallTokens = {
          inputTokens: Math.max(0, reported.promptTokens - sum.inputTokens),
          outputTokens: Math.max(0, reported.completionTokens - sum.outputTokens),
          cacheReadTokens: Math.max(0, (reported.cacheReadTokens ?? 0) - sum.cacheReadTokens),
          cacheCreationTokens: Math.max(
            0,
            (reported.cacheWriteTokens ?? 0) - sum.cacheCreationTokens
          ),
        }
        if (Object.values(rest).some((tokens) => tokens > 0) || reported.incomplete) {
          const at = Date.now()
          store({
            id: restId,
            ...about,
            ...rest,
            at,
            durationMs: at - openedAt,
            outcome: "ok",
            rest: true,
            ...(reported.incomplete ? { unmeasured: true as const } : {}),
          })
        }
        // A channel's total can hold more than its two parts, and it is the total
        // that budgets count.
        take(
          rest.inputTokens,
          rest.outputTokens,
          Math.max(
            rest.inputTokens + rest.outputTokens,
            reported.totalTokens - sum.inputTokens - sum.outputTokens
          )
        )
      }
      const measured: TurnTokens | undefined =
        heard.size === 0
          ? undefined
          : {
              promptTokens: sum.inputTokens,
              completionTokens: sum.outputTokens,
              totalTokens: sum.inputTokens + sum.outputTokens,
              ...(sum.cacheReadTokens ? { cacheReadTokens: sum.cacheReadTokens } : {}),
              ...(sum.cacheCreationTokens ? { cacheWriteTokens: sum.cacheCreationTokens } : {}),
              ...(unmeasured ? { incomplete: true } : {}),
            }
      // The larger one: a turn that moved to a second provider reports what the
      // second one used, and the first was paid for too.
      const spent =
        reported && (!measured || reported.totalTokens >= measured.totalTokens)
          ? reported
          : measured
      settled = { spent }
      return spent
    },
    servedBy() {
      if (!last?.model && !last?.providerId) return undefined
      return {
        ...(last.providerId ? { providerId: last.providerId } : {}),
        ...(last.model ? { modelId: last.model } : {}),
      }
    },
    flush: () => writes,
  }
}
