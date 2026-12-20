import { builtInEvaluatorVersionId, type OnlineEvalPolicyV1 } from "@cognia/eval-core"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import type { EvalOnlineQueueRow, OnlineEvalSkipReason } from "@/lib/db/eval-online-types"
import type { EvalObservationV1 } from "@cognia/eval-core"
import type { EvalOnlineBudgetRow } from "@/lib/db/eval-online-types"
import {
  drainOnlineEvalQueue,
  ONLINE_EVAL_READINESS_WAIT_MS,
  ONLINE_EVAL_RETRY_MS,
  traceReadiness,
  type OnlineEvalWorkerDependencies,
} from "./worker"

function policy(overrides: Partial<OnlineEvalPolicyV1> = {}): OnlineEvalPolicyV1 {
  return {
    schema: "cognia-online-eval-policy/v1",
    id: "p1",
    versionId: "p1@1",
    name: "n",
    enabled: true,
    shadow: false,
    selector: {},
    deterministicEvaluatorVersionIds: [builtInEvaluatorVersionId("tool-redundancy")],
    judgeEvaluatorVersionIds: [],
    sampling: { judgeRate: 1, judgeDailyMax: 200 },
    budget: { dailyUsdCap: 5 },
    escalation: {
      thresholdBand: 0.1,
      onEvaluatorConflict: true,
      onJudgeParseFailure: true,
      onNegativeFeedback: true,
    },
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function row(overrides: Partial<EvalOnlineQueueRow> = {}): EvalOnlineQueueRow {
  return {
    id: "q1",
    policyId: "p1",
    policyVersionId: "p1@1",
    traceId: "t1",
    dedupeKey: "p1@1::t1",
    state: "queued",
    reservedUsd: 0,
    attempts: 0,
    enqueuedAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function span(overrides: Partial<AgentTraceSpan> = {}): AgentTraceSpan {
  return {
    id: "root",
    traceId: "t1",
    spanId: "root",
    sessionId: "s1",
    surface: "chat",
    operationName: "chat",
    providerName: "anthropic",
    startTime: 100,
    endTime: 200,
    status: "ok",
    ...overrides,
  } as AgentTraceSpan
}

function ledger(overrides: Partial<EvalOnlineBudgetRow> = {}): EvalOnlineBudgetRow {
  return {
    id: "p1::2026-08-30",
    policyId: "p1",
    day: "2026-08-30",
    spentUsd: 0,
    reservedUsd: 0,
    judgedCount: 0,
    updatedAt: 0,
    ...overrides,
  }
}

/**
 * Every dependency is typed by its implementation signature rather than a
 * `jest.Mock` generic, so `mock.calls[n][m]` stays a real tuple instead of the
 * empty one an argument-less `jest.fn()` infers.
 */
function harness(overrides: Partial<OnlineEvalWorkerDependencies> = {}) {
  const setState = jest.fn(
    async (
      _id: string,
      _state: EvalOnlineQueueRow["state"],
      _patch?: Partial<Pick<EvalOnlineQueueRow, "error" | "skipReason" | "attempts">>,
      _now?: number
    ) => undefined
  )
  const skip = jest.fn(
    async (_id: string, _reason: OnlineEvalSkipReason, _now?: number) => undefined
  )
  const defer = jest.fn(async (_id: string, _retryAt: number, _now?: number) => undefined)
  const writeObservations = jest.fn(async (_rows: readonly EvalObservationV1[]) => undefined)
  const reserve = jest.fn(
    async (_policyId: string, _amount: number, _cap: number, _now?: number, _rowId?: string) => true
  )
  const settle = jest.fn(
    async (
      _policyId: string,
      _reserved: number,
      _actual: number,
      _judged: boolean,
      _reservedAt: number,
      _now?: number,
      _rowId?: string
    ) => undefined
  )
  const budget = jest.fn(async (_policyId: string, _now?: number) => ledger())

  const deps: OnlineEvalWorkerDependencies = {
    claim: async () => [row()],
    policies: () => [policy()],
    loadSpans: async () => [span({ inputPreview: "request", outputPreview: "reply" })],
    resolveJudge: async () => ({
      complete: async (_prompt, opts) => {
        opts?.onUsage?.({
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        })
        return JSON.stringify({ pass: true, confidence: 1, reasoning: "Correct." })
      },
    }),
    writeObservations,
    setState,
    defer,
    skip,
    reserve,
    settle,
    budget,
    now: () => 1_000,
    newId: (parts: string) => `obs_${parts}`,
    ...overrides,
  }
  return { deps, setState, defer, skip, writeObservations, reserve, settle, budget }
}

describe("drainOnlineEvalQueue", () => {
  it("returns immediately when nothing is queued", async () => {
    const { deps } = harness({ claim: async () => [] })
    expect(await drainOnlineEvalQueue(20, deps)).toMatchObject({ claimed: 0, evaluated: 0 })
  })

  it("settles every claimed row terminally — the only states retention can prune", async () => {
    // A row that never leaves `queued` can never be deleted, which turns the
    // queue into an unbounded table.
    const { deps, setState } = harness({
      loadSpans: async () => [
        span(),
        span({
          id: "tool",
          spanId: "tool",
          parentSpanId: "root",
          operationName: "execute_tool",
          toolName: "Read",
          metadata: { args: { path: "a" } },
        }),
      ],
    })
    const result = await drainOnlineEvalQueue(20, deps)
    expect(result.evaluated).toBe(1)
    // `claimQueuedOnlineEvals` already set `running` inside its claim
    // transaction, so the worker only writes the terminal state.
    const states = setState.mock.calls.map((call) => call[1])
    expect(states).toEqual(["done"])
  })

  it("writes observations for the trace it evaluated", async () => {
    const { deps, writeObservations } = harness()
    await drainOnlineEvalQueue(20, deps)
    const written = writeObservations.mock.calls[0][0]
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ origin: "online" })
  })

  it("skips a row whose policy version is gone instead of judging it under another", async () => {
    // Answering under an edited policy would attribute a verdict to a version
    // that never asked the question.
    const { deps, skip } = harness({ policies: () => [policy({ versionId: "p1@2" })] })
    const result = await drainOnlineEvalQueue(20, deps)
    expect(result.skipped).toBe(1)
    expect(result.evaluated).toBe(0)
    expect(skip).toHaveBeenCalledWith("q1", "skipped-policy-gone", 1_000)
  })

  it("marks a row failed rather than retrying it forever", async () => {
    // The trace will not change, so the same evaluator fails the same way; an
    // endlessly-retried row is also a row that never gets pruned.
    const { deps, setState } = harness({
      loadSpans: async () => {
        throw new Error("dexie closed")
      },
    })
    const result = await drainOnlineEvalQueue(20, deps)
    expect(result.failed).toBe(1)
    expect(setState).toHaveBeenLastCalledWith("q1", "failed", { error: "dexie closed" }, 1_000)
  })

  it("does not re-count an attempt the claim transaction already counted", async () => {
    // The claim flips the row to `running` and increments; repeating it here
    // made every pass count twice.
    const { deps, setState } = harness({ claim: async () => [row({ attempts: 2 })] })
    await drainOnlineEvalQueue(20, deps)
    expect(setState.mock.calls.map((call) => call[1])).toEqual(["done"])
    expect(setState.mock.calls.some((call) => "attempts" in (call[2] ?? {}))).toBe(false)
  })

  // Audit A12: a row was scored over whatever the table held when the worker
  // came by — a pending root with no tools, or nothing at all — and settled
  // `done` for good.
  describe("trace readiness", () => {
    it("reads a trace as missing, unsettled or ready", () => {
      expect(traceReadiness([])).toBe("missing")
      expect(traceReadiness([span({ parentSpanId: "elsewhere" })])).toBe("missing")
      expect(traceReadiness([span({ status: "pending" })])).toBe("unsettled")
      expect(
        traceReadiness([span(), span({ id: "c", parentSpanId: "root", status: "pending" })])
      ).toBe("unsettled")
      expect(
        traceReadiness([span(), span({ id: "c", parentSpanId: "root", status: "incomplete" })])
      ).toBe("ready")
    })

    it("defers a trace that is not evaluable yet instead of settling it", async () => {
      const { deps, defer, setState, writeObservations } = harness({
        loadSpans: async () => [span(), span({ id: "c", parentSpanId: "root", status: "pending" })],
      })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result).toMatchObject({ deferred: 1, evaluated: 0 })
      expect(defer).toHaveBeenCalledWith("q1", 1_000 + ONLINE_EVAL_RETRY_MS, 1_000)
      expect(setState).not.toHaveBeenCalled()
      expect(writeObservations).not.toHaveBeenCalled()
    })

    it("settles a trace that never became evaluable as skipped, with the reason", async () => {
      const late = ONLINE_EVAL_READINESS_WAIT_MS + 1
      const missing = harness({ loadSpans: async () => [], now: () => late })
      expect(await drainOnlineEvalQueue(20, missing.deps)).toMatchObject({ skipped: 1 })
      expect(missing.skip).toHaveBeenCalledWith("q1", "skipped-trace-missing", late)

      const unsettled = harness({
        loadSpans: async () => [span({ status: "pending" })],
        now: () => late,
      })
      await drainOnlineEvalQueue(20, unsettled.deps)
      expect(unsettled.skip).toHaveBeenCalledWith("q1", "skipped-trace-incomplete", late)
      expect(unsettled.setState).not.toHaveBeenCalled()
    })
  })

  describe("judge leg", () => {
    const judging = (overrides: Partial<OnlineEvalPolicyV1> = {}) =>
      policy({
        judgeEvaluatorVersionIds: ["rubric@1"],
        judge: {
          providerId: "p",
          modelId: "m",
          rubric: "Be accurate",
          inputPerMillion: 1,
          outputPerMillion: 2,
        },
        ...overrides,
      })

    it("counts only scored verdicts and distinguishes partial failure from skipped judging", async () => {
      const mixed = judging({
        deterministicEvaluatorVersionIds: ["tool-redundancy", "cost"].map(
          builtInEvaluatorVersionId
        ),
      })
      const missing = harness({ policies: () => [mixed], loadSpans: async () => [span()] })
      expect(await drainOnlineEvalQueue(20, missing.deps)).toMatchObject({
        observations: 2,
        evaluated: 0,
        skipped: 1,
        failed: 0,
        processed: 1,
        measured: 1,
      })
      const invalid = harness({
        policies: () => [mixed],
        resolveJudge: async () => ({ complete: async () => "invalid" }),
      })
      expect(await drainOnlineEvalQueue(20, invalid.deps)).toMatchObject({
        observations: 3,
        evaluated: 0,
        skipped: 0,
        failed: 1,
        processed: 1,
        partialFailures: 1,
        measured: 1,
      })
      const valid = harness({ policies: () => [mixed] })
      expect(await drainOnlineEvalQueue(20, valid.deps)).toMatchObject({
        observations: 3,
        evaluated: 1,
        processed: 1,
        failed: 0,
        partialFailures: 0,
        measured: 1,
      })
    })

    it("bounds concurrent calls per provider while making progress across providers", async () => {
      const first = judging()
      const second = judging({
        id: "p2",
        versionId: "v2",
        judge: { ...first.judge!, providerId: "other" },
      })
      const active = new Map<string, number>()
      let peak = 0,
        perProvider = 0
      const { deps } = harness({
        policies: () => [first, second],
        claim: async () =>
          Array.from({ length: 12 }, (_, i) =>
            row({ id: "row" + i, ...(i >= 6 ? { policyId: "p2", policyVersionId: "v2" } : {}) })
          ),
        resolveJudge: async ({ providerId }) => ({
          complete: async () => {
            const count = (active.get(providerId) ?? 0) + 1
            active.set(providerId, count)
            peak = Math.max(
              peak,
              [...active.values()].reduce((a, b) => a + b, 0)
            )
            perProvider = Math.max(perProvider, count)
            await new Promise((resolve) => setTimeout(resolve, 1))
            active.set(providerId, active.get(providerId)! - 1)
            return '{"pass":true}'
          },
        }),
      })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.judge.completed).toBe(12)
      expect(perProvider).toBe(2)
      expect(peak).toBe(4)
    })

    it.each([true, false])(
      "settles total SDK input once and retains unknown spend (missing output %s)",
      async (missing) => {
        const { readUsageDelta } = await import("@/lib/twin/distill/llm")
        const { deps, reserve, settle } = harness({
          policies: () => [judging()],
          resolveJudge: async () => ({
            complete: async (_prompt, options) => {
              options?.onUsage?.(
                readUsageDelta({
                  inputTokens: 1000,
                  outputTokens: missing ? undefined : 10,
                  inputTokenDetails: {
                    noCacheTokens: 50,
                    cacheReadTokens: 900,
                    cacheWriteTokens: 50,
                  },
                })
              )
              return '{"pass":true}'
            },
          }),
        })
        await drainOnlineEvalQueue(20, deps)
        expect(settle.mock.calls[0][2]).toBe(missing ? reserve.mock.calls[0][1] : 0.00102)
      }
    )

    it("takes no reservation at all when a policy has no judge", async () => {
      const { deps, reserve, settle } = harness()
      const result = await drainOnlineEvalQueue(20, deps)
      expect(reserve).not.toHaveBeenCalled()
      expect(settle).not.toHaveBeenCalled()
      expect(result.judgeDecisions).toEqual({ "skipped-no-judge": 1 })
    })

    it("charges the estimate against the cap before running, and releases it after", async () => {
      const { deps, reserve, settle, writeObservations } = harness({ policies: () => [judging()] })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.observations).toBe(2)
      expect(result.judge).toEqual({
        selected: 1,
        dispatched: 1,
        completed: 1,
        bookedUsd: 0.00014,
        observations: 1,
      })
      expect(writeObservations.mock.calls[1][0][0]).toMatchObject({
        score: { passed: true, reasoning: "Correct." },
        scope: { policyVersionId: "p1@1" },
      })
      expect(reserve).toHaveBeenCalledWith(
        "p1",
        expect.any(Number),
        5,
        1000,
        "q1",
        expect.objectContaining({ id: "p1" })
      )
      const amount = reserve.mock.calls[0][1]
      expect(amount).toBeGreaterThan(0.00014)
      expect(settle).toHaveBeenCalledWith("p1", amount, 0.00014, true, 1000, 1000, "q1")
    })

    // Audit A14: the settle read the clock again, so a call that straddled
    // UTC midnight released the reservation on the next day's row and left
    // yesterday's reserved for good.
    it("settles the reservation on the instant it was taken, across midnight", async () => {
      const beforeMidnight = Date.parse("2026-11-23T23:59:59.999Z")
      let calls = 0
      const { deps, reserve, settle } = harness({
        policies: () => [judging()],
        // Every read is 1 ms later; the fourth (the reservation) lands on the
        // last millisecond of the day, so the call ends after midnight.
        now: () => beforeMidnight - 3 + calls++,
      })
      await drainOnlineEvalQueue(20, deps)
      const reservedAt = reserve.mock.calls[0][3]!
      const settledAt = settle.mock.calls[0][5]!
      expect(new Date(reservedAt).toISOString().slice(0, 10)).toBe("2026-11-23")
      expect(new Date(settledAt).toISOString().slice(0, 10)).toBe("2026-11-24")
      expect(settle.mock.calls[0][4]).toBe(reservedAt)
      expect(settle.mock.calls[0][6]).toBe("q1")
    })

    it("keeps missing previews out of paid and completed counts", async () => {
      const { deps, reserve } = harness({
        policies: () => [judging({ deterministicEvaluatorVersionIds: [] })],
        loadSpans: async () => [span()],
      })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.judge).toEqual({
        selected: 1,
        dispatched: 0,
        completed: 0,
        bookedUsd: 0,
        observations: 0,
      })
      expect(result.judgeDecisions).toEqual({ "skipped-missing-preview": 1 })
      expect(reserve).not.toHaveBeenCalled()
    })

    it("records parse failures separately and conservatively books unknown provider usage", async () => {
      const { deps, reserve, settle } = harness({
        policies: () => [judging({ deterministicEvaluatorVersionIds: [] })],
        resolveJudge: async () => ({ complete: async () => "invalid" }),
      })
      const result = await drainOnlineEvalQueue(20, deps)
      const amount = reserve.mock.calls[0][1]
      expect(result).toMatchObject({
        failed: 1,
        evaluated: 0,
        judge: { selected: 1, dispatched: 1, completed: 0, bookedUsd: amount, observations: 1 },
      })
      expect(settle).toHaveBeenCalledWith("p1", amount, amount, false, 1000, 1000, "q1")
    })

    it("says the rubric is unimplemented rather than reusing 'no judge'", async () => {
      const { deps } = harness({ policies: () => [judging({ judge: undefined })] })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.judgeDecisions).toEqual({ "skipped-judge-unimplemented": 1 })
    })

    it("records a budget refusal as a decision instead of judging anyway", async () => {
      const { deps, reserve } = harness({
        policies: () => [judging()],
        budget: async () => ledger({ spentUsd: 5 }),
      })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.judgeDecisions).toEqual({ "skipped-budget": 1 })
      expect(reserve).not.toHaveBeenCalled()
    })

    it("defers to the LEDGER when the pre-check passes but the reservation loses a race", async () => {
      // Two workers can both clear `decideJudgeSampling`; only one fits.
      const { deps } = harness({
        policies: () => [judging()],
        reserve: async () => false,
      })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.judgeDecisions).toEqual({ "skipped-budget": 1 })
    })

    it("respects the daily ceiling independently of the budget", async () => {
      const { deps } = harness({
        policies: () => [judging({ sampling: { judgeRate: 1, judgeDailyMax: 2 } })],
        budget: async () => ledger({ judgedCount: 2 }),
      })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.judgeDecisions).toEqual({ "skipped-daily-max": 1 })
    })

    it("does not sample a trace outside the rate", async () => {
      const { deps } = harness({
        policies: () => [judging({ sampling: { judgeRate: 0, judgeDailyMax: 200 } })],
      })
      const result = await drainOnlineEvalQueue(20, deps)
      expect(result.judgeDecisions).toEqual({ "skipped-not-sampled": 1 })
    })
  })
})

it("keeps an unresolved judge-only request out of evaluated counts", async () => {
  const { deps, skip } = harness({
    policies: () => [
      policy({ deterministicEvaluatorVersionIds: [], judgeEvaluatorVersionIds: ["missing"] }),
    ],
  })
  expect(await drainOnlineEvalQueue(20, deps)).toMatchObject({
    evaluated: 0,
    observations: 0,
    skipped: 1,
  })
  expect(skip).toHaveBeenCalledWith("q1", "skipped-judge-unimplemented", 1000)
})
