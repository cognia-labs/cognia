import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { ClaudeEvent } from "@cognia/agent-config-types"
import type { RunModelCallRow } from "@/lib/db/run-model-calls"
import {
  GROUPS,
  cellsOf,
  countOf,
  readRecords,
  sumCalls,
  providerFault,
  toolCallsOf,
  totalOf,
  watchParked,
} from "./squad-tokens-runner"

const call = (row: Partial<RunModelCallRow>): RunModelCallRow =>
  ({
    phase: "work",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    ...row,
  }) as RunModelCallRow

describe("cellsOf", () => {
  const options = { workers: 3, groups: [...GROUPS], perKind: 2 }

  it("gives every task and group to exactly one worker", () => {
    const cells = [0, 1, 2].flatMap((worker) => cellsOf({ ...options, worker }))
    expect(cells).toHaveLength(8 * 4)
    expect(new Set(cells.map(({ task, group }) => `${task.id}/${group}`)).size).toBe(8 * 4)
  })

  it("does not always start a task with the same group", () => {
    const cells = cellsOf({ ...options, workers: 1, worker: 0 })
    const first = new Set(cells.filter((_, i) => i % 4 === 0).map(({ group }) => group))
    expect(first.size).toBeGreaterThan(1)
  })
})

describe("sumCalls", () => {
  it("adds up every token once and says which phase used it", () => {
    const result = sumCalls([
      call({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 100 }),
      call({ phase: "plan", inputTokens: 1, cacheCreationTokens: 2, unmeasured: true }),
    ])
    expect(result).toMatchObject({ calls: 2, unmeasured: 1, input: 11, cacheRead: 100, output: 5 })
    expect(result.phases).toEqual({ work: 115, plan: 3 })
    expect(totalOf(result)).toBe(118)
  })
})

describe("watchParked", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("ends a run that keeps waiting for a person, not one that goes on by itself", async () => {
    let status = "waiting"
    const parked = new AbortController()
    const stop = watchParked(async () => status, parked, 10, 100)
    await jest.advanceTimersByTimeAsync(80)
    status = "running"
    await jest.advanceTimersByTimeAsync(20)
    status = "waiting"
    await jest.advanceTimersByTimeAsync(90)
    expect(parked.signal.aborted).toBe(false)
    await jest.advanceTimersByTimeAsync(40)
    expect(parked.signal.aborted).toBe(true)
    stop()
  })
})

describe("providerFault", () => {
  const ended = (end: object) =>
    ({ type: "session_ended", sessionId: "s", ...end }) as unknown as ClaudeEvent

  it("knows a turn the provider did not serve", () => {
    expect(providerFault(ended({ error: "Too many requests", httpStatus: 429 }))).toBe(true)
    expect(providerFault(ended({ error: "user_qpm_rate_limited" }))).toBe(true)
    expect(providerFault(ended({ error: "upstream_unavailable" }))).toBe(true)
    expect(providerFault(ended({ error: "Bad gateway", httpStatus: 502 }))).toBe(true)
  })

  it("leaves every other end alone", () => {
    expect(providerFault(ended({}))).toBe(false)
    expect(providerFault(ended({ error: "The model is gone", httpStatus: 404 }))).toBe(false)
  })
})

describe("toolCallsOf", () => {
  const event = (content: unknown) =>
    ({
      type: "event",
      sessionId: "s",
      event: { type: "assistant", message: { content } },
    }) as unknown as ClaudeEvent

  it("names the calls of a message, and nothing else", () => {
    expect(
      toolCallsOf(
        event([
          { type: "text", text: "Reading." },
          { type: "tool_use", id: "1", name: "read" },
          { type: "tool_use", id: "2", name: "read" },
        ])
      )
    ).toEqual([
      ["1", "read"],
      ["2", "read"],
    ])
    expect(
      toolCallsOf({ type: "session_ended", sessionId: "s" } as unknown as ClaudeEvent)
    ).toEqual([])
  })

  it("counts a call told twice once", () => {
    const calls = new Map([
      ...toolCallsOf(event([{ type: "tool_use", id: "1", name: "grep" }])),
      ...toolCallsOf(event([{ type: "tool_use", id: "1", name: "grep" }])),
    ])
    expect(countOf(calls.values())).toEqual({ grep: 1 })
  })
})

it("reads the records of every worker", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "squad-tokens-test-"))
  try {
    fs.writeFileSync(path.join(dir, "records-0.jsonl"), `{"task":"a-1"}\n`)
    fs.writeFileSync(path.join(dir, "records-1.jsonl"), `{"task":"a-2"}\n`)
    fs.writeFileSync(path.join(dir, "manifest.json"), "{}")
    expect(readRecords(dir).map((row) => row.task)).toEqual(["a-1", "a-2"])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
