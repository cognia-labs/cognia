import type { EvalCase, EvalSample, Score, Scorer } from "./domain/eval"
import { runEval, type EvalTarget } from "./runner"

function makeCase(id: string): EvalCase {
  return {
    id,
    datasetId: "d1",
    input: `prompt ${id}`,
    capability: "chat.tool-use",
    source: "handwritten",
    createdAt: 0,
    updatedAt: 0,
  }
}

function makeSample(overrides: Partial<EvalSample> = {}): EvalSample {
  return {
    output: "ok",
    toolCalls: [],
    retrievedChunks: [],
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 },
    costUsd: 0.01,
    latencyMs: 100,
    stepCount: 1,
    degraded: false,
    ...overrides,
  }
}

/** A scorer that always returns a fixed pass/value. */
function constScorer(id: string, value: number, passed: boolean): Scorer {
  return {
    id,
    dimension: "response-quality",
    requiresLlm: false,
    gating: true,
    score(): Score {
      return { scorerId: id, dimension: "response-quality", status: "scored", value, passed }
    },
  }
}

describe("runEval", () => {
  it("runs every case once by default and applies every scorer", async () => {
    const target: EvalTarget = { label: "t", run: async () => makeSample() }
    const results = await runEval({
      cases: [makeCase("a"), makeCase("b")],
      scorers: [constScorer("s1", 1, true), constScorer("s2", 0.5, false)],
      target,
    })
    expect(results).toHaveLength(2)
    expect(results[0].repetitions).toHaveLength(1)
    expect(results[0].repetitions[0].scores).toHaveLength(2)
    expect(results[0].repetitions[0].scores.map((s) => s.scorerId)).toEqual(["s1", "s2"])
  })

  it("does not let an empty, unavailable trajectory pass a deterministic check", async () => {
    const scorer = constScorer("tool-selection", 1, true)
    const spy = jest.spyOn(scorer, "score")
    const [result] = await runEval({
      cases: [{ ...makeCase("a"), reference: { expectedTools: [] } }],
      scorers: [scorer],
      target: {
        label: "workflow",
        run: async () => makeSample({ output: "", evidenceWithheld: true }),
      },
    })
    expect(spy).not.toHaveBeenCalled()
    expect(result.repetitions[0].scores[0]).toMatchObject({
      scorerId: "tool-selection",
      status: "errored",
      passed: false,
    })
  })

  it("repeats each case k times for pass^k", async () => {
    let runs = 0
    const target: EvalTarget = {
      label: "t",
      run: async () => {
        runs += 1
        return makeSample()
      },
    }
    const results = await runEval({
      cases: [makeCase("a")],
      scorers: [constScorer("s1", 1, true)],
      target,
      k: 3,
    })
    expect(runs).toBe(3)
    expect(results[0].repetitions).toHaveLength(3)
  })

  it("passes the case to the target so it can drive the right prompt", async () => {
    const seen: string[] = []
    const target: EvalTarget = {
      label: "t",
      run: async (c) => {
        seen.push(c.input)
        return makeSample()
      },
    }
    await runEval({ cases: [makeCase("x")], scorers: [], target })
    expect(seen).toEqual(["prompt x"])
  })

  it("captures a target failure as an errored sample without crashing the run", async () => {
    const target: EvalTarget = {
      label: "t",
      run: async () => {
        throw new Error("sidecar exploded")
      },
    }
    const results = await runEval({
      cases: [makeCase("a")],
      scorers: [constScorer("s1", 1, true)],
      target,
    })
    expect(results[0].repetitions[0].sample.error).toContain("sidecar exploded")
    expect(results[0].repetitions[0].sample.degraded).toBe(true)
    // Every scorer still has a recorded outcome, without grading a fabricated answer.
    expect(results[0].repetitions[0].scores).toHaveLength(1)
  })

  it("does not report zero tools when the trace reader threw", async () => {
    const { deterministicScorers } = await import("./scorers")
    const [result] = await runEval({
      cases: [{ ...makeCase("negative"), reference: { expectedTools: [] } }],
      scorers: deterministicScorers(),
      target: {
        label: "chat",
        run: async () => {
          throw new Error("trace unavailable")
        },
      },
    })
    const { sample, scores } = result.repetitions[0]
    expect(sample).toMatchObject({ executionStatus: "failed", error: "trace unavailable" })
    expect(scores.some((score) => score.passed)).toBe(false)
    expect(scores.find((score) => score.scorerId === "tool-selection")?.status).not.toBe("scored")
  })

  it("isolates a throwing scorer into an errored Score", async () => {
    const throwing: Scorer = {
      id: "boom",
      dimension: "tool-use",
      requiresLlm: false,
      gating: true,
      score() {
        throw new Error("scorer bug")
      },
    }
    const target: EvalTarget = { label: "t", run: async () => makeSample() }
    const results = await runEval({
      cases: [makeCase("a")],
      scorers: [throwing, constScorer("ok", 1, true)],
      target,
    })
    const boom = results[0].repetitions[0].scores.find((s) => s.scorerId === "boom")
    expect(boom?.error).toContain("scorer bug")
    // the other scorer still produced a clean result
    expect(results[0].repetitions[0].scores.find((s) => s.scorerId === "ok")?.passed).toBe(true)
  })

  it("distinguishes a timeout from an ordinary execution failure without inventing its cost", async () => {
    const error = new Error("deadline exceeded")
    error.name = "TimeoutError"
    const results = await runEval({
      cases: [makeCase("timeout")],
      scorers: [],
      target: {
        label: "timeout",
        run: async () => {
          throw error
        },
      },
    })
    expect(results[0].repetitions[0].sample.executionStatus).toBe("timed_out")
    expect(results[0].repetitions[0].sample.metricAvailability?.cost).toBe("unavailable")
  })

  it("invokes onCaseComplete with each result and index", async () => {
    const target: EvalTarget = { label: "t", run: async () => makeSample() }
    const seen: number[] = []
    await runEval({
      cases: [makeCase("a"), makeCase("b")],
      scorers: [],
      target,
      onCaseComplete: (_r, i) => {
        seen.push(i)
      },
    })
    expect(seen).toEqual([0, 1])
  })

  it("waits for case persistence before dispatching the next case", async () => {
    let releasePersistence!: () => void
    let reportFirstCase!: () => void
    const persistenceBarrier = new Promise<void>((resolve) => {
      releasePersistence = resolve
    })
    const firstCaseReported = new Promise<void>((resolve) => {
      reportFirstCase = resolve
    })
    const run = jest.fn(async () => makeSample())

    const evaluation = runEval({
      cases: [makeCase("a"), makeCase("b")],
      scorers: [],
      target: { label: "t", run },
      onCaseComplete: async (_result, index) => {
        if (index === 0) {
          reportFirstCase()
          await persistenceBarrier
        }
      },
    })

    await firstCaseReported
    expect(run).toHaveBeenCalledTimes(1)

    releasePersistence()
    await evaluation
    expect(run).toHaveBeenCalledTimes(2)
  })

  it("stops early when the abort signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const target: EvalTarget = { label: "t", run: async () => makeSample() }
    const results = await runEval({
      cases: [makeCase("a")],
      scorers: [],
      target,
      signal: controller.signal,
    })
    expect(results).toHaveLength(0)
  })

  it("retains incurred spend and persists a case cut short by an abort mid-run", async () => {
    const controller = new AbortController()
    const target: EvalTarget = {
      label: "t",
      run: async () => {
        controller.abort() // abort after the first repetition starts
        return makeSample()
      },
    }
    const onCaseComplete = jest.fn()
    const results = await runEval({
      cases: [makeCase("a")],
      scorers: [],
      target,
      k: 3,
      signal: controller.signal,
      onCaseComplete,
    })
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ expectedRepetitions: 3, status: "partial" })
    expect(results[0].repetitions[0].sample.costUsd).toBe(0.01)
    expect(onCaseComplete).toHaveBeenCalledWith(results[0], 0)
  })

  it("floors k to at least 1", async () => {
    const target: EvalTarget = { label: "t", run: async () => makeSample() }
    const results = await runEval({ cases: [makeCase("a")], scorers: [], target, k: 0 })
    expect(results[0].repetitions).toHaveLength(1)
  })
})

it("distinguishes negative tool cases, aliases and missing argument evidence", async () => {
  const { deterministicScorers } = await import("./scorers")
  const { repetitionVerdict } = await import("./report")
  const verify = async (
    reference: EvalCase["reference"],
    toolCalls: EvalSample["toolCalls"] = []
  ) => {
    const result = await runEval({
      cases: [{ ...makeCase("task"), reference }],
      scorers: deterministicScorers(),
      target: { label: "actual", run: async () => makeSample({ toolCalls, output: "NYC" }) },
    })
    return result[0].repetitions[0]
  }
  const read = { name: "Read", index: 0, args: { path: "a" } }
  const edit = { ...read, name: "Edit", index: 1 }
  expect(repetitionVerdict(await verify({ expectedTools: [] }))).toBe("pass")
  expect(repetitionVerdict(await verify({ expectedTools: [] }, [edit]))).toBe("fail")
  expect(repetitionVerdict(await verify({ expectedTools: ["Read"] }, [read]))).toBe("pass")
  expect(repetitionVerdict(await verify({ expectedTools: ["Read"] }, [read, edit]))).toBe("fail")
  expect(
    repetitionVerdict(
      await verify({ expectedContains: ["NYC", "New York"], grading: { mode: "contains-any" } })
    )
  ).toBe("pass")
  expect(repetitionVerdict(await verify({ expectedContains: ["NYC", "New York"] }))).toBe("fail")
  for (const tool of [read, { ...read, args: {}, argsGroup: 1 }]) {
    expect(repetitionVerdict(await verify({ expectedToolArgs: { Read: {} } }, [tool]))).toBe("fail")
  }
  const unknown = await verify({ expectedToolArgs: { Read: read.args } }, [
    { ...read, args: {}, argsKnown: false },
  ])
  expect(repetitionVerdict(unknown)).toBe("ungraded")
  const grouped = await verify({ expectedTools: ["Read"], expectedToolArgs: { Read: read.args } }, [
    { ...read, args: {}, argsGroup: 1 },
  ])
  expect(repetitionVerdict(grouped)).toBe("ungraded")
})

it("does not start paid judging after a failed target or cancellation", async () => {
  const score = jest.fn()
  const scorer = { ...constScorer("judge", 1, true), requiresLlm: true, score }
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    await runEval({
      cases: [makeCase("a")],
      target: {
        label: "t",
        run: async () => {
          if (cancel) controller.abort()
          return makeSample(cancel ? {} : { executionStatus: "blocked" })
        },
      },
      scorers: [scorer],
      signal: controller.signal,
    })
  }
  expect(score).not.toHaveBeenCalled()
})

it("accounts for concurrent judge calls and refuses a cost gate on unknown judge usage", async () => {
  const { makeJudgeScorer, makeRagScorer } = await import("./scorers")
  const { buildReport } = await import("./report")
  const { evaluateGate } = await import("./gate")
  const controller = new AbortController()
  const judge = makeJudgeScorer({
    criterion: "correctness",
    rubric: "accurate",
    client: {
      async complete(_prompt, options) {
        expect(options?.abortSignal).toBe(controller.signal)
        options?.onUsage?.({
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        })
        return '{"pass":true,"confidence":0.75}'
      },
      priceUsage: () => 0.03,
    },
  })
  const rag = makeRagScorer({ metric: "context-recall" })
  const cases = [{ ...makeCase("no-answer"), reference: { expectedAbstentions: ["ok"] } }]
  const execute = async (scorers: Scorer[]) => {
    const results = await runEval({
      cases,
      scorers,
      target: { label: "t", run: async () => makeSample() },
      signal: controller.signal,
    })
    return buildReport({
      runId: "r",
      datasetId: "d",
      datasetVersion: 1,
      targetLabel: "t",
      k: 1,
      results,
      createdAt: 0,
    })
  }
  const complete = await execute([judge, { ...judge, id: "another" }, rag])
  expect(complete.judgeUsage).toMatchObject({
    calls: 2,
    costStatus: "estimated",
    inputTokens: 200,
    costUsd: 0.06,
  })
  expect(complete.totalCostUsd).toBeCloseTo(0.07)
  expect(complete.rag?.abstentionRate).toBe(1)
  expect(evaluateGate(complete, { maxTotalCostUsd: 0.05 }).verdict).toBe("fail")
  const unmeasured = await execute([
    makeJudgeScorer({ criterion: "x", rubric: "x", client: { complete: async () => "{}" } }),
  ])
  expect(evaluateGate(unmeasured, { maxTotalCostUsd: 1 }).verdict).toBe("inconclusive")
})

it("keeps a style case ungraded if only a generic criterion scored", async () => {
  const { repetitionVerdict } = await import("./report")
  const [result] = await runEval({
    cases: [{ ...makeCase("style"), reference: { requiredScorerIds: ["judge-twin-style"] } }],
    target: { label: "test", run: async () => makeSample() },
    scorers: [constScorer("generic", 1, true)],
  })
  expect(repetitionVerdict(result.repetitions[0])).toBe("ungraded")
})
