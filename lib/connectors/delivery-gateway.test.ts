import * as personalSinkHost from "@/lib/execution/personal-sink"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
  onActiveDatabaseChange,
} from "@/lib/db/schema"
import { planDelivery } from "@/lib/policy/action-review/plan-delivery"
import { outboundReceipt } from "@/lib/policy/action-review/outbound-receipt"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import type { ConnectorDraftRow, OutboundJobRow } from "@/lib/db/connector-types"
import {
  enqueueOutbound,
  subscribeOutboundEnqueued,
  type EnqueueInput,
} from "@/lib/db/outbound-jobs"
import type {
  DeliveryDecision,
  DeliveryReceipt,
  OutboundAuthorization,
} from "@/lib/policy/action-review/plan-delivery"
import { personTarget } from "@/lib/policy/action-review/outbound-targets"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/index"
import {
  CONNECTOR_DELIVERY_DENIED_CODE,
  ConnectorDeliveryDeniedError,
  ConnectorDeliveryGateway,
  ConnectorDeliveryPiiError,
  forwardConversationKey,
  queuedJob,
  UNPLANNED_STREAM_IDLE_MS,
  type ConnectorDeliveryGatewayDependencies,
  type GovernedEnqueueInput,
  type InThreadEnqueueInput,
} from "./delivery-gateway"

const dbFixture = createDbTestFixture({ seeded: false })
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const unattended: OutboundAuthorization = { kind: "unattended", ownerRef: "task:t1" }

function input(
  source: EnqueueInput["source"],
  authorization: OutboundAuthorization = unattended
): GovernedEnqueueInput {
  return {
    adapterId: "adapter-1",
    conversationKey: "slack:adapter-1:C1",
    request: {
      conversationRef: { platform: "slack", adapterId: "adapter-1", channelId: "C1" },
      segments: [{ type: "text", text: "hello" }],
      metadata: { idempotencyKey: `idem-${source}` },
    },
    source,
    personalContext: explicitHostPersonalSinkContext("background-service"),
    ...(source === "manual" || source === "draft-approved" ? {} : { authorization }),
  } as GovernedEnqueueInput
}

function rowFor(value: EnqueueInput, sequence = 1): OutboundJobRow {
  return {
    id: `job-${sequence}`,
    adapterId: value.adapterId,
    conversationKey: value.conversationKey,
    request: value.request,
    status: "pending",
    attempts: 0,
    createdAt: 100,
    nextAttemptAt: value.nextAttemptAt ?? 100,
    idempotencyKey: value.request.metadata.idempotencyKey,
    source: value.source,
    orderSeq: sequence,
    ...(value.authorizationProvenance
      ? { authorizationProvenance: value.authorizationProvenance }
      : {}),
    ...(value.authorizedBy ? { authorizedBy: value.authorizedBy } : {}),
  }
}

function receipt(id: string): DeliveryReceipt {
  return outboundReceipt({
    requestId: id,
    origin: { channel: "connector-delivery", scope: "connector", headless: true },
    subject: { kind: "connector-delivery", ref: "workflow" },
    plan: "draft",
    enforced: false,
    outcome: "allow",
    authority: "policy-default",
    reason: "shadow",
    now: 1_000,
  })
}

function gatewayWith(overrides: Partial<ConnectorDeliveryGatewayDependencies> = {}) {
  const deps: ConnectorDeliveryGatewayDependencies = {
    persistOne: jest.fn(async (value: EnqueueInput) => rowFor(value)),
    persistMany: jest.fn(async (values: readonly EnqueueInput[]) =>
      values.map((value, index) => rowFor(value, index + 1))
    ),
    getAdapter: jest.fn(),
    piiGate: () => true,
    checkPersonal: jest.fn(async () => ({ outcome: "allow" as const })),
    appendAudit: jest.fn(async () => undefined),
    planDelivery: jest.fn(async (): Promise<DeliveryDecision> => ({
      action: "send",
      provenance: { mode: "shadow", plan: "allow" },
    })),
    createDraft: jest.fn(
      async (value) =>
        ({
          id: "cdr_1",
          conversationKey: value.conversationKey,
          sessionId: value.sessionId,
          segments: value.segments,
          status: "pending",
          createdAt: 1,
          outboundPreview: value.outboundPreview,
        }) satisfies ConnectorDraftRow
    ),
    recordReceipt: jest.fn(async () => undefined),
    planStream: jest.fn(async () => ({ stream: true, receipt: receipt("stream-r") })),
    now: () => 1_000,
    forward: jest.fn(async () => ({ ok: true })),
    sendUrgent: jest.fn(async () => ({ ok: true })),
    ...overrides,
  }
  return { gateway: new ConnectorDeliveryGateway(deps), deps }
}

it("queues a fixed notice without claiming the rejected reroute or its SLA", async () => {
  const db = getDb()
  const original = rowFor(input("manual"))
  await db.outboundQueue.add({ ...original, status: "sending", claimedAt: 123 })
  let first = true
  const { gateway } = gatewayWith({
    persistOne: enqueueOutbound,
    checkPersonal: async () => {
      if (!first) return { outcome: "allow" }
      first = false
      return { outcome: "withhold", persons: [], reason: "private" }
    },
  })
  await expect(
    gateway.enqueue(
      { ...input("manual"), source: "manual", authorization: undefined },
      {
        reroute: { oldJobId: original.id, claimedAt: 123, mechanism: "failover", message: "retry" },
        slaReply: { conversationKey: original.conversationKey, messageId: "inbound" },
      }
    )
  ).rejects.toMatchObject({ code: CONNECTOR_DELIVERY_DENIED_CODE })
  const after = await db.outboundQueue.get(original.id)
  expect(after?.status).toBe("sending")
  expect(after?.reroutedToJobId).toBeUndefined()
  const notice = await db.outboundQueue
    .where("idempotencyKey")
    .equals("idem-manual:personal-notice")
    .first()
  expect(notice?.status).toBe("pending")
  expect(notice?.slaReply).toBeUndefined()
})

it("keeps the Host run through immediate sends and denies private content before policy approval", async () => {
  const checkPersonal = jest.fn(async () => ({
    outcome: "withhold" as const,
    persons: [],
    reason: "private",
  }))
  const h = gatewayWith({ checkPersonal })
  const send = jest.fn(async () => ({ ok: true }))
  const context = { executionRunId: "host-run" }
  const segments = [{ type: "text" as const, text: "private" }]
  const result = await h.gateway.sendNow(
    {
      adapterId: "adapter-1",
      conversationKey: "slack:adapter-1:C1",
      source: "draft-approved",
      authorization: { kind: "human", actor: "local-user" },
      personalContext: context,
      segments,
      auditKind: "delivery.stream_authorized",
    },
    send
  )
  expect(result).toMatchObject({ ok: false, error: { code: CONNECTOR_DELIVERY_DENIED_CODE } })
  expect(send).not.toHaveBeenCalled()
  expect(h.deps.planDelivery).not.toHaveBeenCalled()
  expect(checkPersonal).toHaveBeenCalledWith(
    expect.objectContaining({ ...context, receiptAttemptId: expect.any(String) }),
    "adapter-1",
    "slack:adapter-1:C1",
    segments,
    expect.any(Object)
  )
})

it("rechecks unplanned streams per patch and emits one fixed terminal notice on taint", async () => {
  const planStream = jest
    .fn<
      ReturnType<ConnectorDeliveryGatewayDependencies["planStream"]>,
      Parameters<ConnectorDeliveryGatewayDependencies["planStream"]>
    >()
    .mockResolvedValueOnce({ stream: true })
    .mockResolvedValue({ stream: false, personalWithheld: true })
  const h = gatewayWith({ planStream })
  const frame = {
    adapterId: "adapter-1",
    conversationRef: { channelId: "C1" },
    streamKey: "stream-1",
    source: "plugin" as const,
    ownerRef: "plugin:p",
    personalContext: { executionRunId: "host-run" },
    payload: "private",
  }
  const stream = jest.fn(async () => true)
  const notice = jest.fn(async () => undefined)
  expect(await h.gateway.streamUnplanned(frame, stream, notice)).toBe(true)
  expect(await h.gateway.streamUnplanned(frame, stream, notice)).toBe(false)
  expect(await h.gateway.streamUnplanned(frame, stream, notice)).toBe(false)
  expect(stream).toHaveBeenCalledTimes(1)
  expect(notice).toHaveBeenCalledTimes(1)
  expect(planStream).toHaveBeenCalledTimes(3)
  expect(planStream).toHaveBeenLastCalledWith(
    expect.objectContaining({ personalContext: frame.personalContext, payload: "private" })
  )
})

describe("T005 scheduled notification delivery observations", () => {
  function scheduledNotice() {
    const notice = input("ai-run", { kind: "unattended", ownerRef: "notification:task-result" })
    notice.proactivePushKey = notice.conversationKey
    notice.request.metadata.idempotencyKey = "notify:task-result"
    return notice
  }

  it("keeps the committed IM job when the outbound wake changes accounts, without auditing under the new account", async () => {
    const before = activeDatabaseName()
    const moved = new AbortController()
    const stop = onActiveDatabaseChange(() => moved.abort())
    const wake = subscribeOutboundEnqueued(() => activateAccountDatabase("gateway-notify-B"))
    const { gateway, deps } = gatewayWith({ persistOne: enqueueOutbound })
    try {
      const accepted = await gateway.enqueueAuthorized(scheduledNotice(), { signal: moved.signal })
      expect(moved.signal.aborted).toBe(true)
      expect(activeDatabaseName()).not.toBe(before)
      expect(queuedJob(accepted)?.idempotencyKey).toBe("notify:task-result")
      expect(deps.appendAudit).not.toHaveBeenCalled()
    } finally {
      stop()
      wake()
      clearAccountDatabaseSelection()
    }
    expect((await getDb().outboundQueue.toArray()).map((job) => job.idempotencyKey)).toEqual([
      "notify:task-result",
    ])
  })

  it("keeps a held IM draft without projecting its audit or receipt after a switch", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: async () => ({
        action: "draft",
        draftSessionId: "s1",
        receipt: receipt("notify:task-result"),
      }),
    })
    const create = jest.mocked(deps.createDraft)
    const original = create.getMockImplementation()!
    create.mockImplementationOnce(async (value) => {
      const draft = await original(value)
      activateAccountDatabase("gateway-notify-B")
      return draft
    })
    try {
      await expect(gateway.enqueueAuthorized(scheduledNotice())).resolves.toMatchObject({
        kind: "drafted",
        draft: { id: "cdr_1" },
      })
      expect(deps.appendAudit).not.toHaveBeenCalled()
      expect(deps.recordReceipt).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("preserves the IM refusal without following a late receipt into a different account", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: async () => ({
        action: "deny",
        reason: "fenced",
        receipt: receipt("notify:task-result"),
      }),
      recordReceipt: async () => activateAccountDatabase("gateway-notify-B"),
    })
    try {
      await expect(gateway.enqueueAuthorized(scheduledNotice())).rejects.toMatchObject({
        reason: "fenced",
      })
      expect(deps.appendAudit).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })
})

describe("ConnectorDeliveryGateway", () => {
  it("round 5: forwards exact Host execution and cancellation for batch enqueue", async () => {
    const { gateway, deps } = gatewayWith()
    const options = {
      executionContext: { sessionId: "origin", executionRunId: "exact-attempt" },
      signal: new AbortController().signal,
    }
    await gateway.enqueueMany([input("skill"), input("skill")], options)
    expect(deps.persistMany).toHaveBeenCalledWith(expect.any(Array), options)
    const controller = new AbortController()
    controller.abort()
    await expect(
      gateway.enqueueMany([input("skill")], { ...options, signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it.each(["ai-run", "workflow", "skill", "plugin"] as const)(
    "fails closed before persistence for automated source %s",
    async (source) => {
      const { gateway, deps } = gatewayWith({ piiGate: () => false })

      await expect(gateway.enqueueAuthorized(input(source))).rejects.toBeInstanceOf(
        ConnectorDeliveryPiiError
      )
      expect(deps.persistOne).not.toHaveBeenCalled()
    }
  )

  it.each(["manual", "draft-approved"] as const)(
    "records reviewed provenance without changing %s delivery semantics",
    async (source) => {
      const { gateway, deps } = gatewayWith({ piiGate: () => false })

      const result = await gateway.enqueue({ ...input(source), source } as InThreadEnqueueInput)

      expect(result.source).toBe(source)
      expect(deps.persistOne).toHaveBeenCalledWith(expect.objectContaining({ source }))
      expect(deps.appendAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "outbound.enqueued",
          fields: expect.objectContaining({ source, review: "human_reviewed" }),
        })
      )
    }
  )

  it("plans every delivery and hands the planner what the caller claimed", async () => {
    const { gateway, deps } = gatewayWith()
    const authorization: OutboundAuthorization = {
      kind: "origin-reply",
      inboundConversationKey: "slack:adapter-1:C1",
    }

    await gateway.enqueue({ ...input("ai-run"), source: "ai-run", authorization })

    expect(deps.planDelivery).toHaveBeenCalledWith({
      adapterId: "adapter-1",
      conversationKey: "slack:adapter-1:C1",
      source: "ai-run",
      authorization,
      personalContext: expect.objectContaining({
        hostOrigin: "background-service",
        receiptAttemptId: expect.any(String),
      }),
      payload: input("ai-run").request,
      canNarrowPersonal: true,
    })
    // The original claim belongs in the provenance, not at the queue row root.
    expect(deps.persistOne).toHaveBeenCalledWith(
      expect.not.objectContaining({ authorization: expect.anything() })
    )
  })

  it("passes explicit delivery intent to the shared planner", async () => {
    const { gateway, deps } = gatewayWith()
    const base = input("manual")
    base.request.sendOptions = { mode: "proactive" }
    await gateway.enqueue({ ...base, source: "manual", authorization: undefined })
    expect(deps.planDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryMode: "proactive" })
    )
  })

  it("freezes delivery intent while the planner is awaiting approval", async () => {
    let resolve!: (decision: DeliveryDecision) => void
    let entered!: () => void
    const planning = new Promise<void>((done) => {
      entered = done
    })
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(
        () =>
          new Promise<DeliveryDecision>((done) => {
            resolve = done
            entered()
          })
      ),
    })
    const value = input("plugin", { kind: "plugin", pluginId: "p" })
    value.request.sendOptions = { mode: "reply" }
    const pending = gateway.enqueueAuthorized(value)
    await planning
    value.request.sendOptions.mode = "proactive"
    value.request.segments = [{ type: "text", text: "changed" }]
    resolve({ action: "send", provenance: { mode: "shadow", plan: "allow" } })
    await pending
    expect(deps.persistOne).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          sendOptions: { mode: "reply" },
          segments: [{ type: "text", text: "hello" }],
        }),
      })
    )
  })

  it("persists what authorized a queued delivery and audits it", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(async () => ({
        action: "send" as const,
        provenance: { mode: "shadow" as const, plan: "allow" as const },
        authorizedBy: {
          receiptId: "req_1",
          authority: "human" as const,
          grantScope: "once" as const,
        },
      })),
    })

    const result = await gateway.enqueueAuthorized(input("skill"))

    expect(queuedJob(result)?.authorizedBy).toEqual({
      receiptId: "req_1",
      authority: "human",
      grantScope: "once",
    })
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "outbound.enqueued",
        fields: expect.objectContaining({ authority: "human", receiptId: "req_1" }),
      })
    )
  })

  it("holds a delivery as a draft instead of queueing it, with its receipt", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(async () => ({
        action: "draft" as const,
        draftSessionId: "task:t1",
        receipt: receipt("delivery:1"),
      })),
    })

    const result = await gateway.enqueueAuthorized(input("ai-run"))

    expect(result.kind).toBe("drafted")
    expect(queuedJob(result)).toBeUndefined()
    expect(deps.persistOne).not.toHaveBeenCalled()
    expect(deps.createDraft).toHaveBeenCalledWith({
      personalExecutionRunId: undefined,
      conversationKey: "slack:adapter-1:C1",
      sessionId: "task:t1",
      segments: [{ type: "text", text: "hello" }],
      outboundPreview: expect.objectContaining({
        conversationRef: expect.objectContaining({ adapterId: "adapter-1" }),
        metadata: { idempotencyKey: "idem-ai-run" },
      }),
    })
    expect(deps.recordReceipt).toHaveBeenCalledWith(receipt("delivery:1"))
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "outbound.drafted",
        fields: expect.objectContaining({ draftId: "cdr_1", receiptId: "delivery:1" }),
      })
    )
  })

  it("does not PII-gate a draft: a person reads it before it is sent", async () => {
    const { gateway, deps } = gatewayWith({
      piiGate: () => false,
      planDelivery: jest.fn(async () => ({
        action: "draft" as const,
        draftSessionId: "s1",
        receipt: receipt("delivery:1"),
      })),
    })

    await expect(gateway.enqueueAuthorized(input("ai-run"))).resolves.toMatchObject({
      kind: "drafted",
    })
    expect(deps.createDraft).toHaveBeenCalled()
  })

  it("refuses a denied delivery before anything is persisted", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(async () => ({
        action: "deny" as const,
        reason: "fenced" as const,
        receipt: receipt("delivery:2"),
      })),
    })

    const attempt = gateway.enqueueAuthorized(input("skill"))
    await expect(attempt).rejects.toBeInstanceOf(ConnectorDeliveryDeniedError)
    await expect(attempt).rejects.toMatchObject({
      reason: "fenced",
      code: "connector_delivery_denied",
    })
    expect(deps.persistOne).not.toHaveBeenCalled()
    expect(deps.createDraft).not.toHaveBeenCalled()
    expect(deps.recordReceipt).toHaveBeenCalledWith(receipt("delivery:2"))
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "outbound.denied",
        fields: expect.objectContaining({ reason: "fenced", receiptId: "delivery:2" }),
      })
    )
  })

  it("refuses the whole batch when one delivery is denied", async () => {
    const planDelivery = jest
      .fn<Promise<DeliveryDecision>, []>()
      .mockResolvedValueOnce({ action: "send", provenance: { mode: "shadow", plan: "allow" } })
      .mockResolvedValueOnce({
        action: "deny",
        reason: "fenced",
        receipt: receipt("delivery:3"),
      })
    const { gateway, deps } = gatewayWith({ planDelivery })

    await expect(
      gateway.enqueueMany([input("skill"), { ...input("skill"), conversationKey: "slack:a:C2" }])
    ).rejects.toBeInstanceOf(ConnectorDeliveryDeniedError)
    expect(deps.persistMany).not.toHaveBeenCalled()
  })

  it("queues and drafts within one batch, results in input order", async () => {
    const planDelivery = jest
      .fn<Promise<DeliveryDecision>, []>()
      .mockResolvedValueOnce({
        action: "draft",
        draftSessionId: "s1",
        receipt: receipt("delivery:4"),
      })
      .mockResolvedValueOnce({
        action: "send",
        provenance: { mode: "shadow", plan: "allow" },
        authorizedBy: { authority: "policy-default" },
      })
    const { gateway, deps } = gatewayWith({ planDelivery })

    const results = await gateway.enqueueMany([
      input("skill"),
      { ...input("skill"), conversationKey: "slack:adapter-1:C2" },
    ])

    expect(results.map((r) => r.kind)).toEqual(["drafted", "queued"])
    expect(deps.persistMany).toHaveBeenCalledWith([
      expect.objectContaining({
        conversationKey: "slack:adapter-1:C2",
        authorizedBy: { authority: "policy-default" },
      }),
    ])
  })

  describe("one answer in parts", () => {
    const part = (type: "text" | "file", key: string) => ({
      ...input("ai-run"),
      request: {
        ...input("ai-run").request,
        segments: [
          type === "text"
            ? { type, text: "See the file" }
            : { type, url: "cognia-session-asset://s/a", name: "a.pdf" },
        ] as never,
        metadata: { idempotencyKey: key },
      },
    })

    it("holds the text and its file as one draft when either needs a person", async () => {
      const planDelivery = jest
        .fn<Promise<DeliveryDecision>, []>()
        .mockResolvedValueOnce({
          action: "send",
          provenance: { mode: "enforce", plan: "allow" },
          authorizedBy: { authority: "policy-default" },
        })
        .mockResolvedValue({
          action: "draft",
          draftSessionId: "s1",
          receipt: receipt("delivery:7"),
        })
      const { gateway, deps } = gatewayWith({ planDelivery })

      const results = await gateway.enqueueAnswer([
        part("text", "answer:part:0"),
        part("file", "answer:file:0"),
        part("file", "answer:file:1"),
      ])

      expect(results.map((result) => result.kind)).toEqual(["drafted", "drafted", "drafted"])
      expect(deps.persistMany).not.toHaveBeenCalled()
      expect(deps.createDraft).toHaveBeenCalledTimes(1)
      const segments = [
        { type: "text", text: "See the file" },
        expect.objectContaining({ type: "file" }),
        expect.objectContaining({ type: "file" }),
      ]
      expect(deps.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          segments,
          outboundPreview: expect.objectContaining({ segments }),
        })
      )
      expect(
        jest
          .mocked(deps.appendAudit)
          .mock.calls.filter(([entry]) => entry.kind === "outbound.drafted")
      ).toHaveLength(1)
    })

    it("queues every part when none needs a person", async () => {
      const { gateway, deps } = gatewayWith({
        planDelivery: jest.fn(async () => ({
          action: "send" as const,
          provenance: { mode: "enforce" as const, plan: "allow" as const },
          authorizedBy: { authority: "policy-default" as const },
        })),
      })
      await gateway.enqueueAnswer([part("text", "answer:part:0"), part("file", "answer:file:0")])
      expect(deps.persistMany).toHaveBeenCalledTimes(1)
      expect(deps.createDraft).not.toHaveBeenCalled()
    })
  })

  it("writes a shadow receipt for a delivery it still queues", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(async () => ({
        action: "send" as const,
        provenance: { mode: "shadow" as const, plan: "allow" as const },
        receipt: receipt("delivery:5"),
      })),
    })

    await expect(gateway.enqueueAuthorized(input("workflow"))).resolves.toMatchObject({
      kind: "queued",
    })
    expect(deps.persistOne).toHaveBeenCalledWith(
      expect.objectContaining({ receipt: expect.objectContaining({ id: "delivery:5" }) })
    )
    expect(deps.recordReceipt).not.toHaveBeenCalled()
  })

  it("keeps draft receipt projection best-effort after the draft is created", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const { gateway } = gatewayWith({
      planDelivery: jest.fn(async () => ({
        action: "draft" as const,
        draftSessionId: "workflow:w1",
        receipt: receipt("delivery:6"),
      })),
      recordReceipt: jest.fn(async () => {
        throw new Error("disk full")
      }),
    })

    await expect(gateway.enqueueAuthorized(input("workflow"))).resolves.toMatchObject({
      kind: "drafted",
    })
    warn.mockRestore()
  })

  it("validates an automated batch before one durable bulk write", async () => {
    const piiGate = jest.fn(() => true)
    const { gateway, deps } = gatewayWith({ piiGate })
    const values = [input("workflow"), { ...input("workflow"), conversationKey: "slack:a:C2" }]

    const rows = await gateway.enqueueMany(values)

    expect(rows).toHaveLength(2)
    expect(piiGate).toHaveBeenCalledTimes(2)
    expect(deps.persistMany).toHaveBeenCalledTimes(1)
    expect(deps.persistMany).toHaveBeenCalledWith(
      values.map(({ authorization, personalContext: _personalContext, ...rest }) => ({
        ...rest,
        personalSourceContext: expect.objectContaining({
          ..._personalContext,
          receiptAttemptId: expect.any(String),
        }),
        authorizationProvenance: {
          schemaVersion: 1,
          mode: "shadow",
          plan: "allow",
          policyVersion: "adr-0239.delivery.v1",
          plannedAt: 1_000,
          authorization,
        },
      }))
    )
  })

  it("bounds provenance audit writes for a large batch", async () => {
    let active = 0
    let maxActive = 0
    const values = Array.from({ length: 40 }, (_, index) => ({
      ...input("workflow"),
      conversationKey: `slack:adapter-1:C${index}`,
    }))
    const { gateway } = gatewayWith({
      appendAudit: async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Promise.resolve()
        active -= 1
      },
    })

    await gateway.enqueueMany(values)

    expect(maxActive).toBeLessThanOrEqual(16)
  })

  it("uses direct adapter send only for an explicit diagnostic", async () => {
    const send = jest.fn(async () => ({ ok: true, platformMessageId: "remote-1" }))
    const adapter = { id: "adapter-1", send } as unknown as PlatformAdapter
    const { gateway } = gatewayWith({ getAdapter: () => adapter })
    const request = input("manual").request

    await expect(gateway.sendDiagnostic("adapter-1", request)).resolves.toEqual({
      ok: true,
      platformMessageId: "remote-1",
    })
    expect(send).toHaveBeenCalledWith(request)
    await gateway.sendDiagnostic("adapter-1", request, LOCAL_PERSON_RUN)
    expect(send).toHaveBeenLastCalledWith(request, { localAuthorization: LOCAL_PERSON_RUN })
  })

  it("returns the existing structured error when a diagnostic adapter is absent", async () => {
    const { gateway } = gatewayWith({ getAdapter: () => undefined })

    await expect(gateway.sendDiagnostic("missing", input("manual").request)).resolves.toEqual({
      ok: false,
      error: { code: "adapter_not_found", message: "missing", retryable: false },
    })
  })
})

describe("ConnectorDeliveryGateway.sendNow (ADR-0239)", () => {
  const plugin: OutboundAuthorization = { kind: "plugin", pluginId: "p1" }
  const immediate = (extra: Record<string, unknown> = {}) => ({
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapterId: "adapter-1",
    conversationKey: "slack:adapter-1:C1",
    segments: [{ type: "text" as const, text: "hello" }],
    idempotencyKey: "idem-1",
    source: "plugin" as const,
    authorization: plugin,
    auditKind: "delivery.stream_authorized" as const,
    auditFields: { pluginId: "p1" },
    ...extra,
  })

  it("plans it as a delivery that cannot wait, then sends and audits it", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(async (): Promise<DeliveryDecision> => ({
        action: "send",
        provenance: { mode: "shadow", plan: "allow" },
        authorizedBy: { authority: "policy-rule", receiptId: "r1", grantScope: "policy" },
        receipt: receipt("r1"),
      })),
    })
    const send = jest.fn(async () => ({ ok: true, platformMessageId: "m1" }))

    await expect(gateway.sendNow(immediate(), send)).resolves.toEqual({
      ok: true,
      platformMessageId: "m1",
    })
    expect(deps.planDelivery).toHaveBeenCalledWith({
      adapterId: "adapter-1",
      conversationKey: "slack:adapter-1:C1",
      source: "plugin",
      authorization: plugin,
      immediate: true,
      personalContext: expect.objectContaining({
        hostOrigin: "fixed-notice",
        receiptAttemptId: expect.any(String),
      }),
      payload: immediate().segments,
      canNarrowPersonal: false,
    })
    expect(deps.recordReceipt).toHaveBeenCalledWith(receipt("r1"))
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "delivery.stream_authorized",
        conversationKey: "slack:adapter-1:C1",
        idempotencyKey: "idem-1",
        fields: {
          pluginId: "p1",
          source: "plugin",
          governed: true,
          outcome: "succeeded",
          authority: "policy-rule",
          receiptId: "r1",
        },
      })
    )
  })

  it("plans a request with no conversation as one with an unknown recipient", async () => {
    const { gateway, deps } = gatewayWith()
    await gateway.sendNow(immediate({ conversationKey: undefined }), async () => ({ ok: true }))
    expect(deps.planDelivery).toHaveBeenCalledWith(expect.objectContaining({ conversationKey: "" }))
  })

  it("returns a refusal as a failed result and never sends", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(async (): Promise<DeliveryDecision> => ({
        action: "deny",
        reason: "unapproved",
        receipt: receipt("r2"),
      })),
    })
    const send = jest.fn(async () => ({ ok: true }))

    const result = await gateway.sendNow(immediate(), send)
    expect(result).toEqual({
      ok: false,
      error: {
        code: CONNECTOR_DELIVERY_DENIED_CODE,
        message: new ConnectorDeliveryDeniedError("plugin", "unapproved").message,
        retryable: false,
      },
    })
    expect(result.error?.message).toMatch(/cannot wait for a person/)
    expect(send).not.toHaveBeenCalled()
    expect(deps.recordReceipt).toHaveBeenCalledWith(receipt("r2"))
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "outbound.denied",
        fields: expect.objectContaining({ receiptId: "r2", reason: "unapproved" }),
      })
    )
  })

  it("PII-gates what it sends, but not a forward, which sends nothing new", async () => {
    const { gateway } = gatewayWith({ piiGate: () => false })
    const send = jest.fn(async () => ({ ok: true }))
    await expect(gateway.sendNow(immediate(), send)).rejects.toBeInstanceOf(
      ConnectorDeliveryPiiError
    )
    expect(send).not.toHaveBeenCalled()
    await expect(
      gateway.sendNow(
        immediate({ segments: undefined, auditKind: "delivery.forward_direct" }),
        send
      )
    ).resolves.toEqual({ ok: true })
  })

  it("audits a failed send with its error code", async () => {
    const { gateway, deps } = gatewayWith()
    await gateway.sendNow(immediate(), async () => ({
      ok: false,
      error: { code: "platform_4xx", message: "no", retryable: false },
    }))
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "delivery.stream_authorized",
        reason: "platform_4xx",
        fields: expect.objectContaining({ outcome: "failed" }),
      })
    )
  })
})

describe("ConnectorDeliveryGateway.streamUnplanned (ADR-0239)", () => {
  const frame = (conversationRef: unknown = { chatId: "c1", reqId: "r1" }) => ({
    personalContext: explicitHostPersonalSinkContext("fixed-notice"),
    adapterId: "bot-a",
    conversationRef,
    source: "plugin" as const,
    ownerRef: "plugin:p1",
    auditFields: { pluginId: "p1" },
  })

  it("does not stream under enforcement, and records nothing", async () => {
    const stream = jest.fn(async () => true)
    const { gateway, deps } = gatewayWith({
      planStream: jest.fn(async () => ({ stream: false })),
    })
    await expect(gateway.streamUnplanned(frame(), stream)).resolves.toBe(false)
    expect(stream).not.toHaveBeenCalled()
    expect(deps.recordReceipt).not.toHaveBeenCalled()
    expect(deps.planStream).toHaveBeenCalledWith({
      personalContext: explicitHostPersonalSinkContext("fixed-notice"),
      payload: undefined,
      adapterId: "bot-a",
      ownerRef: "plugin:p1",
      source: "plugin",
    })
  })

  it("fails closed when planning fails", async () => {
    const stream = jest.fn(async () => true)
    const { gateway } = gatewayWith({
      planStream: async () => {
        throw new Error("settings unavailable")
      },
    })
    await expect(gateway.streamUnplanned(frame(), stream)).resolves.toBe(false)
    expect(stream).not.toHaveBeenCalled()
  })

  it("records a shadow stream once, on its first frame", async () => {
    let now = 1_000
    const stream = jest.fn(async () => true)
    const { gateway, deps } = gatewayWith({ now: () => now })

    await expect(gateway.streamUnplanned(frame(), stream)).resolves.toBe(true)
    now += UNPLANNED_STREAM_IDLE_MS - 1
    // The same reference with its keys in another order is the same stream.
    await gateway.streamUnplanned(frame({ reqId: "r1", chatId: "c1" }), stream)
    now += UNPLANNED_STREAM_IDLE_MS - 1
    await gateway.streamUnplanned(frame(), stream)

    expect(stream).toHaveBeenCalledTimes(3)
    expect(deps.recordReceipt).toHaveBeenCalledTimes(1)
    expect(deps.recordReceipt).toHaveBeenCalledWith(receipt("stream-r"))
    expect(deps.appendAudit).toHaveBeenCalledTimes(1)
    expect(deps.appendAudit).toHaveBeenCalledWith({
      adapterId: "bot-a",
      kind: "delivery.stream_unplanned",
      at: 1_000,
      fields: { pluginId: "p1", source: "plugin", governed: false, receiptId: "stream-r" },
    })
  })

  it("records a new stream after a pause, and each reference on its own", async () => {
    let now = 1_000
    const { gateway, deps } = gatewayWith({ now: () => now })
    const stream = async () => true

    await gateway.streamUnplanned(frame(), stream)
    await gateway.streamUnplanned(frame({ chatId: "c2", reqId: "r2" }), stream)
    expect(deps.recordReceipt).toHaveBeenCalledTimes(2)
    now += UNPLANNED_STREAM_IDLE_MS
    await gateway.streamUnplanned(frame(), stream)
    expect(deps.recordReceipt).toHaveBeenCalledTimes(3)
  })

  it("streams even when its record cannot be written", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const stream = jest.fn(async () => true)
    const { gateway } = gatewayWith({
      recordReceipt: jest.fn(async () => {
        throw new Error("db closed")
      }),
      appendAudit: jest.fn(async () => {
        throw new Error("db closed")
      }),
    })
    await expect(gateway.streamUnplanned(frame(), stream)).resolves.toBe(true)
    expect(stream).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("returns the adapter's own answer", async () => {
    const { gateway } = gatewayWith()
    await expect(gateway.streamUnplanned(frame(), async () => false)).resolves.toBe(false)
  })
})

describe("forwardConversationKey", () => {
  it("reads a key of the adapter, or a bare chat id on its platform", () => {
    expect(forwardConversationKey("bot-a", "lark", "lark:bot-a:oc_2")).toBe("lark:bot-a:oc_2")
    expect(forwardConversationKey("bot-a", "lark", " oc_3 ")).toBe("lark:bot-a:oc_3")
  })

  it("names nothing for another bot's key, a malformed one, or an unknown platform", () => {
    expect(forwardConversationKey("bot-a", "lark", "lark:bot-b:oc_2")).toBeUndefined()
    expect(forwardConversationKey("bot-a", "lark", "lark:")).toBeUndefined()
    expect(forwardConversationKey("bot-a", undefined, "oc_3")).toBeUndefined()
    expect(forwardConversationKey("bot-a", "lark", "  ")).toBeUndefined()
  })
})

describe("ConnectorDeliveryGateway.forward (ADR-0239)", () => {
  const larkAdapter = { id: "bot-a", meta: { type: "lark" } } as unknown as PlatformAdapter
  const input = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapterId: "bot-a",
    forward: { messageId: "om_1", target: "oc_2" },
    source: "plugin" as const,
    authorization: { kind: "plugin", pluginId: "p1" } as OutboundAuthorization,
    auditFields: { pluginId: "p1" },
  }

  it("plans the forward as a delivery to its target, then forwards", async () => {
    const forward = jest.fn(async () => ({ ok: true, platformMessageId: "om_f" }))
    const { gateway, deps } = gatewayWith({ getAdapter: () => larkAdapter, forward })

    await expect(gateway.forward(input)).resolves.toEqual({ ok: true, platformMessageId: "om_f" })
    expect(deps.planDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ conversationKey: "lark:bot-a:oc_2", immediate: true })
    )
    expect(forward).toHaveBeenCalledWith("bot-a", input.forward)
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "delivery.forward_direct" })
    )
  })

  it("never forwards what the policy refused", async () => {
    const forward = jest.fn(async () => ({ ok: true }))
    const { gateway } = gatewayWith({
      getAdapter: () => larkAdapter,
      forward,
      planDelivery: jest.fn(async (): Promise<DeliveryDecision> => ({
        action: "deny",
        reason: "unapproved",
        receipt: receipt("r3"),
      })),
    })
    await expect(gateway.forward(input)).resolves.toMatchObject({
      ok: false,
      error: { code: CONNECTOR_DELIVERY_DENIED_CODE },
    })
    expect(forward).not.toHaveBeenCalled()
  })
})

describe("ConnectorDeliveryGateway.urgent (ADR-0239)", () => {
  const input = {
    personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
    adapterId: "bot-a",
    messageId: "om_1",
    userIds: ["ou_a", " ou_b "],
    via: "sms" as const,
    conversationKey: "lark:bot-a:oc_1",
    source: "plugin" as const,
    authorization: { kind: "plugin", pluginId: "p1" } as OutboundAuthorization,
    auditFields: { pluginId: "p1" },
  }

  it("plans the push as an immediate delivery to each person, then pushes", async () => {
    const { gateway, deps } = gatewayWith()

    await expect(gateway.urgent(input)).resolves.toEqual({ ok: true })
    expect(deps.planDelivery).toHaveBeenCalledWith({
      adapterId: "bot-a",
      conversationKey: "lark:bot-a:oc_1",
      source: "plugin",
      authorization: input.authorization,
      immediate: true,
      personalContext: expect.objectContaining({
        hostOrigin: "fixed-notice",
        receiptAttemptId: expect.any(String),
      }),
      payload: undefined,
      canNarrowPersonal: false,
      recipients: [personTarget("bot-a", "ou_a"), personTarget("bot-a", "ou_b")],
    })
    expect(deps.sendUrgent).toHaveBeenCalledWith("bot-a", "om_1", ["ou_a", "ou_b"], "sms")
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "delivery.urgent_direct",
        conversationKey: "lark:bot-a:oc_1",
        fields: expect.objectContaining({
          pluginId: "p1",
          messageId: "om_1",
          recipientCount: 2,
          via: "sms",
          governed: true,
          outcome: "succeeded",
        }),
      })
    )
  })

  it("plans a blank user id as an unknown recipient", async () => {
    const { gateway, deps } = gatewayWith()
    await gateway.urgent({ ...input, userIds: [" "], conversationKey: undefined })
    expect(deps.planDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "",
        recipients: [{ kind: "unknown", channel: "bot-a", recipient: "*" }],
      })
    )
  })

  it("notifies nobody when the policy refuses it", async () => {
    const { gateway, deps } = gatewayWith({
      planDelivery: jest.fn(async (): Promise<DeliveryDecision> => ({
        action: "deny",
        reason: "unapproved",
        receipt: receipt("r4"),
      })),
    })
    await expect(gateway.urgent(input)).resolves.toMatchObject({
      ok: false,
      error: { code: CONNECTOR_DELIVERY_DENIED_CODE, retryable: false },
    })
    expect(deps.sendUrgent).not.toHaveBeenCalled()
    expect(deps.recordReceipt).toHaveBeenCalledWith(receipt("r4"))
  })

  it("reports a failed push in its audit row", async () => {
    const { gateway, deps } = gatewayWith({
      sendUrgent: jest.fn(async () => ({
        ok: false,
        error: { code: "platform_error", message: "scope", retryable: false },
      })),
    })
    await expect(gateway.urgent(input)).resolves.toMatchObject({ ok: false })
    expect(deps.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "delivery.urgent_direct",
        reason: "platform_error",
        fields: expect.objectContaining({ outcome: "failed" }),
      })
    )
  })
})

it("cancels a voice delivery while planning and keeps the signal outside the durable payload", async () => {
  const controller = new AbortController()
  const { gateway, deps } = gatewayWith({
    planDelivery: jest.fn(async () => {
      controller.abort()
      return {
        action: "send" as const,
        provenance: { mode: "shadow" as const, plan: "allow" as const },
      }
    }),
  })
  await expect(
    gateway.enqueueAuthorized(input("skill"), { signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(deps.persistOne).not.toHaveBeenCalled()
  expect(deps.createDraft).not.toHaveBeenCalled()
  const next = gatewayWith()
  const signal = new AbortController().signal
  await next.gateway.enqueueAuthorized(input("skill"), { signal })
  expect(next.deps.persistOne).toHaveBeenCalledWith(expect.not.objectContaining({ signal }), {
    signal,
  })
})

describe("gateway atomic authorization provenance", () => {
  const makeGateway = (
    settings: object = { agentPermissions: { outboundAuthorization: "shadow" } }
  ) =>
    new ConnectorDeliveryGateway({
      planDelivery: (value) =>
        planDelivery(value, {
          settings: () => settings,
          configuredGrants: async () => [],
          listAuthKeys: async () => [],
        }),
      now: () => 2_000,
    })

  it("holds an unattended delivery as a draft by default when outboundAuthorization is unset (F2)", async () => {
    const result = await makeGateway({}).enqueueAuthorized(input("workflow"))
    expect(result.kind).toBe("drafted")
    expect(await getDb().outboundQueue.count()).toBe(0)
    expect(await getDb().connectorDrafts.count()).toBe(1)
  })

  it("persists a shadow draft decision and the caller authorization with its receipt", async () => {
    const result = await makeGateway().enqueueAuthorized(input("workflow"))
    const row = queuedJob(result)!
    expect(row.authorizationProvenance).toEqual({
      schemaVersion: 1,
      mode: "shadow",
      plan: "draft",
      policyVersion: "adr-0239.delivery.v1",
      plannedAt: 2_000,
      receiptId: expect.any(String),
      authorization: unattended,
    })
    expect(
      await getDb().actionReviewReceipts.get(row.authorizationProvenance!.receiptId!)
    ).toMatchObject({
      request: expect.objectContaining({ plan: { outcome: "draft", enforced: false } }),
    })
  })

  it("does not leave an outbound row or wake on receipt-write failure", async () => {
    const wake = jest.fn()
    const unsubscribe = subscribeOutboundEnqueued(wake)
    const fail = () => {
      throw new Error("receipt disk full")
    }
    getDb().actionReviewReceipts.hook("creating", fail)
    try {
      await expect(makeGateway().enqueueAuthorized(input("workflow"))).rejects.toThrow(
        "receipt disk full"
      )
      expect(await getDb().outboundQueue.count()).toBe(0)
      expect(wake).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      getDb().actionReviewReceipts.hook("creating").unsubscribe(fail)
    }
  })

  it.each(["manual", "draft-approved"] as const)("records %s as exempt", async (source) => {
    const row = queuedJob(await makeGateway().enqueueAuthorized(input(source)))!
    expect(row.authorizationProvenance).toEqual({
      schemaVersion: 1,
      mode: "shadow",
      plan: "exempt",
      policyVersion: "adr-0239.delivery.v1",
      plannedAt: 2_000,
    })
  })

  it("records an allowed in-thread send", async () => {
    const value = input("ai-run", {
      kind: "origin-reply",
      inboundConversationKey: "slack:adapter-1:C1",
    })
    const row = queuedJob(await makeGateway().enqueueAuthorized(value))!
    expect(row.authorizationProvenance).toMatchObject({
      mode: "shadow",
      plan: "allow",
      authorization: value.authorization,
    })
  })
})

it("forwards opaque Host execution proof outside the cloned request", async () => {
  const { gateway, deps } = gatewayWith()
  const executionContext = { sessionId: "s", localAuthorization: LOCAL_PERSON_RUN } as const
  await gateway.enqueue(input("manual") as InThreadEnqueueInput, { executionContext })
  expect(deps.persistOne).toHaveBeenCalledWith(expect.any(Object), { executionContext })
  expect(jest.mocked(deps.persistOne).mock.calls[0][0]).not.toHaveProperty("executionContext")
})

it("aborts enqueueAuthorized before persisting when signal aborts during delivery planning (F17)", async () => {
  const controller = new AbortController()
  const { gateway, deps } = gatewayWith({
    planDelivery: jest.fn(async () => {
      controller.abort("cancelled")
      return {
        action: "send" as const,
        provenance: { mode: "shadow" as const, plan: "allow" as const },
      }
    }),
  })
  await expect(
    gateway.enqueueAuthorized(input("skill"), { signal: controller.signal })
  ).rejects.toBe("cancelled")
  expect(deps.persistOne).not.toHaveBeenCalled()
})
