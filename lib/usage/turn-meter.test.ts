import type { CapturedModelCall } from "@/lib/ai/agent/execution/capture-types"
import type { RunModelCallRow } from "@/lib/db/run-model-calls"

import { openTurnMeter, type TurnMeterOptions } from "./turn-meter"

function call(id: string, over: Partial<CapturedModelCall> = {}): CapturedModelCall {
  return {
    id,
    providerId: "p",
    model: "m",
    startedAt: 100,
    endedAt: 150,
    outcome: "ok",
    usage: {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 900,
      cacheCreationTokens: 0,
    },
    ...over,
  }
}

function setup(over: Partial<TurnMeterOptions> = {}) {
  const rows: RunModelCallRow[] = []
  const drawn: number[] = []
  const meter = openTurnMeter({
    runId: "execution:team:r1",
    phase: "work",
    taskId: "t1",
    memberId: "m1",
    attemptId: "child-1",
    draw: (tokens) => drawn.push(tokens.totalTokens),
    write: async (row) => rows.push(row),
    ...over,
  })
  return { meter, rows, drawn }
}

it("draws each call from the budget when it ends and records what it was for", async () => {
  const { meter, rows, drawn } = setup()
  meter.onModelCall(call("a"))
  expect(drawn).toEqual([120])
  meter.onModelCall(call("b"))
  expect(drawn).toEqual([120, 120])
  await meter.flush()
  expect(rows).toHaveLength(2)
  expect(rows[0]).toEqual({
    id: "a",
    runId: "execution:team:r1",
    phase: "work",
    taskId: "t1",
    memberId: "m1",
    attemptId: "child-1",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 900,
    cacheCreationTokens: 0,
    at: 150,
    durationMs: 50,
    providerId: "p",
    model: "m",
    outcome: "ok",
  })
})

it("counts a call reported twice once", async () => {
  const { meter, rows, drawn } = setup()
  meter.onModelCall(call("a"))
  meter.onModelCall(call("a"))
  await meter.flush()
  expect(drawn).toEqual([120])
  expect(rows).toHaveLength(1)
})

it("adds nothing at the end when the calls and the engine's total agree", async () => {
  const { meter, rows, drawn } = setup()
  meter.onModelCall(call("a"))
  const reported = {
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cacheReadTokens: 900,
  }
  expect(meter.settle(reported)).toBe(reported)
  await meter.flush()
  expect(drawn).toEqual([120])
  expect(rows).toHaveLength(1)
})

it("records what the total holds beyond the calls as the rest", async () => {
  const { meter, rows, drawn } = setup()
  meter.onModelCall(call("a"))
  meter.settle({ promptTokens: 150, completionTokens: 30, totalTokens: 180, cacheReadTokens: 900 })
  await meter.flush()
  expect(drawn).toEqual([120, 60])
  expect(rows[1]).toMatchObject({
    rest: true,
    inputTokens: 50,
    outputTokens: 10,
    cacheReadTokens: 0,
    phase: "work",
    taskId: "t1",
  })
})

it("books an engine that reports only a total as one rest", async () => {
  const { meter, rows, drawn } = setup()
  expect(
    meter.settle({ promptTokens: 7, completionTokens: 3, totalTokens: 12, incomplete: true })
  ).toMatchObject({ totalTokens: 12 })
  await meter.flush()
  // The total is what budgets count, also where its parts do not add up to it.
  expect(drawn).toEqual([12])
  expect(rows).toMatchObject([{ rest: true, unmeasured: true, inputTokens: 7, outputTokens: 3 }])
})

it("answers with the calls when the turn failed before its total", () => {
  const { meter } = setup()
  meter.onModelCall(call("a"))
  meter.onModelCall(call("b", { outcome: "incomplete", usage: undefined }))
  expect(meter.settle()).toEqual({
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cacheReadTokens: 900,
    incomplete: true,
  })
})

it("answers nothing for a turn nobody measured", () => {
  expect(setup().meter.settle()).toBeUndefined()
})

it("does not call a refused request unmeasured: it was not billed", async () => {
  const { meter, rows } = setup()
  meter.onModelCall(call("a", { outcome: "error", usage: undefined }))
  await meter.flush()
  expect(rows[0]).not.toHaveProperty("unmeasured")
  expect(meter.settle()).not.toHaveProperty("incomplete")
})

it("keeps the calls of a provider the turn moved away from", async () => {
  const { meter, drawn } = setup()
  meter.onModelCall(call("first"))
  meter.onModelCall(call("second"))
  // The engine's total covers the attempt that answered only.
  const spent = meter.settle({ promptTokens: 100, completionTokens: 20, totalTokens: 120 })
  expect(spent).toMatchObject({ totalTokens: 240 })
  expect(drawn).toEqual([120, 120])
})

it("does not compare the gateway's calls with the agent's own count", async () => {
  const { meter, rows, drawn } = setup()
  meter.onModelCall(call("a"))
  meter.settle(
    { promptTokens: 5_000, completionTokens: 0, totalTokens: 5_000 },
    "calls-are-complete"
  )
  await meter.flush()
  expect(drawn).toEqual([120])
  expect(rows).toHaveLength(1)

  const silent = setup()
  silent.meter.settle(
    { promptTokens: 40, completionTokens: 2, totalTokens: 42 },
    "calls-are-complete"
  )
  expect(silent.drawn).toEqual([42])
})

it("settles once", async () => {
  const { meter, drawn } = setup()
  const first = meter.settle({ promptTokens: 1, completionTokens: 1, totalTokens: 2 })
  expect(meter.settle({ promptTokens: 9, completionTokens: 9, totalTokens: 18 })).toBe(first)
  expect(drawn).toEqual([2])
})

it("names who answered last", () => {
  const { meter } = setup()
  expect(meter.servedBy()).toBeUndefined()
  meter.onModelCall(call("a"))
  meter.onModelCall(call("b", { providerId: "q", model: "n" }))
  expect(meter.servedBy()).toEqual({ providerId: "q", modelId: "n" })
})

it("a record that cannot be written fails neither the turn nor the next record", async () => {
  const written: string[] = []
  const { meter } = setup({
    write: async (row) => {
      if (row.id === "a") throw new Error("disk full")
      written.push(row.id)
    },
  })
  meter.onModelCall(call("a"))
  meter.onModelCall(call("b"))
  await expect(meter.flush()).resolves.toBeUndefined()
  expect(written).toEqual(["b"])
})
