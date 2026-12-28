const mockOwnsRuntime = jest.fn(() => true)
const mockUpdateSection = jest.fn(async () => undefined)
const mockApprove = jest.fn(async () => ({ draftId: "d1", alreadyApproved: false }))
const mockReject = jest.fn(async () => undefined)
const mockSendReply = jest.fn(async () => ({ jobId: "j1", messageId: "m1", reused: false }))
const mockMutateInstance = jest.fn(async () => ({ ok: true }))
const mockApplyMutation = jest.fn(async () => ({ conversationKey: "k" }))
const mockUpsert = jest.fn(async () => ({ conversationKey: "k", pinned: true }))

const mockEarlier = jest.fn(async (..._args: unknown[]) => ({
  status: "loaded",
  inserted: 2,
  more: false,
}))
const mockMissed = jest.fn(async (..._args: unknown[]) => ({ status: "failed" }))
const mockDismissMissed = jest.fn(async (..._args: unknown[]) => undefined)
const mockHistoryState = jest.fn(async (..._args: unknown[]) => ({ missed: "readable" }))
const mockDecideDelivery = jest.fn(async (..._args: unknown[]) => true)
const mockDismissFollowUp = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./history-load", () => ({
  loadEarlierMessages: (...a: unknown[]) => mockEarlier(...a),
  loadMissedMessages: (...a: unknown[]) => mockMissed(...a),
  dismissMissedMessages: (...a: unknown[]) => mockDismissMissed(...a),
  readConversationHistoryState: (...a: unknown[]) => mockHistoryState(...a),
}))
jest.mock("./outbound-decisions", () => ({
  decideUnknownDelivery: (...a: unknown[]) => mockDecideDelivery(...a),
}))
jest.mock("./draft-follow-up", () => ({ hasUnfinishedFollowUp: () => true }))
jest.mock("./bootstrap/install-connector-runtime", () => ({
  isConnectorRuntimeOwnedHere: () => mockOwnsRuntime(),
}))
jest.mock("@/lib/db/adapter-instances", () => ({
  updateAdapterConfigSection: (...a: unknown[]) => mockUpdateSection(...(a as [])),
}))
jest.mock("@/lib/db/conversation-overrides", () => ({
  upsertByConversationKey: (...a: unknown[]) => mockUpsert(...(a as [])),
}))
jest.mock("./inbox-writes/local", () => ({
  approveDraftLocally: (...a: unknown[]) => mockApprove(...(a as [])),
  rejectDraftLocally: (...a: unknown[]) => mockReject(...(a as [])),
  sendManualReplyLocally: (...a: unknown[]) => mockSendReply(...(a as [])),
  retryDraftFollowUpLocally: async () => ({ id: "d" }),
  dismissDraftFollowUpLocally: (...a: unknown[]) => mockDismissFollowUp(...a),
  parseManualReplyMessageMetadata: () => undefined,
}))
jest.mock("./inbox-writes/override-mutation", () => ({
  isConversationOverrideMutation: (m: unknown) => (m as { kind?: string })?.kind === "patch",
  applyConversationOverrideMutation: (...a: unknown[]) => mockApplyMutation(...(a as [])),
}))
jest.mock("./instance-transfer", () => ({
  mutateAdapterInstanceOnHost: (...a: unknown[]) => mockMutateInstance(...(a as [])),
}))

import { hostWriteCommands } from "./host-writes"

const context = { partition: false }

beforeEach(() => {
  jest.clearAllMocks()
  mockOwnsRuntime.mockReturnValue(true)
})

describe("connectors host write commands", () => {
  it("answers exactly the commands the manifest declares", async () => {
    const { default: connectors } = await import("./module")
    expect(Object.keys(hostWriteCommands).sort()).toEqual(
      [...connectors.hostWriteCommands!.commands].sort()
    )
  })

  it("approves a draft with the edited segments, behind the runtime ownership check", async () => {
    const segments = [{ type: "text", text: "edited" }]
    await expect(
      hostWriteCommands.connector_approve_draft!({ draftId: "d1", segments }, context)
    ).resolves.toEqual({ draftId: "d1", alreadyApproved: false })
    expect(mockApprove).toHaveBeenCalledWith("d1", { segments })
    await expect(
      hostWriteCommands.connector_approve_draft!({ draftId: "d1", segments: "x" }, context)
    ).rejects.toThrow("connector_approve_draft.segments must be an array when present")
  })

  it("refuses an Inbox write in a process that does not own the runtime, with a retryable message", async () => {
    mockOwnsRuntime.mockReturnValue(false)
    await expect(
      hostWriteCommands.connector_reject_draft!({ draftId: "d1" }, context)
    ).rejects.toThrow(
      "connector_runtime_not_owner: connector_reject_draft reached a process that does not own the connector runtime; retry"
    )
    expect(mockReject).not.toHaveBeenCalled()
  })

  it("requires an idempotency key on a relayed reply", async () => {
    await expect(
      hostWriteCommands.connector_enqueue_outbound!(
        {
          adapterId: "a",
          conversationKey: "k",
          sessionId: "s",
          request: { segments: [], conversationRef: {} },
        },
        context
      )
    ).rejects.toThrow("connector_enqueue_outbound.request.metadata.idempotencyKey is required")
    expect(mockSendReply).not.toHaveBeenCalled()
  })

  it("applies an override mutation attributed to the caller device, or a legacy upsert", async () => {
    const mutation = { kind: "patch", conversationKey: "k", patch: {} }
    await expect(
      hostWriteCommands.conversation_overrides_update!(
        { mutation, callerDeviceId: "dev-1" },
        context
      )
    ).resolves.toEqual({ override: { conversationKey: "k" } })
    expect(mockApplyMutation).toHaveBeenCalledWith(mutation, { deviceId: "dev-1" })
    await expect(
      hostWriteCommands.conversation_overrides_update!({ mutation: { kind: "?" } }, context)
    ).rejects.toThrow("conversation_overrides_update.mutation is malformed")
    await expect(
      hostWriteCommands.conversation_overrides_update!(
        { input: { conversationKey: "k", pinned: true } },
        context
      )
    ).resolves.toEqual({ override: { conversationKey: "k", pinned: true } })
  })

  it("hands an adapter instance mutation to the instance transfer", async () => {
    await expect(
      hostWriteCommands.adapter_instance_mutate!({ kind: "import" }, context)
    ).resolves.toEqual({ ok: true })
    expect(mockMutateInstance).toHaveBeenCalledWith({ kind: "import" })
  })

  it("writes each relayed policy section from the mobile source", async () => {
    await hostWriteCommands.adapter_update_policy!({ id: "ad1", muted: true }, context)
    expect(mockUpdateSection).toHaveBeenCalledWith(
      "ad1",
      expect.any(String),
      expect.objectContaining({ muted: true }),
      "mobile"
    )
    await expect(
      hostWriteCommands.adapter_update_policy!({ muted: true }, context)
    ).rejects.toThrow(/adapter_update_policy.id is required/)
  })
})

const mockJob = {
  id: "job",
  status: "recovery_required",
  conversationKey: "room",
  updatedAt: 8,
  adapterId: "a",
  sourceMessageId: "m",
  event: { plainText: "secret" },
}
let mockHandOffs: unknown[] = []
const mockDecideHandOff = jest.fn(async (..._args: unknown[]) => true)
const mockRetry = jest.fn(async () => true)
const mockResume = jest.fn(async () => ({}))
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    workflows: { bulkGet: async () => [{ name: "Ticket" }] },
    connectorInboundJobs: {
      where: () => ({
        equals: (key: string) => ({
          toArray: async () => (key === "recovery_required" ? [mockJob] : []),
        }),
      }),
    },
  }),
}))
const mockDismiss = jest.fn(async (..._args: unknown[]) => true)
jest.mock("@/lib/db/connector-inbound-jobs", () => ({
  conversationInboundJobs: (key: string, status: string) => ({
    toArray: async () => (key === "room" && status === "recovery_required" ? [mockJob] : []),
  }),
  listFailedWorkflowHandOffs: async () => mockHandOffs,
  decideFailedWorkflowHandOff: (...args: unknown[]) => mockDecideHandOff(...args),
  retryConnectorInboundJobFromStart: (...args: unknown[]) => mockRetry(...(args as [])),
  dismissConnectorInboundJobRecovery: (...args: unknown[]) => mockDismiss(...args),
}))
const mockResumeRun = jest.fn()
jest.mock("@/lib/ai/agent/recovery/reconcile-crashed-runs", () => ({
  resumeCrashedAgentRun: (...args: unknown[]) => mockResumeRun(...args),
}))
jest.mock("./bus", () => ({ getBus: () => ({ resumeInboundJob: mockResume }) }))

it("discloses only the recovery summary and resolves a confirmed current job on its Host", async () => {
  const read = hostWriteCommands.connector_inbound_recovery_get!
  const resolve = hostWriteCommands.connector_inbound_recovery_resolve!
  await expect(read({}, context)).rejects.toThrow()
  expect(await read({ all: true }, context)).toEqual({
    jobs: [{ id: "job", sourceMessageId: "m", conversationKey: "room", updatedAt: 8 }],
  })
  expect(await read({ conversationKey: "room" }, context)).toEqual({
    jobs: [{ id: "job", sourceMessageId: "m", conversationKey: "room", updatedAt: 8 }],
  })
  const args = {
    id: "job",
    action: "retry",
    conversationKey: "room",
    updatedAt: 8,
    callerDeviceId: "phone",
  }
  await expect(resolve(args, context)).rejects.toThrow(/confirmed/)
  await expect(resolve({ ...args, confirmed: true, updatedAt: 7 }, context)).resolves.toEqual({
    changed: false,
    reason: "inbound-job-not-recoverable",
  })
  expect(mockRetry).not.toHaveBeenCalled()
  await expect(resolve({ ...args, confirmed: true }, context)).resolves.toEqual({ changed: true })
  expect(mockRetry).toHaveBeenCalledWith("job", {
    confirmed: true,
    expectedUpdatedAt: 8,
    audit: { callerDeviceId: "phone" },
  })
  expect(mockResume).toHaveBeenCalledTimes(1)
  expect(mockResume).toHaveBeenCalledWith("job")
})

it("lists and settles workflows a message could not start, bound to the failure seen", async () => {
  const read = hostWriteCommands.connector_inbound_recovery_get!
  const resolve = hostWriteCommands.connector_inbound_recovery_resolve!
  mockHandOffs = [
    {
      ...mockJob,
      automationFanOut: { state: "failed", failedAt: 5, failedWorkflows: { "wf:n": "wf" } },
    },
  ]
  try {
    const { jobs } = (await read({ conversationKey: "room" }, context)) as { jobs: unknown[] }
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({ id: "workflows:job", updatedAt: 5, workflows: ["Ticket"] })
    const args = {
      id: "workflows:job",
      action: "dismiss",
      conversationKey: "room",
      updatedAt: 5,
      callerDeviceId: "phone",
    }
    await expect(resolve({ ...args, updatedAt: 4 }, context)).resolves.toMatchObject({
      changed: false,
    })
    await expect(resolve({ ...args, conversationKey: "else" }, context)).resolves.toMatchObject({
      changed: false,
    })
    expect(mockDecideHandOff).not.toHaveBeenCalled()
    await expect(resolve(args, context)).resolves.toEqual({ changed: true })
    expect(mockDecideHandOff).toHaveBeenCalledWith("job", "dismiss", {
      failedAt: 5,
      audit: { callerDeviceId: "phone" },
    })
    expect(mockDismiss).not.toHaveBeenCalled()
  } finally {
    mockHandOffs = []
  }
})

it("answers a refused continuation with its reason and runs nothing", async () => {
  mockResume.mockClear()
  const resolve = hostWriteCommands.connector_inbound_recovery_resolve!
  const args = { id: "job", action: "continue", conversationKey: "room", updatedAt: 8 }
  mockResumeRun.mockResolvedValueOnce({ resumed: false, reason: "missing-recovery-anchor" })
  await expect(resolve(args, context)).resolves.toEqual({
    changed: false,
    reason: "missing-recovery-anchor",
  })
  expect(mockResume).not.toHaveBeenCalled()

  mockResumeRun.mockResolvedValueOnce({ resumed: true, inboundJobId: "job" })
  await expect(resolve(args, context)).resolves.toEqual({ changed: true })
  expect(mockResume).toHaveBeenCalledWith("job")
})

it("abandons only the revision the caller saw, and reports a failure instead of success", async () => {
  mockResume.mockClear()
  const resolve = hostWriteCommands.connector_inbound_recovery_resolve!
  const args = {
    id: "job",
    action: "dismiss",
    conversationKey: "room",
    updatedAt: 8,
    callerDeviceId: "phone",
  }
  const refused = { changed: false, reason: "inbound-job-not-recoverable" }

  await expect(resolve({ ...args, updatedAt: 7 }, context)).resolves.toEqual(refused)
  expect(mockDismiss).not.toHaveBeenCalled()

  await expect(resolve(args, context)).resolves.toEqual({ changed: true })
  expect(mockDismiss).toHaveBeenCalledWith("job", {
    expectedUpdatedAt: 8,
    audit: { callerDeviceId: "phone" },
  })

  // Decided elsewhere between the read above and the write.
  mockDismiss.mockResolvedValueOnce(false)
  await expect(resolve(args, context)).resolves.toEqual(refused)

  mockDismiss.mockRejectedValueOnce(new Error("disk full"))
  await expect(resolve(args, context)).rejects.toThrow("disk full")
  expect(mockResume).not.toHaveBeenCalled()
})

describe("reading a conversation back for a paired device (G08)", () => {
  const scope = { conversationKey: "lark:bot:room", adapterId: "bot" }

  it("reads only on the device that runs the bots, and answers before the caller gives up", async () => {
    const load = hostWriteCommands.connector_history_load!
    mockOwnsRuntime.mockReturnValue(false)
    await expect(load({ ...scope, action: "earlier" }, context)).rejects.toThrow()
    mockOwnsRuntime.mockReturnValue(true)

    const before = Date.now()
    await expect(
      load({ ...scope, sessionId: "chat", action: "earlier", resume: "p1" }, context)
    ).resolves.toEqual({ status: "loaded", inserted: 2, more: false })
    const [asked, resume] = mockEarlier.mock.lastCall as unknown as [{ until: number }, string]
    expect(asked).toEqual({ ...scope, sessionId: "chat", until: expect.any(Number) })
    expect(asked.until - before).toBeLessThan(25_000)
    expect(resume).toBe("p1")

    await load({ ...scope, action: "missed" }, context)
    expect(mockMissed).toHaveBeenCalledWith(expect.objectContaining(scope))
    await load({ ...scope, action: "dismiss" }, context)
    expect(mockDismissMissed).toHaveBeenCalledWith(expect.objectContaining(scope))
    await expect(load({ ...scope, action: "wipe" }, context)).rejects.toThrow("unknown")
    await expect(load({ action: "earlier" }, context)).rejects.toThrow("requires conversationKey")
  })

  it("tells what the conversation may be missing", async () => {
    await expect(hostWriteCommands.connector_history_get!(scope, context)).resolves.toEqual({
      state: { missed: "readable" },
    })
    expect(mockHistoryState).toHaveBeenCalledWith(scope)
  })
})

describe("settling what a Host left unfinished from a paired device (G01, A03)", () => {
  const settle = (payload: object) =>
    hostWriteCommands.connector_unfinished_resolve!(payload as Record<string, unknown>, context)

  it("takes the word on a message nobody knows the fate of", async () => {
    await expect(settle({ kind: "delivery", id: "j", decision: "delivered" })).resolves.toEqual({
      settled: true,
    })
    expect(mockDecideDelivery).toHaveBeenCalledWith("j", "delivered")
    mockDecideDelivery.mockResolvedValueOnce(false)
    await expect(settle({ kind: "delivery", id: "j", decision: "resend" })).resolves.toEqual({
      settled: false,
    })
  })

  it("carries on with a draft's steps, or drops them", async () => {
    await expect(settle({ kind: "follow_up", id: "d", decision: "retry" })).resolves.toEqual({
      settled: false,
    })
    await expect(settle({ kind: "follow_up", id: "d", decision: "dismiss" })).resolves.toEqual({
      settled: true,
    })
    expect(mockDismissFollowUp).toHaveBeenCalledWith("d")
  })

  it("refuses anything else, and does nothing away from the bots", async () => {
    await expect(settle({ kind: "delivery", id: "j", decision: "retry" })).rejects.toThrow()
    await expect(settle({ kind: "follow_up", id: "d", decision: "resend" })).rejects.toThrow()
    await expect(settle({ kind: "delivery", decision: "delivered" })).rejects.toThrow("id")
    mockOwnsRuntime.mockReturnValue(false)
    await expect(settle({ kind: "delivery", id: "j", decision: "delivered" })).rejects.toThrow()
  })
})
