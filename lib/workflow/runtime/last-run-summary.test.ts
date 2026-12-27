/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import { deriveLastRunSummary, loadLastRunSummaryByStep, withStepUsage } from "./last-run-summary"
import type { WorkflowRunEventRow } from "@cognia/plugin-contract/types/workflow/visual"

function ev(
  ts: number,
  type: WorkflowRunEventRow["type"],
  stepId?: string,
  payload?: unknown
): WorkflowRunEventRow {
  return { id: `e_${ts}_${stepId ?? "x"}`, runId: "r1", ts, type, stepId, payload }
}

describe("deriveLastRunSummary", () => {
  it("returns an empty object when there are no terminal events", () => {
    expect(deriveLastRunSummary([])).toEqual({})
    expect(deriveLastRunSummary([ev(1, "run_started")])).toEqual({})
  })

  it("emits a succeeded summary with duration and attempt=1", () => {
    const out = deriveLastRunSummary([
      ev(100, "step_started", "n1"),
      ev(250, "step_completed", "n1"),
    ])
    expect(out["n1"]).toEqual({
      status: "succeeded",
      runId: "r1",
      startedAt: 100,
      finishedAt: 250,
      durationMs: 150,
      errorMessage: undefined,
      attempt: 1,
    })
  })

  it("captures the failure message for failed steps", () => {
    const out = deriveLastRunSummary([
      ev(0, "step_started", "n1"),
      ev(50, "step_failed", "n1", { message: "Something broke\nstack frame here" }),
    ])
    expect(out["n1"].status).toBe("failed")
    expect(out["n1"].errorMessage).toBe("Something broke")
  })

  it("falls back to nested {error: {message}} payload shape", () => {
    const out = deriveLastRunSummary([
      ev(0, "step_started", "n1"),
      ev(10, "step_failed", "n1", { error: { message: "oops" } }),
    ])
    expect(out["n1"].errorMessage).toBe("oops")
  })

  it("flags handled failures (failed → completed with no new attempt)", () => {
    // The orchestrator's per-node onError emits step_completed with the
    // substituted output right after the recorded step_failed.
    const out = deriveLastRunSummary([
      ev(0, "step_started", "n1"),
      ev(10, "step_failed", "n1", { message: "boom" }),
      ev(11, "step_completed", "n1", { output: { failed: true, error: "boom" } }),
    ])
    expect(out["n1"].status).toBe("succeeded")
    expect(out["n1"].handled).toBe(true)
    expect(out["n1"].errorMessage).toBe("boom")
  })

  it("does NOT flag handled when a retry succeeded normally", () => {
    const out = deriveLastRunSummary([
      ev(0, "step_started", "n1"),
      ev(10, "step_failed", "n1", { message: "transient" }),
      ev(20, "step_started", "n1"),
      ev(30, "step_completed", "n1"),
    ])
    expect(out["n1"].status).toBe("succeeded")
    expect(out["n1"].handled).toBeUndefined()
  })

  it("counts retry attempts and keeps the latest terminal", () => {
    const out = deriveLastRunSummary([
      ev(0, "step_started", "n1"),
      ev(10, "step_failed", "n1"),
      ev(20, "step_started", "n1"),
      ev(30, "step_completed", "n1"),
    ])
    expect(out["n1"].status).toBe("succeeded")
    // Two starts → attempt=2 on the latest
    expect(out["n1"].attempt).toBe(2)
    expect(out["n1"].startedAt).toBe(20)
    expect(out["n1"].finishedAt).toBe(30)
  })

  it("keeps loop items that run side by side apart", () => {
    const item = (iterationIndex: number, attempt = 1) => ({
      stepExecutionId: `x${iterationIndex}.${attempt}`,
      attempt,
      loopId: "loop",
      iterationIndex,
    })
    const out = deriveLastRunSummary([
      ev(0, "step_started", "n1", item(0)),
      ev(40, "step_started", "n1", item(1)),
      ev(50, "step_failed", "n1", { ...item(0), message: "first item" }),
      ev(60, "step_completed", "n1", item(1)),
    ])
    // The item that ended last: its own time and outcome, on its first attempt.
    expect(out["n1"]).toMatchObject({
      status: "succeeded",
      startedAt: 40,
      durationMs: 20,
      attempt: 1,
      errorMessage: undefined,
    })
    expect(out["n1"].handled).toBeUndefined()
  })

  it("restarts the attempt count for each run", () => {
    // Two runs that each started the step once: the latest run made one
    // attempt, not two.
    const run = (runId: string, ts: number, type: WorkflowRunEventRow["type"]) =>
      ({ ...ev(ts, type, "n1"), id: `${runId}_${ts}`, runId }) as WorkflowRunEventRow
    const out = deriveLastRunSummary([
      run("r1", 0, "step_started"),
      run("r1", 10, "step_completed"),
      run("r2", 20, "step_started"),
      run("r2", 30, "step_completed"),
    ])
    expect(out["n1"]).toMatchObject({ runId: "r2", attempt: 1, startedAt: 20 })
  })

  it("does not carry an earlier run's attempts onto a step the latest run only skipped", () => {
    const run = (runId: string, ts: number, type: WorkflowRunEventRow["type"]) =>
      ({ ...ev(ts, type, "n1"), id: `${runId}_${ts}`, runId }) as WorkflowRunEventRow
    const out = deriveLastRunSummary([
      run("r1", 0, "step_started"),
      run("r1", 5, "step_failed"),
      run("r1", 6, "step_started"),
      run("r1", 10, "step_completed"),
      run("r2", 20, "step_skipped"),
    ])
    expect(out["n1"]).toMatchObject({ runId: "r2", status: "skipped", attempt: 1 })
  })

  it("treats skipped events as their own terminal status", () => {
    const out = deriveLastRunSummary([ev(5, "step_skipped", "n1")])
    expect(out["n1"].status).toBe("skipped")
    // No prior step_started → durationMs=0
    expect(out["n1"].durationMs).toBe(0)
  })

  it("keeps the last real execution of a step a later run only reused", () => {
    const out = deriveLastRunSummary([
      ev(1, "step_started", "n1"),
      ev(5, "step_completed", "n1", { output: 1 }),
      { ...ev(9, "step_skipped", "n1", { reason: "Reused", reused: { output: 1 } }), runId: "r2" },
    ])
    expect(out["n1"]).toMatchObject({ runId: "r1", status: "succeeded" })
  })

  it("ignores events without a stepId", () => {
    const out = deriveLastRunSummary([ev(0, "step_started"), ev(5, "step_completed")])
    expect(out).toEqual({})
  })

  it("handles multiple steps independently", () => {
    const out = deriveLastRunSummary([
      ev(0, "step_started", "n1"),
      ev(5, "step_started", "n2"),
      ev(10, "step_completed", "n1"),
      ev(15, "step_failed", "n2", { message: "boom" }),
    ])
    expect(out["n1"].status).toBe("succeeded")
    expect(out["n2"].status).toBe("failed")
    expect(out["n2"].errorMessage).toBe("boom")
  })

  it("re-sorts unsorted input chronologically", () => {
    const out = deriveLastRunSummary([ev(30, "step_completed", "n1"), ev(10, "step_started", "n1")])
    expect(out["n1"].durationMs).toBe(20)
  })

  it("isolates concurrent runs so a failed run never corrupts another run's duration or error (ADV-10)", () => {
    const row = (
      runId: string,
      ts: number,
      type: WorkflowRunEventRow["type"],
      payload?: unknown
    ): WorkflowRunEventRow => ({
      id: `${runId}_${ts}_${type}`,
      runId,
      ts,
      type,
      stepId: "n1",
      payload,
    })

    const out = deriveLastRunSummary([
      row("run_a", 0, "step_started"),
      row("run_b", 10, "step_started"),
      row("run_a", 50, "step_failed", { message: "run A blew up" }),
      row("run_b", 100, "step_completed", { output: "ok" }),
    ])

    expect(out["n1"]).toEqual({
      status: "succeeded",
      runId: "run_b",
      startedAt: 10,
      finishedAt: 100,
      durationMs: 90,
      errorMessage: undefined,
      attempt: 1,
    })
  })
})

describe("withStepUsage", () => {
  const usageEvent = (over: Record<string, unknown>) =>
    ({ runId: "r", ts: 1, type: "step_usage", ...over }) as never

  it("attaches tokens and cost to the step that reported them", () => {
    // `step_usage` was already aggregated for the run detail page. It just
    // never reached the canvas, so the most expensive node in a graph looked
    // exactly like the cheapest.
    const summaries = {
      n1: { status: "succeeded", startedAt: 0, finishedAt: 1, durationMs: 1, attempt: 1 },
    } as never
    const out = withStepUsage(summaries, [
      usageEvent({ stepId: "n1", payload: { inputTokens: 100, outputTokens: 20, costUsd: 0.004 } }),
    ])
    expect(out.n1!.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      costUsd: 0.004,
    })
  })

  it("omits the key entirely for a step that reported nothing", () => {
    // A row of zeros on every non-LLM node would be noise on the card.
    const summaries = {
      n1: { status: "succeeded", startedAt: 0, finishedAt: 1, durationMs: 1, attempt: 1 },
    } as never
    expect(withStepUsage(summaries, []).n1!.usage).toBeUndefined()
  })

  it("takes usage only from the run that produced the summary", () => {
    // The latest run's step reported nothing; an older run's tokens must not
    // show up on it.
    const summaries = {
      n1: {
        status: "succeeded",
        runId: "new",
        startedAt: 0,
        finishedAt: 1,
        durationMs: 1,
        attempt: 1,
      },
    } as never
    const out = withStepUsage(summaries, [
      usageEvent({ runId: "old", stepId: "n1", payload: { inputTokens: 9, outputTokens: 9 } }),
    ])
    expect(out.n1!.usage).toBeUndefined()
  })

  it("keeps cost absent when the provider reported no pricing", () => {
    const summaries = {
      n1: { status: "succeeded", startedAt: 0, finishedAt: 1, durationMs: 1, attempt: 1 },
    } as never
    const out = withStepUsage(summaries, [
      usageEvent({ stepId: "n1", payload: { inputTokens: 5, outputTokens: 5 } }),
    ])
    expect(out.n1!.usage?.totalTokens).toBe(10)
    expect(out.n1!.usage?.costUsd).toBeUndefined()
  })
})

describe("loadLastRunSummaryByStep", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("aggregates every run of the workflow, newest run winning, and ignores other workflows", async () => {
    const db = getDb()
    await db.workflowRuns.bulkPut([
      { id: "old", workflowId: "w1", status: "failed", startedAt: 10 },
      { id: "new", workflowId: "w1", status: "succeeded", startedAt: 100 },
      { id: "other", workflowId: "w2", status: "succeeded", startedAt: 50 },
    ] as never)
    await db.workflowRunEvents.bulkPut([
      { id: "a1", runId: "old", ts: 11, type: "step_started", stepId: "s1" },
      {
        id: "a2",
        runId: "old",
        ts: 12,
        type: "step_failed",
        stepId: "s1",
        payload: { message: "x" },
      },
      { id: "b1", runId: "new", ts: 101, type: "step_started", stepId: "s1" },
      { id: "b2", runId: "new", ts: 104, type: "step_completed", stepId: "s1" },
      { id: "c1", runId: "other", ts: 51, type: "step_started", stepId: "s9" },
      { id: "c2", runId: "other", ts: 52, type: "step_completed", stepId: "s9" },
    ] as never)

    const summary = await loadLastRunSummaryByStep("w1")
    expect(Object.keys(summary)).toEqual(["s1"])
    expect(summary.s1).toMatchObject({
      status: "succeeded",
      runId: "new",
      startedAt: 101,
      finishedAt: 104,
      attempt: 1,
    })
  })

  it("leaves the streamed chunks of those runs on disk", async () => {
    const db = getDb()
    await db.workflowRuns.put({
      id: "r",
      workflowId: "w1",
      status: "succeeded",
      startedAt: 1,
    } as never)
    await db.workflowRunEvents.bulkPut([
      { id: "e1", runId: "r", ts: 1, type: "step_started", stepId: "s1" },
      { id: "e2", runId: "r", ts: 2, type: "step_stream", stepId: "s1", payload: { delta: "x" } },
      { id: "e3", runId: "r", ts: 3, type: "step_log", stepId: "s1", payload: { message: "m" } },
      { id: "e4", runId: "r", ts: 4, type: "step_completed", stepId: "s1" },
    ] as never)
    const onRead = jest.fn((row: unknown) => row)
    db.workflowRunEvents.hook("reading", onRead)
    try {
      expect(await loadLastRunSummaryByStep("w1")).toMatchObject({ s1: { durationMs: 3 } })
      expect(onRead).toHaveBeenCalledTimes(2)
    } finally {
      db.workflowRunEvents.hook.reading.unsubscribe(onRead)
    }
  })

  it("is empty for a workflow that never ran", async () => {
    await expect(loadLastRunSummaryByStep("nope")).resolves.toEqual({})
  })

  it("batches event loading in O(1) queries without reading full workflowRuns rows (ADV-12)", async () => {
    const db = getDb()
    for (let i = 1; i <= 12; i += 1) {
      await db.workflowRuns.put({
        id: `run_${i}`,
        workflowId: "wf_batch",
        status: "succeeded",
        startedAt: i * 100,
      } as never)
      await db.workflowRunEvents.bulkPut([
        { id: `e_${i}_s`, runId: `run_${i}`, ts: i * 100 + 1, type: "step_started", stepId: "s1" },
        {
          id: `e_${i}_c`,
          runId: `run_${i}`,
          ts: i * 100 + 15,
          type: "step_completed",
          stepId: "s1",
        },
      ] as never)
    }

    const runsWhereSpy = jest.spyOn(db.workflowRuns, "where")
    const eventsWhereSpy = jest.spyOn(db.workflowRunEvents, "where")
    try {
      const summary = await loadLastRunSummaryByStep("wf_batch")
      expect(summary.s1).toMatchObject({
        status: "succeeded",
        runId: "run_12",
        durationMs: 14,
      })
      // 1 indexed key lookup for runs + 1 batched anyOf query for events (never 12 serial queries).
      expect(runsWhereSpy).toHaveBeenCalledTimes(1)
      expect(eventsWhereSpy).toHaveBeenCalledTimes(1)
    } finally {
      runsWhereSpy.mockRestore()
      eventsWhereSpy.mockRestore()
    }
  })
})
