const mockTrackEvent = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
}))

import type { HostStepUsage } from "@/lib/workflow/runs/step-cost"
import {
  appendEvent,
  appendEvents,
  createRunLogger,
  enqueueRunEvent,
  listRunEvents,
  readStepResults,
} from "./event-log"
import { listUsageForSession } from "@/lib/db/session-usage"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { WorkflowRunEventRow } from "@cognia/plugin-contract/types/workflow/visual"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowRunEvents.clear()
  mockTrackEvent.mockClear()
})
afterAll(dbFixture.dispose)

describe("event-log ts monotonicity", () => {
  // `listRunEvents` orders by the [runId+ts] compound index; for equal ts
  // IndexedDB falls back to the random nanoid primary key, which used to
  // scramble same-millisecond events (flaky orchestrator timeline ordering).
  it("appendEvent assigns strictly increasing ts even within one millisecond", async () => {
    const frozen = Date.now()
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(frozen)
    try {
      const a = await appendEvent({ runId: "run_1", type: "step_completed", stepId: "n_a" })
      const b = await appendEvent({ runId: "run_1", type: "step_completed", stepId: "n_b" })
      const c = await appendEvent({ runId: "run_1", type: "step_completed", stepId: "n_c" })
      expect(b.ts).toBeGreaterThan(a.ts)
      expect(c.ts).toBeGreaterThan(b.ts)

      const events = await listRunEvents("run_1")
      expect(events.map((e) => e.stepId)).toEqual(["n_a", "n_b", "n_c"])
      expect(events.map((event) => event.sequence)).toEqual([1, 2, 3])
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("appendEvents preserves input order within one millisecond and chains after singles", async () => {
    const frozen = Date.now()
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(frozen)
    try {
      const single = await appendEvent({ runId: "run_2", type: "step_started", stepId: "s0" })
      await appendEvents([
        { runId: "run_2", type: "step_completed", stepId: "s1" },
        { runId: "run_2", type: "step_completed", stepId: "s2" },
        { runId: "run_2", type: "step_completed", stepId: "s3" },
      ])
      const events = await listRunEvents("run_2")
      expect(events.map((e) => e.stepId)).toEqual(["s0", "s1", "s2", "s3"])
      expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4])
      // The batch continued the watermark past the earlier single append.
      expect(events[1].ts).toBeGreaterThan(single.ts)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("serializes concurrent appends into one gap-free per-run sequence", async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        appendEvent({ runId: "run_parallel", type: "run_log", payload: { index } })
      )
    )

    const events = await getDb()
      .workflowRunEvents.where("[runId+sequence]")
      .between(["run_parallel", 0], ["run_parallel", Number.MAX_SAFE_INTEGER])
      .toArray()
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it("coalesces a synchronous burst of events into a single bulkPut", async () => {
    const bulkSpy = jest.spyOn(getDb().workflowRunEvents, "bulkPut")
    // Emit three events WITHOUT awaiting between them (same microtask).
    const p1 = enqueueRunEvent({ runId: "run_c", type: "step_started", stepId: "b1" })
    const p2 = enqueueRunEvent({ runId: "run_c", type: "step_completed", stepId: "b2" })
    const p3 = enqueueRunEvent({ runId: "run_c", type: "step_completed", stepId: "b3" })
    const rows = await Promise.all([p1, p2, p3])
    // All three landed in ONE bulkPut, not three separate puts.
    expect(bulkSpy).toHaveBeenCalledTimes(1)
    expect(bulkSpy.mock.calls[0][0]).toHaveLength(3)
    // ts assigned at enqueue → order preserved on read.
    expect(rows[1].ts).toBeGreaterThan(rows[0].ts)
    const events = await listRunEvents("run_c")
    expect(events.map((e) => e.stepId)).toEqual(["b1", "b2", "b3"])
    bulkSpy.mockRestore()
  })

  it("isolates a bulkPut rejection to the failing run, not concurrent runs", async () => {
    const real = getDb().workflowRunEvents.bulkPut.bind(getDb().workflowRunEvents)
    const bulkSpy = jest
      .spyOn(getDb().workflowRunEvents, "bulkPut")
      .mockImplementation(((rows: WorkflowRunEventRow[]) =>
        rows[0]?.runId === "run_bad" ? Promise.reject(new Error("idb boom")) : real(rows)) as never)

    // Two runs enqueued in the SAME microtask → coalesced, then split per-run.
    const good = enqueueRunEvent({ runId: "run_good", type: "step_completed", stepId: "g1" })
    const bad = enqueueRunEvent({ runId: "run_bad", type: "step_completed", stepId: "b1" })

    await expect(bad).rejects.toThrow("idb boom")
    // The healthy run still resolves + persists despite the other run's failure.
    await expect(good).resolves.toMatchObject({ runId: "run_good", stepId: "g1" })
    const events = await listRunEvents("run_good")
    expect(events.map((e) => e.stepId)).toEqual(["g1"])

    bulkSpy.mockRestore()
  })

  it("createRunLogger writes are durable after await", async () => {
    const logger = createRunLogger("run_d")
    await logger.stepStarted("n1", { inputs: { foo: 1 } })
    await logger.stepCompleted("n1", { ok: true })
    const events = await listRunEvents("run_d")
    expect(events.map((e) => e.type)).toEqual(["step_started", "step_completed"])
  })

  it("persists commentary on a channel distinct from final output streaming", async () => {
    const logger = createRunLogger("run_commentary")
    await logger.stepCommentary("n1", "Checking the repository", 0)
    await logger.stepStream("n1", "Final answer", 0)

    const events = await listRunEvents("run_commentary")
    expect(events.map((event) => event.type)).toEqual(["step_commentary", "step_stream"])
    expect(events[0].payload).toEqual({ delta: "Checking the repository", seq: 0 })
  })

  it("mirrors every workflow lifecycle outcome into typed behavior telemetry with correlation sampling", async () => {
    const logger = createRunLogger("run_lifecycle")
    await logger.runStarted({ trigger: { kind: "trigger.manual" } })
    await logger.runCompleted({ ok: true })
    await logger.runFailed({ message: "private failure", code: "timeout" })
    logger.reportOutcome("cancelled")

    const expectedOpts = { correlationSamplingKey: "workflow.run:run_lifecycle" }
    expect(mockTrackEvent.mock.calls).toEqual([
      ["workflow.run.started", { runId: "run_lifecycle", trigger: "trigger.manual" }, expectedOpts],
      ["workflow.run.completed", expect.objectContaining({ runId: "run_lifecycle" }), expectedOpts],
      [
        "workflow.run.failed",
        expect.objectContaining({ runId: "run_lifecycle", errorCode: "timeout" }),
        expectedOpts,
      ],
      ["workflow.run.cancelled", expect.objectContaining({ runId: "run_lifecycle" }), expectedOpts],
    ])
    expect(JSON.stringify(mockTrackEvent.mock.calls)).not.toContain("private failure")
  })

  it("normalizes missing or malformed workflow telemetry metadata", async () => {
    const logger = createRunLogger("run_unknown")
    await logger.runStarted()
    await logger.runStarted({ trigger: "manual" })
    await logger.runStarted({ trigger: { kind: null } })
    await logger.runFailed({ message: "private failure" })

    const expectedOpts = { correlationSamplingKey: "workflow.run:run_unknown" }
    expect(mockTrackEvent.mock.calls).toEqual([
      ["workflow.run.started", { runId: "run_unknown", trigger: "unknown" }, expectedOpts],
      ["workflow.run.started", { runId: "run_unknown", trigger: "unknown" }, expectedOpts],
      ["workflow.run.started", { runId: "run_unknown", trigger: "unknown" }, expectedOpts],
      [
        "workflow.run.failed",
        expect.not.objectContaining({ errorCode: expect.anything() }),
        expectedOpts,
      ],
    ])
    expect(JSON.stringify(mockTrackEvent.mock.calls)).not.toContain("private failure")
  })

  it("suppresses product telemetry when configured off (drafts) and preserves logical startedAt across resumes (WT-02, WT-03)", async () => {
    const draftLogger = createRunLogger("run_draft", { emitProductTelemetry: false })
    await draftLogger.runStarted({ trigger: { kind: "trigger.manual" } })
    await draftLogger.runCompleted({ ok: true })
    expect(mockTrackEvent).not.toHaveBeenCalled()
    expect((await listRunEvents("run_draft")).map((e) => e.type)).toEqual([
      "run_started",
      "run_completed",
    ])

    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(70_000)
    try {
      const resumedLogger = createRunLogger("run_resumed", { startedAt: 10_000 })
      await resumedLogger.runCompleted({ ok: true })
      expect(mockTrackEvent).toHaveBeenCalledWith(
        "workflow.run.completed",
        { runId: "run_resumed", durationMs: 60_000 },
        { correlationSamplingKey: "workflow.run:run_resumed" }
      )
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("does not emit product telemetry if durable event persistence fails (WT-03)", async () => {
    const bulkSpy = jest
      .spyOn(getDb().workflowRunEvents, "bulkPut")
      .mockRejectedValueOnce(new Error("idb unavailable"))
    try {
      const logger = createRunLogger("run_tx_fail")
      await expect(logger.runStarted({ trigger: { kind: "trigger.manual" } })).rejects.toThrow(
        "idb unavailable"
      )
      expect(mockTrackEvent).not.toHaveBeenCalled()
    } finally {
      bulkSpy.mockRestore()
    }
  })

  it("listRunEvents only returns the requested run's events", async () => {
    await appendEvent({ runId: "run_a", type: "step_completed", stepId: "x" })
    await appendEvent({ runId: "run_b", type: "step_completed", stepId: "y" })
    const events = await listRunEvents("run_a")
    expect(events).toHaveLength(1)
    expect(events[0].stepId).toBe("x")
  })
})

describe("reading one type of event", () => {
  beforeEach(async () => {
    await appendEvents([
      { runId: "run_t", type: "step_started", stepId: "a", payload: { inputs: "large" } },
      { runId: "run_t", type: "step_stream", stepId: "a", payload: { delta: "x" } },
      { runId: "run_t", type: "step_completed", stepId: "a", payload: { output: 1 } },
      { runId: "run_t", type: "step_failed", stepId: "b", payload: { message: "boom" } },
      { runId: "run_t", type: "step_completed", stepId: "c", payload: {} },
      { runId: "run_t", type: "step_completed", stepId: "a", payload: { output: 2 } },
      { runId: "run_other", type: "step_completed", stepId: "a", payload: { output: 3 } },
    ])
  })

  it("reads that type of that run in time order and leaves the rest", async () => {
    const onRead = jest.fn((row: unknown) => row)
    const { workflowRunEvents } = getDb()
    workflowRunEvents.hook("reading", onRead)
    try {
      const events = await listRunEvents("run_t", "step_completed")
      expect(events.map((event) => [event.stepId, event.payload])).toEqual([
        ["a", { output: 1 }],
        ["c", {}],
        ["a", { output: 2 }],
      ])
      expect(onRead).toHaveBeenCalledTimes(3)
    } finally {
      workflowRunEvents.hook.reading.unsubscribe(onRead)
    }
    expect(await listRunEvents("run_t")).toHaveLength(6)
  })

  it("readStepResults keeps the last result of each completed step", async () => {
    expect(await readStepResults("run_t")).toMatchObject({ a: { output: 2 } })
    expect(await readStepResults("run_absent")).toEqual({})
  })
})

describe("createRunLogger().stepUsage", () => {
  it("appends a step_usage event AND shadow-writes the unified billing row", async () => {
    const logger = createRunLogger("run_x")
    await logger.stepUsage("n1", {
      stepExecutionId: "attempt-a",
      inputTokens: 120,
      outputTokens: 40,
      totalTokens: 160,
      cacheReadTokens: 30,
      costUsd: 0,
      modelId: "gpt-4o",
      providerId: "openai",
    })
    // The durable event keeps the node's own figure for the Runs UI.
    const events = await listRunEvents("run_x")
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe("step_usage")
    expect(events[0].payload).toEqual(
      expect.objectContaining({ stepExecutionId: "attempt-a", costUsd: 0, costKnown: true })
    )

    // The fire-and-forget shadow write lands a workflow row (sessionId wf:run_x).
    // Poll briefly since the billing mirror is intentionally not awaited.
    let rows = await listUsageForSession("wf:run_x")
    for (let i = 0; i < 10 && rows.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5))
      rows = await listUsageForSession("wf:run_x")
    }
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      messageId: 'wf-execution:["run_x","n1","attempt-a"]',
      surface: "workflow",
      model: "gpt-4o",
      cacheReadTokens: 30,
    })
    // A node's figure is its estimate, not a provider's bill: the row is
    // priced from its tokens, never frozen as an SDK amount (F28).
    expect(rows[0].costSource).not.toBe("sdk")
  })

  async function billingRows(runId: string, expected: number) {
    let rows = await listUsageForSession(`wf:${runId}`)
    for (let i = 0; i < 10 && rows.length < expected; i++) {
      await new Promise((r) => setTimeout(r, 5))
      rows = await listUsageForSession(`wf:${runId}`)
    }
    return rows
  }

  it("books nothing a ledger already booked, and only the rest of a partly booked step (F28)", async () => {
    const logger = createRunLogger("run_booked")
    const whole: HostStepUsage = {
      stepExecutionId: "all",
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      modelId: "gpt-4o",
      providerId: "openai",
      bookedElsewhere: { inputTokens: 100, outputTokens: 50 },
    }
    const part: HostStepUsage = {
      ...whole,
      stepExecutionId: "part",
      bookedElsewhere: { inputTokens: 60, outputTokens: 50 },
    }
    await logger.stepUsage("n1", whole)
    await logger.stepUsage("n2", part)
    const rows = await billingRows("run_booked", 1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ inputTokens: 40, outputTokens: 0 })
    // The Runs UI still sees the whole step, without the host-only field.
    const events = await listRunEvents("run_booked")
    expect(events.map((event) => event.payload)).toEqual([
      expect.objectContaining({ inputTokens: 100, outputTokens: 50 }),
      expect.objectContaining({ inputTokens: 100, outputTokens: 50 }),
    ])
    expect(events[0].payload).not.toHaveProperty("bookedElsewhere")
  })
})
