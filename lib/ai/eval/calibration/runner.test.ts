/**
 * Tests for the calibration runner. A scripted fake judge stands in for the LLM
 * so the run is deterministic and offline; the default-deps (real
 * `buildRendererLlmClient`) path is exercised separately via mock.
 */

import type { Scorer, Score } from "@cognia/plugin-contract/types/eval/eval"
import type { CalibrationItemRow } from "@/lib/db/calibration-items"
import type { CalibrationRunRow } from "@/lib/db/calibration-runs"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  runCalibration,
  buildCalibrationRunDeps,
  CalibrationNoJudgeError,
  type CalibrationRunDeps,
} from "./runner"

jest.mock("@/lib/ai/renderer-llm-client", () => ({
  buildRendererLlmClient: jest.fn(),
}))
import { buildRendererLlmClient } from "@/lib/ai/renderer-llm-client"

const personalFixture = createDbTestFixture({ seeded: false })
beforeAll(personalFixture.initialize)
beforeEach(personalFixture.restore)
afterAll(personalFixture.dispose)

function item(overrides: Partial<CalibrationItemRow> = {}): CalibrationItemRow {
  return {
    id: "i1",
    setId: "set-a",
    criterion: "task completion",
    rubric: "Pass only if complete.",
    input: "q",
    output: "a",
    goldLabel: "pass",
    source: "handwritten",
    origin: "authored",
    confirmedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

/** A judge that returns a scripted verdict per item id. */
function scriptedJudge(
  verdicts: Record<string, { passed?: boolean; error?: string; reasoning?: string }>
): Scorer {
  return {
    id: "judge-task-completion",
    dimension: "response-quality",
    requiresLlm: true,
    gating: true,
    score(_sample, evalCase): Score {
      const v = verdicts[evalCase.id] ?? { passed: false }
      return {
        scorerId: "judge-task-completion",
        dimension: "response-quality",
        status: v.error ? "errored" : "scored",
        value: v.passed ? 1 : 0,
        passed: v.passed ?? false,
        ...(v.reasoning ? { reasoning: v.reasoning } : {}),
        ...(v.error ? { error: v.error } : {}),
      }
    },
  }
}

function makeDeps(
  items: CalibrationItemRow[],
  judge: Scorer,
  saved: CalibrationRunRow[]
): CalibrationRunDeps {
  return {
    loadItems: async () => items,
    saveRun: async (row) => {
      saved.push(row)
    },
    makeJudge: () => judge,
    judgeModel: "claude-sonnet-4-6",
    now: () => 1000,
    newRunId: () => "calrun_test",
  }
}

describe("runCalibration", () => {
  it("scores an authored anchor as written and excludes unconfirmed machine labels", async () => {
    const judge = scriptedJudge({ i1: { passed: true } })
    const score = jest.spyOn(judge, "score")
    const saved: CalibrationRunRow[] = []
    await runCalibration({
      setId: "s",
      appSettings: null,
      deps: makeDeps(
        [
          item(),
          item({ id: "i2", source: "eval-case", origin: "verified-run", confirmedAt: undefined }),
        ],
        judge,
        saved
      ),
    })
    expect(score).toHaveBeenCalledTimes(1)
    expect(score.mock.calls[0][0].output).toBe("a")
    expect(score.mock.calls[0][1].input).toBe("q")
    expect(saved[0]).toMatchObject({ scoredCount: 1, rubric: "Pass only if complete." })
  })
  it("scores each item, builds metrics, and persists the run", async () => {
    const items = [
      item({ id: "i1", goldLabel: "pass" }),
      item({ id: "i2", goldLabel: "fail" }),
      item({ id: "i3", goldLabel: "pass" }),
      item({ id: "i4", goldLabel: "fail" }),
    ]
    // judge agrees on i1/i2, disagrees on i3 (gold pass, judge fail) and i4 (gold fail, judge pass)
    const judge = scriptedJudge({
      i1: { passed: true },
      i2: { passed: false },
      i3: { passed: false, reasoning: "missed a step" },
      i4: { passed: true },
    })
    const saved: CalibrationRunRow[] = []
    const row = await runCalibration({
      setId: "set-a",
      appSettings: null,
      deps: makeDeps(items, judge, saved),
    })

    expect(saved).toHaveLength(1)
    expect(row.runId).toBe("calrun_test")
    expect(row.itemCount).toBe(4)
    expect(row.scoredCount).toBe(4)
    expect(row.erroredCount).toBe(0)
    expect(row.metrics.matrix).toEqual({ tp: 1, fp: 1, tn: 1, fn: 1 })
    expect(row.criterion).toBe("task completion")
    expect(row.judgeModel).toBe("claude-sonnet-4-6")
    // disagreement reasoning is preserved
    expect(row.verdicts.find((v) => v.itemId === "i3")?.reasoning).toBe("missed a step")
  })

  it("excludes errored (fail-open) verdicts from metrics but records them", async () => {
    const items = [
      item({ id: "i1", goldLabel: "pass" }),
      item({ id: "i2", goldLabel: "fail" }),
      item({ id: "i3", goldLabel: "pass" }),
    ]
    const judge = scriptedJudge({
      i1: { passed: true },
      i2: { passed: false },
      i3: { error: "judge parse error" },
    })
    const saved: CalibrationRunRow[] = []
    const row = await runCalibration({
      setId: "set-a",
      appSettings: null,
      deps: makeDeps(items, judge, saved),
    })

    expect(row.itemCount).toBe(3)
    expect(row.scoredCount).toBe(2)
    expect(row.erroredCount).toBe(1)
    expect(row.metrics.n).toBe(2)
    const erroredVerdict = row.verdicts.find((v) => v.itemId === "i3")
    expect(erroredVerdict).toMatchObject({
      errored: true,
      error: "judge parse error",
      judgePassed: false,
    })
  })

  it("handles an empty set with null metrics and no throw", async () => {
    const saved: CalibrationRunRow[] = []
    const row = await runCalibration({
      setId: "set-a",
      appSettings: null,
      deps: makeDeps([], scriptedJudge({}), saved),
    })
    expect(row.itemCount).toBe(0)
    expect(row.metrics.n).toBe(0)
    expect(row.metrics.cohenKappa).toBeNull()
    expect(row.criterion).toBe("")
    expect(saved).toHaveLength(1)
  })

  it("reports progress per item", async () => {
    const items = [item({ id: "i1" }), item({ id: "i2" })]
    const progress: Array<{ done: number; total: number }> = []
    await runCalibration({
      setId: "set-a",
      appSettings: null,
      onProgress: (p) => progress.push(p),
      deps: makeDeps(items, scriptedJudge({ i1: { passed: true }, i2: { passed: true } }), []),
    })
    expect(progress).toEqual([
      { done: 1, total: 2 },
      { done: 2, total: 2 },
    ])
  })

  it("withholds migrated calibration prompts, answers, history and judge rubrics", async () => {
    const judge = scriptedJudge({ i1: { passed: true } })
    const score = jest.spyOn(judge, "score")
    const deps = makeDeps(
      [
        item({
          origin: undefined,
          confirmedAt: undefined,
          criterion: "private criterion",
          rubric: "private rubric",
          input: "private request",
          output: "private answer",
          history: [{ role: "user", content: "private old message" }],
          reference: "private reference",
        }),
      ],
      judge,
      []
    )
    const makeJudge = jest.spyOn(deps, "makeJudge")
    const result = await runCalibration({ setId: "set-a", appSettings: null, deps })
    expect(makeJudge).not.toHaveBeenCalled()
    expect(score).not.toHaveBeenCalled()
    expect(result.scoredCount).toBe(0)
  })

  it("throws AbortError and saves nothing when the signal is already aborted", async () => {
    const saved: CalibrationRunRow[] = []
    const controller = new AbortController()
    controller.abort()
    await expect(
      runCalibration({
        setId: "set-a",
        appSettings: null,
        signal: controller.signal,
        deps: makeDeps([item()], scriptedJudge({ i1: { passed: true } }), saved),
      })
    ).rejects.toThrow("aborted")
    expect(saved).toHaveLength(0)
  })
})

describe("buildCalibrationRunDeps", () => {
  const mockBuild = buildRendererLlmClient as jest.MockedFunction<typeof buildRendererLlmClient>
  afterEach(() => mockBuild.mockReset())

  it("throws CalibrationNoJudgeError when no judge client resolves", () => {
    mockBuild.mockReturnValue(null)
    expect(() => buildCalibrationRunDeps(null)).toThrow(CalibrationNoJudgeError)
  })

  it("wires a judge-backed deps bundle when a client resolves", () => {
    mockBuild.mockReturnValue({ complete: jest.fn() } as never)
    const deps = buildCalibrationRunDeps(null, "claude-sonnet-4-6")
    expect(deps.judgeModel).toBe("claude-sonnet-4-6")
    const judge = deps.makeJudge("task completion", "rubric")
    expect(judge.id).toBe("judge-task-completion")
    expect(mockBuild).toHaveBeenCalledWith(
      expect.objectContaining({ featureId: "eval-calibration", modelOverride: "claude-sonnet-4-6" })
    )
  })

  it("defaults the judgeModel label when none is given", () => {
    mockBuild.mockReturnValue({ complete: jest.fn() } as never)
    const deps = buildCalibrationRunDeps(null)
    expect(deps.judgeModel).toBe("(resolver default)")
  })

  it("wires now() and a calrun_-prefixed id generator", () => {
    mockBuild.mockReturnValue({ complete: jest.fn() } as never)
    const deps = buildCalibrationRunDeps(null)
    expect(typeof deps.now()).toBe("number")
    expect(deps.newRunId()).toMatch(/^calrun_/)
  })
})

describe("anonymous pair calibration", () => {
  const anchors = Array.from({ length: 30 }, (_, i) => [
    item({ id: "good-" + i, input: "q" + i, output: "yes", goldLabel: "pass" }),
    item({ id: "bad-" + i, input: "q" + i, output: "no", goldLabel: "fail" }),
  ]).flat()
  it("runs both orientations against the human labels and counts independent pairs", async () => {
    const saved: CalibrationRunRow[] = []
    const ask = jest.fn(async (prompt: string) => {
      const { A, B } = JSON.parse(prompt)
      return JSON.stringify({ A: A === "yes", B: B === "yes", confidence: 1 })
    })
    const deps = makeDeps(anchors, scriptedJudge({}), saved)
    const run = await runCalibration({
      setId: "set-a",
      appSettings: null,
      paired: true,
      deps: { ...deps, askPair: ask },
    })
    expect(ask).toHaveBeenCalledTimes(60)
    expect(JSON.parse(ask.mock.calls[0][0])).toMatchObject({
      A: "yes",
      B: "no",
      question: "q0",
      rubric: "Pass only if complete.",
    })
    expect(JSON.parse(ask.mock.calls[1][0])).toMatchObject({ A: "no", B: "yes", question: "q0" })
    expect(run).toMatchObject({
      protocol: "anonymous-pair/v1",
      scoredCount: 60,
      scoredPairs: 30,
      metrics: { cohenKappa: 1, accuracy: 1 },
    })
    expect(saved).toEqual([run])
  })
  it("rejects a position-only judge even when the label order alternates", async () => {
    const alternating = anchors.map((_, i) => anchors[i % 4 < 2 ? i : i ^ 1])
    const deps = makeDeps(alternating, scriptedJudge({}), [])
    const run = await runCalibration({
      setId: "set-a",
      appSettings: null,
      paired: true,
      deps: { ...deps, askPair: async () => JSON.stringify({ A: true, B: false, confidence: 1 }) },
    })
    expect(run).toMatchObject({ scoredPairs: 0, scoredCount: 0, erroredCount: 60 })
  })
  it("cannot reuse a binary response as calibration for two answers", async () => {
    const deps = makeDeps(anchors, scriptedJudge({}), [])
    const run = await runCalibration({
      setId: "set-a",
      appSettings: null,
      paired: true,
      deps: { ...deps, askPair: async () => JSON.stringify({ pass: true, confidence: 1 }) },
    })
    expect(run).toMatchObject({ scoredPairs: 0, scoredCount: 0, erroredCount: 60 })
  })
  it.each([
    [item()],
    [item(), item({ id: "copy" })],
    [item(), item({ id: "next", input: "another", output: "no" })],
  ])(
    "requires distinct human-labeled answers for each identical context before calling the judge",
    async (...examples) => {
      const deps = makeDeps(examples, scriptedJudge({}), [])
      const askPair = jest.fn()
      await expect(
        runCalibration({
          setId: "set-a",
          appSettings: null,
          paired: true,
          deps: { ...deps, askPair },
        })
      ).rejects.toThrow(/two distinct/)
      expect(askPair).not.toHaveBeenCalled()
    }
  )
})
