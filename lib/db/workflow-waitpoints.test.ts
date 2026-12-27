jest.mock("@/lib/db/seed", () => ({ seedBuiltIns: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/workflow/runtime/tauri-bridge", () => ({
  createNativeWorkflowWaitpoint: jest.fn().mockResolvedValue(null),
  decideNativeWorkflowWaitpoint: jest.fn().mockResolvedValue(undefined),
  getNativeWorkflowWaitpoint: jest.fn().mockResolvedValue(null),
  listNativePendingWorkflowWaitpoints: jest.fn().mockResolvedValue(null),
  persistNativeWorkflowWaitEvent: jest.fn().mockResolvedValue(undefined),
  pruneNativeWorkflowWaitEvents: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("./action-review-receipts", () => ({
  ACTION_REVIEW_RETENTION_DAYS: 30,
  recordActionReviewReceipt: jest.fn().mockResolvedValue(undefined),
}))

import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  cancelWorkflowWaitpoint,
  createWorkflowWaitEvent,
  createWorkflowWaitpoint,
  decideWorkflowWaitpoint,
  emitWorkflowWaitEvent,
  getWorkflowWaitpoint,
  listPendingWorkflowWaitpoints,
  pruneExpiredWorkflowWaitEvents,
  subscribeWorkflowWaitpointChanges,
  WORKFLOW_WAIT_EVENT_TTL_MS,
} from "./workflow-waitpoints"
import type { WorkflowWaitpoint } from "@cognia/plugin-contract/types/workflow/waitpoint"
import {
  createNativeWorkflowWaitpoint,
  decideNativeWorkflowWaitpoint,
  getNativeWorkflowWaitpoint,
  listNativePendingWorkflowWaitpoints,
  persistNativeWorkflowWaitEvent,
  pruneNativeWorkflowWaitEvents,
} from "@/lib/workflow/runtime/tauri-bridge"
import { recordActionReviewReceipt } from "./action-review-receipts"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowWaitpoints.clear()
  await getDb().workflowWaitEvents.clear()
  jest.mocked(createNativeWorkflowWaitpoint).mockReset().mockResolvedValue(null)
  jest.mocked(decideNativeWorkflowWaitpoint).mockReset().mockResolvedValue(null)
  jest.mocked(getNativeWorkflowWaitpoint).mockReset().mockResolvedValue(null)
  jest.mocked(listNativePendingWorkflowWaitpoints).mockReset().mockResolvedValue(null)
  jest.mocked(persistNativeWorkflowWaitEvent).mockReset().mockResolvedValue(undefined)
  jest.mocked(pruneNativeWorkflowWaitEvents).mockReset().mockResolvedValue(null)
  jest.mocked(recordActionReviewReceipt).mockReset().mockResolvedValue(undefined)
  // The rows below live in the first seconds of 1970, so the clock has to as
  // well: an event is only good for a day.
  jest.spyOn(Date, "now").mockReturnValue(10_000)
})
afterEach(() => jest.restoreAllMocks())
afterAll(dbFixture.dispose)

function waitpoint(overrides: Partial<WorkflowWaitpoint> = {}): WorkflowWaitpoint {
  return {
    id: "wp_1",
    kind: "approval",
    status: "pending",
    runId: "run_1",
    workflowId: "wf_1",
    stepId: "step_1",
    key: "approval:run_1:step_1",
    createdAt: 1_000,
    notBefore: 500,
    expiresAt: 5_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

describe("workflow waitpoint persistence", () => {
  it("keeps the original absolute deadline when a checkpoint is registered again", async () => {
    await createWorkflowWaitpoint(waitpoint())
    await createWorkflowWaitpoint(waitpoint({ expiresAt: 99_000, title: "changed" }))

    await expect(listPendingWorkflowWaitpoints()).resolves.toEqual([
      expect.objectContaining({ id: "wp_1", expiresAt: 5_000 }),
    ])
  })

  it("allows exactly one concurrent terminal decision", async () => {
    await createWorkflowWaitpoint(waitpoint())
    const [approved, rejected] = await Promise.all([
      decideWorkflowWaitpoint("wp_1", {
        outcome: "approved",
        respondedBy: "device:a",
        resolvedAt: 2_000,
      }),
      decideWorkflowWaitpoint("wp_1", {
        outcome: "rejected",
        respondedBy: "device:b",
        resolvedAt: 2_001,
      }),
    ])

    expect([approved, rejected].filter((result) => result.ok)).toHaveLength(1)
    expect([approved, rejected].filter((result) => !result.ok)).toEqual([
      { ok: false, reason: "already-decided" },
    ])
  })

  it("returns not-found and exposes the cancellation helper", async () => {
    await expect(
      decideWorkflowWaitpoint("missing", {
        outcome: "approved",
        respondedBy: "local",
        resolvedAt: 2_000,
      })
    ).resolves.toEqual({ ok: false, reason: "not-found" })

    await createWorkflowWaitpoint(waitpoint({ id: "wp_cancel" }))
    await expect(
      cancelWorkflowWaitpoint("wp_cancel", "run-cancelled", 2_500)
    ).resolves.toMatchObject({
      ok: true,
      waitpoint: {
        status: "cancelled",
        resolution: { outcome: "cancelled", respondedBy: "run-cancelled" },
      },
    })
  })

  it("records stable review receipts for every approval terminal state", async () => {
    const cases = [
      ["approved", "device:phone", "allow", "human", { kind: "device", id: "phone" }],
      ["rejected", "alice", "deny", "human", { kind: "local-user", label: "alice" }],
      ["timed_out", "timeout", "expired", "timeout", undefined],
      ["cancelled", "system", "interrupted", "system", undefined],
    ] as const

    for (const [outcome, respondedBy] of cases) {
      const id = `wp_${outcome}`
      await createWorkflowWaitpoint(waitpoint({ id }))
      await decideWorkflowWaitpoint(id, { outcome, respondedBy, resolvedAt: 3_000 })
    }

    const receipts = jest.mocked(recordActionReviewReceipt).mock.calls.map(([receipt]) => receipt)
    for (const [outcome, , receiptOutcome, authority, actor] of cases) {
      const receipt = receipts.find((candidate) => candidate.id === `wp_${outcome}`)
      expect(receipt?.decision).toMatchObject({ outcome: receiptOutcome, authority })
      if (actor) expect(receipt?.decision.actor).toEqual(actor)
      else expect(receipt?.decision.actor).toBeUndefined()
    }
  })

  it("persists an event before the subscriber and consumes it once", async () => {
    const event = createWorkflowWaitEvent({
      id: "event_1",
      key: "deploy",
      correlationId: "tenant_a",
      source: "test",
      data: { ok: true },
      emittedAt: 2_000,
    })
    await emitWorkflowWaitEvent(event)

    const first = await createWorkflowWaitpoint(
      waitpoint({
        id: "wp_event_1",
        kind: "event_wait",
        key: "deploy",
        correlationId: "tenant_a",
        notBefore: 1_000,
      })
    )
    const second = await createWorkflowWaitpoint(
      waitpoint({
        id: "wp_event_2",
        kind: "event_wait",
        key: "deploy",
        correlationId: "tenant_a",
        notBefore: 1_000,
      })
    )

    expect(first).toMatchObject({ status: "resolved", resolution: { outcome: "event" } })
    expect(second.status).toBe("pending")
    expect(await getDb().workflowWaitEvents.get("event_1")).toMatchObject({
      consumedByWaitpointId: "wp_event_1",
    })
  })

  it("does not match an event older than the run or with another correlation id", async () => {
    await emitWorkflowWaitEvent(
      createWorkflowWaitEvent({
        id: "old",
        key: "deploy",
        correlationId: "tenant_b",
        source: "test",
        emittedAt: 400,
      })
    )
    const stored = await createWorkflowWaitpoint(
      waitpoint({ kind: "event_wait", key: "deploy", correlationId: "tenant_a" })
    )
    expect(stored.status).toBe("pending")
  })

  it("resolves only the earliest matching pending waitpoint when an event arrives", async () => {
    await createWorkflowWaitpoint(
      waitpoint({ id: "wp_second", kind: "event_wait", key: "deploy", createdAt: 2_000 })
    )
    await createWorkflowWaitpoint(
      waitpoint({ id: "wp_first", kind: "event_wait", key: "deploy", createdAt: 1_000 })
    )
    const listener = jest.fn()
    const unsubscribe = subscribeWorkflowWaitpointChanges(listener)

    const stored = await emitWorkflowWaitEvent(
      createWorkflowWaitEvent({ id: "live", key: "deploy", source: "connector", emittedAt: 3_000 })
    )
    unsubscribe()

    expect(stored.consumedByWaitpointId).toBe("wp_first")
    await expect(getDb().workflowWaitpoints.get("wp_first")).resolves.toMatchObject({
      status: "resolved",
      resolution: { outcome: "event", respondedBy: "connector" },
    })
    await expect(getDb().workflowWaitpoints.get("wp_second")).resolves.toMatchObject({
      status: "pending",
    })
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ id: "wp_first" }))
    expect(decideNativeWorkflowWaitpoint).toHaveBeenCalledWith(
      "wp_first",
      expect.objectContaining({ outcome: "event" })
    )
  })

  it("keeps duplicate event emission idempotent", async () => {
    const original = createWorkflowWaitEvent({
      id: "duplicate",
      key: "deploy",
      source: "first",
      emittedAt: 2_000,
    })
    await emitWorkflowWaitEvent(original)

    await expect(
      emitWorkflowWaitEvent({ ...original, source: "second", data: "changed" })
    ).resolves.toEqual(original)
    expect(persistNativeWorkflowWaitEvent).toHaveBeenCalledTimes(2)
  })

  it("prunes unmatched events after 24 hours", async () => {
    const emittedAt = 1_000
    await emitWorkflowWaitEvent(
      createWorkflowWaitEvent({ id: "expired", key: "x", source: "test", emittedAt })
    )
    await expect(
      pruneExpiredWorkflowWaitEvents(emittedAt + WORKFLOW_WAIT_EVENT_TTL_MS)
    ).resolves.toBe(1)
    await expect(getDb().workflowWaitEvents.get("expired")).resolves.toBeUndefined()
    expect(pruneNativeWorkflowWaitEvents).toHaveBeenCalled()
  })

  it("delegates empty event pruning and builds event defaults", async () => {
    await expect(pruneExpiredWorkflowWaitEvents(100)).resolves.toBe(0)
    expect(pruneNativeWorkflowWaitEvents).toHaveBeenCalledWith(100)

    const event = createWorkflowWaitEvent({ key: "wake", source: "test" })
    expect(event).toMatchObject({ key: "wake", source: "test" })
    expect(event.id).toMatch(/^wfe_/)
    expect(event.expiresAt - event.emittedAt).toBe(WORKFLOW_WAIT_EVENT_TTL_MS)
    expect(event).not.toHaveProperty("correlationId")
    expect(event).not.toHaveProperty("data")
  })

  it("mirrors native rows into Dexie for create, get, and filtered list", async () => {
    const nativeCreated = waitpoint({ id: "native_created", title: "native" })
    jest.mocked(createNativeWorkflowWaitpoint).mockResolvedValueOnce(nativeCreated)
    await expect(createWorkflowWaitpoint(waitpoint({ id: "native_created" }))).resolves.toEqual(
      nativeCreated
    )
    await expect(getDb().workflowWaitpoints.get("native_created")).resolves.toEqual(nativeCreated)

    const nativeTerminal = waitpoint({
      id: "native_terminal",
      status: "rejected",
      resolution: { outcome: "rejected", respondedBy: "device:tablet", resolvedAt: 4_000 },
    })
    jest.mocked(getNativeWorkflowWaitpoint).mockResolvedValueOnce(nativeTerminal)
    await expect(getWorkflowWaitpoint("native_terminal")).resolves.toEqual(nativeTerminal)

    const nativeEvent = waitpoint({
      id: "native_event",
      kind: "event_wait",
      key: "deploy",
      createdAt: 100,
    })
    const nativeApproval = waitpoint({ id: "native_approval", createdAt: 50 })
    jest
      .mocked(listNativePendingWorkflowWaitpoints)
      .mockResolvedValueOnce([nativeApproval, nativeEvent])
    await expect(listPendingWorkflowWaitpoints("event_wait")).resolves.toEqual([nativeEvent])
    await expect(getDb().workflowWaitpoints.get("native_approval")).resolves.toEqual(nativeApproval)
  })

  it("honors native compare-and-set winners without a second local decision", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "native_race" }))
    const nativePending = waitpoint({ id: "native_race" })
    const nativeWinner = waitpoint({
      id: "native_race",
      status: "resolved",
      resolution: { outcome: "approved", respondedBy: "device:winner", resolvedAt: 2_100 },
    })
    jest
      .mocked(getNativeWorkflowWaitpoint)
      .mockResolvedValueOnce(nativePending)
      .mockResolvedValueOnce(nativeWinner)
    jest.mocked(decideNativeWorkflowWaitpoint).mockResolvedValueOnce(false)

    await expect(
      decideWorkflowWaitpoint("native_race", {
        outcome: "rejected",
        respondedBy: "device:loser",
        resolvedAt: 2_200,
      })
    ).resolves.toEqual({ ok: false, reason: "already-decided" })
    await expect(getDb().workflowWaitpoints.get("native_race")).resolves.toEqual(nativeWinner)
  })

  it("frees an event for the next wait when the native store already ended the first", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "ended", kind: "event_wait", key: "deploy" }))
    await createWorkflowWaitpoint(
      waitpoint({ id: "open", kind: "event_wait", key: "deploy", createdAt: 2_000 })
    )
    const timedOut = waitpoint({
      id: "ended",
      kind: "event_wait",
      key: "deploy",
      status: "timed_out",
      resolution: { outcome: "timed_out", resolvedAt: 1_500 },
    })
    jest
      .mocked(getNativeWorkflowWaitpoint)
      .mockImplementation(async (id) => (id === "ended" ? timedOut : null))
    const seen: string[] = []
    const off = subscribeWorkflowWaitpointChanges((w) => seen.push(`${w.id}:${w.status}`))

    const stored = await emitWorkflowWaitEvent(
      createWorkflowWaitEvent({ id: "ev", key: "deploy", source: "ci", emittedAt: 1_600 })
    )
    off()

    expect(await getDb().workflowWaitpoints.get("ended")).toEqual(timedOut)
    expect(stored).toMatchObject({ consumedByWaitpointId: "open" })
    expect(await getDb().workflowWaitpoints.get("open")).toMatchObject({
      status: "resolved",
      resolution: { outcome: "event", eventId: "ev" },
    })
    expect(seen).not.toContain("ended:resolved")
  })

  it("keeps an event nobody could take for a later wait", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "ended", kind: "event_wait", key: "deploy" }))
    jest
      .mocked(getNativeWorkflowWaitpoint)
      .mockImplementation(async (id) =>
        id === "ended" ? waitpoint({ id: "ended", status: "timed_out" }) : null
      )
    const stored = await emitWorkflowWaitEvent(
      createWorkflowWaitEvent({ id: "ev", key: "deploy", source: "ci", emittedAt: 1_600 })
    )
    expect(stored.consumedByWaitpointId).toBeUndefined()
    await expect(
      createWorkflowWaitpoint(waitpoint({ id: "later", kind: "event_wait", key: "deploy" }))
    ).resolves.toMatchObject({ status: "resolved", resolution: { eventId: "ev" } })
  })

  it("gives an addressed event only to the wait with that correlation id", async () => {
    const wait = (overrides: Partial<WorkflowWaitpoint>) =>
      createWorkflowWaitpoint(waitpoint({ kind: "event_wait", key: "paid", ...overrides }))
    const emit = (id: string, correlationId?: string) =>
      emitWorkflowWaitEvent(
        createWorkflowWaitEvent({
          id,
          key: "paid",
          source: "shop",
          emittedAt: 1_600,
          ...(correlationId ? { correlationId } : {}),
        })
      )
    await wait({ id: "general", createdAt: 1_000 })
    await wait({ id: "order-42", correlationId: "order-42", createdAt: 1_100 })

    expect(await emit("for-42", "order-42")).toMatchObject({ consumedByWaitpointId: "order-42" })
    // Nobody waits for order 43 yet: the event stays for the wait it names.
    expect((await emit("for-43", "order-43")).consumedByWaitpointId).toBeUndefined()
    expect(await getWorkflowWaitpoint("general")).toMatchObject({ status: "pending" })
    expect(await wait({ id: "order-43", correlationId: "order-43" })).toMatchObject({
      status: "resolved",
      resolution: { eventId: "for-43" },
    })
    expect(await emit("for-all")).toMatchObject({ consumedByWaitpointId: "general" })
  })

  it("lets the wait finish a delivery that stopped after the event was claimed", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "w", kind: "event_wait", key: "deploy" }))
    jest.mocked(getNativeWorkflowWaitpoint).mockRejectedValueOnce(new Error("bridge gone"))

    // The event is stored and taken, so the emitter has nothing to send again.
    expect(
      await emitWorkflowWaitEvent(
        createWorkflowWaitEvent({ id: "ev", key: "deploy", source: "ci", emittedAt: 1_600 })
      )
    ).toMatchObject({ consumedByWaitpointId: "w" })
    expect(await getDb().workflowWaitpoints.get("w")).toMatchObject({ status: "pending" })

    expect(await getWorkflowWaitpoint("w")).toMatchObject({
      status: "resolved",
      resolution: { outcome: "event", eventId: "ev" },
    })
  })

  it("finishes a stopped delivery when the same event is sent again", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "w", kind: "event_wait", key: "deploy" }))
    await createWorkflowWaitpoint(
      waitpoint({ id: "next", kind: "event_wait", key: "deploy", createdAt: 2_000 })
    )
    const event = createWorkflowWaitEvent({
      id: "ev",
      key: "deploy",
      source: "ci",
      emittedAt: 1_600,
    })
    jest.mocked(getNativeWorkflowWaitpoint).mockRejectedValueOnce(new Error("bridge gone"))
    await emitWorkflowWaitEvent(event)

    expect(await emitWorkflowWaitEvent(event)).toMatchObject({ consumedByWaitpointId: "w" })
    expect(await getDb().workflowWaitpoints.get("w")).toMatchObject({ status: "resolved" })
    // One event, one wait, however often it is sent.
    await emitWorkflowWaitEvent(event)
    expect(await getDb().workflowWaitpoints.get("next")).toMatchObject({ status: "pending" })
  })

  it("gives a claimed event on when its wait was cancelled before the decision", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "w", kind: "event_wait", key: "deploy" }))
    const event = createWorkflowWaitEvent({
      id: "ev",
      key: "deploy",
      source: "ci",
      emittedAt: 1_600,
    })
    jest.mocked(getNativeWorkflowWaitpoint).mockRejectedValueOnce(new Error("bridge gone"))
    await emitWorkflowWaitEvent(event)
    await cancelWorkflowWaitpoint("w", "run-cancelled", 2_000)

    expect(
      await createWorkflowWaitpoint(waitpoint({ id: "later", kind: "event_wait", key: "deploy" }))
    ).toMatchObject({ status: "resolved", resolution: { eventId: "ev" } })
  })

  it("reports an event it could store but not hand on", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "w", kind: "event_wait", key: "deploy" }))
    const event = createWorkflowWaitEvent({
      id: "ev",
      key: "deploy",
      source: "ci",
      emittedAt: 1_600,
    })
    jest
      .spyOn(getDb().workflowWaitEvents, "put")
      .mockImplementationOnce(() => Promise.reject(new Error("disk full")) as never)
    await expect(emitWorkflowWaitEvent(event)).rejects.toThrow("disk full")
    expect(await emitWorkflowWaitEvent(event)).toMatchObject({ consumedByWaitpointId: "w" })
  })

  it("opens one transaction for the event it takes, not one per unrelated event", async () => {
    const other = (index: number) =>
      createWorkflowWaitEvent({
        id: `other-${index}`,
        key: "paid",
        correlationId: `order-${index}`,
        source: "shop",
        emittedAt: 1_600 + index,
      })
    await getDb().workflowWaitEvents.bulkAdd(Array.from({ length: 200 }, (_, i) => other(i)))
    await getDb().workflowWaitEvents.bulkAdd([
      { ...other(0), id: "second", correlationId: "mine", emittedAt: 1_700 },
      { ...other(0), id: "zz-first", correlationId: "mine", emittedAt: 1_650 },
    ])
    const transactions = jest.spyOn(getDb(), "transaction")
    const stored = await createWorkflowWaitpoint(
      waitpoint({ id: "w", kind: "event_wait", key: "paid", correlationId: "mine" })
    )
    expect(stored).toMatchObject({ resolution: { eventId: "zz-first" } })
    // Store the wait, claim the event, decide the wait.
    expect(transactions).toHaveBeenCalledTimes(3)
  })

  it("refuses a human decision that arrives after the deadline, even with no waiter alive", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "late", expiresAt: 5_000 }))

    await expect(
      decideWorkflowWaitpoint("late", {
        outcome: "approved",
        respondedBy: "device:late",
        resolvedAt: 5_001,
      })
    ).resolves.toEqual({ ok: false, reason: "expired" })
    // The deadline still settles it.
    await expect(
      decideWorkflowWaitpoint("late", {
        outcome: "timed_out",
        respondedBy: "timeout",
        resolvedAt: 5_000,
      })
    ).resolves.toMatchObject({ ok: true })
    await expect(getDb().workflowWaitpoints.get("late")).resolves.toMatchObject({
      status: "timed_out",
    })
  })

  it("accepts a decision made exactly at the deadline", async () => {
    await createWorkflowWaitpoint(waitpoint({ id: "on_time", expiresAt: 5_000 }))
    await expect(
      decideWorkflowWaitpoint("on_time", {
        outcome: "rejected",
        respondedBy: "alice",
        resolvedAt: 5_000,
      })
    ).resolves.toMatchObject({ ok: true })
  })

  it("refuses a late decision before asking the native mirror", async () => {
    const pending = waitpoint({ id: "native_late", expiresAt: 5_000 })
    jest.mocked(getNativeWorkflowWaitpoint).mockResolvedValueOnce(pending)
    await expect(
      decideWorkflowWaitpoint("native_late", {
        outcome: "approved",
        respondedBy: "device:late",
        resolvedAt: 9_000,
      })
    ).resolves.toEqual({ ok: false, reason: "expired" })
    expect(decideNativeWorkflowWaitpoint).not.toHaveBeenCalled()
  })

  it("does not let an event emitted after the deadline resolve the wait", async () => {
    await createWorkflowWaitpoint(
      waitpoint({ id: "wp_expired", kind: "event_wait", key: "deploy", expiresAt: 5_000 })
    )
    const stored = await emitWorkflowWaitEvent(
      createWorkflowWaitEvent({
        id: "too_late",
        key: "deploy",
        source: "connector",
        emittedAt: 6_000,
      })
    )
    expect(stored.consumedByWaitpointId).toBeUndefined()
    await expect(getDb().workflowWaitpoints.get("wp_expired")).resolves.toMatchObject({
      status: "pending",
    })
  })

  it("returns already-decided when the native mirror is already terminal", async () => {
    const terminal = waitpoint({
      id: "native_done",
      status: "timed_out",
      resolution: { outcome: "timed_out", respondedBy: "timeout", resolvedAt: 5_000 },
    })
    jest.mocked(getNativeWorkflowWaitpoint).mockResolvedValueOnce(terminal)

    await expect(
      decideWorkflowWaitpoint("native_done", {
        outcome: "approved",
        respondedBy: "late-device",
        resolvedAt: 5_001,
      })
    ).resolves.toEqual({ ok: false, reason: "already-decided" })
    expect(decideNativeWorkflowWaitpoint).not.toHaveBeenCalled()
  })
})
