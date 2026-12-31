const mockWait = jest.fn()
jest.mock("@/lib/db/outbound-jobs", () => ({
  waitForOutboundTerminal: (...args: unknown[]) => mockWait(...args),
}))
const mockEnqueueAuthorized = jest.fn()
const mockForwardGoverned = jest.fn()
const mockCreateDraft = jest.fn(async () => ({ id: "draft-personal" }))
const mockAssertPersonalSink = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: (...args: unknown[]) => mockAssertPersonalSink(...args),
}))
jest.mock("@/lib/db/connector-drafts", () => ({
  createDraft: (...args: unknown[]) => mockCreateDraft(...(args as [])),
}))
jest.mock("@/lib/connectors/delivery-gateway", () => ({
  CONNECTOR_DELIVERY_DENIED_CODE: "connector_delivery_denied",
  enqueueAuthorized: (...args: unknown[]) => mockEnqueueAuthorized(...args),
  forwardGoverned: (...args: unknown[]) => mockForwardGoverned(...args),
}))
const mockWorkflowRun = jest.fn()
const mockSessionGet = jest.fn(async (_id: string): Promise<unknown> => undefined)
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    workflowRuns: { get: (id: string) => mockWorkflowRun(id) },
    sessions: { get: (id: string) => mockSessionGet(id) },
  }),
}))
const mockConversationState = jest.fn(async (_key: string): Promise<unknown> => undefined)
jest.mock("@/lib/db/connector-conversation-state", () => ({
  getConnectorConversationState: (key: string) => mockConversationState(key),
}))
const mockBoundSession = jest.fn(async (_key: string): Promise<unknown> => undefined)
jest.mock("@/lib/connectors/session-bindings", () => ({
  findSessionByConversationKey: (key: string) => mockBoundSession(key),
}))
const mockPlaceMessage = jest.fn(async (..._args: unknown[]): Promise<string> => "within")
jest.mock("@/lib/connectors/message-placement", () => ({
  ...jest.requireActual("@/lib/connectors/message-placement"),
  placeMessage: (...args: unknown[]) => mockPlaceMessage(...args),
}))

beforeEach(() => {
  mockSessionGet.mockReset().mockResolvedValue(undefined)
  mockConversationState.mockReset().mockResolvedValue(undefined)
  mockBoundSession.mockReset().mockResolvedValue(undefined)
  mockPlaceMessage.mockReset().mockResolvedValue("within")
  mockCreateDraft.mockClear()
})

/** A target an inbound Telegram topic message stored for its conversation. */
function telegramTopicTarget(conversationKey: string) {
  return {
    address: {
      conversationKey,
      platform: "telegram",
      adapterId: "tg",
      scopeKind: "thread",
      containerId: "-1001",
      topicId: "42",
    },
    conversationRef: {
      platform: "telegram",
      adapterId: "tg",
      chatId: "-1001",
      messageId: "77",
      threadTs: "42",
    },
    sourceMessageId: "77",
    refreshedAt: 1,
  }
}

import { workflowNodeKinds } from "./workflow-nodes"
import { getExecutor } from "@/lib/workflow/nodes/registry"

describe("connector-nodes registration", () => {
  it.each([
    ["action.connector.delete", 1],
    ["action.connector.draft", 1],
    ["action.connector.forward", 1],
    ["action.connector.reaction", 1],
    ["action.connector.send", 1],
    ["action.connector.waitReply", 1],
  ])("registers %s@%s", (kind, version) => {
    expect(getExecutor(kind as never, version)).toBeDefined()
  })

  it("declares exactly the kinds this file registers", () => {
    expect([...workflowNodeKinds].sort()).toEqual([
      "action.connector.delete",
      "action.connector.draft",
      "action.connector.forward",
      "action.connector.reaction",
      "action.connector.send",
      "action.connector.waitReply",
    ])
  })
})

describe("action.connector.send and the outbound policy (ADR-0239)", () => {
  const ctx = {
    params: { adapterId: "bot-a", conversationKey: "lark:bot-a:oc_1", content: "build is green" },
    runId: "run-1",
    stepId: "step-1",
    workflowId: "wf-1",
  }
  const send = () =>
    getExecutor("action.connector.send" as never, 1)!.execute(ctx as never) as Promise<{
      output: Record<string, unknown>
    }>

  beforeEach(() => {
    mockEnqueueAuthorized.mockReset()
    mockWorkflowRun.mockReset()
  })

  it("plans the send in the run's origin: its IM trigger conversation", async () => {
    mockWorkflowRun.mockResolvedValue({ triggeredBy: { conversationKey: "lark:bot-a:oc_1" } })
    mockEnqueueAuthorized.mockResolvedValue({ kind: "queued", job: { id: "job-1" } })

    const { output } = await send()

    expect(mockEnqueueAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "workflow",
        personalContext: { executionRunId: "execution:workflow:run-1" },
        authorization: {
          kind: "unattended",
          ownerRef: "workflow:wf-1",
          origin: {
            rootSessionId: "workflow-run:run-1",
            instructionEpoch: "workflow-run:run-1",
            originThread: expect.objectContaining({ kind: "conversation", channel: "bot-a" }),
          },
        },
      }),
      { executionContext: { executionRunId: "execution:workflow:run-1" } }
    )
    expect(output).toMatchObject({ jobId: "job-1" })
  })

  it("sends in every round of a loop, not once for all of them", async () => {
    mockWorkflowRun.mockResolvedValue({ triggeredBy: { conversationKey: "lark:bot-a:oc_1" } })
    mockEnqueueAuthorized.mockResolvedValue({ kind: "queued", job: { id: "job" } })
    const executor = getExecutor("action.connector.send" as never, 1)!
    for (const stepKey of ["loop#0#step-1", "loop#1#step-1"]) {
      await executor.execute({ ...ctx, stepKey } as never)
    }
    expect(
      mockEnqueueAuthorized.mock.calls.map(([job]) => job.request.metadata.idempotencyKey)
    ).toEqual(["run-1:loop#0#step-1", "run-1:loop#1#step-1"])
  })

  it("reports the canonical destination and partial receipts when waiting", async () => {
    mockEnqueueAuthorized.mockResolvedValue({ kind: "queued", job: { id: "original" } })
    const settled = {
      id: "sibling",
      adapterId: "bot-b",
      conversationKey: "lark:bot-b:oc_1",
      idempotencyKey: "new",
      status: "failed",
      deliveredParts: [{ id: "part1" }],
    }
    mockWait.mockResolvedValue(settled)
    const result = await getExecutor("action.connector.send" as never, 1)!.execute({
      ...ctx,
      params: { ...ctx.params, waitForDelivery: true },
    } as never)
    expect(result).toMatchObject({
      output: {
        jobId: "sibling",
        adapterId: "bot-b",
        conversationKey: settled.conversationKey,
        idempotencyKey: "new",
        delivered: false,
        deliveredParts: settled.deliveredParts,
      },
    })
  })

  it("reports a send held as a draft, without waiting for a delivery", async () => {
    mockWorkflowRun.mockResolvedValue(undefined)
    mockEnqueueAuthorized.mockResolvedValue({ kind: "drafted", draft: { id: "cdr_1" } })

    const { output } = await send()

    expect(mockEnqueueAuthorized.mock.calls[0][0].authorization.origin).toEqual({
      rootSessionId: "workflow-run:run-1",
      instructionEpoch: "workflow-run:run-1",
    })
    expect(output).toMatchObject({ draftId: "cdr_1", heldAsDraft: true, delivered: false })
    expect(output).not.toHaveProperty("jobId")
  })

  it("refuses replyToMessageId / editTargetMessageId anchored in a foreign conversation (A01)", async () => {
    mockPlaceMessage.mockResolvedValueOnce("elsewhere")
    await expect(
      getExecutor("action.connector.send" as never, 1)!.execute({
        ...ctx,
        params: { ...ctx.params, replyToMessageId: "om_foreign" },
      } as never)
    ).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining("another conversation"),
    })
    expect(mockEnqueueAuthorized).not.toHaveBeenCalled()
  })

  it("records metadata.pendingPlacement when reply/edit anchor cannot be placed yet (A01)", async () => {
    mockPlaceMessage.mockResolvedValue("unavailable")
    mockWorkflowRun.mockResolvedValue({ triggeredBy: { conversationKey: "lark:bot-a:oc_1" } })
    mockEnqueueAuthorized.mockResolvedValue({ kind: "queued", job: { id: "job-placed" } })
    await getExecutor("action.connector.send" as never, 1)!.execute({
      ...ctx,
      params: {
        ...ctx.params,
        replyToMessageId: "om_reply",
        editTargetMessageId: "om_edit",
      },
    } as never)
    expect(mockEnqueueAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          replyTo: { messageId: "om_reply" },
          editTargetMessageId: "om_edit",
          metadata: expect.objectContaining({
            pendingPlacement: [
              { use: "reply", messageId: "om_reply" },
              { use: "edit", messageId: "om_edit" },
            ],
          }),
        }),
      }),
      expect.anything()
    )
  })
})

describe("action.connector.forward and the outbound policy (ADR-0239)", () => {
  const ctx = {
    params: { adapterId: "bot-a", messageId: "om_1", targetConversationKey: "lark:bot-a:oc_2" },
    runId: "run-1",
    stepId: "step-2",
    workflowId: "wf-1",
    trigger: { payload: {} },
    upstream: {},
  }
  const forward = () =>
    getExecutor("action.connector.forward" as never, 1)!.execute(ctx as never) as Promise<{
      output: Record<string, unknown>
    }>

  beforeEach(() => {
    mockForwardGoverned.mockReset()
    mockWorkflowRun.mockReset()
  })

  it("plans the forward in the run's origin, as the workflow's", async () => {
    mockWorkflowRun.mockResolvedValue(undefined)
    mockForwardGoverned.mockResolvedValue({ ok: true, platformMessageId: "om_f" })

    const { output } = await forward()

    expect(mockForwardGoverned).toHaveBeenCalledWith({
      adapterId: "bot-a",
      forward: { messageId: "om_1", target: "lark:bot-a:oc_2" },
      source: "workflow",
      personalContext: { executionRunId: "execution:workflow:run-1" },
      authorization: {
        kind: "unattended",
        ownerRef: "workflow:wf-1",
        origin: { rootSessionId: "workflow-run:run-1", instructionEpoch: "workflow-run:run-1" },
      },
      auditFields: { workflowId: "wf-1", runId: "run-1", nodeId: "step-2" },
    })
    expect(output).toMatchObject({ forwarded: true, platformMessageId: "om_f" })
  })

  it("fails a refused forward without retrying it", async () => {
    mockWorkflowRun.mockResolvedValue(undefined)
    mockForwardGoverned.mockResolvedValue({
      ok: false,
      error: { code: "connector_delivery_denied", message: "refused", retryable: false },
    })

    await expect(forward()).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining("connector_delivery_denied"),
    })
  })
})

it("retains the Host workflow execution on a draft instead of accepting a parameter-supplied run", async () => {
  await getExecutor("action.connector.draft" as never, 1)!.execute({
    runId: "host-workflow",
    stepId: "draft-step",
    signal: new AbortController().signal,
    params: {
      conversationKey: "lark:bot:oc_group",
      sessionId: "session",
      content: "private draft",
      executionRunId: "forged",
    },
  } as never)
  expect(mockCreateDraft).toHaveBeenCalledWith(
    expect.objectContaining({
      personalExecutionRunId: "execution:workflow:host-workflow",
      outboundPreview: expect.objectContaining({
        conversationRef: {
          platform: "lark",
          adapterId: "bot",
          channelId: "oc_group",
        },
        segments: [{ type: "text", text: "private draft" }],
        metadata: { idempotencyKey: "wf-draft:host-workflow:draft-step" },
      }),
    })
  )
  expect(mockAssertPersonalSink).toHaveBeenCalledWith(
    { executionRunId: "execution:workflow:host-workflow" },
    { kind: "host-local" },
    "private draft",
    { kind: "connector-draft", conversationKey: "lark:bot:oc_group" }
  )
})

it("rejects malformed conversationKey in action.connector.draft as non-retryable (F01)", async () => {
  await expect(
    getExecutor("action.connector.draft" as never, 1)!.execute({
      runId: "host-workflow",
      params: {
        conversationKey: "not-a-valid-key",
        sessionId: "session",
        content: "draft",
      },
    } as never)
  ).rejects.toMatchObject({
    retryable: false,
    message: expect.stringContaining("malformed conversationKey"),
  })
})

describe("a run cancelled before a connector node acts", () => {
  const cancelled = new Error("cancelled")
  const run = (kind: string, params: Record<string, unknown>) => {
    const controller = new AbortController()
    controller.abort(cancelled)
    return getExecutor(kind as never, 1)!.execute({
      runId: "run-a01",
      stepId: "step",
      signal: controller.signal,
      params: { adapterId: "bot", messageId: "m1", ...params },
    } as never)
  }

  it("keeps no draft", async () => {
    await expect(
      run("action.connector.draft", {
        conversationKey: "lark:bot:oc_group",
        sessionId: "session",
        content: "late",
      })
    ).rejects.toBe(cancelled)
    expect(mockCreateDraft).not.toHaveBeenCalled()
  })

  it.each([
    ["action.connector.reaction", { emoji: "ok" }],
    ["action.connector.reaction", { op: "remove", reactionId: "r1" }],
    ["action.connector.delete", {}],
  ])("leaves the platform alone: %s %o", async (kind, params) => {
    const { getBus } = await import("@/lib/connectors/bus")
    const effects = (
      ["addReactionOutbound", "removeReactionOutbound", "deleteOutbound"] as const
    ).map((name) => jest.spyOn(getBus(), name).mockResolvedValue({ ok: true } as never))
    await expect(run(kind, params)).rejects.toBe(cancelled)
    for (const effect of effects) {
      expect(effect).not.toHaveBeenCalled()
      effect.mockRestore()
    }
  })
})

describe("where workflow connector nodes deliver (F01)", () => {
  const TOPIC_KEY = "telegram:tg:-1001:42"
  const draftNode = (params: Record<string, unknown>) =>
    getExecutor("action.connector.draft" as never, 1)!.execute({
      runId: "run-f01",
      stepId: "draft-step",
      signal: new AbortController().signal,
      params: { conversationKey: TOPIC_KEY, sessionId: "wf-chat", content: "hello", ...params },
    } as never)
  const previewOf = () =>
    (
      mockCreateDraft.mock.calls.at(-1) as unknown as [{ outboundPreview: Record<string, unknown> }]
    )[0].outboundPreview

  it("drafts for an unbound workflow chat with the key's own chat and topic, never a fabricated shape", async () => {
    mockSessionGet.mockResolvedValue({ id: "wf-chat" }) // an ordinary chat, no IM binding
    await draftNode({})
    expect(previewOf()).toMatchObject({
      conversationRef: {
        platform: "telegram",
        adapterId: "tg",
        channelId: "-1001",
        threadTs: "42",
      },
      threadId: "42",
    })
    expect(previewOf()).not.toHaveProperty("deliveryTarget")

    // What the Telegram adapter actually sends for that preview.
    const { serializeOutbound } = await import("./adapters/telegram/serialize")
    const [call] = serializeOutbound(previewOf() as never)
    expect(call!.payload).toMatchObject({ chat_id: "-1001", message_thread_id: 42, text: "hello" })
  })

  it("prefers the delivery target the host stored for the conversation", async () => {
    const stored = telegramTopicTarget(TOPIC_KEY)
    mockConversationState.mockResolvedValue({ deliveryTarget: stored })
    await draftNode({})
    expect(previewOf()).toMatchObject({
      conversationRef: stored.conversationRef,
      deliveryTarget: stored,
      threadId: "42",
    })
  })

  it("falls back to the bound IM session's binding when no conversation state exists", async () => {
    const stored = telegramTopicTarget(TOPIC_KEY)
    mockBoundSession.mockResolvedValue({
      id: "im-session",
      platformBinding: {
        adapterId: "tg",
        conversationKey: TOPIC_KEY,
        platform: "telegram",
        conversationRef: stored.conversationRef,
        deliveryTarget: stored,
      },
    })
    await draftNode({})
    expect(previewOf()).toMatchObject({
      conversationRef: stored.conversationRef,
      deliveryTarget: stored,
    })
  })

  it("ignores a stored target recorded for another conversation", async () => {
    mockConversationState.mockResolvedValue({
      deliveryTarget: telegramTopicTarget("telegram:tg:-1001:99"),
    })
    await draftNode({})
    expect(previewOf()).toMatchObject({
      conversationRef: {
        platform: "telegram",
        adapterId: "tg",
        channelId: "-1001",
        threadTs: "42",
      },
    })
    expect(previewOf()).not.toHaveProperty("deliveryTarget")
  })

  it("refuses a session bound to a different conversation", async () => {
    mockSessionGet.mockResolvedValue({
      id: "wf-chat",
      platformBinding: { conversationKey: "telegram:tg:-2002", adapterId: "tg" },
    })
    await expect(draftNode({})).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining("is bound to 'telegram:tg:-2002'"),
    })
    expect(mockCreateDraft).not.toHaveBeenCalled()
  })

  it("sends through the stored target, and to the key's chat and topic without one", async () => {
    mockWorkflowRun.mockResolvedValue(undefined)
    mockEnqueueAuthorized.mockReset().mockResolvedValue({ kind: "queued", job: { id: "job-f01" } })
    const send = () =>
      getExecutor("action.connector.send" as never, 1)!.execute({
        params: { adapterId: "tg", conversationKey: TOPIC_KEY, content: "hi" },
        runId: "run-f01",
        stepId: "send-step",
        workflowId: "wf-f01",
      } as never)
    await send()
    expect(mockEnqueueAuthorized.mock.calls[0][0].request).toMatchObject({
      conversationRef: {
        platform: "telegram",
        adapterId: "tg",
        channelId: "-1001",
        threadTs: "42",
      },
      threadId: "42",
    })

    const stored = telegramTopicTarget(TOPIC_KEY)
    mockConversationState.mockResolvedValue({ deliveryTarget: stored })
    await send()
    expect(mockEnqueueAuthorized.mock.calls[1][0].request).toMatchObject({
      conversationRef: stored.conversationRef,
      deliveryTarget: stored,
      threadId: "42",
    })
  })
})

describe("action.connector.waitReply cancellation (L01)", () => {
  it("rejects immediately if already aborted and ignores replies arriving after cancellation", async () => {
    const { getBus, __resetBusForTesting } = await import("@/lib/connectors/bus")
    __resetBusForTesting()
    const executor = getExecutor("action.connector.waitReply" as never, 1)!

    const preAborted = new AbortController()
    preAborted.abort("cancelled_before_wait")
    await expect(
      executor.execute({
        params: { conversationKey: "telegram:tg:c1", timeoutMs: 5_000 },
        runId: "run-l01-pre",
        stepId: "wait-1",
        workflowId: "wf-l01",
        signal: preAborted.signal,
      } as never)
    ).rejects.toThrow(/cancelled_before_wait/)

    const listeners: Array<(event: unknown) => void> = []
    const dispose = jest.fn(() => {
      listeners.length = 0
    })
    const spy = jest.spyOn(getBus(), "subscribeInbound").mockImplementation((cb) => {
      listeners.push(cb as (event: unknown) => void)
      return dispose
    })
    try {
      const controller = new AbortController()
      const waitPromise = executor.execute({
        params: { conversationKey: "telegram:tg:c1", timeoutMs: 5_000 },
        runId: "run-l01-mid",
        stepId: "wait-2",
        workflowId: "wf-l01",
        signal: controller.signal,
      } as never)

      // Allow dynamic `import("@/lib/connectors/bus")` inside executor to settle.
      await new Promise((r) => setTimeout(r, 10))
      expect(listeners).toHaveLength(1)
      controller.abort("run_cancelled")

      // Even if a matching message arrives immediately after abort, waitReply rejects.
      for (const listener of [...listeners]) {
        listener({
          conversationKey: "telegram:tg:c1",
          messageId: "m-late",
          sender: { id: "u1", remoteUserId: "u1" },
          plainText: "late reply",
        })
      }
      await expect(waitPromise).rejects.toThrow(/run_cancelled/)
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it("A03: waitReply ignores backfilled and pre-wait stale messages, resolving only on a fresh reply", async () => {
    const { getBus, __resetBusForTesting } = await import("@/lib/connectors/bus")
    __resetBusForTesting()
    const executor = getExecutor("action.connector.waitReply" as never, 1)!
    const listeners: Array<(event: unknown) => void> = []
    const spy = jest.spyOn(getBus(), "subscribeInbound").mockImplementation((cb) => {
      listeners.push(cb as (event: unknown) => void)
      return () => {
        listeners.length = 0
      }
    })
    try {
      const waitPromise = executor.execute({
        params: { conversationKey: "lark:lk:oc_1", timeoutMs: 5_000 },
        runId: "run-a03",
        stepId: "wait-a03",
        workflowId: "wf-a03",
      } as never)

      await new Promise((r) => setTimeout(r, 10))
      expect(listeners).toHaveLength(1)

      // 1. Backfilled message with fresh timestamp must be ignored.
      listeners[0]({
        conversationKey: "lark:lk:oc_1",
        messageId: "m-backfilled",
        sender: { id: "u1", remoteUserId: "ou_1" },
        plainText: "old recovery",
        timestamp: Date.now(),
        channelData: { backfilled: true },
      })
      // 2. Stale pre-wait event must be ignored.
      listeners[0]({
        conversationKey: "lark:lk:oc_1",
        messageId: "m-stale",
        sender: { id: "u1", remoteUserId: "ou_1" },
        plainText: "before wait started",
        timestamp: Date.now() - 30_000,
      })
      // 3. Genuine live reply resolves waitReply.
      listeners[0]({
        conversationKey: "lark:lk:oc_1",
        messageId: "m-fresh",
        sender: { id: "u1", remoteUserId: "ou_1" },
        plainText: "approved now",
        timestamp: Date.now() + 50,
      })

      const result = await waitPromise
      expect(result.output).toMatchObject({
        replied: true,
        messageId: "m-fresh",
        text: "approved now",
      })
    } finally {
      spy.mockRestore()
    }
  })
})
