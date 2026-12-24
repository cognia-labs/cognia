import { createDbTestFixture } from "./test-fixture"
import {
  breakDownRunCalls,
  budgetedTokens,
  listRunModelCalls,
  putRunModelCall,
  type RunModelCallRow,
} from "./run-model-calls"

const RUN = "execution:team:r1"

function row(id: string, over: Partial<RunModelCallRow> = {}): RunModelCallRow {
  return {
    id,
    runId: RUN,
    phase: "work",
    at: 1,
    durationMs: 10,
    outcome: "ok",
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 50,
    cacheCreationTokens: 5,
    ...over,
  }
}

describe("the stored calls", () => {
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it("keeps one row per call, read back by run", async () => {
    await putRunModelCall(row("a"))
    await putRunModelCall(row("a", { outputTokens: 20 }))
    await putRunModelCall(row("b"))
    await putRunModelCall(row("c", { runId: "execution:team:other" }))
    const calls = await listRunModelCalls(RUN)
    expect(calls.map((call) => call.id).sort()).toEqual(["a", "b"])
    expect(calls.find((call) => call.id === "a")?.outputTokens).toBe(20)
  })
})

it("leaves cached input out of what a budget counts", () => {
  expect(budgetedTokens([row("a"), row("b")])).toEqual({
    promptTokens: 200,
    completionTokens: 20,
    totalTokens: 220,
  })
})

describe("breakDownRunCalls", () => {
  it("says nothing about a run without recorded calls", () => {
    expect(breakDownRunCalls([])).toBeUndefined()
  })

  it("sums by phase, member, task and model, largest first", () => {
    const breakdown = breakDownRunCalls([
      row("plan", { phase: "plan", memberId: "lead", model: "big" }),
      row("w1", { memberId: "ann", taskId: "t1", model: "small", inputTokens: 1_000 }),
      row("w2", { memberId: "ann", taskId: "t2", model: "small" }),
      row("w3", { memberId: "bob", taskId: "t1", model: "small" }),
    ])!
    expect(breakdown).toMatchObject({ calls: 4, tokens: 1_340, cacheRead: 200, cacheWritten: 20 })
    expect(breakdown.phases.map((entry) => [entry.phase, entry.calls])).toEqual([
      ["work", 3],
      ["plan", 1],
    ])
    expect(breakdown.members.map((entry) => entry.memberId)).toEqual(["ann", "lead", "bob"])
    expect(breakdown.tasks).toMatchObject([
      { taskId: "t1", calls: 2 },
      { taskId: "t2", calls: 1 },
    ])
    expect(breakdown.models.map((entry) => entry.model)).toEqual(["small", "big"])
    // Every call is in exactly one phase, so the phases add up to the run.
    expect(breakdown.phases.reduce((sum, entry) => sum + entry.tokens, 0)).toBe(breakdown.tokens)
  })

  it("tells a floor from a measurement", () => {
    expect(
      breakDownRunCalls([
        row("a", { unmeasured: true, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }),
        row("rest", { rest: true }),
      ])
    ).toMatchObject({ calls: 1, unmeasured: 1, wholeTurns: 1 })
  })
})
