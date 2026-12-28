/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"

// The delivery gateway runs the PII gate and adapter lookups; the unit under
// test only cares that it is called once per NON-replayed send, with the
// caller's idempotency key threaded into `request.metadata`.
jest.mock("@/lib/connectors/delivery-gateway", () => ({
  enqueueGoverned: jest.fn(),
}))
// The host publishes a coalesced invalidate after each write; assert the call,
// not the Tauri emit behind it.
jest.mock("@/lib/sync/host-invalidate", () => ({ publishSyncInvalidate: jest.fn() }))
const mockStartTeamRunFromIM = jest.fn()
jest.mock("@/lib/connectors/team-dispatch", () => ({
  ...jest.requireActual("@/lib/connectors/team-dispatch"),
  startTeamRunFromIM: (...args: unknown[]) => mockStartTeamRunFromIM(...args),
}))
const mockBootstrapConversation = jest.fn()
jest.mock("@/lib/connectors/conversation-bootstrap", () => ({
  ...jest.requireActual("@/lib/connectors/conversation-bootstrap"),
  bootstrapConversation: (...args: unknown[]) => mockBootstrapConversation(...args),
}))
const mockBusGetAdapter = jest.fn()
jest.mock("@/lib/connectors/bus", () => ({
  ...jest.requireActual("@/lib/connectors/bus"),
  getBus: () => ({ getAdapter: (...args: unknown[]) => mockBusGetAdapter(...args) }),
}))

import { enqueueGoverned } from "@/lib/connectors/delivery-gateway"
import { publishSyncInvalidate } from "@/lib/sync/host-invalidate"
import { getDb } from "@/lib/db/schema"
import { createDraft } from "@/lib/db/connector-drafts"
import { readForResolution, upsertByConversationKey } from "@/lib/db/conversation-overrides"
import {
  enqueueOutbound,
  markSent,
  type EnqueueInput,
  type OutboundEnqueueOptions,
} from "@/lib/db/outbound-jobs"
import type { ConnectorDraftRow } from "@/lib/db/connector-types"
import type { ConversationReference } from "@cognia/plugin-contract/types/connectors/event"

import {
  DraftApprovalConflictError,
  DraftDeliveryTargetMissingError,
  DraftExpiredError,
  DraftNotFoundError,
  parseManualReplyMessageMetadata,
  adapterIdOfConversationKey,
  approveDraftLocally,
  dismissDraftFollowUpLocally,
  draftApprovalIdempotencyKey,
  rejectDraftLocally,
  retryDraftFollowUpLocally,
  segmentsToMessageParts,
  sendManualReplyLocally,
} from "./local"

const enqueueMock = enqueueGoverned as jest.Mock
const invalidateMock = publishSyncInvalidate as jest.Mock

const ADAPTER = "tg-1"
const KEY = "telegram:tg-1:555"
const SESSION = "s-1"
const REF: ConversationReference = { platform: "telegram", adapterId: ADAPTER }

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.clearAllMocks()
  await restoreDb()
  // Exercise the real atomic draft / transcript commit. The gateway fixtures
  // below supply synthetic run IDs, so admission is tested separately.
  enqueueMock.mockImplementation((input: EnqueueInput, options: OutboundEnqueueOptions) =>
    enqueueOutbound(input, { draftApproval: options.draftApproval, slaReply: options.slaReply })
  )
})

describe("segmentsToMessageParts", () => {
  it("renders every segment kind the composer can produce", () => {
    expect(
      segmentsToMessageParts([
        { type: "text", text: "hello" },
        { type: "markdown", md: "**bold**" },
        { type: "image", url: "https://x/i.png" },
        {
          type: "file",
          name: "report.pdf",
          url: "https://x/f",
          mimeType: "application/pdf",
          sizeBytes: 12,
        },
      ])
    ).toEqual([
      { type: "text", text: "hello" },
      { type: "text", text: "**bold**" },
      { type: "file", url: "https://x/i.png", mediaType: "image/png" },
      { type: "file", url: "https://x/f", mediaType: "application/pdf", filename: "report.pdf" },
    ])
  })

  it("drops empty text rather than emitting blank parts", () => {
    expect(segmentsToMessageParts([{ type: "text", text: "" }])).toEqual([])
  })
})

describe("adapterIdOfConversationKey", () => {
  it("parses a key and degrades to undefined on garbage", () => {
    expect(adapterIdOfConversationKey(KEY)).toBe(ADAPTER)
    expect(adapterIdOfConversationKey("not-a-key")).toBeUndefined()
  })
})

describe("sendManualReplyLocally", () => {
  const input = {
    adapterId: ADAPTER,
    conversationKey: KEY,
    sessionId: SESSION,
    conversationRef: REF,
    segments: [{ type: "text" as const, text: "on it" }],
    idempotencyKey: "idem-1",
  }

  it("attributes a typed reply to the inbound occurrence seen at enqueue", async () => {
    await getDb().conversationOverrides.put({
      id: "due",
      conversationKey: KEY,
      sessionId: SESSION,
      nextResponseDueAt: 20,
      slaInboundMessageId: "inbound",
      createdAt: 1,
      updatedAt: 1,
    })
    await sendManualReplyLocally(input)
    expect(enqueueMock.mock.calls[0][1].slaReply).toEqual({
      conversationKey: KEY,
      messageId: "inbound",
    })
    enqueueMock.mockClear()
    // Whoever writes back has read all of it.
    await getDb().conversationOverrides.update("due", {
      slaFollowUps: [
        { messageId: "again", dueAt: 30 },
        { messageId: "and-again", dueAt: 40 },
      ],
    })
    await sendManualReplyLocally({ ...input, idempotencyKey: "all" })
    expect(enqueueMock.mock.calls[0][1].slaReply).toEqual({
      conversationKey: KEY,
      messageId: "and-again",
    })
    await sendManualReplyLocally({
      ...input,
      idempotencyKey: "old",
      replyTo: { messageId: "previous" },
    })
    expect(enqueueMock.mock.calls[1][1].slaReply).toEqual({
      conversationKey: KEY,
      messageId: "previous",
    })
  })

  it("preserves internal reply and template metadata without including it in the platform request", async () => {
    const messageMetadata = {
      replyTo: {
        messageId: "local-parent",
        platformMessageId: "remote-parent",
        preview: "earlier",
      },
      templateRun: {
        templateId: "t",
        version: "1",
        text: "hello",
        params: { who: { kind: "text" as const, value: "name" } },
      },
    }
    const result = await sendManualReplyLocally({ ...input, messageMetadata })
    expect((await getDb().messages.get(result.messageId))?.metadata).toMatchObject(messageMetadata)
    expect(enqueueMock.mock.calls[0][0].request.metadata).toEqual({
      idempotencyKey: input.idempotencyKey,
    })
  })

  it("enqueues a governed manual job and appends the local user message", async () => {
    const result = await sendManualReplyLocally(input)

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][0]).toMatchObject({
      adapterId: ADAPTER,
      conversationKey: KEY,
      source: "manual",
      personalContext: { hostOrigin: "typed-send" },
      request: { metadata: { idempotencyKey: "idem-1" } },
    })
    expect(result.reused).toBe(false)

    const message = await getDb().messages.get(result.messageId)
    expect(message?.role).toBe("user")
    expect(message?.parts).toEqual([{ type: "text", text: "on it" }])
    expect(message?.metadata?.outboundJobId).toBe(result.jobId)
    expect(message?.metadata?.personalMarkVersion).toBe(1)
    expect(invalidateMock).toHaveBeenCalledWith("messages", KEY)
  })

  it("keeps paired/manual labels unproven and forwards only explicit Host UI admission", async () => {
    await sendManualReplyLocally(input)
    expect(enqueueMock.mock.calls.at(-1)?.[1]).toEqual({
      executionContext: { sessionId: SESSION, localAuthorization: undefined },
    })
    await sendManualReplyLocally({ ...input, idempotencyKey: "host-ui" }, LOCAL_PERSON_RUN)
    expect(enqueueMock.mock.calls.at(-1)?.[1]).toEqual({
      executionContext: { sessionId: SESSION, localAuthorization: LOCAL_PERSON_RUN },
    })
  })

  it("stamps the reply as the session's last-message preview", async () => {
    await getDb().sessions.add({ id: SESSION, title: "t", createdAt: 1, updatedAt: 1 } as never)
    const result = await sendManualReplyLocally(input)

    // The gateway writes the row in its job transaction, outside
    // `persistMessages`; without the stamp the Inbox row keeps the old preview.
    const message = await getDb().messages.get(result.messageId)
    const session = await getDb().sessions.get(SESSION)
    expect(session?.lastMessagePreview).toBe("on it")
    expect(session?.lastMessageAt).toBe(message?.createdAt)
  })

  it("stamps the preview when finishing an interrupted message write", async () => {
    await getDb().sessions.add({ id: SESSION, title: "t", createdAt: 1, updatedAt: 1 } as never)
    const first = await sendManualReplyLocally(input)
    await getDb().messages.delete(first.messageId)
    await getDb().sessions.update(SESSION, { lastMessagePreview: "stale", lastMessageAt: 0 })

    const second = await sendManualReplyLocally({
      ...input,
      segments: [{ type: "text", text: "retry" }],
    })
    const message = await getDb().messages.get(second.messageId)
    const session = await getDb().sessions.get(SESSION)
    expect(session?.lastMessagePreview).toBe("retry")
    expect(session?.lastMessageAt).toBe(message?.createdAt)
  })

  it("keeps committed acceptance when the sync notification throws", async () => {
    invalidateMock.mockImplementationOnce(() => {
      throw new Error("notification unavailable")
    })
    const sent = await sendManualReplyLocally(input)
    expect((await getDb().messages.get(sent.messageId))?.metadata?.outboundJobId).toBe(sent.jobId)
    expect(await getDb().outboundQueue.count()).toBe(1)
  })

  it("replays idempotently — a retried RPC never sends twice", async () => {
    const first = await sendManualReplyLocally(input)
    const second = await sendManualReplyLocally(input)

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(second).toEqual({ jobId: first.jobId, messageId: first.messageId, reused: true })
    expect(await getDb().messages.count()).toBe(1)
  })

  it("finishes a send whose job landed but whose message write was interrupted", async () => {
    const first = await sendManualReplyLocally(input)
    // Simulate the crash window: job persisted, message row lost.
    await getDb().messages.delete(first.messageId)

    const second = await sendManualReplyLocally(input)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(second.jobId).toBe(first.jobId)
    expect(second.reused).toBe(true)
    expect(await getDb().messages.get(second.messageId)).toBeDefined()
  })

  it("converges on the client-minted message id so the mirror is replaced, not duplicated", async () => {
    // The thin client already wrote an optimistic row under this id; the host
    // must `put` over it rather than `add` a second row.
    await getDb().messages.put({
      id: "client-msg-1",
      sessionId: SESSION,
      role: "user",
      parts: [{ type: "text", text: "on it" }],
      metadata: { relayIdempotencyKey: "idem-1" },
      createdAt: Date.now(),
    })
    const result = await sendManualReplyLocally({ ...input, clientMessageId: "client-msg-1" })

    expect(result.messageId).toBe("client-msg-1")
    expect(await getDb().messages.count()).toBe(1)
    expect((await getDb().messages.get("client-msg-1"))?.metadata?.outboundJobId).toBe(result.jobId)
    expect((await getDb().messages.get("client-msg-1"))?.metadata?.personalMarkVersion).toBe(1)
  })

  it("threads replyTo and threadId into the outbound request", async () => {
    await sendManualReplyLocally({
      ...input,
      replyTo: { messageId: "m-remote" },
      threadId: "th-1",
    })
    expect(enqueueMock.mock.calls[0][0].request).toMatchObject({
      replyTo: { messageId: "m-remote" },
      threadId: "th-1",
    })
  })

  it("never writes a message with zero parts", async () => {
    const result = await sendManualReplyLocally({
      ...input,
      segments: [{ type: "text", text: "" }],
    })
    expect((await getDb().messages.get(result.messageId))?.parts).toEqual([
      { type: "text", text: "" },
    ])
  })
})

describe("approveDraftLocally", () => {
  async function seedDraft(
    over: Partial<Parameters<typeof createDraft>[0]> = {}
  ): Promise<ConnectorDraftRow> {
    return createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "draft text" }],
      ...over,
    })
  }

  it("throws a typed error for an unknown draft", async () => {
    await expect(approveDraftLocally("nope")).rejects.toBeInstanceOf(DraftNotFoundError)
  })

  it("attributes an edited draft to its original platform message", async () => {
    await getDb().messages.put({
      id: "stored",
      sessionId: SESSION,
      role: "user",
      parts: [],
      createdAt: 1,
      platformConversationKey: KEY,
      platformMessageId: "inbound",
    })
    await getDb().conversationOverrides.put({
      id: "due",
      conversationKey: KEY,
      sessionId: SESSION,
      nextResponseDueAt: 20,
      slaInboundMessageId: "inbound",
      createdAt: 1,
      updatedAt: 1,
    })
    const draft = await seedDraft({ sourceMessageId: "stored" })
    const result = await approveDraftLocally(draft.id, {
      segments: [{ type: "text", text: "edited reply" }],
      binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
    })
    expect((await getDb().outboundQueue.get(result.jobId))?.slaReply).toEqual({
      conversationKey: KEY,
      messageId: "inbound",
    })
    expect((await getDb().conversationOverrides.get("due"))?.nextResponseDueAt).toBe(20)
    await markSent(result.jobId, "sent")
    expect((await getDb().conversationOverrides.get("due"))?.nextResponseDueAt).toBeUndefined()
  })

  it("retains the producing run after an operator edits and approves a draft", async () => {
    const draft = await seedDraft({ personalExecutionRunId: "private-run" })
    await approveDraftLocally(
      draft.id,
      {
        segments: [{ type: "text", text: "edited summary" }],
        binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
      },
      LOCAL_PERSON_RUN
    )
    expect(enqueueMock.mock.calls[0][0].personalContext).toEqual({ executionRunId: "private-run" })
    expect(enqueueMock.mock.calls[0][1]).toEqual({
      executionContext: {
        executionRunId: "private-run",
        localAuthorization: LOCAL_PERSON_RUN,
      },
      draftApproval: { draftId: draft.id },
    })
  })

  it("enqueues first, then flips the draft — a failed enqueue leaves it pending", async () => {
    const draft = await seedDraft()
    enqueueMock.mockRejectedValueOnce(new Error("pii gate refused"))

    await expect(
      approveDraftLocally(draft.id, {
        binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
      })
    ).rejects.toThrow("pii gate refused")
    // Ordering is the point: had the flip happened first, a refused send
    // would leave an "approved" draft nobody will ever deliver.
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("pending")
  })

  it("sends the EDITED segments when the operator changed them on the phone", async () => {
    const draft = await seedDraft()
    await getDb().sessions.add({
      id: SESSION,
      title: "chat",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      platformBinding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
    } as never)

    await approveDraftLocally(draft.id, { segments: [{ type: "text", text: "edited on phone" }] })

    expect(enqueueMock.mock.calls[0][0].request.segments).toEqual([
      { type: "text", text: "edited on phone" },
    ])
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("approved")
  })

  it("re-applies Twin disclosure when an approved draft was edited", async () => {
    const draft = await seedDraft({
      outboundPreview: {
        conversationRef: REF,
        segments: [{ type: "text", text: "original" }],
        metadata: {
          idempotencyKey: "twin-draft",
          provenance: [{ source: "digital-twin", sourceId: "twin-1", disclosure: "ai-generated" }],
        },
      },
    })
    await approveDraftLocally(draft.id, { segments: [{ type: "text", text: "edited" }] })
    expect(enqueueMock.mock.calls[0][0].request.segments).toEqual([
      { type: "text", text: expect.stringContaining("AI-generated · Digital Twin") },
    ])
  })

  it("uses an explicit binding when the draft has no outbound preview and no session row", async () => {
    const draft = await seedDraft()
    const result = await approveDraftLocally(draft.id, {
      binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
    })
    expect(result.jobId).toBeDefined()
    expect(enqueueMock.mock.calls[0][0].request.metadata.idempotencyKey).toBe(
      draftApprovalIdempotencyKey(draft)
    )
  })

  it("refuses approval and keeps the draft pending when no delivery target can be resolved (F01)", async () => {
    const draft = await seedDraft()
    await expect(approveDraftLocally(draft.id)).rejects.toBeInstanceOf(
      DraftDeliveryTargetMissingError
    )
    expect(enqueueMock).not.toHaveBeenCalled()
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("pending")
  })

  it("resolves the bound IM session by conversationKey when draft.sessionId is an unbound chat (F01)", async () => {
    await getDb().sessions.bulkAdd([
      { id: SESSION, title: "workflow chat", createdAt: 1, updatedAt: 1 } as never,
      {
        id: "im-session",
        title: "IM chat",
        createdAt: 2,
        updatedAt: 2,
        platformConversationKey: KEY,
        platformBinding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
      } as never,
    ])
    const draft = await seedDraft({ sessionId: SESSION, conversationKey: KEY })
    const result = await approveDraftLocally(draft.id)
    expect(result.jobId).toBeDefined()
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("approved")
  })

  it("expires a past-TTL pending draft instead of enqueuing it (F02)", async () => {
    const draft = await seedDraft({ expiresAt: Date.now() - 60_000 })
    await expect(
      approveDraftLocally(draft.id, {
        binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
      })
    ).rejects.toBeInstanceOf(DraftExpiredError)
    expect(enqueueMock).not.toHaveBeenCalled()
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("expired")
    expect(await getDb().outboundQueue.count()).toBe(0)
  })

  it("is idempotent — a replayed approval never produces a second job", async () => {
    const draft = await seedDraft()
    const binding = { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF }
    const first = await approveDraftLocally(draft.id, { binding })
    const second = await approveDraftLocally(draft.id, { binding })

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(second.alreadyApproved).toBe(true)
    expect(second.jobId).toBe(first.jobId)
  })

  it("enqueues a fresh sendable job when approving a draft held from a deadlettered authorization job (F13)", async () => {
    const { holdOutboundForAuthorization } = await import("@/lib/db/outbound-jobs")
    const { prepareDraftRow } = await import("@/lib/db/connector-drafts")
    const heldKey = "idem-held-auth-1"
    const now = Date.now()
    await getDb().outboundQueue.add({
      id: "oqj_held_1",
      adapterId: ADAPTER,
      conversationKey: KEY,
      request: {
        conversationRef: REF,
        segments: [{ type: "text", text: "held body" }],
        metadata: { idempotencyKey: heldKey },
      },
      status: "pending",
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      nextAttemptAt: now,
      idempotencyKey: heldKey,
      source: "ai-run",
    })
    const preparedDraft = await prepareDraftRow({
      personalExecutionRunId: "execution:job:outbound:oqj_held_1",
      conversationKey: KEY,
      sessionId: SESSION,
      segments: [{ type: "text", text: "held body" }],
      outboundPreview: {
        conversationRef: REF,
        segments: [{ type: "text", text: "held body" }],
        metadata: { idempotencyKey: heldKey },
      },
    })
    const held = await holdOutboundForAuthorization("oqj_held_1", {
      errorCode: "authorization",
      message: "Held for human approval",
      draft: preparedDraft,
    })
    expect(held).toBe(true)
    expect((await getDb().outboundQueue.get("oqj_held_1"))?.status).toBe("deadlettered")

    const approved = await approveDraftLocally(preparedDraft.id)
    expect(approved.alreadyApproved).toBe(false)
    expect(approved.jobId).toBeDefined()
    expect(approved.jobId).not.toBe("oqj_held_1")

    const sendableJobs = await getDb().outboundQueue.where("status").equals("pending").toArray()
    expect(sendableJobs).toHaveLength(1)
    expect(sendableJobs[0]).toMatchObject({
      id: approved.jobId,
      source: "draft-approved",
      idempotencyKey: draftApprovalIdempotencyKey(preparedDraft),
    })

    // Idempotent replay returns the newly created sendable job without creating a third row.
    const replay = await approveDraftLocally(preparedDraft.id)
    expect(replay).toEqual({
      draftId: preparedDraft.id,
      jobId: approved.jobId,
      deliveryStatus: "pending",
      alreadyApproved: true,
    })
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })

  it("never overwrites a rejection committed while approveDraftLocally was awaiting enqueue, rolling back the queued job (F12)", async () => {
    const draft = await seedDraft()
    let releaseEnqueue!: () => void
    let enteredEnqueue!: () => void
    const entered = new Promise<void>((resolve) => {
      enteredEnqueue = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseEnqueue = resolve
    })
    const realImpl = enqueueMock.getMockImplementation()!
    enqueueMock.mockImplementationOnce(async (...args: unknown[]) => {
      enteredEnqueue()
      await gate
      return realImpl(...args)
    })

    const approving = approveDraftLocally(draft.id, {
      binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
    })
    await entered
    await rejectDraftLocally(draft.id)
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("rejected")

    releaseEnqueue()
    await expect(approving).rejects.toBeInstanceOf(DraftApprovalConflictError)
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("rejected")
    expect(await getDb().outboundQueue.count()).toBe(0)
  })
})

describe("rejectDraftLocally", () => {
  it("rejects a pending draft and no-ops on a settled one", async () => {
    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "draft" }],
    })
    await rejectDraftLocally(draft.id)
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("rejected")

    // Second call must not throw or re-transition.
    await rejectDraftLocally(draft.id)
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("rejected")
  })

  it("throws a typed error for an unknown draft", async () => {
    await expect(rejectDraftLocally("nope")).rejects.toBeInstanceOf(DraftNotFoundError)
  })

  it("reports a conflict, not success, when an approval already committed (F12)", async () => {
    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "already approved" }],
    })
    const approved = await approveDraftLocally(draft.id, {
      binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
    })

    const rejection = rejectDraftLocally(draft.id)
    await expect(rejection).rejects.toBeInstanceOf(DraftApprovalConflictError)
    await expect(rejection).rejects.toMatchObject({
      code: "draft_not_pending",
      currentStatus: "approved",
      approvedJobId: approved.jobId,
    })
    // Nothing was rejected: the approval and its job stand.
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("approved")
    expect((await getDb().outboundQueue.get(approved.jobId))?.status).toBe("pending")
  })

  it("reports a conflict when the approval commits between its read and its write (F12)", async () => {
    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "race" }],
    })
    const drafts = getDb().connectorDrafts
    const get = drafts.get.bind(drafts)
    let first = true
    const getSpy = jest.spyOn(drafts, "get").mockImplementation((async (key: string) => {
      const row = await get(key)
      if (first && key === draft.id) {
        first = false
        // The approval commits right after the rejection read `pending`.
        await drafts.update(draft.id, { status: "approved", approvedJobId: "job-won" })
      }
      return row
    }) as unknown as typeof drafts.get)
    try {
      await expect(rejectDraftLocally(draft.id)).rejects.toMatchObject({
        code: "draft_not_pending",
        currentStatus: "approved",
        approvedJobId: "job-won",
      })
    } finally {
      getSpy.mockRestore()
    }
    expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("approved")
  })

  it("reports expiry when the draft's TTL settled it first", async () => {
    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "expired" }],
    })
    await getDb().connectorDrafts.update(draft.id, { status: "expired" })
    await expect(rejectDraftLocally(draft.id)).rejects.toBeInstanceOf(DraftExpiredError)
  })
})

describe("draftApprovalIdempotencyKey", () => {
  it("derives a stable key from the draft id", () => {
    expect(draftApprovalIdempotencyKey({ id: "d-1" })).toBe("cdr-approve:d-1")
  })
})

describe("parseManualReplyMessageMetadata", () => {
  it("accepts absent and valid internal metadata", () => {
    expect(parseManualReplyMessageMetadata(undefined)).toBeUndefined()
    const metadata = {
      replyTo: { messageId: "m", preview: "quote" },
      templateRun: {
        templateId: "t",
        version: "1",
        text: "hello",
        params: { who: { kind: "text" as const, value: "name" } },
      },
    }
    expect(parseManualReplyMessageMetadata(metadata)).toEqual(metadata)
  })
  it.each([null, [], "x", { other: "unexpected" }, { replyTo: "bad" }, { templateRun: {} }])(
    "rejects malformed metadata: %j",
    (value) => {
      expect(() => parseManualReplyMessageMetadata(value)).toThrow("invalid messageMetadata")
    }
  )
})

it("forwards Host draft approval proof separately from persisted draft data", async () => {
  const draft = await createDraft({
    sessionId: SESSION,
    conversationKey: KEY,
    segments: [{ type: "text", text: "approved" }],
  })
  await approveDraftLocally(
    draft.id,
    { binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF } },
    LOCAL_PERSON_RUN
  )
  expect(enqueueMock.mock.calls.at(-1)?.[1]).toEqual({
    executionContext: { executionRunId: "", localAuthorization: LOCAL_PERSON_RUN },
    draftApproval: { draftId: draft.id },
  })
})

it("D12-03: approving a dispatch_task draft applies the deferred responder override", async () => {
  const draft = await createDraft({
    sessionId: SESSION,
    conversationKey: KEY,
    segments: [{ type: "text", text: "【Ship】\nLaunch task" }],
    postApprovalAction: {
      kind: "dispatch_task",
      conversationKey: KEY,
      sessionId: SESSION,
      adapterId: ADAPTER,
      overridePatch: {
        characterId: "char_deferred",
        characterDisabled: undefined,
        squadId: undefined,
        squadDisabled: true,
        workflowId: undefined,
        workflowDisabled: true,
        characterTeamId: undefined,
      },
    },
  })
  // Before approval, no override exists for this conversation.
  expect(
    await getDb().conversationOverrides.where("conversationKey").equals(KEY).first()
  ).toBeUndefined()

  await approveDraftLocally(draft.id, {
    binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
  })

  const override = await getDb().conversationOverrides.where("conversationKey").equals(KEY).first()
  expect(override).toMatchObject({
    characterId: "char_deferred",
    squadDisabled: true,
    workflowDisabled: true,
  })
})

describe("dispatch_task post-approval reconciliation and edited briefs (O2, ADV08)", () => {
  beforeEach(() => {
    mockStartTeamRunFromIM.mockReset()
    mockBootstrapConversation.mockReset()
    mockBusGetAdapter.mockReset()
  })

  it.each(["refused", "threw"] as const)(
    "records failed Squad admission when launch %s and replays ONLY Squad launch idempotently on retry (O2)",
    async (failure) => {
      if (failure === "threw") {
        mockStartTeamRunFromIM.mockRejectedValueOnce(new Error("transient squad error"))
      } else {
        mockStartTeamRunFromIM.mockResolvedValueOnce({ started: false, reason: "not_ready" })
      }
      mockStartTeamRunFromIM.mockResolvedValueOnce({
        started: true,
        runId: "dispatch-team:stable-o2",
      })

      const draft = await createDraft({
        sessionId: SESSION,
        conversationKey: KEY,
        segments: [{ type: "text", text: "【Ship】\nOriginal brief" }],
        postApprovalAction: {
          kind: "dispatch_task",
          conversationKey: KEY,
          sessionId: SESSION,
          adapterId: ADAPTER,
          briefTitle: "Ship",
          overridePatch: { squadId: "team-o2" },
          teamRun: {
            teamId: "team-o2",
            goal: "Original brief",
            runId: "dispatch-team:stable-o2",
          },
          status: "pending",
        },
      })
      const options = {
        binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
      }
      const enqueuesBefore = enqueueMock.mock.calls.length

      // 1. First approve enqueues brief once, records Squad launch failure.
      const first = await approveDraftLocally(draft.id, options)
      expect(first).toMatchObject({
        alreadyApproved: false,
        postApprovalStatus: "failed",
        postApprovalReason: failure === "threw" ? "dispatch_error" : "not_ready",
      })
      expect(enqueueMock.mock.calls.length - enqueuesBefore).toBe(1)
      expect(mockStartTeamRunFromIM).toHaveBeenCalledTimes(1)

      // 2. Retry approve does NOT re-enqueue the brief, ignores new edited segments after brief was already sent, and replays Squad launch with same runId.
      const retry = await approveDraftLocally(draft.id, {
        ...options,
        segments: [{ type: "text", text: "【Ship】\nShould not overwrite sent brief goal" }],
      })
      expect(retry).toMatchObject({
        alreadyApproved: true,
        jobId: first.jobId,
        postApprovalStatus: "completed",
        teamRunId: "dispatch-team:stable-o2",
      })
      expect(enqueueMock.mock.calls.length - enqueuesBefore).toBe(1)
      expect(mockStartTeamRunFromIM).toHaveBeenCalledTimes(2)
      expect(mockStartTeamRunFromIM.mock.calls[0]?.[0]).toMatchObject({
        runId: "dispatch-team:stable-o2",
        goal: "Original brief",
      })
      expect(mockStartTeamRunFromIM.mock.calls[1]?.[0]).toMatchObject({
        runId: "dispatch-team:stable-o2",
        goal: "Original brief",
      })

      // 3. Once completed, a third approve never launches Squad again.
      const third = await approveDraftLocally(draft.id, options)
      expect(third).toMatchObject({
        alreadyApproved: true,
        postApprovalStatus: "completed",
        teamRunId: "dispatch-team:stable-o2",
      })
      expect(mockStartTeamRunFromIM).toHaveBeenCalledTimes(2)
    }
  )

  it("propagates an operator's edited brief segments into the launched Squad goal (ADV08)", async () => {
    mockStartTeamRunFromIM.mockResolvedValueOnce({
      started: true,
      runId: "dispatch-team:edited-1",
    })

    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: KEY,
      segments: [{ type: "text", text: "【Ship】\nOld brief" }],
      postApprovalAction: {
        kind: "dispatch_task",
        conversationKey: KEY,
        sessionId: SESSION,
        adapterId: ADAPTER,
        briefTitle: "Ship",
        overridePatch: { squadId: "team-edit" },
        teamRun: {
          teamId: "team-edit",
          goal: "Old brief",
          runId: "dispatch-team:edited-1",
        },
        status: "pending",
      },
    })

    const res = await approveDraftLocally(draft.id, {
      binding: { adapterId: ADAPTER, conversationKey: KEY, conversationRef: REF },
      segments: [{ type: "text", text: "【Ship】\nUpdated narrow scope" }],
    })
    expect(res).toMatchObject({
      postApprovalStatus: "completed",
      teamRunId: "dispatch-team:edited-1",
    })
    expect(mockStartTeamRunFromIM).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: "team-edit",
        goal: "Updated narrow scope",
        runId: "dispatch-team:edited-1",
      })
    )
  })

  it("creates a deferred pendingChat ONLY on approval and enqueues the brief into the newly created group (ADV08)", async () => {
    const createChat = jest.fn(async () => ({ chatId: "oc_created_on_approve" }))
    mockBusGetAdapter.mockReturnValue({ createChat })
    mockBootstrapConversation.mockResolvedValue({
      conversationKey: "lark:lk-1:oc_created_on_approve",
      sessionId: "sess_created_on_approve",
      created: true,
    })
    mockStartTeamRunFromIM.mockResolvedValueOnce({
      started: true,
      runId: "dispatch-team:pending-chat-1",
    })

    const draft = await createDraft({
      sessionId: SESSION,
      conversationKey: "lark:lk-1:pending:chat-key-1",
      segments: [{ type: "text", text: "【New Group】\nKickoff work" }],
      outboundPreview: {
        conversationRef: {
          platform: "lark",
          adapterId: "lk-1",
          channelId: "pending:chat-key-1",
        },
        segments: [{ type: "text", text: "【New Group】\nKickoff work" }],
        metadata: { idempotencyKey: "dispatch-brief:pending-chat-1" },
      },
      postApprovalAction: {
        kind: "dispatch_task",
        conversationKey: "lark:lk-1:pending:chat-key-1",
        sessionId: SESSION,
        adapterId: "lk-1",
        briefTitle: "New Group",
        pendingChat: {
          platform: "lark",
          adapterId: "lk-1",
          title: "New Group",
          memberIds: ["ou_a", "ou_b"],
          chatIdempotencyKey: "dispatch-chat:pending-chat-1",
        },
        overridePatch: { squadId: "team-new-group" },
        teamRun: {
          teamId: "team-new-group",
          goal: "Kickoff work",
          runId: "dispatch-team:pending-chat-1",
        },
        status: "pending",
      },
    })

    const res = await approveDraftLocally(draft.id)
    expect(createChat).toHaveBeenCalledWith({
      name: "New Group",
      memberIds: ["ou_a", "ou_b"],
      idempotencyKey: "dispatch-chat:pending-chat-1",
    })
    expect(res).toMatchObject({
      alreadyApproved: false,
      postApprovalStatus: "completed",
      teamRunId: "dispatch-team:pending-chat-1",
      createdConversationKey: "lark:lk-1:oc_created_on_approve",
    })
    expect(enqueueMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversationKey: "lark:lk-1:oc_created_on_approve",
      }),
      expect.anything()
    )
    expect(mockStartTeamRunFromIM).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "lark:lk-1:oc_created_on_approve",
        sessionId: "sess_created_on_approve",
      })
    )
  })

  describe("carrying on with what did not work (A03)", () => {
    const NEW_KEY = "lark:lk-1:oc_new"
    const seed = () =>
      createDraft({
        sessionId: SESSION,
        conversationKey: "lark:lk-1:pending:k",
        segments: [{ type: "text", text: "【Launch】\nKick off" }],
        outboundPreview: {
          conversationRef: { platform: "lark", adapterId: "lk-1", channelId: "pending:k" },
          segments: [{ type: "text", text: "【Launch】\nKick off" }],
          metadata: { idempotencyKey: "dispatch-brief:k" },
        },
        postApprovalAction: {
          kind: "dispatch_task",
          conversationKey: "lark:lk-1:pending:k",
          sessionId: SESSION,
          adapterId: "lk-1",
          briefTitle: "Launch",
          pendingChat: {
            platform: "lark",
            adapterId: "lk-1",
            title: "Launch",
            memberIds: ["ou_a", "ou_b", "ou_c"],
            chatIdempotencyKey: "dispatch-chat:k",
          },
          overridePatch: { squadId: "team-new" },
          teamRun: { teamId: "team-new", goal: "Kick off", runId: "run-k" },
          status: "pending",
        },
      })
    const adapter = {
      createChat: jest.fn(async () => ({ chatId: "oc_new", invalidMemberIds: ["ou_b", "ou_c"] })),
      addChatMembers: jest.fn(async () => ({ added: ["ou_b"], failed: [{ id: "ou_c" }] })),
    }
    const approveWithoutSquad = async () => {
      mockBusGetAdapter.mockReturnValue(adapter)
      mockBootstrapConversation.mockResolvedValue({
        conversationKey: NEW_KEY,
        sessionId: "sess_new",
        created: true,
      })
      mockStartTeamRunFromIM.mockResolvedValueOnce({ started: false, reason: "not_ready" })
      const draft = await seed()
      await approveDraftLocally(draft.id)
      return draft.id
    }

    it("invites who is missing and starts the Squad, with one group and one brief", async () => {
      const id = await approveWithoutSquad()
      const briefs = enqueueMock.mock.calls.length
      expect((await getDb().connectorDrafts.get(id))?.postApprovalAction).toMatchObject({
        status: "failed",
        lastReason: "not_ready",
        createdChat: { invalidMemberIds: ["ou_b", "ou_c"] },
        responderBoundAt: expect.any(Number),
      })
      // Somebody chose another responder for that chat meanwhile.
      await upsertByConversationKey({
        conversationKey: NEW_KEY,
        sessionId: "sess_new",
        squadId: "team-other",
      })

      mockStartTeamRunFromIM.mockResolvedValueOnce({ started: true, runId: "run-k" })
      const after = await retryDraftFollowUpLocally(id)

      expect(adapter.addChatMembers).toHaveBeenCalledWith({
        chatId: "oc_new",
        memberIds: ["ou_b", "ou_c"],
      })
      expect(after.postApprovalAction).toMatchObject({
        status: "completed",
        createdChat: { invalidMemberIds: ["ou_c"] },
      })
      expect(adapter.createChat).toHaveBeenCalledTimes(1)
      expect(enqueueMock).toHaveBeenCalledTimes(briefs)
      expect(mockStartTeamRunFromIM).toHaveBeenLastCalledWith(
        expect.objectContaining({ runId: "run-k", conversationKey: NEW_KEY })
      )
      expect((await readForResolution(NEW_KEY))?.squadId).toBe("team-other")
    })

    it("starts the Squad also when inviting fails, and says that it did", async () => {
      const id = await approveWithoutSquad()
      adapter.addChatMembers.mockRejectedValueOnce(new Error("no permission"))
      mockStartTeamRunFromIM.mockResolvedValueOnce({ started: true, runId: "run-k" })
      await expect(retryDraftFollowUpLocally(id)).rejects.toThrow("no permission")
      expect((await getDb().connectorDrafts.get(id))?.postApprovalAction).toMatchObject({
        status: "completed",
        createdChat: { invalidMemberIds: ["ou_b", "ou_c"] },
      })
    })

    it("only carries on with an approved draft", async () => {
      const draft = await seed()
      await expect(retryDraftFollowUpLocally(draft.id)).rejects.toBeInstanceOf(
        DraftApprovalConflictError
      )
      await expect(retryDraftFollowUpLocally("gone")).rejects.toBeInstanceOf(DraftNotFoundError)
      await dismissDraftFollowUpLocally(draft.id)
      expect(
        (await getDb().connectorDrafts.get(draft.id))?.postApprovalAction?.dismissedAt
      ).toBeUndefined()
    })
  })
})
