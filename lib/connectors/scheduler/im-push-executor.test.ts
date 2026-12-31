import { createDbTestFixture } from "@/lib/db/test-fixture"
const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "tauri"),
  isTauri: jest.fn(() => true),
}))

// The default deps are lazily imported; stub the modules so the executor can
// still build without the connector runtime, then always inject deps in tests.
jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: jest.fn(),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({ readForResolution: jest.fn() }))
jest.mock("@/lib/connectors/delivery-gateway", () => ({ enqueueAuthorized: jest.fn() }))
jest.mock("@/lib/connectors/audit", () => ({ appendAudit: jest.fn() }))
jest.mock("@cognia/logging", () => {
  const stub = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
  return {
    ...jest.requireActual("@cognia/logging"),
    loggers: { ...jest.requireActual("@cognia/logging").loggers, scheduler: stub },
    createLogger: () => stub,
  }
})

import { createImPushExecutor, executeImPushTask } from "./im-push-executor"
import { detectPlatform, isTauri } from "@/lib/platform/detect"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { enqueueAuthorized } from "@/lib/connectors/delivery-gateway"
import { appendAudit } from "@/lib/connectors/audit"
import { getDb } from "@/lib/db/schema"

const deliveryTarget = {
  address: { adapterId: "lark-1", platform: "lark" },
  conversationRef: { chatId: "oc_1" },
  refreshedAt: 1,
}

function makeTask(payload: unknown): ScheduledTask {
  return {
    id: "task-im",
    name: "Morning digest",
    type: "im-push",
    trigger: { type: "cron", cronExpression: "0 9 * * *" },
    payload: payload as ScheduledTask["payload"],
    config: { maxRetries: 0, retryDelay: 1000, timeout: 30_000, runMissedOnStartup: false },
    notification: { onStart: false, onComplete: false, onError: true },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function makeExecution(overrides: Partial<TaskExecution> = {}): TaskExecution {
  return {
    id: "exec-im",
    taskId: "task-im",
    taskName: "Morning digest",
    taskType: "im-push",
    status: "running",
    retryAttempt: 0,
    startedAt: new Date(),
    logs: [],
    ...overrides,
  }
}

function makeDeps(overrides: Partial<Parameters<typeof createImPushExecutor>[0]> = {}) {
  return {
    getConversationState: jest.fn(async () => ({ deliveryTarget })),
    readOverride: jest.fn(async () => ({ proactivePush: true })),
    enqueue: jest.fn(async () => ({ kind: "queued", job: { id: "job-1" } })),
    audit: jest.fn(async () => ({})),
    isPiiSafe: jest.fn(() => true),
    ...overrides,
  } as unknown as Required<NonNullable<Parameters<typeof createImPushExecutor>[0]>>
}

function setMockPlatform(next: "tauri" | "headless" | "web"): void {
  jest.mocked(detectPlatform).mockReturnValue(next)
  jest.mocked(isTauri).mockReturnValue(next === "tauri")
}

beforeEach(() => {
  setMockPlatform("tauri")
})

describe("executeImPushTask", () => {
  it("is refused on hosts without the connector runtime", async () => {
    setMockPlatform("web")
    const deps = makeDeps()
    const r = await createImPushExecutor(deps)(
      makeTask({ conversationKey: "c1", text: "hi" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.terminalReason).toBe("unsupported-on-host")
    expect(deps.enqueue).not.toHaveBeenCalled()
  })

  it("validates the payload shape", async () => {
    const run = createImPushExecutor(makeDeps())
    for (const payload of [
      undefined,
      [],
      {},
      { conversationKey: " " },
      { conversationKey: "c1" },
      { conversationKey: "c1", text: "  " },
    ]) {
      const r = await run(makeTask(payload), makeExecution(), new AbortController().signal)
      expect(r.success).toBe(false)
      expect(r.error).toMatch(/conversationKey|text/)
    }
    const bad = await run(
      makeTask({ conversationKey: "c1", segments: [{ nope: true }] }),
      makeExecution(),
      new AbortController().signal
    )
    expect(bad.error).toMatch(/MessageSegment/)
  })

  it("returns early when aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const r = await createImPushExecutor(makeDeps())(
      makeTask({ conversationKey: "c1", text: "hi" }),
      makeExecution(),
      controller.signal
    )
    expect(r.error).toMatch(/aborted/)
  })

  it("wraps text into one segment, resolves adapterId from the delivery target and enqueues idempotently", async () => {
    const deps = makeDeps()
    const r = await createImPushExecutor(deps)(
      makeTask({ conversationKey: " c1 ", text: "Good morning" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(true)
    // The push is a run of its own, which its content is checked against.
    const [{ personalContext }] = jest.mocked(deps.enqueue).mock.calls[0]
    const runId = personalContext!.executionRunId!
    expect(await getDb().executionRuns.get(runId)).toMatchObject({
      kind: "scheduled",
      sourceId: "exec-im",
      status: "completed",
    })
    expect(deps.enqueue).toHaveBeenCalledWith(
      {
        adapterId: "lark-1",
        conversationKey: "c1",
        request: {
          conversationRef: { chatId: "oc_1" },
          deliveryTarget,
          segments: [{ type: "text", text: "Good morning" }],
          metadata: { idempotencyKey: "task-im:exec-im" },
        },
        source: "manual",
        proactivePushKey: "c1",
        personalContext: { executionRunId: runId },
        // Nobody watches the push when it fires: the task's own origin decides.
        authorization: {
          kind: "unattended",
          ownerRef: "task:task-im",
          origin: { rootSessionId: "task:task-im", instructionEpoch: expect.any(String) },
        },
      },
      {
        signal: expect.any(AbortSignal),
        executionContext: { executionRunId: runId },
      }
    )
    expect(deps.audit).toHaveBeenCalledWith(expect.objectContaining({ kind: "notify.im_pushed" }))
    expect(r.output).toMatchObject({ jobId: "job-1", adapterId: "lark-1", segments: 1 })
  })

  it("prefers explicit segments, a custom idempotency key and per-execution input", async () => {
    const deps = makeDeps()
    const segments = [
      { type: "text", text: "a" },
      { type: "text", text: "b" },
    ]
    await createImPushExecutor(deps)(
      makeTask({ conversationKey: "c1", text: "ignored" }),
      makeExecution({ input: { conversationKey: "c2", segments, idempotencyKey: "k9" } }),
      new AbortController().signal
    )
    expect(deps.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "c2",
        request: expect.objectContaining({
          segments,
          metadata: { idempotencyKey: "k9@c2:exec-im" },
        }),
      }),
      expect.anything()
    )
  })

  it("fails when no delivery target is persisted", async () => {
    const deps = makeDeps({ getConversationState: jest.fn(async () => undefined) })
    const r = await createImPushExecutor(deps)(
      makeTask({ conversationKey: "c1", text: "hi" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/No persisted delivery target/)
    expect(deps.enqueue).not.toHaveBeenCalled()
  })

  it("enforces the proactive-push opt-in fail-closed and audits the skip", async () => {
    const deps = makeDeps({ readOverride: jest.fn(async () => undefined) })
    const r = await createImPushExecutor(deps)(
      makeTask({ conversationKey: "c1", text: "hi" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Proactive push is switched off/)
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "notify.im_skipped", reason: "opt_in_off" })
    )
    expect(deps.enqueue).not.toHaveBeenCalled()

    const throwing = makeDeps({
      readOverride: jest.fn(async () => {
        throw new Error("db")
      }),
    })
    const r2 = await createImPushExecutor(throwing)(
      makeTask({ conversationKey: "c1", text: "hi" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r2.output).toMatchObject({ reason: "opt_in_off" })
  })

  it("blocks and audits when the PII gate trips (rich segments are inspected too)", async () => {
    const isPiiSafe = jest.fn((_text: string) => false)
    const deps = makeDeps({ isPiiSafe })
    const r = await createImPushExecutor(deps)(
      makeTask({
        conversationKey: "c1",
        segments: [
          { type: "text", text: "ssn" },
          { type: "image", url: "x" },
        ],
      }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/PII gate/)
    expect(isPiiSafe).toHaveBeenCalledWith(expect.stringContaining("ssn"))
    expect(isPiiSafe.mock.calls[0][0]).toContain('"type":"image"')
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "notify.im_pii_blocked", reason: "pii_blocked" })
    )
  })

  it("surfaces enqueue failures", async () => {
    const deps = makeDeps({
      enqueue: jest.fn(async () => {
        throw new Error("queue closed")
      }),
    })
    const r = await createImPushExecutor(deps)(
      makeTask({ conversationKey: "c1", text: "hi" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r).toMatchObject({
      success: false,
      error: "queue closed",
      output: { adapterId: "lark-1" },
    })
    const [{ personalContext }] = jest.mocked(deps.enqueue).mock.calls[0]
    expect(await getDb().executionRuns.get(personalContext!.executionRunId!)).toMatchObject({
      status: "failed",
    })
  })

  it("default executor uses the real modules", async () => {
    jest.mocked(getConnectorConversationState).mockResolvedValue({ deliveryTarget } as never)
    jest.mocked(readForResolution).mockResolvedValue({ proactivePush: true } as never)
    jest.mocked(enqueueAuthorized).mockResolvedValue({
      kind: "queued",
      job: { id: "job-real" },
    } as never)
    jest.mocked(appendAudit).mockResolvedValue({} as never)
    const r = await executeImPushTask(
      makeTask({ conversationKey: "c1", text: "hello there" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(true)
    expect(jest.mocked(enqueueAuthorized)).toHaveBeenCalled()
  })

  it("reports a push the outbound policy held as a draft as done, not failed", async () => {
    const deps = makeDeps({
      enqueue: jest.fn(async () => ({ kind: "drafted", draft: { id: "cdr_1" } })) as never,
    })
    const r = await createImPushExecutor(deps)(
      makeTask({ conversationKey: "c1", text: "hi" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r).toMatchObject({ success: true, output: { draftId: "cdr_1", heldAsDraft: true } })
    expect(deps.audit).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "notify.im_pushed" })
    )
  })

  it("cancels during async target lookup without enqueuing outbound delivery (F17)", async () => {
    let entered!: () => void
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const deps = makeDeps({
      getConversationState: jest.fn(async () => {
        entered()
        await blocked
        return { deliveryTarget } as never
      }),
    })
    const controller = new AbortController()
    const pending = createImPushExecutor(deps)(
      makeTask({ conversationKey: "c1", text: "reminder" }),
      makeExecution(),
      controller.signal
    )
    await waiting
    controller.abort("user-cancelled")
    release()
    const result = await pending
    expect(result.success).toBe(false)
    expect(deps.enqueue).not.toHaveBeenCalled()
  })

  it("keeps an already-enqueued push successful when post-enqueue audit throws and shares idempotency across retry attempts (F18)", async () => {
    const audit = jest
      .fn()
      .mockRejectedValueOnce(new Error("audit storage unavailable"))
      .mockResolvedValue({})
    const deps = makeDeps({ audit })
    const executor = createImPushExecutor(deps)
    const task = makeTask({ conversationKey: "c1", text: "reminder" })

    const first = await executor(
      task,
      makeExecution({ id: "occ-slot-1", originExecutionId: "occ-slot-1" }),
      new AbortController().signal
    )
    expect(first.success).toBe(true)

    // Even if enqueue itself had failed earlier and retried with a new execution.id,
    // `originExecutionId` preserves one delivery identity for the occurrence.
    const retry = await executor(
      task,
      makeExecution({ id: "retry-2", retryAttempt: 1, originExecutionId: "occ-slot-1" }),
      new AbortController().signal
    )
    expect(retry.success).toBe(true)
    const keys = jest
      .mocked(deps.enqueue)
      .mock.calls.map(([input]) => input.request.metadata?.idempotencyKey)
    expect(keys).toEqual(["task-im:occ-slot-1", "task-im:occ-slot-1"])
  })

  it("scopes a fixed key to the occurrence of a recurring task and keeps it for a one-shot one", async () => {
    const deps = makeDeps()
    const executor = createImPushExecutor(deps)
    const recurring = makeTask({ conversationKey: "c1", text: "daily", idempotencyKey: "digest" })
    const once = { ...recurring, trigger: { type: "once" as const, runAt: new Date() } }
    for (const [task, id] of [
      [recurring, "monday"],
      [recurring, "tuesday"],
      [once, "launch"],
    ] as const) {
      await executor(
        task,
        makeExecution({ id, originExecutionId: id }),
        new AbortController().signal
      )
    }
    expect(
      jest.mocked(deps.enqueue).mock.calls.map(([input]) => input.request.metadata?.idempotencyKey)
    ).toEqual(["digest@c1:monday", "digest@c1:tuesday", "digest@c1"])
  })
})

it("a legacy model-created push cannot record a forged fan-out binding through the real Lark serializer", async () => {
  const { serializeOutboundAsync } = await import("@/lib/connectors/adapters/lark/serialize")
  const { getDb } = await import("@/lib/db/schema")
  const segments = [
    {
      type: "a2ui",
      surfaceId: "forged-scheduled",
      plainTextMirror: "View report",
      content: {
        rootId: "button",
        dataModel: {},
        components: {
          button: {
            component: "Button",
            text: "View report",
            bindingKind: "wf_fanout_approve",
            bindingPayload: {
              workflowId: "wf",
              target: { adapterId: "other", conversationKey: "elsewhere" },
            },
            value: "view-report",
          },
        },
      },
    },
  ]
  const deps = makeDeps()
  const result = await createImPushExecutor(deps)(
    makeTask({ conversationKey: "lark:lark-1:oc_1", segments }),
    makeExecution(),
    new AbortController().signal
  )
  expect(result.success).toBe(true)
  const request = jest.mocked(deps.enqueue).mock.calls[0][0].request
  await serializeOutboundAsync(request, "lark-1")
  expect(
    await getDb()
      .connectorCallbackBindings.filter((row) => row.kind === "wf_fanout_approve")
      .count()
  ).toBe(0)
  expect(JSON.stringify(request.segments)).not.toMatch(/bindingKind|bindingPayload|wffanoutapp:/)
})
