/**
 * Every call to a model a run made, and what it was for (ADR-0278).
 *
 * This explains a run's spend. It is not the money: `sessionUsage` books each
 * turn once (`lib/usage/usage-ledger.ts`), and nothing adds these rows to it. A
 * turn that failed or was stopped keeps the calls it had made, so work that
 * brought nothing still shows what it cost.
 *
 * Token fields mean what they mean in the ledger: `inputTokens` leaves out what
 * the provider read from or wrote to its cache.
 *
 * Local to the Host that ran the calls. A paired device reads the summary in
 * the run's collaboration record.
 */

import type { SpanUsage } from "@cognia/plugin-contract/types/agent-trace/span"

import { getDb } from "./schema"

/** Which part of the work a call belongs to. Each call has exactly one. */
export type RunCallPhase =
  /** Deciding who does what: the plan and every change to it. */
  | "plan"
  /** A member doing its task. */
  | "work"
  /** Judging a result, and picking between results. */
  | "review"
  /** Writing up what the run brought. */
  | "summary"

export type RunCallTokens = Pick<
  SpanUsage,
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheCreationTokens"
>

export interface RunModelCallRow extends RunCallTokens {
  /** Who measured it and its id there, so a repeated report lands on the same row. */
  id: string
  /** The execution run, `execution:team:<id>` for a Squad. */
  runId: string
  /** The member's attempt at the task, when there was one. */
  attemptId?: string
  taskId?: string
  memberId?: string
  phase: RunCallPhase
  at: number
  durationMs: number
  providerId?: string
  model?: string
  outcome: "ok" | "error" | "incomplete"
  /** The provider reported no usage: the token fields are zero, not measured. */
  unmeasured?: true
  /**
   * What a turn used beyond the calls seen in it. The engine reported a total
   * only, so nobody can say how many calls this stands for.
   */
  rest?: true
}

export function putRunModelCall(row: RunModelCallRow): Promise<string> {
  return getDb().runModelCalls.put(row)
}

export function listRunModelCalls(runId: string): Promise<RunModelCallRow[]> {
  return getDb().runModelCalls.where("runId").equals(runId).toArray()
}

/** The calls in the terms budgets are set in, where cached input does not count. */
export function budgetedTokens(calls: readonly RunCallTokens[]): {
  promptTokens: number
  completionTokens: number
  totalTokens: number
} {
  const promptTokens = calls.reduce((sum, call) => sum + call.inputTokens, 0)
  const completionTokens = calls.reduce((sum, call) => sum + call.outputTokens, 0)
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
}

export interface RunCallTotals {
  calls: number
  /** Calls whose usage nobody reported: the figures are a floor. */
  unmeasured: number
  /** Input and output as budgets count them, without what went through the cache. */
  tokens: number
  /** Input read from the provider's cache, and written to it. */
  cacheRead: number
  cacheWritten: number
}

export interface RunCallBreakdown extends RunCallTotals {
  /** Some turns reported only a total, so `calls` is a floor too. */
  wholeTurns: number
  phases: Array<RunCallTotals & { phase: RunCallPhase }>
  members: Array<RunCallTotals & { memberId: string }>
  tasks: Array<RunCallTotals & { taskId: string }>
  models: Array<RunCallTotals & { model: string }>
}

const NOTHING: RunCallTotals = {
  calls: 0,
  unmeasured: 0,
  tokens: 0,
  cacheRead: 0,
  cacheWritten: 0,
}

function plus(total: RunCallTotals, call: RunModelCallRow): RunCallTotals {
  return {
    calls: total.calls + (call.rest ? 0 : 1),
    unmeasured: total.unmeasured + (call.unmeasured ? 1 : 0),
    tokens: total.tokens + call.inputTokens + call.outputTokens,
    cacheRead: total.cacheRead + call.cacheReadTokens,
    cacheWritten: total.cacheWritten + call.cacheCreationTokens,
  }
}

/** Largest first. A call that names no value of `key` is in the run's total only. */
function by<K extends string>(
  calls: readonly RunModelCallRow[],
  name: K,
  key: (call: RunModelCallRow) => string | undefined
): Array<RunCallTotals & Record<K, string>> {
  const groups = new Map<string, RunCallTotals>()
  for (const call of calls) {
    const value = key(call)
    if (value) groups.set(value, plus(groups.get(value) ?? NOTHING, call))
  }
  return [...groups]
    .map(([value, total]) => ({ ...total, [name]: value }) as RunCallTotals & Record<K, string>)
    .sort((a, b) => b.tokens - a.tokens)
}

/** Where a run's tokens went, or `undefined` when no call of it was recorded. */
export function breakDownRunCalls(calls: readonly RunModelCallRow[]): RunCallBreakdown | undefined {
  if (calls.length === 0) return undefined
  return {
    ...calls.reduce(plus, NOTHING),
    wholeTurns: calls.filter((call) => call.rest).length,
    phases: by(calls, "phase", (call) => call.phase) as RunCallBreakdown["phases"],
    members: by(calls, "memberId", (call) => call.memberId),
    tasks: by(calls, "taskId", (call) => call.taskId),
    models: by(calls, "model", (call) => call.model),
  }
}
