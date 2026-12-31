/**
 * Tests for lib/db/outbound-jobs.ts — outbound delivery queue CRUD.
 */

import {
  enqueueOutbound,
  enqueueOutboundMany,
  updateOutboundAuthorization,
  listDueNow,
  listDueConversationHeads,
  listUnsettledCardIds,
  settleOrCancelOutboundCardJob,
  expirePendingReceipts,
  pickNextDue,
  readOutboundDeliveryJobs,
  peekNextWakeAt,
  subscribeOutboundEnqueued,
  countUnsentOutboundJobs,
  listOutboundJobIds,
  listPendingForConversation,
  markSending,
  markSent,
  markFailed,
  holdOutboundForAuthorization,
  markDeliveryUnknown,
  markAwaitingDeliveryReceipt,
  recordOutboundDeliveryStatus,
  markDeadlettered,
  retryOutboundJob,
  latestJobByIdempotencyKey,
  waitForOutboundTerminal,
  unclaimSending,
  recoverStaleSendingJobs,
  sweepTerminalOutboundRows,
  deleteOutboundJob,
  deleteOutboundJobs,
  reconcileOutboundJobExecutions,
  findDeliveredByIdempotencyKey,
  findOlderActiveOutboundSibling,
  findNextActiveOutboundSibling,
  OutboundQueueFullError,
  OutboundSourceChangedError,
  recordOutboundHookRan,
  listActiveReroutes,
  listAwaitingDeliveryVerdict,
  recordNotFoundOnPlatform,
  resolveUnknownDelivery,
  OUTBOUND_TERMINAL_RETENTION_MS,
  OUTBOUND_DUE_BATCH_SIZE,
  STALE_SENDING_GRACE_MS,
  __setOutboundQueueSoftCapForTesting,
  type EnqueueInput,
} from "./outbound-jobs"
import type { OutboundJobRow } from "./connector-types"
import { getDb } from "./schema"
import { saveSettings } from "./settings"
import { countRowsRead, createDbTestFixture } from "./test-fixture"
import { prepareDraftRow } from "./connector-drafts"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import { planDelivery } from "@/lib/policy/action-review/plan-delivery"
import { toDeliveryReceiptRow } from "@/lib/policy/action-review/projection"
import { LOCAL_PERSON_RUN, recordedRunMetadata } from "@/lib/execution/acting-authority"
import { admitPersonalCredential } from "@/lib/execution/personal-credential"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize, 60_000)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function makeRequest(idempotencyKey: string = crypto.randomUUID()): OutboundRequest {
  return {
    conversationRef: { platform: "telegram", adapterId: "adp_1" },
    segments: [{ type: "text", text: "hello" }],
    metadata: { idempotencyKey },
  }
}

it("T097 rolls back the queue job and its wake if the scheduler execution no longer exists", async () => {
  const schedulerDelivery = {
    owner: { taskId: "test", executionId: "this-run" },
    runRevision: "initial",
    startedAt: new Date(0).toISOString(),
    eventType: "start" as const,
    targetId: "original",
    attemptedAt: 1,
    resend: false,
  }
  const send = {
    adapterId: "adp_1",
    conversationKey: "telegram:adp_1:chat",
    request: makeRequest(),
    source: "ai-run" as const,
  }
  const wake = jest.fn()
  const unsubscribe = subscribeOutboundEnqueued(wake)
  try {
    await expect(enqueueOutbound(send, { schedulerDelivery })).rejects.toThrow(
      "Scheduled execution changed"
    )
    expect(await getDb().outboundQueue.count()).toBe(0)
    expect(wake).not.toHaveBeenCalled()
    const serialized = { ...send, schedulerDelivery }
    const plain = await enqueueOutbound(serialized)
    expect((await getDb().outboundQueue.get(plain.id))?.schedulerDelivery).toBeUndefined()
    expect(wake).toHaveBeenCalledTimes(1)
  } finally {
    unsubscribe()
  }
})

it("does not persist a forged disclosure reference from a serializable enqueue input", async () => {
  const input: EnqueueInput & { personalDisclosureReceiptId: string } = {
    adapterId: "adp_1",
    conversationKey: "telegram:adp_1:chat",
    request: makeRequest(),
    source: "manual",
    personalDisclosureReceiptId: "forged",
  }
  const row = await enqueueOutbound(input)
  expect(row.personalDisclosureReceiptId).toBeUndefined()
  expect((await getDb().outboundQueue.get(row.id))!.personalDisclosureReceiptId).toBeUndefined()
})

// Test wrapper: defaults `source` to "ai-run" for the FIFO / queue-lifecycle
// tests that don't care about provenance. Tests that exercise the v41
// source/sourceWorkflow plumbing (see the "v41 — provenance" block below)
// call `enqueueOutbound` directly with explicit values.
function enqueue(input: Omit<EnqueueInput, "source"> & { source?: EnqueueInput["source"] }) {
  return enqueueOutbound({ source: "ai-run", ...input })
}

describe("unclaimed runner transitions", () => {
  it("retains the Host's private-delivery completion notice outside the wire request", async () => {
    const original = makeRequest("notice")
    const row = await enqueue({
      adapterId: "a",
      conversationKey: "telegram:a:private",
      request: makeRequest("private"),
      personalDeliveryNotice: { conversationKey: "telegram:a:group", request: original },
    })
    original.segments = [{ type: "text", text: "mutated" }]
    const stored = await getDb().outboundQueue.get(row.id)
    expect(stored?.personalDeliveryNotice).toEqual({
      conversationKey: "telegram:a:group",
      request: makeRequest("notice"),
    })
    expect(stored?.request.metadata).not.toHaveProperty("personalDeliveryNotice")
  })
  const job = () =>
    enqueue({ adapterId: "a", conversationKey: "telegram:a:chat", request: makeRequest() })

  it("defers a waiting job but never rewrites another runner's sending claim", async () => {
    const waiting = await job()
    expect(await markFailed(waiting.id, "rate_limited", "empty", 99)).toBe(true)
    expect(await getDb().outboundQueue.get(waiting.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "rate_limited",
      nextAttemptAt: 99,
      attempts: 0,
    })

    const claimed = await job()
    expect(await markSending(claimed.id, 50)).toBe(true)
    // Neither one that holds nothing, nor one whose claim was taken back since.
    for (const claim of [undefined, 40]) {
      expect(await markFailed(claimed.id, "rate_limited", "empty", 99, claim)).toBe(false)
      expect(await markDeadlettered(claimed.id, "veto", "no", claim)).toBe(false)
    }
    expect(await getDb().outboundQueue.get(claimed.id)).toMatchObject({
      status: "sending",
      attempts: 1,
    })
    // The lost race leaves the row with its claimant: nobody can claim it twice.
    expect(await markSending(claimed.id)).toBe(false)
  })

  it("remembers that plugins had their say, only on a job nobody is sending", async () => {
    const waiting = await job()
    const rewritten = makeRequest("rewritten")
    expect(await recordOutboundHookRan(waiting.id, rewritten)).toBe(true)
    expect(await getDb().outboundQueue.get(waiting.id)).toMatchObject({
      outboundHookRan: true,
      request: rewritten,
    })
    await markSending(waiting.id)
    expect(await recordOutboundHookRan(waiting.id, makeRequest("late"))).toBe(false)
    expect((await getDb().outboundQueue.get(waiting.id))?.request).toEqual(rewritten)
  })

  it("lists what a sibling bot still carries for another chat", async () => {
    const [carried, settled, own] = [await job(), await job(), await job()]
    const reroutedFrom = { conversationKey: "telegram:b:chat", orderSeq: 1 }
    await getDb().outboundQueue.update(carried.id, { reroutedFrom })
    await getDb().outboundQueue.update(settled.id, { reroutedFrom, status: "sent" })
    expect((await listActiveReroutes()).map((row) => row.id)).toEqual([carried.id])
    expect(own.id).not.toBe(carried.id)
  })

  it("holds a job with its draft once, atomically, and only while it waits", async () => {
    const waiting = await job()
    const draftFor = () =>
      prepareDraftRow({
        conversationKey: waiting.conversationKey,
        sessionId: "workflow:w1",
        segments: waiting.request.segments,
      })
    const [first, second] = await Promise.all([
      draftFor().then((draft) =>
        holdOutboundForAuthorization(waiting.id, {
          errorCode: "authorization",
          message: "a",
          draft,
        })
      ),
      draftFor().then((draft) =>
        holdOutboundForAuthorization(waiting.id, {
          errorCode: "authorization",
          message: "b",
          draft,
        })
      ),
    ])
    expect([first, second].filter(Boolean)).toHaveLength(1)
    expect(await getDb().connectorDrafts.count()).toBe(1)
    expect(await getDb().outboundQueue.get(waiting.id)).toMatchObject({
      status: "deadlettered",
      lastErrorCode: "authorization",
    })
    expect(await getDb().executionRuns.get(`execution:job:outbound:${waiting.id}`)).toMatchObject({
      status: "failed",
    })

    const claimed = await job()
    await markSending(claimed.id)
    expect(
      await holdOutboundForAuthorization(claimed.id, {
        errorCode: "authorization_denied",
        message: "denied",
      })
    ).toBe(false)
    expect((await getDb().outboundQueue.get(claimed.id))?.status).toBe("sending")
  })

  it("rolls back the authorization hold and draft when execution settlement fails", async () => {
    const row = await job()
    const draft = await prepareDraftRow({
      conversationKey: row.conversationKey,
      sessionId: "workflow:w1",
      segments: row.request.segments,
    })
    const write = jest
      .spyOn(getDb().executionRunEvents, "add")
      .mockRejectedValueOnce(new Error("settlement disk full"))
    try {
      await expect(
        holdOutboundForAuthorization(row.id, { errorCode: "authorization", message: "held", draft })
      ).rejects.toThrow("settlement disk full")
      expect(await getDb().outboundQueue.get(row.id)).toMatchObject({ status: "pending" })
      expect(await getDb().connectorDrafts.count()).toBe(0)
      expect(await getDb().executionRuns.get(`execution:job:outbound:${row.id}`)).toMatchObject({
        status: "running",
      })
    } finally {
      write.mockRestore()
    }
  })

  it("lets the runner that holds the claim decide its own sending row, and no one else", async () => {
    const claimed = await job()
    await markSending(claimed.id, 50)
    const provenance = {
      schemaVersion: 1 as const,
      mode: "enforce" as const,
      plan: "allow" as const,
      policyVersion: "adr-0239.delivery.v1",
      plannedAt: 1,
    }
    expect(await updateOutboundAuthorization(claimed.id, provenance, undefined)).toBe(false)
    expect(
      await updateOutboundAuthorization(claimed.id, provenance, undefined, undefined, {
        claimedAt: 50,
      })
    ).toBe(true)
    const hold = { errorCode: "authorization_denied", message: "denied" }
    expect(await holdOutboundForAuthorization(claimed.id, { ...hold, claimedAt: 40 })).toBe(false)
    expect(await holdOutboundForAuthorization(claimed.id, { ...hold, claimedAt: 50 })).toBe(true)
    expect((await getDb().outboundQueue.get(claimed.id))?.status).toBe("deadlettered")

    const waiting = await job()
    expect(
      await holdOutboundForAuthorization(waiting.id, {
        errorCode: "authorization_denied",
        message: "denied",
        claimedAt: 50,
      })
    ).toBe(false)
    expect((await getDb().outboundQueue.get(waiting.id))?.status).toBe("pending")
  })

  it("rolls the hold back when its draft cannot be written", async () => {
    const waiting = await job()
    const draft = await prepareDraftRow({
      conversationKey: waiting.conversationKey,
      sessionId: "workflow:w1",
      segments: waiting.request.segments,
    })
    const fail = () => {
      throw new Error("draft write failed")
    }
    getDb().connectorDrafts.hook("creating", fail)
    try {
      await expect(
        holdOutboundForAuthorization(waiting.id, {
          errorCode: "authorization",
          message: "x",
          draft,
        })
      ).rejects.toThrow("draft write failed")
    } finally {
      getDb().connectorDrafts.hook("creating").unsubscribe(fail)
    }
    expect((await getDb().outboundQueue.get(waiting.id))?.status).toBe("pending")
    expect(await getDb().connectorDrafts.count()).toBe(0)
  })
})

describe("outbound-jobs", () => {
  it("rolls back a runner authorization update when its receipt cannot be written", async () => {
    const job = await enqueue({
      adapterId: "a",
      conversationKey: "telegram:a:chat",
      request: makeRequest(),
    })
    const decision = await planDelivery(
      {
        adapterId: "a",
        conversationKey: job.conversationKey,
        source: "workflow",
        authorization: { kind: "human", actor: "local-user" },
        personalContext: explicitHostPersonalSinkContext("background-service"),
      },
      { settings: () => ({ agentPermissions: { outboundAuthorization: "enforce" } }) }
    )
    if (decision.action !== "send" || !decision.receipt) throw new Error("Expected allowed receipt")
    const receipt = await toDeliveryReceiptRow(decision.receipt)
    const provenance = {
      schemaVersion: 1 as const,
      ...decision.provenance,
      plannedAt: 1,
      policyVersion: "adr-0239.delivery.v1",
    }
    const fail = () => {
      throw new Error("update receipt failed")
    }
    getDb().actionReviewReceipts.hook("creating", fail)
    try {
      await expect(
        updateOutboundAuthorization(job.id, provenance, decision.authorizedBy, receipt)
      ).rejects.toThrow("update receipt failed")
      const unchanged = await getDb().outboundQueue.get(job.id)
      expect(unchanged?.authorizationProvenance).toBeUndefined()
      expect(unchanged?.authorizedBy).toBeUndefined()
      expect(await getDb().actionReviewReceipts.get(receipt.id)).toBeUndefined()
    } finally {
      getDb().actionReviewReceipts.hook("creating").unsubscribe(fail)
    }
    expect(
      await updateOutboundAuthorization(job.id, provenance, decision.authorizedBy, receipt)
    ).toBe(true)
    expect((await getDb().outboundQueue.get(job.id))?.authorizationProvenance).toEqual(provenance)
    await markSending(job.id)
    expect(await updateOutboundAuthorization(job.id, provenance, undefined)).toBe(false)
    expect((await getDb().outboundQueue.get(job.id))?.authorizedBy).toEqual(decision.authorizedBy)
  })
  it("commits the authorization receipt with the queue row and rolls back the batch on receipt failure", async () => {
    const decision = await planDelivery(
      {
        adapterId: "adp_1",
        conversationKey: "telegram:adp_1:chat",
        source: "workflow",
        personalContext: explicitHostPersonalSinkContext("background-service"),
      },
      {
        settings: () => ({ agentPermissions: { outboundAuthorization: "shadow" } }),
        configuredGrants: async () => [],
        listAuthKeys: async () => [],
      }
    )
    if (decision.action !== "send" || !decision.receipt) throw new Error("Expected shadow receipt")
    const receipt = await toDeliveryReceiptRow(decision.receipt)
    const value = {
      adapterId: "adp_1",
      conversationKey: "telegram:adp_1:chat",
      source: "workflow" as const,
      request: makeRequest(),
      receipt,
    }
    const row = await enqueueOutbound(value)
    expect(await getDb().actionReviewReceipts.get(receipt.id)).toEqual(receipt)
    await getDb().outboundQueue.delete(row.id)
    const fail = () => {
      throw new Error("receipt storage failed")
    }
    getDb().actionReviewReceipts.hook("creating", fail)
    try {
      await expect(
        enqueueOutboundMany([
          { ...value, receipt: { ...receipt, id: "new" } },
          { ...value, receipt: undefined },
        ])
      ).rejects.toThrow("receipt storage failed")
      expect(await getDb().outboundQueue.count()).toBe(0)
      expect(await getDb().actionReviewReceipts.get("new")).toBeUndefined()
    } finally {
      getDb().actionReviewReceipts.hook("creating").unsubscribe(fail)
    }
  })
  describe("execution settlement at the durable transition", () => {
    const execution = (id: string) => getDb().executionRuns.get(`execution:job:outbound:${id}`)
    const create = () => enqueue({ adapterId: "a", conversationKey: "c", request: makeRequest() })

    it("keeps a replay scoped to its original delivery identity after terminal settlement", async () => {
      const row = await enqueueOutbound(
        { adapterId: "a", conversationKey: "c", request: makeRequest(), source: "manual" },
        { executionContext: { localAuthorization: LOCAL_PERSON_RUN } }
      )
      await markDeadlettered(row.id, "offline", "offline")
      expect(await execution(row.id)).toMatchObject({ status: "failed" })
      await retryOutboundJob(row.id, "deadlettered")
      await expect(
        admitPersonalCredential(
          { executionRunId: `execution:job:outbound:${row.id}`, delivery: true },
          { source: "lark-user", person: { kind: "local-person" } }
        )
      ).resolves.toMatchObject({ ok: true })
      await expect(
        admitPersonalCredential(
          { executionRunId: `execution:job:outbound:${row.id}` },
          { source: "github-user", person: { kind: "local-person" } }
        )
      ).resolves.toMatchObject({ ok: false })
    })

    it("settles Settings cancellation and plugin veto even without a runner", async () => {
      const row = await create()
      await deleteOutboundJob(row.id)
      expect(await execution(row.id)).toMatchObject({ status: "cancelled" })
    })

    it("rolls back bulk deletion and prior settlement when a later settlement fails", async () => {
      const db = getDb()
      const first = await create()
      const second = await create()
      const eventCount = await db.executionRunEvents.count()
      const append = db.executionRunEvents.add.bind(db.executionRunEvents)
      const settlement = jest
        .spyOn(db.executionRunEvents, "add")
        .mockImplementationOnce(append)
        .mockRejectedValueOnce(new Error("settlement write failed"))
      try {
        await expect(deleteOutboundJobs([first.id, second.id])).rejects.toThrow(
          "settlement write failed"
        )
        for (const row of [first, second]) {
          expect(await db.outboundQueue.get(row.id)).toBeDefined()
          expect(await execution(row.id)).toMatchObject({ status: "running" })
        }
        expect(await db.executionRunEvents.count()).toBe(eventCount)
        expect(await db.syncTombstones.count()).toBe(0)
      } finally {
        settlement.mockRestore()
      }
    })

    it.each(["sent", "deadlettered", "delivery_unknown"] as const)(
      "atomically settles %s before the runner can stop",
      async (status) => {
        const row = await create()
        if (status === "sent") await markSent(row.id, "remote")
        else if (status === "deadlettered") await markDeadlettered(row.id, "veto", "blocked")
        else {
          await markSending(row.id, 50)
          await markDeliveryUnknown(row.id, 50, "ambiguous", "unknown")
        }
        expect(await execution(row.id)).toMatchObject({
          status: status === "sent" ? "completed" : "failed",
        })
      }
    )

    it.each(["delivered", "rejected"] as const)(
      "settles asynchronous %s receipts",
      async (status) => {
        const row = await create()
        await markSending(row.id)
        await markAwaitingDeliveryReceipt(row.id, { id: "receipt" })
        expect(await execution(row.id)).toMatchObject({ status: "running" })
        await recordOutboundDeliveryStatus({
          adapterId: "a",
          conversationKey: "c",
          timestamp: Date.now(),
          update: {
            receiptId: "receipt",
            status,
            ...(status === "delivered" ? { platformMessageId: "remote" } : {}),
          },
        })
        expect(await execution(row.id)).toMatchObject({
          status: status === "delivered" ? "completed" : "failed",
        })
      }
    )

    it("opens an attempt of its own for a retry, and ends the history as the message did", async () => {
      const row = await create()
      await markDeadlettered(row.id, "network", "gave up")
      await retryOutboundJob(row.id, "deadlettered")
      const second = `execution:job:outbound:${row.id}:attempt:2`
      expect(await execution(row.id)).toMatchObject({
        status: "failed",
        retry: { runId: second },
      })
      expect(await getDb().executionRuns.get(second)).toMatchObject({
        status: "running",
        parentRunId: `execution:job:outbound:${row.id}`,
      })
      // A restart in between takes the attempt for what it is.
      await reconcileOutboundJobExecutions()
      expect(await getDb().executionRuns.get(second)).toMatchObject({ status: "running" })
      await markSent(row.id, "remote")
      expect(await getDb().executionRuns.get(second)).toMatchObject({ status: "completed" })
      expect(await execution(row.id)).toMatchObject({ status: "failed" })
    })

    it("records a receipt that arrives after the wait was given up as its own attempt", async () => {
      const row = await create()
      await markSending(row.id)
      await markAwaitingDeliveryReceipt(row.id, { id: "late" })
      await getDb().outboundQueue.update(row.id, {
        lastErrorCode: "receipt_timeout",
        pendingReceipt: { id: "late", acceptedAt: Date.now(), resolvedAt: Date.now() },
      })
      await reconcileOutboundJobExecutions()
      expect(await execution(row.id)).toMatchObject({ status: "failed" })
      await recordOutboundDeliveryStatus({
        adapterId: "a",
        conversationKey: "c",
        timestamp: Date.now(),
        update: { receiptId: "late", status: "delivered", platformMessageId: "remote" },
      })
      expect(await getDb().outboundQueue.get(row.id)).toMatchObject({ status: "sent" })
      const { retry } = (await execution(row.id))!
      expect(await getDb().executionRuns.get(retry!.runId)).toMatchObject({ status: "completed" })
    })

    it("reconciles terminal/missing rows and preserves pending work on startup", async () => {
      const sent = await create(),
        missing = await create(),
        pending = await create()
      await getDb().outboundQueue.update(sent.id, { status: "sent" })
      await getDb().outboundQueue.delete(missing.id)
      await reconcileOutboundJobExecutions()
      expect(await execution(sent.id)).toMatchObject({ status: "completed" })
      expect(await execution(missing.id)).toMatchObject({ status: "cancelled" })
      expect(await execution(pending.id)).toMatchObject({ status: "running" })
    })
  })
  describe("shared asynchronous delivery receipts", () => {
    it("keeps a provider-reviewed rejection out of replay and preserves its evidence", async () => {
      const row = await sending()
      await markAwaitingDeliveryReceipt(row.id, { id: "reviewed" })
      await recordOutboundDeliveryStatus({
        adapterId: "a",
        conversationKey: row.conversationKey,
        timestamp: Date.now(),
        update: { receiptId: "reviewed", status: "rejected" },
      })
      await expect(retryOutboundJob(row.id, "deadlettered")).rejects.toThrow(
        /authorize a new message/
      )
      expect((await getDb().outboundQueue.get(row.id))?.status).toBe("deadlettered")
    })
    it("expires the FIFO hold without resending and accepts late evidence", async () => {
      const row = await sending()
      await markAwaitingDeliveryReceipt(row.id, { id: "late" })
      const next = await enqueue({
        adapterId: "a",
        conversationKey: row.conversationKey,
        request: makeRequest(),
      })
      await expirePendingReceipts(Date.now() + 16 * 60_000)
      expect(await findOlderActiveOutboundSibling(next)).toBeUndefined()
      expect(await getDb().outboundQueue.get(row.id)).toMatchObject({
        status: "delivery_unknown",
        lastErrorCode: "receipt_timeout",
      })
      await recordOutboundDeliveryStatus({
        adapterId: "a",
        conversationKey: row.conversationKey,
        timestamp: Date.now(),
        update: { receiptId: "late", status: "delivered", platformMessageId: "msg" },
      })
      expect(await getDb().outboundQueue.get(row.id)).toMatchObject({
        status: "sent",
        platformMessageId: "msg",
      })
    })

    it("keeps waiting receipts as FIFO heads across drain passes", async () => {
      const first = await sending()
      await markAwaitingDeliveryReceipt(first.id, { id: "audit" })
      const second = await enqueue({
        adapterId: "a",
        conversationKey: first.conversationKey,
        request: makeRequest(),
      })
      expect((await findOlderActiveOutboundSibling(second))?.id).toBe(first.id)
    })
    it("reclaims completed receipt capacity and keeps duplicate terminal evidence evictable", async () => {
      const row = await sending()
      await markAwaitingDeliveryReceipt(row.id, { id: "done" })
      const scope = {
        adapterId: "a",
        conversationKey: row.conversationKey,
        timestamp: Date.now(),
        update: { receiptId: "done", status: "delivered" as const, platformMessageId: "message" },
      }
      await recordOutboundDeliveryStatus(scope)
      await recordOutboundDeliveryStatus(scope)
      const old = await getDb().inboundLedger.where("namespace").equals("connector-status").first()
      expect(old?.deliveryStatus?.resolvedAt).toEqual(expect.any(Number))
      await getDb().inboundLedger.bulkPut(
        Array.from({ length: 9999 }, (_, index) => ({
          id: `terminal-${index}`,
          adapterId: "a",
          namespace: "connector-status" as const,
          platformMessageId: `terminal-${index}`,
          receivedAt: 1,
          deliveryStatus: {
            conversationKey: row.conversationKey,
            update: { receiptId: `terminal-${index}`, status: "rejected" as const },
            timestamp: 1,
            resolvedAt: 2,
          },
        }))
      )
      await expect(
        recordOutboundDeliveryStatus({ ...scope, update: { receiptId: "new", status: "rejected" } })
      ).resolves.toBeUndefined()
      expect(
        await getDb().inboundLedger.where("namespace").equals("connector-status").count()
      ).toBeLessThanOrEqual(10000)
      await getDb().inboundLedger.delete(old!.id)
      await recordOutboundDeliveryStatus(scope)
      const restored = await getDb()
        .inboundLedger.where("namespace")
        .equals("connector-status")
        .filter((item) => item.platformMessageId === "done")
        .first()
      expect(restored?.deliveryStatus?.resolvedAt).toEqual(expect.any(Number))
    }, 60_000)
    async function sending(adapterId = "a", chat = "chat") {
      const row = await enqueue({
        adapterId,
        conversationKey: `matrix:${adapterId}:${chat}`,
        request: makeRequest(),
      })
      await markSending(row.id)
      return row
    }
    it.each(["delivered", "rejected"] as const)(
      "settles exact pending receipt as %s, including callbacks before registration",
      async (status) => {
        const row = await sending()
        await recordOutboundDeliveryStatus({
          adapterId: "a",
          conversationKey: row.conversationKey,
          timestamp: Date.now(),
          update: {
            receiptId: "audit",
            status,
            ...(status === "delivered" ? { platformMessageId: "message" } : {}),
          },
        })
        await markAwaitingDeliveryReceipt(row.id, { id: "audit" })
        expect(await getDb().outboundQueue.get(row.id)).toMatchObject({
          status: status === "delivered" ? "sent" : "deadlettered",
          pendingReceipt: { id: "audit", resolvedAt: expect.any(Number) },
          ...(status === "delivered"
            ? { platformMessageId: "message" }
            : { lastErrorCode: "provider_rejected" }),
        })
      }
    )
    it("rolls back queue, receipt, delivered ledger and SLA when settlement audit fails", async () => {
      const row = await sending()
      await markAwaitingDeliveryReceipt(row.id, { id: "atomic" })
      const db = getDb()
      const sla = {
        id: "receipt-sla",
        slaInboundMessageId: "inbound",
        conversationKey: row.conversationKey,
        sessionId: "session",
        nextResponseDueAt: Date.now() + 60_000,
        createdAt: 1,
        updatedAt: 1,
      }
      await db.conversationOverrides.put(sla)
      await db.outboundQueue.update(row.id, {
        slaReply: { conversationKey: row.conversationKey, messageId: "inbound" },
      })
      const before = await db.outboundQueue.get(row.id)
      const evidence = {
        adapterId: "a",
        conversationKey: row.conversationKey,
        timestamp: Date.now(),
        update: { receiptId: "atomic", status: "delivered" as const, platformMessageId: "message" },
      }
      const failure = jest
        .spyOn(db.connectorAudit, "add")
        .mockRejectedValueOnce(new Error("audit unavailable"))
      try {
        await expect(recordOutboundDeliveryStatus(evidence)).rejects.toThrow("audit unavailable")
      } finally {
        failure.mockRestore()
      }
      expect(await db.outboundQueue.get(row.id)).toEqual(before)
      expect(await db.inboundLedger.where("namespace").equals("connector-status").count()).toBe(0)
      expect(await db.inboundLedger.where("namespace").equals("outbound").count()).toBe(0)
      expect(await db.conversationOverrides.get(sla.id)).toEqual(sla)
      expect(await db.connectorAudit.count()).toBe(0)

      await recordOutboundDeliveryStatus(evidence)
      await recordOutboundDeliveryStatus(evidence)
      expect(await db.outboundQueue.get(row.id)).toMatchObject({
        status: "sent",
        platformMessageId: "message",
      })
      expect(await db.inboundLedger.where("namespace").equals("outbound").count()).toBe(1)
      expect(await db.conversationOverrides.get(sla.id)).toMatchObject({
        firstRespondedAt: expect.any(Number),
      })
      expect((await db.conversationOverrides.get(sla.id))?.nextResponseDueAt).toBeUndefined()
      expect(await db.connectorAudit.count()).toBe(1)
    })
    it("holds accepted work out of retry, terminal wait and retention until a definitive receipt", async () => {
      const row = await sending()
      await markAwaitingDeliveryReceipt(row.id, { id: "audit" })
      expect(await listDueNow({ now: Date.now() + 30 * 86400_000 })).toEqual([])
      expect(await sweepTerminalOutboundRows({ now: Date.now() + 30 * 86400_000 })).toBe(0)
      let settled = false
      const waiting = waitForOutboundTerminal(row.id, 2000).then((value) => {
        settled = true
        return value
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(settled).toBe(false)
      await recordOutboundDeliveryStatus({
        adapterId: "a",
        conversationKey: row.conversationKey,
        timestamp: Date.now(),
        update: { receiptId: "audit", status: "delivered", platformMessageId: "message" },
      })
      expect(await waiting).toMatchObject({ status: "sent", platformMessageId: "message" })
    })
    it("cannot settle a different adapter, conversation, unsent or mirrored job", async () => {
      const row = await sending(),
        other = await sending("other")
      await markAwaitingDeliveryReceipt(row.id, { id: "audit" })
      await markAwaitingDeliveryReceipt(other.id, { id: "audit" })
      for (const [adapterId, conversationKey] of [
        ["a", "matrix:a:elsewhere"],
        ["unknown", row.conversationKey],
      ])
        await recordOutboundDeliveryStatus({
          adapterId,
          conversationKey,
          timestamp: Date.now(),
          update: { receiptId: "audit", status: "delivered", platformMessageId: "forged" },
        })
      expect((await getDb().outboundQueue.get(row.id))?.status).toBe("delivery_unknown")
      expect((await getDb().outboundQueue.get(other.id))?.status).toBe("delivery_unknown")
      const unsent = await enqueue({
        adapterId: "a",
        conversationKey: row.conversationKey,
        request: makeRequest(),
      })
      await expect(markAwaitingDeliveryReceipt(unsent.id, { id: "other" })).rejects.toThrow(
        /sending/
      )
      await getDb().outboundQueue.update(row.id, { syncedFromHost: true })
      await recordOutboundDeliveryStatus({
        adapterId: "a",
        conversationKey: row.conversationKey,
        timestamp: Date.now(),
        update: { receiptId: "audit", status: "delivered", platformMessageId: "message" },
      })
      expect((await getDb().outboundQueue.get(row.id))?.status).toBe("delivery_unknown")
    })
    it("fails conflicting early receipts closed and preserves an already confirmed outcome", async () => {
      const row = await sending()
      const scope = { adapterId: "a", conversationKey: row.conversationKey, timestamp: Date.now() }
      await recordOutboundDeliveryStatus({
        ...scope,
        update: { receiptId: "audit", status: "rejected" },
      })
      await recordOutboundDeliveryStatus({
        ...scope,
        update: { receiptId: "audit", status: "delivered", platformMessageId: "message" },
      })
      await markAwaitingDeliveryReceipt(row.id, { id: "audit" })
      expect((await getDb().outboundQueue.get(row.id))?.status).toBe("delivery_unknown")
      const second = await sending()
      await markAwaitingDeliveryReceipt(second.id, { id: "second" })
      await recordOutboundDeliveryStatus({
        ...scope,
        update: { receiptId: "second", status: "delivered", platformMessageId: "message" },
      })
      await recordOutboundDeliveryStatus({
        ...scope,
        update: { receiptId: "second", status: "rejected" },
      })
      expect(await getDb().outboundQueue.get(second.id)).toMatchObject({
        status: "sent",
        platformMessageId: "message",
      })
      const { claimedAt } = (await getDb().outboundQueue.get(second.id))!
      await markDeliveryUnknown(second.id, claimedAt!, "network", "late network error")
      await markDeadlettered(second.id, "network", "late network error", claimedAt)
      expect((await getDb().outboundQueue.get(second.id))?.status).toBe("sent")
    })
  })
  it("enqueueOutbound creates a pending row with correct defaults", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "telegram:adp_1:chat_1",
      request: makeRequest("key_1"),
    })
    expect(row.id).toMatch(/^oqj_/)
    expect(row.status).toBe("pending")
    expect(row.attempts).toBe(0)
    expect(row.nextAttemptAt).toBeGreaterThan(0)
    expect(row.idempotencyKey).toBe("key_1")
    expect(row.createdAt).toBeGreaterThan(0)
    expect(row.orderSeq).toBe(1)
  })

  it("enqueueOutboundMany keeps a stable FIFO for 1,000 same-millisecond jobs", async () => {
    const now = 123_456
    const requests = Array.from({ length: 1_001 }, (_, index) => ({
      adapterId: "adp_1",
      conversationKey: index === 1_000 ? "conv_other" : "conv_batch",
      request: makeRequest(`batch-${index}`),
      source: "workflow" as const,
    }))

    const rows = await enqueueOutboundMany(requests, { now })

    expect(new Set(rows.map((row) => row.createdAt))).toEqual(new Set([now]))
    expect(rows.slice(0, 1_000).map((row) => row.orderSeq)).toEqual(
      Array.from({ length: 1_000 }, (_, index) => index + 1)
    )
    expect(rows[1_000].orderSeq).toBe(1)
    const storedIds = (
      await getDb()
        .outboundQueue.where("[conversationKey+orderSeq]")
        .between(["conv_batch", 0], ["conv_batch", Infinity])
        .toArray()
    ).map((row) => row.id)
    expect(storedIds).toEqual(rows.slice(0, 1_000).map((row) => row.id))
  })

  it("bounds due reads and uses the injected clock", async () => {
    await enqueueOutboundMany(
      Array.from({ length: OUTBOUND_DUE_BATCH_SIZE + 20 }, (_, index) => ({
        adapterId: "adp_1",
        conversationKey: `conv-${index}`,
        request: makeRequest(`due-${index}`),
        source: "ai-run" as const,
        nextAttemptAt: 500,
      })),
      { now: 100 }
    )

    expect(await listDueNow({ now: 499 })).toHaveLength(0)
    expect(await listDueNow({ now: 500 })).toHaveLength(OUTBOUND_DUE_BATCH_SIZE)
    expect((await listDueNow({ now: 500, limit: 17 })).length).toBeLessThanOrEqual(17)
  })

  it("pickNextDue returns undefined when queue is empty", async () => {
    expect(await pickNextDue()).toBeUndefined()
  })

  it("pickNextDue returns the oldest pending row due now", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    const picked = await pickNextDue()
    expect(picked?.id).toBe(row.id)
  })

  it("pickNextDue does not return rows with nextAttemptAt in the future", async () => {
    await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
      nextAttemptAt: Date.now() + 60_000,
    })
    expect(await pickNextDue()).toBeUndefined()
  })

  it("pickNextDue picks the oldest due row across pending and failed, skipping sent", async () => {
    // Oldest is a failed (retry) row, then a pending one; a sent row that is
    // also "due in the past" must never be returned.
    const failedOld = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_A",
      request: makeRequest("k_failed"),
    })
    await new Promise((r) => setTimeout(r, 2))
    const pendingNewer = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_B",
      request: makeRequest("k_pending"),
    })
    await new Promise((r) => setTimeout(r, 2))
    const sentRow = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_C",
      request: makeRequest("k_sent"),
    })
    await markFailed(failedOld.id, "network", "retry", Date.now() - 1_000)
    await markSent(sentRow.id, "pm_sent")

    const picked = await pickNextDue()
    expect(picked?.id).toBe(failedOld.id)
    expect(picked?.status).toBe("failed")

    // Once the failed one is in flight, the pending row is next.
    await markSending(failedOld.id)
    const next = await pickNextDue()
    expect(next?.id).toBe(pendingNewer.id)
  })

  it("peekNextWakeAt returns the earliest future retry deadline, ignoring due-now rows", async () => {
    expect(await peekNextWakeAt()).toBeUndefined()

    // A row due now contributes nothing to the *future* wake.
    await enqueue({ adapterId: "adp_1", conversationKey: "conv_now", request: makeRequest() })
    expect(await peekNextWakeAt()).toBeUndefined()

    const soon = Date.now() + 5_000
    const later = Date.now() + 60_000
    await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_later",
      request: makeRequest("k_later"),
      nextAttemptAt: later,
    })
    await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_soon",
      request: makeRequest("k_soon"),
      nextAttemptAt: soon,
    })
    expect(await peekNextWakeAt()).toBe(soon)
  })

  it("enqueueOutbound fires the enqueued wake signal", async () => {
    let hits = 0
    const unsubscribe = subscribeOutboundEnqueued(() => {
      hits++
    })
    try {
      await enqueue({ adapterId: "adp_1", conversationKey: "conv_1", request: makeRequest() })
      await enqueue({ adapterId: "adp_1", conversationKey: "conv_2", request: makeRequest() })
      expect(hits).toBe(2)
    } finally {
      unsubscribe()
    }
    // After unsubscribe the handler must stop firing.
    await enqueue({ adapterId: "adp_1", conversationKey: "conv_3", request: makeRequest() })
    expect(hits).toBe(2)
  })

  it("listPendingForConversation returns FIFO order for conversation A", async () => {
    // Interleave jobs for A and B
    const a1 = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_A",
      request: makeRequest(),
    })
    await new Promise((r) => setTimeout(r, 1))
    const _b1 = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_B",
      request: makeRequest(),
    })
    await new Promise((r) => setTimeout(r, 1))
    const a2 = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_A",
      request: makeRequest(),
    })
    await new Promise((r) => setTimeout(r, 1))
    const _b2 = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_B",
      request: makeRequest(),
    })
    await new Promise((r) => setTimeout(r, 1))
    const a3 = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_A",
      request: makeRequest(),
    })

    const aJobs = await listPendingForConversation("conv_A")
    expect(aJobs).toHaveLength(3)
    expect(aJobs.map((j) => j.id)).toEqual([a1.id, a2.id, a3.id])
  })

  it("lists the ids in scope newest first and counts what is unsent, reading no rows", async () => {
    const { outboundQueue } = getDb()
    await outboundQueue.bulkPut(
      (
        [
          ["oldest", "a", "sent"],
          ["dead", "a", "deadlettered"],
          ["moved", "a", "deadlettered", "taken-over"],
          ["taken-over", "b", "pending"],
          ["sending", "a", "sending"],
          ["newest", "a", "pending"],
        ] as const
      ).map(([id, adapterId, status, reroutedToJobId], createdAt) => ({
        id,
        adapterId,
        status,
        createdAt,
        nextAttemptAt: 0,
        conversationKey: "c",
        ...(reroutedToJobId ? { reroutedToJobId } : {}),
      })) as never[]
    )
    const read = await countRowsRead(outboundQueue, async () => {
      expect(await listOutboundJobIds()).toEqual([
        "newest",
        "sending",
        "taken-over",
        "dead",
        "oldest",
      ])
      expect(await listOutboundJobIds({ adapterId: "a" })).toEqual([
        "newest",
        "sending",
        "dead",
        "oldest",
      ])
      expect(await listOutboundJobIds({ status: "pending" })).toEqual(["newest", "taken-over"])
      expect(await listOutboundJobIds({ adapterId: "a", status: "deadlettered" })).toEqual(["dead"])
      expect(await countUnsentOutboundJobs(["a", "b", "idle"])).toEqual(
        new Map([
          ["a", 2],
          ["b", 1],
          ["idle", 0],
        ])
      )
    })
    expect(read).toBe(0)
  })

  it("listPendingForConversation excludes non-pending rows", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    await markSending(row.id)
    const pending = await listPendingForConversation("conv_1")
    expect(pending).toHaveLength(0)
  })

  it("markSending transitions status to sending", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    await markSending(row.id)
    const updated = await getDb().outboundQueue.get(row.id)
    expect(updated?.status).toBe("sending")
    expect(updated?.attempts).toBe(1)
  })

  it("markSending is an atomic claim: only the first caller wins", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    const first = await markSending(row.id)
    const second = await markSending(row.id)
    expect(first).toBe(true)
    // Second claim loses — the row is already 'sending', not pending/failed.
    expect(second).toBe(false)
    const updated = await getDb().outboundQueue.get(row.id)
    // Attempts incremented exactly once (no double-send).
    expect(updated?.attempts).toBe(1)
  })

  it("markSending returns false for an unknown job id", async () => {
    expect(await markSending("nope")).toBe(false)
  })

  it("markSent transitions to sent with platformMessageId", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    await markSent(row.id, "platform_msg_999")
    const updated = await getDb().outboundQueue.get(row.id)
    expect(updated?.status).toBe("sent")
    expect(updated?.lastError).toBeUndefined()
  })

  it("markFailed sets failed status and nextAttemptAt", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    const nextAt = Date.now() + 5000
    await markFailed(row.id, "rate_limited", "Too many requests", nextAt)
    const updated = await getDb().outboundQueue.get(row.id)
    expect(updated?.status).toBe("failed")
    expect(updated?.lastErrorCode).toBe("rate_limited")
    expect(updated?.lastError).toBe("Too many requests")
    expect(updated?.nextAttemptAt).toBe(nextAt)
  })

  it("markDeadlettered sets deadlettered status", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    await markDeadlettered(row.id, "auth_failed", "Invalid token")
    const updated = await getDb().outboundQueue.get(row.id)
    expect(updated?.status).toBe("deadlettered")
    expect(updated?.lastErrorCode).toBe("auth_failed")
    expect(updated?.lastError).toBe("Invalid token")
  })

  it("does not replay a rerouted original or accept two simultaneous retries", async () => {
    const row = await enqueue({
      adapterId: "a",
      conversationKey: "telegram:a:c",
      request: makeRequest(),
    })
    await markDeadlettered(row.id, "failover", "changed bot")
    await getDb().outboundQueue.update(row.id, { reroutedToJobId: "sibling" })
    expect(await retryOutboundJob(row.id, "deadlettered")).toBeUndefined()
    await getDb().outboundQueue.update(row.id, { reroutedToJobId: undefined })
    const results = await Promise.all([
      retryOutboundJob(row.id, "deadlettered"),
      retryOutboundJob(row.id, "deadlettered"),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it("retryOutboundJob re-arms a dead-lettered job and wakes the runner", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    await markDeadlettered(row.id, "auth_failed", "Invalid token")
    let woken = 0
    const unsub = subscribeOutboundEnqueued(() => {
      woken++
    })
    try {
      const replayed = await retryOutboundJob(row.id, "deadlettered")
      expect(replayed?.status).toBe("pending")
      expect(replayed?.attempts).toBe(0)
      expect(replayed?.lastError).toBeUndefined()
      expect(replayed?.lastErrorCode).toBeUndefined()
      expect(replayed?.nextAttemptAt).toBeGreaterThan(0)
      const stored = await getDb().outboundQueue.get(row.id)
      expect(stored?.status).toBe("pending")
      // The replayed row is immediately due.
      expect(await pickNextDue()).toMatchObject({ id: row.id })
      expect(woken).toBeGreaterThan(0)
    } finally {
      unsub()
    }
  })

  it("retryOutboundJob refuses a non-dead-lettered row", async () => {
    const row = await enqueue({
      adapterId: "adp_1",
      conversationKey: "conv_1",
      request: makeRequest(),
    })
    // Still pending — replay must no-op.
    expect(await retryOutboundJob(row.id, "deadlettered")).toBeUndefined()
    const stored = await getDb().outboundQueue.get(row.id)
    expect(stored?.status).toBe("pending")
  })

  it("retryOutboundJob returns undefined for a missing job", async () => {
    expect(await retryOutboundJob("oqj_missing", "deadlettered")).toBeUndefined()
  })

  it("FIFO: 3 conv_A and 2 conv_B interleaved, conv_A returns in createdAt order", async () => {
    const jobs: { key: string; id: string }[] = []
    for (let i = 0; i < 5; i++) {
      const key = i % 2 === 0 ? "conv_A" : "conv_B"
      const row = await enqueue({
        adapterId: "adp_1",
        conversationKey: key,
        request: makeRequest(),
      })
      jobs.push({ key, id: row.id })
      await new Promise((r) => setTimeout(r, 1))
    }
    const aIds = jobs.filter((j) => j.key === "conv_A").map((j) => j.id)
    const queued = await listPendingForConversation("conv_A")
    expect(queued.map((j) => j.id)).toEqual(aIds)
  })

  // v41 — provenance plumbing (ADR-0009 v41 / im-a2ui-warm-eclipse plan).
  describe("v41 — provenance", () => {
    it.each(["ai-run", "manual", "workflow", "draft-approved"] as const)(
      "round-trips source=%s on the row",
      async (source) => {
        const row = await enqueueOutbound({
          adapterId: "adp_1",
          conversationKey: "conv_v41",
          request: makeRequest(`key_${source}`),
          source,
          ...(source === "workflow"
            ? {
                sourceWorkflow: {
                  workflowId: "wf_1",
                  runId: "run_1",
                  nodeId: "n_send_42",
                },
              }
            : {}),
        })
        const stored = await getDb().outboundQueue.get(row.id)
        expect(stored?.source).toBe(source)
        if (source === "workflow") {
          expect(stored?.sourceWorkflow).toEqual({
            workflowId: "wf_1",
            runId: "run_1",
            nodeId: "n_send_42",
          })
        } else {
          expect(stored?.sourceWorkflow).toBeUndefined()
        }
      }
    )

    it("ignores sourceWorkflow when source is not 'workflow'", async () => {
      const row = await enqueueOutbound({
        adapterId: "adp_1",
        conversationKey: "conv_v41_no_wf",
        request: makeRequest("key_no_wf"),
        source: "manual",
        sourceWorkflow: {
          workflowId: "wf_2",
          runId: "run_2",
          nodeId: "n_2",
        },
      })
      const stored = await getDb().outboundQueue.get(row.id)
      // Provenance enforcement: sourceWorkflow MUST be undefined when
      // source !== "workflow" so the inbox UI never renders a workflow
      // badge on a manually-typed message because of a stale field.
      expect(stored?.sourceWorkflow).toBeUndefined()
    })
  })

  // ── v49 — outboundQueue soft cap (inbox optimization plan) ──────────
  //
  // A connection takes no more once this many of its messages wait. It says so
  // before it accepts one, and never drops one it accepted.
  describe("the limit on waiting messages", () => {
    let restoreSoftCap: () => void
    beforeEach(() => {
      restoreSoftCap = __setOutboundQueueSoftCapForTesting(3)
    })
    afterEach(() => restoreSoftCap())

    const seed = (id: string, patch: Partial<OutboundJobRow> = {}) =>
      getDb().outboundQueue.add({
        id,
        adapterId: "adp_full",
        conversationKey: `c_${id}`,
        request: makeRequest(id),
        status: "pending",
        attempts: 0,
        createdAt: 1,
        nextAttemptAt: 1,
        idempotencyKey: id,
        source: "manual",
        ...patch,
      })
    const push = (adapterId: string) =>
      enqueue({ adapterId, conversationKey: `c_${adapterId}`, request: makeRequest("k_new") })
    const audits = () =>
      getDb().connectorAudit.where("kind").equals("outbound.queue_capped").toArray()

    it("restricts the override to valid test values", () => {
      expect(() => __setOutboundQueueSoftCapForTesting(0)).toThrow(/positive safe integer/)

      const mutableEnv = process.env as Record<string, string | undefined>
      const previous = mutableEnv.NODE_ENV
      mutableEnv.NODE_ENV = "production"
      try {
        expect(() => __setOutboundQueueSoftCapForTesting(2)).toThrow(/only available/)
      } finally {
        if (previous === undefined) {
          delete mutableEnv.NODE_ENV
        } else {
          mutableEnv.NODE_ENV = previous
        }
      }

      const restore = __setOutboundQueueSoftCapForTesting(2)
      restore()
      restore()
    })

    it("refuses one more, whatever the waiting ones wait for, and keeps them all", async () => {
      await seed("waiting")
      await seed("retrying", { status: "failed" })
      await push("adp_full")
      expect(await audits()).toEqual([])

      await getDb().outboundQueue.update("waiting", { status: "sending" })
      const refused = push("adp_full")
      await expect(refused).rejects.toBeInstanceOf(OutboundQueueFullError)
      await expect(refused).rejects.toMatchObject({ code: "queue_full", adapterId: "adp_full" })
      const rows = await getDb().outboundQueue.toArray()
      expect(rows.map((row) => row.status).sort()).toEqual(["failed", "pending", "sending"])
      expect(await getDb().executionRuns.where("kind").equals("job").count()).toBe(1)
      expect(await audits()).toEqual([
        expect.objectContaining({ adapterId: "adp_full", conversationKey: "c_adp_full" }),
      ])
    })

    it("counts a batch as a whole", async () => {
      const batch = [1, 2, 3, 4].map((index) => ({
        adapterId: "adp_batch",
        conversationKey: "c_batch",
        request: makeRequest(`batch_${index}`),
        source: "workflow" as const,
      }))
      await expect(enqueueOutboundMany(batch)).rejects.toBeInstanceOf(OutboundQueueFullError)
      expect(await getDb().outboundQueue.count()).toBe(0)
      expect(await enqueueOutboundMany(batch.slice(1))).toHaveLength(3)
    })

    it("does not count history, another connection's messages, or a paired Host's", async () => {
      for (const id of ["h1", "h2", "h3"]) await seed(id, { status: "sent" })
      for (const id of ["m1", "m2", "m3"])
        await seed(id, { status: "failed", syncedFromHost: true })
      for (const id of ["o1", "o2", "o3"]) await seed(id, { adapterId: "adp_jammed" })
      await expect(push("adp_full")).resolves.toMatchObject({ status: "pending" })
      await expect(push("adp_jammed")).rejects.toBeInstanceOf(OutboundQueueFullError)
    })
  })

  // ── P0 — terminal-row retention sweep ────────────────────────────────
  describe("sweepTerminalOutboundRows", () => {
    const seedRow = (
      id: string,
      status: "pending" | "failed" | "sending" | "sent" | "deadlettered",
      createdAt: number
    ) =>
      getDb().outboundQueue.add({
        id,
        adapterId: "adp_sweep",
        conversationKey: `c_${id}`,
        request: makeRequest(`k_${id}`),
        status,
        attempts: 0,
        createdAt,
        updatedAt: createdAt,
        nextAttemptAt: createdAt,
        idempotencyKey: `k_${id}`,
        source: "ai-run",
      })

    it("follows reroutes and distinguishes a missing job in a scheduler snapshot", async () => {
      await seedRow("source", "deadlettered", 1)
      await seedRow("replacement", "sent", 2)
      await getDb().outboundQueue.update("source", { reroutedToJobId: "replacement" })
      const rows = await readOutboundDeliveryJobs(["source", "gone"])
      expect(rows.get("source")).toMatchObject({ id: "replacement", status: "sent" })
      expect(rows.has("gone")).toBe(true)
      expect(rows.get("gone")).toBeUndefined()
    })

    it("reads a shared delivery batch once per reroute hop", async () => {
      const table = getDb().outboundQueue
      await seedRow("ready", "sent", 1)
      await seedRow("original", "deadlettered", 2)
      await seedRow("sibling", "deadlettered", 3)
      await seedRow("replacement", "sent", 4)
      await table
        .where(":id")
        .anyOf(["original", "sibling"])
        .modify({ reroutedToJobId: "replacement" })
      const batch = jest.spyOn(table, "bulkGet")
      const single = jest.spyOn(table, "get")
      try {
        const rows = await readOutboundDeliveryJobs([
          "ready",
          "original",
          "gone",
          "original",
          "sibling",
        ])
        expect(batch).toHaveBeenCalledTimes(2)
        expect(batch).toHaveBeenNthCalledWith(1, ["ready", "original", "gone", "sibling"])
        expect(batch).toHaveBeenNthCalledWith(2, ["replacement"])
        expect(single).not.toHaveBeenCalled()
        expect(rows.get("ready")?.id).toBe("ready")
        expect(rows.get("original")?.status).toBe("sent")
        expect(rows.get("sibling")?.id).toBe("replacement")
        expect(rows.has("gone")).toBe(true)
        expect(rows.get("gone")).toBeUndefined()
      } finally {
        single.mockRestore()
        batch.mockRestore()
      }
    })

    it("keeps what settled just now, however old, and what nobody knows arrived", async () => {
      const now = Date.now()
      const old = now - OUTBOUND_TERMINAL_RETENTION_MS - 1_000
      await seedRow("late", "sent", old)
      await seedRow("unknown", "deadlettered", old)
      await getDb().outboundQueue.update("late", { updatedAt: now })
      await getDb().outboundQueue.update("unknown", { status: "delivery_unknown" })
      expect(await sweepTerminalOutboundRows({ now })).toBe(0)
      expect(await getDb().outboundQueue.count()).toBe(2)
    })

    it("deletes only terminal rows older than the retention window", async () => {
      const now = Date.now()
      const old = now - OUTBOUND_TERMINAL_RETENTION_MS - 1_000
      const young = now - 60_000
      await seedRow("old-sent", "sent", old)
      await seedRow("old-dead", "deadlettered", old)
      await seedRow("old-pending", "pending", old) // active — must survive
      await seedRow("old-failed", "failed", old) // active — must survive
      await seedRow("young-sent", "sent", young) // inside retention — survives

      const deleted = await sweepTerminalOutboundRows({ now })
      expect(deleted).toBe(2)

      const remaining = (await getDb().outboundQueue.toArray()).map((r) => r.id).sort()
      expect(remaining).toEqual(["old-failed", "old-pending", "young-sent"])
    })

    it("tombstones every swept id and none of the kept ones", async () => {
      await getDb().syncTombstones.clear()
      const now = Date.now()
      const old = now - OUTBOUND_TERMINAL_RETENTION_MS - 1_000
      await seedRow("old-sent", "sent", old)
      await seedRow("old-dead", "deadlettered", old)
      await seedRow("old-pending", "pending", old)
      await seedRow("young-sent", "sent", now - 60_000)

      expect(await sweepTerminalOutboundRows({ now })).toBe(2)

      const tombs = await getDb().syncTombstones.where("table").equals("outboundQueue").toArray()
      expect(tombs.map((t) => t.id).sort()).toEqual(["old-dead", "old-sent"])
      // The sweep stamps its own clock on the tombstones.
      expect(tombs.every((t) => t.deletedAt === now)).toBe(true)
    })

    it("records no tombstones when nothing is swept", async () => {
      await getDb().syncTombstones.clear()
      await seedRow("young-sent", "sent", Date.now() - 60_000)
      expect(await sweepTerminalOutboundRows()).toBe(0)
      expect(await getDb().syncTombstones.where("table").equals("outboundQueue").count()).toBe(0)
    })

    it("caps one run at batchLimit and reports the deleted count", async () => {
      const now = Date.now()
      const old = now - OUTBOUND_TERMINAL_RETENTION_MS - 1_000
      for (let i = 0; i < 5; i++) await seedRow(`b-${i}`, "sent", old + i)
      expect(await sweepTerminalOutboundRows({ now, batchLimit: 3 })).toBe(3)
      expect(await getDb().outboundQueue.count()).toBe(2)
      // The next run drains the remainder.
      expect(await sweepTerminalOutboundRows({ now, batchLimit: 3 })).toBe(2)
      expect(await getDb().outboundQueue.count()).toBe(0)
    })

    it("returns 0 on an empty / all-young table", async () => {
      expect(await sweepTerminalOutboundRows()).toBe(0)
    })
  })

  describe("a message nobody knows the fate of", () => {
    const KEY = "telegram:adp_u:chat"

    async function unknownJob(slaReply?: { conversationKey: string; messageId: string }) {
      const row = await enqueueOutbound(
        { adapterId: "adp_u", conversationKey: KEY, request: makeRequest(), source: "manual" },
        { slaReply }
      )
      await markSending(row.id, 5_000)
      await markDeliveryUnknown(row.id, 5_000, "delivery_unknown", "no answer")
      return row
    }
    const stored = (id: string) => getDb().outboundQueue.get(id)
    const runOf = async (id: string) =>
      (await getDb().executionRuns.toArray())
        .filter((run) => run.id.startsWith(`execution:job:outbound:${id}`))
        .map((run) => run.status)

    it("counts as sent from when it went out once somebody confirms it", async () => {
      await getDb().conversationOverrides.put({
        id: "o1",
        conversationKey: KEY,
        sessionId: "s1",
        nextResponseDueAt: 9_000,
        slaInboundMessageId: "in1",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const job = await unknownJob({ conversationKey: KEY, messageId: "in1" })
      expect((await listAwaitingDeliveryVerdict()).map((row) => row.id)).toEqual([job.id])

      await expect(resolveUnknownDelivery(job.id, "delivered")).resolves.toBe(true)

      expect(await stored(job.id)).toMatchObject({ status: "sent" })
      expect((await stored(job.id))?.lastErrorCode).toBeUndefined()
      const sla = await getDb().conversationOverrides.get("o1")
      expect(sla?.nextResponseDueAt).toBeUndefined()
      expect(sla?.firstRespondedAt).toBe(5_000)
      expect(await runOf(job.id)).toEqual(["failed", "completed"])
      const audit = (await getDb().connectorAudit.toArray()).find(
        (entry) => entry.kind === "outbound.delivery_resolved"
      )
      expect(audit?.fields).toEqual({ jobId: job.id, verdict: "delivered", by: "person" })
    })

    it("keeps the platform's own copy as the message's id", async () => {
      const job = await unknownJob()
      await resolveUnknownDelivery(job.id, "delivered", "pm_1")
      expect(await stored(job.id)).toMatchObject({ status: "sent", platformMessageId: "pm_1" })
    })

    it("stays unsent under a code of its own once somebody gives it up", async () => {
      const job = await unknownJob()
      await expect(resolveUnknownDelivery(job.id, "abandoned")).resolves.toBe(true)
      expect(await stored(job.id)).toMatchObject({
        status: "deadlettered",
        lastErrorCode: "delivery_abandoned",
      })
      expect(await runOf(job.id)).toEqual(["failed"])
    })

    it("takes one decision, whoever comes first", async () => {
      const job = await unknownJob()
      await resolveUnknownDelivery(job.id, "abandoned")
      await expect(resolveUnknownDelivery(job.id, "delivered")).resolves.toBe(false)
      expect((await stored(job.id))?.status).toBe("deadlettered")

      const resent = await unknownJob()
      await retryOutboundJob(resent.id, "delivery_unknown")
      await expect(resolveUnknownDelivery(resent.id, "delivered")).resolves.toBe(false)
      expect((await stored(resent.id))?.status).toBe("pending")
    })

    it("leaves alone what a provider still answers for, and a paired Host's copies", async () => {
      const reviewed = await unknownJob()
      await getDb().outboundQueue.update(reviewed.id, {
        pendingReceipt: { id: "audit-1", acceptedAt: 5_000 },
      })
      const mirrored = await unknownJob()
      await getDb().outboundQueue.update(mirrored.id, { syncedFromHost: true })
      expect(await listAwaitingDeliveryVerdict()).toEqual([])
      // A paired Host's are shown here, and settled there.
      expect(
        (await listAwaitingDeliveryVerdict({ ofPairedHost: true })).map((row) => row.id)
      ).toEqual([mirrored.id])
      await recordNotFoundOnPlatform(mirrored.id, 9_000)
      expect((await stored(mirrored.id))?.platformCheckedAt).toBeUndefined()
      for (const { id } of [reviewed, mirrored])
        await expect(resolveUnknownDelivery(id, "delivered")).resolves.toBe(false)
    })

    it("remembers that the platform was asked, until it is sent again", async () => {
      const job = await unknownJob()
      await recordNotFoundOnPlatform(job.id, 7_000)
      expect((await stored(job.id))?.platformCheckedAt).toBe(7_000)
      await retryOutboundJob(job.id, "delivery_unknown")
      expect((await stored(job.id))?.platformCheckedAt).toBeUndefined()
      await recordNotFoundOnPlatform(job.id, 8_000)
      expect((await stored(job.id))?.platformCheckedAt).toBeUndefined()
    })
  })

  describe("deleteOutboundJob", () => {
    it("removes the row and records an outboundQueue sync tombstone", async () => {
      await getDb().syncTombstones.clear()
      const job = await enqueue({
        adapterId: "adp_del",
        conversationKey: "c_del",
        request: makeRequest(),
      })
      const keep = await enqueue({
        adapterId: "adp_del",
        conversationKey: "c_keep",
        request: makeRequest(),
      })

      await deleteOutboundJob(job.id)

      expect(await getDb().outboundQueue.get(job.id)).toBeUndefined()
      expect(await getDb().outboundQueue.get(keep.id)).toBeDefined()
      const tombs = await getDb().syncTombstones.where("table").equals("outboundQueue").toArray()
      expect(tombs.map((t) => t.id)).toEqual([job.id])
      expect(tombs[0]?.deletedAt).toEqual(expect.any(Number))
    })
  })

  // ── P1 — stale `sending` claim recovery ──────────────────────────────
  describe("recoverStaleSendingJobs", () => {
    it("markSending stamps claimedAt for the recovery age signal", async () => {
      const row = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_claim",
        request: makeRequest(),
      })
      await markSending(row.id, 777)
      const stored = (await getDb().outboundQueue.get(row.id)) as
        ({ claimedAt?: number } & typeof row) | undefined
      expect(stored?.claimedAt).toBe(777)
    })

    it("flips a stale sending row back to failed, retryable now", async () => {
      const now = Date.now()
      await getDb().outboundQueue.add({
        id: "stale-1",
        adapterId: "adp_1",
        conversationKey: "conv_stale",
        request: makeRequest("k_stale"),
        status: "sending",
        attempts: 1,
        createdAt: now - 60 * 60_000,
        nextAttemptAt: now - 60 * 60_000,
        idempotencyKey: "k_stale",
        source: "ai-run",
        claimedAt: now - STALE_SENDING_GRACE_MS - 1_000,
      } as never)

      const recovered = await recoverStaleSendingJobs(now)
      expect(recovered).toHaveLength(1)
      expect(recovered[0].id).toBe("stale-1")

      const stored = await getDb().outboundQueue.get("stale-1")
      expect(stored?.status).toBe("failed")
      expect(stored?.lastErrorCode).toBe("stale_sending_recovered")
      expect(stored?.nextAttemptAt).toBe(now)
      // The recovered row is immediately actionable again.
      expect((await pickNextDue())?.id).toBe("stale-1")
    })

    it("leaves the claims of a connection that is still coming up", async () => {
      const row = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_starting",
        request: makeRequest(),
      })
      await markSending(row.id, 1)
      const now = STALE_SENDING_GRACE_MS + 2
      const canRetry = () => false
      const defer = ({ adapterId }: OutboundJobRow) => adapterId === "adp_1"
      expect(await recoverStaleSendingJobs(now, undefined, { canRetry, defer })).toEqual([])
      expect((await getDb().outboundQueue.get(row.id))?.status).toBe("sending")

      const [recovered] = await recoverStaleSendingJobs(now, undefined, { canRetry: () => true })
      // The platform has remembered it since then, and only for so long.
      expect(recovered).toMatchObject({ status: "failed", unconfirmedSince: 1 })
      expect(await getDb().outboundQueue.get(row.id)).toMatchObject({ unconfirmedSince: 1 })
    })

    it("leaves a fresh sending row (inside the grace window) untouched", async () => {
      const row = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_fresh",
        request: makeRequest(),
      })
      await markSending(row.id) // claimedAt = now
      const recovered = await recoverStaleSendingJobs(Date.now())
      expect(recovered).toHaveLength(0)
      expect((await getDb().outboundQueue.get(row.id))?.status).toBe("sending")
    })

    it("transitions non-retryable stale sending rows directly to delivery_unknown without an intermediate failed state, and guards terminal rows (F21)", async () => {
      const now = Date.now()
      await getDb().outboundQueue.add({
        id: "stale-non-idem",
        adapterId: "adp_1",
        conversationKey: "conv_stale_non_idem",
        request: makeRequest("k_non_idem"),
        status: "sending",
        attempts: 1,
        createdAt: now - 60 * 60_000,
        nextAttemptAt: now - 60 * 60_000,
        idempotencyKey: "k_non_idem",
        source: "ai-run",
        claimedAt: now - STALE_SENDING_GRACE_MS - 1_000,
      } as never)

      const recovered = await recoverStaleSendingJobs(now, STALE_SENDING_GRACE_MS, {
        canRetry: () => false,
      })
      expect(recovered).toHaveLength(1)
      expect(recovered[0]?.status).toBe("delivery_unknown")
      expect(recovered[0]?.lastErrorCode).toBe("stale_sending_delivery_unknown")
      expect((await getDb().outboundQueue.get("stale-non-idem"))?.status).toBe("delivery_unknown")
      expect(await pickNextDue()).toBeUndefined()

      // Late stale recovery or error writers must never overwrite a row already settled `sent`.
      const sentRow = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_sent_guard",
        request: makeRequest("k_sent_guard"),
      })
      await markSent(sentRow.id, "pm_already_sent")
      await markDeliveryUnknown(sentRow.id, now, "stale_sending_delivery_unknown", "late recovery")
      for (const claim of [undefined, now]) {
        await markFailed(sentRow.id, "network", "late failure", now + 1_000, claim)
        await markDeadlettered(sentRow.id, "fatal", "late deadletter", claim)
      }
      expect(await getDb().outboundQueue.get(sentRow.id)).toMatchObject({
        status: "sent",
        platformMessageId: "pm_already_sent",
      })
    })
  })

  // ── P3 — post-claim rate-limit unclaim ───────────────────────────────
  describe("unclaimSending", () => {
    it("reverts a sending claim to failed and refunds the attempt", async () => {
      const row = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_unclaim",
        request: makeRequest(),
      })
      await markSending(row.id, 50) // attempts 0 → 1
      const nextAt = Date.now() + 1_000
      await unclaimSending(row.id, 40, "rate_limited", "not this claim", nextAt)
      expect((await getDb().outboundQueue.get(row.id))?.status).toBe("sending")
      await unclaimSending(row.id, 50, "rate_limited", "Token bucket exhausted", nextAt)
      const stored = await getDb().outboundQueue.get(row.id)
      expect(stored?.status).toBe("failed")
      expect(stored?.attempts).toBe(0)
      expect(stored?.lastErrorCode).toBe("rate_limited")
      expect(stored?.nextAttemptAt).toBe(nextAt)
    })

    it("no-ops on rows that are not sending", async () => {
      const row = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_unclaim2",
        request: makeRequest(),
      })
      await unclaimSending(row.id, 50, "rate_limited", "x", Date.now())
      const stored = await getDb().outboundQueue.get(row.id)
      expect(stored?.status).toBe("pending")
      expect(stored?.attempts).toBe(0)
    })
  })

  // ── P1 — persistent idempotency evidence ─────────────────────────────
  describe("findDeliveredByIdempotencyKey", () => {
    it("finds a delivered sibling with the same key, excluding the caller row", async () => {
      const delivered = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_ev",
        request: makeRequest("shared-key"),
      })
      await markSent(delivered.id, "pm_evidence")
      const retry = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_ev",
        request: makeRequest("shared-key"),
      })
      const hit = await findDeliveredByIdempotencyKey("conv_ev", "shared-key", retry.id)
      expect(hit?.id).toBe(delivered.id)
      expect(hit?.platformMessageId).toBe("pm_evidence")
      // The caller row itself never matches.
      expect(
        await findDeliveredByIdempotencyKey("conv_ev", "shared-key", delivered.id)
      ).toBeUndefined()
      // The same key in another conversation is another message.
      expect(await findDeliveredByIdempotencyKey("conv_other", "shared-key")).toBeUndefined()
    })

    it("retains send evidence even without an editable platform id", async () => {
      const pending = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_ev2",
        request: makeRequest("key-2"),
      })
      expect(await findDeliveredByIdempotencyKey("conv_ev2", "key-2")).toBeUndefined()
      await markSent(pending.id)
      const evidence = await findDeliveredByIdempotencyKey("conv_ev2", "key-2")
      expect(evidence?.id).toBe(pending.id)
      expect(evidence?.platformMessageId).toBeUndefined()
    })
  })

  // ── P2 — cross-pass FIFO blocker lookup ──────────────────────────────
  it("does not let a paired Host's row stand before this device's own", async () => {
    const lane = { adapterId: "adp_1", conversationKey: "conv_mirror" }
    const mirrored = await enqueue({ ...lane, request: makeRequest("mirror") })
    await getDb().outboundQueue.update(mirrored.id, { syncedFromHost: true })
    const own = await enqueue({ ...lane, request: makeRequest("own") })
    expect((await listDueConversationHeads()).heads.map((row) => row.id)).toEqual([own.id])
  })

  describe("findOlderActiveOutboundSibling", () => {
    it("returns the oldest active older sibling and skips terminal ones", async () => {
      const older = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_fifo",
        request: makeRequest("k_older"),
      })
      await new Promise((r) => setTimeout(r, 2))
      const newer = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_fifo",
        request: makeRequest("k_newer"),
      })

      // Older sibling deferred (failed) — it blocks the newer one.
      await markFailed(older.id, "network", "retry later", Date.now() + 60_000)
      expect((await findOlderActiveOutboundSibling(newer))?.id).toBe(older.id)

      // Dead-lettered older sibling unblocks the newer one.
      await markDeadlettered(older.id, "max_attempts", "gave up")
      expect(await findOlderActiveOutboundSibling(newer)).toBeUndefined()

      // Sent older sibling unblocks too, and a job never blocks itself.
      await getDb().outboundQueue.update(older.id, { status: "sent" })
      expect(await findOlderActiveOutboundSibling(newer)).toBeUndefined()
      expect(await findOlderActiveOutboundSibling(older)).toBeUndefined()
    })

    it("finds the next active orderSeq sibling after a terminal head", async () => {
      const [head, next, last] = await enqueueOutboundMany(
        ["head", "next", "last"].map((key) => ({
          adapterId: "adp_1",
          conversationKey: "conv_next_fifo",
          request: makeRequest(key),
          source: "ai-run" as const,
        })),
        { now: 5_000 }
      )
      await getDb().outboundQueue.update(head.id, { status: "sent" })
      await getDb().outboundQueue.update(next.id, { status: "deadlettered" })

      expect((await findNextActiveOutboundSibling(head))?.id).toBe(last.id)
    })

    it("finds both neighbours past a long sent history without reading it", async () => {
      const conversationKey = "conv_long"
      const jobs = await enqueueOutboundMany(
        Array.from({ length: 40 }, (_, i) => ({
          adapterId: "adp_1",
          conversationKey,
          request: makeRequest(`long-${i}`),
          source: "ai-run" as const,
        })),
        { now: 5_000 }
      )
      const { outboundQueue } = getDb()
      const [unsettled, settled, waiting, last] = [jobs[20], jobs[25], jobs[38], jobs[39]]
      await outboundQueue
        .where("id")
        .noneOf([waiting.id, last.id])
        .modify((row) => {
          row.status = "sent"
        })
      const receipt = { kind: "test", createdAt: 1 } as never
      await outboundQueue.update(unsettled.id, {
        status: "delivery_unknown",
        pendingReceipt: receipt,
      })
      await outboundQueue.update(settled.id, { status: "delivery_unknown" })

      const read = await countRowsRead(outboundQueue, async () => {
        expect((await findOlderActiveOutboundSibling(last))?.id).toBe(unsettled.id)
        expect((await findNextActiveOutboundSibling(unsettled))?.id).toBe(waiting.id)
        expect((await listPendingForConversation(conversationKey)).map((job) => job.id)).toEqual([
          waiting.id,
          last.id,
        ])
      })
      expect(read).toBeLessThan(10)
      // Once its receipt settles, an unknown delivery no longer holds the lane.
      await outboundQueue.update(unsettled.id, {
        pendingReceipt: { ...(receipt as object), resolvedAt: 2 } as never,
      })
      expect((await findOlderActiveOutboundSibling(last))?.id).toBe(waiting.id)
    })

    it("does not cross conversation boundaries", async () => {
      const otherConv = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_other",
        request: makeRequest("k_other"),
      })
      await new Promise((r) => setTimeout(r, 2))
      const mine = await enqueue({
        adapterId: "adp_1",
        conversationKey: "conv_mine",
        request: makeRequest("k_mine"),
      })
      expect(otherConv.status).toBe("pending")
      expect(await findOlderActiveOutboundSibling(mine)).toBeUndefined()
    })
  })

  describe("workspace (project) scoping", () => {
    it("inherits the conversation override's projectId when present", async () => {
      await getDb().conversationOverrides.add({
        id: "cov_x",
        conversationKey: "telegram:adp_1:chat_1",
        sessionId: "s",
        projectId: "proj-A",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const job = await enqueue({
        adapterId: "adp_1",
        conversationKey: "telegram:adp_1:chat_1",
        request: makeRequest("idem-scope"),
      })
      expect(job.projectId).toBe("proj-A")
    })

    it("falls back to the active project when no override exists", async () => {
      await saveSettings({ activeProjectId: "proj-active" })
      const job = await enqueue({
        adapterId: "adp_1",
        conversationKey: "telegram:adp_1:nokey",
        request: makeRequest("idem-fallback"),
      })
      expect(job.projectId).toBe("proj-active")
    })
  })

  // F1 — truthful feedback across failover / load-balance reroute.
  it("finds the latest job queued under a key", async () => {
    const request = makeRequest()
    const key = request.metadata.idempotencyKey
    expect(await latestJobByIdempotencyKey(key)).toBeUndefined()
    const input = { adapterId: "adp_1", conversationKey: "c1", request }
    await enqueue(input)
    const second = await enqueue(input)
    expect((await latestJobByIdempotencyKey(key))?.id).toBe(second.id)
  })

  describe("waitForOutboundTerminal — reroute following", () => {
    it("resolves immediately for an already-sent job", async () => {
      const job = await enqueue({
        adapterId: "adp_1",
        conversationKey: "c1",
        request: makeRequest(),
      })
      await markSent(job.id, "om_direct")
      const term = await waitForOutboundTerminal(job.id, 5_000)
      expect(term?.status).toBe("sent")
      expect(term?.platformMessageId).toBe("om_direct")
    }, 30_000)

    it("returns undefined for an unknown job id", async () => {
      expect(await waitForOutboundTerminal("oqj_nope", 200)).toBeUndefined()
    }, 30_000)

    it("follows a rerouted-deadlettered job to the sibling's real terminal status", async () => {
      const original = await enqueue({
        adapterId: "adp_1",
        conversationKey: "c1",
        request: makeRequest("orig"),
      })
      await markSending(original.id, 1000)
      const sibling = await enqueueOutbound(
        {
          adapterId: "adp_2",
          conversationKey: "c1",
          request: makeRequest("sib"),
          source: "ai-run",
        },
        {
          reroute: {
            oldJobId: original.id,
            claimedAt: 1000,
            mechanism: "balanced",
            message: "Balanced to adp_2",
          },
        }
      )
      expect(await getDb().outboundQueue.get(original.id)).toMatchObject({
        status: "deadlettered",
        reroutedToJobId: sibling.id,
        reroutedMechanism: "balanced",
      })
      await markSent(sibling.id, "om_sibling")
      // A caller awaiting the ORIGINAL must see the sibling's real delivery,
      // not the reroute dead-letter (the F1 bug).
      const term = await waitForOutboundTerminal(original.id, 5_000)
      expect(term?.id).toBe(sibling.id)
      expect(term?.status).toBe("sent")
      expect(term?.platformMessageId).toBe("om_sibling")
    }, 30_000)

    it("returns a plain deadlettered job as-is when there is no reroute pointer", async () => {
      const job = await enqueue({
        adapterId: "adp_1",
        conversationKey: "c1",
        request: makeRequest(),
      })
      await markDeadlettered(job.id, "max_attempts", "gave up")
      const term = await waitForOutboundTerminal(job.id, 5_000)
      expect(term?.id).toBe(job.id)
      expect(term?.status).toBe("deadlettered")
      expect(term?.reroutedToJobId).toBeUndefined()
    }, 30_000)
  })
})

it("continues past the raw scan budget without revisiting an excluded lane", async () => {
  const restore = __setOutboundQueueSoftCapForTesting(1)
  try {
    const row = await enqueue({
      adapterId: "a",
      conversationKey: "matrix:a:blocked",
      request: makeRequest(),
    })
    await getDb().outboundQueue.bulkAdd(
      Array.from({ length: 1200 }, (_, i) => ({
        ...row,
        id: String(i),
        orderSeq: i + 2,
        nextAttemptAt: i + 1,
        conversationKey: i === 1199 ? "matrix:a:ready" : row.conversationKey,
      }))
    )
    expect(
      (await listDueConversationHeads({ deferAdapter: (id) => id === "a" })).heads
    ).toHaveLength(0)
    const options = { excludeConversationKeys: new Set([row.conversationKey]) }
    const first = await listDueConversationHeads(options)
    expect(first.cursor).toBeDefined()
    expect(first.heads).toHaveLength(0)
    const next = await listDueConversationHeads({ ...options, cursor: first.cursor })
    expect(next.heads.map((j) => j.id)).toEqual(["1199"])
    expect(next.hasMore).toBe(false)
  } finally {
    restore()
  }
})

it("progress and old replies leave a newer SLA due", async () => {
  const conversationKey = "matrix:a:deadline"
  const input = {
    adapterId: "a",
    conversationKey,
    request: makeRequest(),
    source: "ai-run" as const,
  }
  const db = getDb()
  await db.conversationOverrides.put({
    id: "deadline",
    conversationKey,
    sessionId: "session",
    nextResponseDueAt: 20,
    slaInboundMessageId: "B",
    createdAt: 1,
    updatedAt: 1,
  })
  const progress = await enqueueOutbound(input)
  const late = await enqueueOutbound(input, { slaReply: { conversationKey, messageId: "A" } })
  await markSent(progress.id, "p")
  await markSent(late.id, "a")
  expect((await db.conversationOverrides.get("deadline"))?.nextResponseDueAt).toBe(20)
  const notice = await enqueueOutbound({
    ...input,
    source: "manual",
    request: { ...makeRequest(), editTargetMessageId: "usage-card" },
  })
  await markSent(notice.id, "usage")
  expect((await db.conversationOverrides.get("deadline"))?.nextResponseDueAt).toBe(20)
  const manual = await enqueueOutbound(
    { ...input, source: "manual" },
    { slaReply: { conversationKey, messageId: "B" } }
  )
  await markSent(manual.id, "b")
  expect((await db.conversationOverrides.get("deadline"))?.nextResponseDueAt).toBeUndefined()
})

it("consumes a recovered card settlement in exactly one successful edit transaction", async () => {
  const input = {
    adapterId: "a",
    conversationKey: "telegram:a:c",
    request: makeRequest(),
    source: "ai-run" as const,
  }
  const row = await enqueueOutbound(input)
  await markSending(row.id)
  await settleOrCancelOutboundCardJob(row.id, {
    idempotencyKey: "edit",
    surfaceId: "surface",
    state: "done",
    conversationKey: row.conversationKey,
    segments: input.request.segments,
    personalContext: explicitHostPersonalSinkContext("fixed-notice"),
  })
  await markSent(row.id, "msg")
  expect(await listUnsettledCardIds()).toEqual([row.id])
  const schedule = () =>
    enqueueOutbound(
      { ...input, request: { ...makeRequest("edit"), editTargetMessageId: "msg" } },
      { cardSettlement: { jobId: row.id, idempotencyKey: "edit" } }
    )
  const results = await Promise.allSettled([schedule(), schedule()])
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  expect(await listUnsettledCardIds()).toEqual([])
  expect(await getDb().outboundQueue.count()).toBe(2)
})

describe("transactional rerouting", () => {
  async function claimedNotificationJob(claimedAt: number) {
    const original = await enqueue({
      adapterId: "adp_1",
      conversationKey: "telegram:adp_1:chat",
      request: makeRequest("notif"),
    })
    await getDb().outboundQueue.update(original.id, { notificationOperationKey: "op-1" })
    expect(await markSending(original.id, claimedAt)).toBe(true)
    return original
  }

  const reroute = (oldJobId: string) =>
    enqueueOutbound(
      {
        adapterId: "adp_2",
        conversationKey: "telegram:adp_2:chat",
        request: makeRequest("notif:fo:adp_2"),
        source: "ai-run",
      },
      {
        reroute: {
          oldJobId,
          claimedAt: 1000,
          mechanism: "failover",
          message: "Failed over to adp_2",
        },
      }
    )

  it("transfers the unique key before publishing the replacement", async () => {
    const original = await claimedNotificationJob(1000)
    const replacement = await reroute(original.id)
    const old = await getDb().outboundQueue.get(original.id)
    expect(old).toMatchObject({ status: "deadlettered", reroutedToJobId: replacement.id })
    expect(old?.notificationOperationKey).toBeUndefined()
    expect((await getDb().outboundQueue.get(replacement.id))?.notificationOperationKey).toBe("op-1")
  })

  it.each(["deleted", "sent", "reclaimed"])(
    "rolls back the copy when its original was %s",
    async (state) => {
      const original = await claimedNotificationJob(1000)
      if (state === "deleted") await deleteOutboundJob(original.id)
      else {
        await recoverStaleSendingJobs(1000 + STALE_SENDING_GRACE_MS + 1)
        expect(await markSending(original.id, 900000)).toBe(true)
        if (state === "sent") await markSent(original.id, "om_original")
      }
      const before = await getDb().outboundQueue.toArray()
      await expect(reroute(original.id)).rejects.toThrow(OutboundSourceChangedError)
      expect(await getDb().outboundQueue.toArray()).toEqual(before)
    }
  )
})

describe("atomic manual transcript", () => {
  it("does not wake the runner or expose a job when the transcript write aborts", async () => {
    const db = getDb()
    const wake = jest.fn()
    const unsubscribe = subscribeOutboundEnqueued(wake)
    const localMessage = {
      id: "manual-atomic",
      sessionId: "s-manual",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "reply" }],
      createdAt: 1,
      metadata: { replyTo: { messageId: "parent", preview: "quoted" } },
    }
    const input = {
      adapterId: "adp_1",
      conversationKey: "manual-conversation",
      request: makeRequest("atomic-key"),
      source: "manual" as const,
      localMessage,
    }
    const fail = jest
      .spyOn(db.messages, "bulkPut")
      .mockRejectedValueOnce(new Error("mirror failed"))
    try {
      await expect(enqueueOutbound(input)).rejects.toThrow("mirror failed")
      expect(await db.outboundQueue.count()).toBe(0)
      expect(wake).not.toHaveBeenCalled()
      fail.mockRestore()
      const job = await enqueueOutbound(input)
      expect(await db.messages.get(localMessage.id)).toMatchObject({
        ...localMessage,
        metadata: { ...localMessage.metadata, outboundJobId: job.id, personalMarkVersion: 1 },
      })
      expect(wake).toHaveBeenCalledTimes(1)
    } finally {
      fail.mockRestore()
      unsubscribe()
    }
  })
})

describe("delivery feedback", () => {
  it("resolves an active waiter when the persisted delivery becomes sent", async () => {
    const job = await enqueue({
      adapterId: "adp_1",
      conversationKey: "wait-live",
      request: makeRequest(),
    })
    const waiting = waitForOutboundTerminal(job.id, 1_000)
    // Give the actual Dexie live query time to subscribe before the runner's ACK.
    await new Promise((resolve) => setTimeout(resolve, 25))
    await markSent(job.id, "remote-ack")
    await expect(waiting).resolves.toMatchObject({
      id: job.id,
      status: "sent",
      platformMessageId: "remote-ack",
    })
  })

  it("tells whoever waits that the job was deleted, as it tells whoever asks after", async () => {
    const job = await enqueue({
      adapterId: "adp_1",
      conversationKey: "wait-deleted",
      request: makeRequest(),
    })
    const waiting = waitForOutboundTerminal(job.id, 5_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await deleteOutboundJob(job.id)
    await expect(waiting).resolves.toBeUndefined()
    await expect(waitForOutboundTerminal(job.id, 5_000)).resolves.toBeUndefined()
  })

  it("does not show the error of an earlier attempt once the message is sent", async () => {
    const job = await enqueue({
      adapterId: "adp_1",
      conversationKey: "wait-recovered",
      request: makeRequest(),
    })
    await markFailed(job.id, "network", "boom", Date.now())
    await markSending(job.id)
    await markSent(job.id, "remote")
    const row = await waitForOutboundTerminal(job.id, 25)
    expect(row).toMatchObject({ status: "sent" })
    expect(row?.lastError).toBeUndefined()
    expect(row?.lastErrorCode).toBeUndefined()
  })

  it("returns the latest pending status on timeout without retrying or changing the job", async () => {
    const job = await enqueue({
      adapterId: "adp_1",
      conversationKey: "wait-timeout",
      request: makeRequest(),
    })
    await expect(waitForOutboundTerminal(job.id, 25)).resolves.toMatchObject({
      id: job.id,
      status: "pending",
    })
    expect((await getDb().outboundQueue.get(job.id))?.attempts).toBe(0)
  })

  it("treats an ambiguous ACK as terminal evidence and keeps it off automatic dispatch", async () => {
    const job = await enqueue({
      adapterId: "adp_1",
      conversationKey: "ambiguous-ack",
      request: makeRequest(),
    })
    await markSending(job.id, 50)
    await markDeliveryUnknown(job.id, 50, "timeout_after_send", "acknowledgement lost")
    await expect(waitForOutboundTerminal(job.id, 25)).resolves.toMatchObject({
      id: job.id,
      status: "delivery_unknown",
      lastErrorCode: "timeout_after_send",
      lastError: "acknowledgement lost",
    })
    expect(await pickNextDue()).toBeUndefined()
  })
})

it("returns a due retry even when a one-row batch allocates no initial failed quota", async () => {
  const job = await enqueue({
    adapterId: "adp_1",
    conversationKey: "single-retry",
    request: makeRequest(),
  })
  await markFailed(job.id, "network", "retry later", 100)
  expect((await listDueNow({ now: 100, limit: 1 })).map((row) => row.id)).toEqual([job.id])
})

it("keeps durable acceptance when an enqueue wake subscriber throws", async () => {
  const diagnostic = jest.spyOn(console, "error").mockImplementation(() => undefined)
  const unsubscribe = subscribeOutboundEnqueued(() => {
    throw new Error("subscriber failure")
  })
  try {
    const job = await enqueue({
      adapterId: "adp_1",
      conversationKey: "failed-notify",
      request: makeRequest(),
    })
    expect(await getDb().outboundQueue.get(job.id)).toMatchObject({ status: "pending" })
    expect(diagnostic).toHaveBeenCalledWith(
      "[outbound-jobs] enqueue subscriber threw:",
      "subscriber failure"
    )
  } finally {
    unsubscribe()
    diagnostic.mockRestore()
  }
})

it("rolls back a voice enqueue cancelled inside the write transaction without waking the runner", async () => {
  const controller = new AbortController()
  const wake = jest.fn(),
    unsubscribe = subscribeOutboundEnqueued(wake)
  const table = getDb().outboundQueue
  const cancel = () => {
    controller.abort()
  }
  table.hook("creating", cancel)
  try {
    await expect(
      enqueueOutbound(
        {
          adapterId: "adp_1",
          conversationKey: "cancel_voice",
          request: makeRequest("cancel_voice"),
          source: "skill",
        },
        { signal: controller.signal }
      )
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(await table.where("conversationKey").equals("cancel_voice").count()).toBe(0)
    expect(wake).not.toHaveBeenCalled()
  } finally {
    table.hook("creating").unsubscribe(cancel)
    unsubscribe()
  }
})

it("publishes the queue wake only after its exact execution identity commits", async () => {
  const { resolveRunActingIdentity } = await import("@/lib/execution/acting-authority")
  let observed: Promise<unknown> | undefined
  const unsubscribe = subscribeOutboundEnqueued(() => {
    observed = getDb().executionRuns.where("kind").equals("job").first()
  })
  try {
    const job = await enqueueOutbound(
      {
        adapterId: "a",
        conversationKey: "lark:a:c",
        source: "manual",
        request: makeRequest(),
      },
      { executionContext: { sessionId: "s", localAuthorization: LOCAL_PERSON_RUN } }
    )
    expect(await observed).toMatchObject({ id: `execution:job:outbound:${job.id}` })
    expect(await resolveRunActingIdentity("s", `execution:job:outbound:${job.id}`)).toMatchObject({
      trigger: "local",
      authorizingPrincipal: { kind: "local-person" },
    })
  } finally {
    unsubscribe()
  }
})

it("atomically enqueues a delivery child under the real parent's explicit authority", async () => {
  const authority = {
    schemaVersion: 1 as const,
    caps: "explicit-v1" as const,
    permissionMode: "plan" as const,
    maxTurns: 2,
  }
  await getDb().executionRuns.add({
    id: "delivery-parent",
    ...recordedRunMetadata("local", { runId: "delivery-parent" }),
    authority,
    kind: "agent-turn",
    sourceId: "delivery-parent",
    sessionId: "delivery-session",
    title: "Parent",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  })
  const job = await enqueueOutbound(
    { adapterId: "a", conversationKey: "lark:a:c", source: "ai-run", request: makeRequest() },
    { executionContext: { sessionId: "delivery-session", executionRunId: "delivery-parent" } }
  )
  expect(await getDb().outboundQueue.get(job.id)).toMatchObject({ status: "pending" })
  expect(await getDb().executionRuns.get(`execution:job:outbound:${job.id}`)).toMatchObject({
    parentRunId: "delivery-parent",
    authority,
  })
  await expect(
    enqueueOutbound(
      {
        adapterId: "a",
        conversationKey: "missing-parent",
        source: "ai-run",
        request: makeRequest(),
      },
      { executionContext: { executionRunId: "missing" } }
    )
  ).rejects.toThrow("parent unavailable")
  expect(
    await getDb().outboundQueue.where("conversationKey").equals("missing-parent").count()
  ).toBe(0)
})

it("atomically couples draftApproval to outboundQueue insert so rejected or expired drafts never expose a claimable job (F02, F12)", async () => {
  const { createDraft, rejectDraft, DraftApprovalConflictError, DraftExpiredError } =
    await import("./connector-drafts")
  await getDb().executionRuns.add({
    id: "draft-parent",
    ...recordedRunMetadata("local", { runId: "draft-parent" }),
    kind: "agent-turn",
    sourceId: "draft-parent",
    sessionId: "draft-session",
    title: "Parent",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  })

  // 1. Rejected draft: zero outbound jobs ever reach IndexedDB, so markSending cannot claim it.
  const rejectedDraft = await createDraft({
    personalExecutionRunId: "draft-parent",
    conversationKey: "lark:a:rejected",
    sessionId: "draft-session",
    segments: [{ type: "text", text: "do not send" }],
  })
  await rejectDraft(rejectedDraft.id)
  await expect(
    enqueueOutbound(
      {
        adapterId: "a",
        conversationKey: "lark:a:rejected",
        source: "draft-approved",
        request: makeRequest(),
      },
      {
        executionContext: { executionRunId: "draft-parent" },
        draftApproval: { draftId: rejectedDraft.id },
      }
    )
  ).rejects.toBeInstanceOf(DraftApprovalConflictError)
  expect(
    await getDb().outboundQueue.where("conversationKey").equals("lark:a:rejected").count()
  ).toBe(0)

  // 2. Expired draft: flips draft to `expired` and writes zero outbound jobs.
  const expiredDraft = await createDraft({
    personalExecutionRunId: "draft-parent",
    conversationKey: "lark:a:expired",
    sessionId: "draft-session",
    segments: [{ type: "text", text: "too late" }],
    expiresAt: Date.now() - 1_000,
  })
  await expect(
    enqueueOutbound(
      {
        adapterId: "a",
        conversationKey: "lark:a:expired",
        source: "draft-approved",
        request: makeRequest(),
      },
      {
        executionContext: { executionRunId: "draft-parent" },
        draftApproval: { draftId: expiredDraft.id },
      }
    )
  ).rejects.toBeInstanceOf(DraftExpiredError)
  expect((await getDb().connectorDrafts.get(expiredDraft.id))?.status).toBe("expired")
  expect(
    await getDb().outboundQueue.where("conversationKey").equals("lark:a:expired").count()
  ).toBe(0)

  // 3. Pending valid draft: transitions to `approved` with `approvedJobId` in the same tx.
  const validDraft = await createDraft({
    personalExecutionRunId: "draft-parent",
    conversationKey: "lark:a:ok",
    sessionId: "draft-session",
    segments: [{ type: "text", text: "send me" }],
  })
  const job = await enqueueOutbound(
    {
      adapterId: "a",
      conversationKey: "lark:a:ok",
      source: "draft-approved",
      request: makeRequest(),
    },
    {
      executionContext: { executionRunId: "draft-parent" },
      draftApproval: { draftId: validDraft.id },
    }
  )
  expect(await getDb().connectorDrafts.get(validDraft.id)).toMatchObject({
    status: "approved",
    approvedJobId: job.id,
  })
})

it("decides a draft approval on the clock at commit, not before the scope reads (F02)", async () => {
  const { createDraft, DraftExpiredError } = await import("./connector-drafts")
  await getDb().executionRuns.add({
    id: "draft-clock-parent",
    ...recordedRunMetadata("local", { runId: "draft-clock-parent" }),
    kind: "agent-turn",
    sourceId: "draft-clock-parent",
    sessionId: "draft-session",
    title: "Parent",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  })
  const createdAt = Date.now()
  const draft = await createDraft({
    personalExecutionRunId: "draft-clock-parent",
    conversationKey: "lark:a:ttl-race",
    sessionId: "draft-session",
    segments: [{ type: "text", text: "expires mid-approval" }],
    expiresAt: createdAt + 60_000,
  })
  // The TTL elapses while the enqueue awaits its scope reads (the override
  // lookup runs before the write transaction opens).
  let clock = createdAt
  const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => clock)
  const overrides = getDb().conversationOverrides
  const where = overrides.where.bind(overrides)
  const whereSpy = jest.spyOn(overrides, "where").mockImplementation(((index: string) => {
    clock = createdAt + 120_000
    return where(index)
  }) as typeof overrides.where)
  try {
    await expect(
      enqueueOutbound(
        {
          adapterId: "a",
          conversationKey: "lark:a:ttl-race",
          source: "draft-approved",
          request: makeRequest(),
        },
        {
          executionContext: { executionRunId: "draft-clock-parent" },
          draftApproval: { draftId: draft.id },
        }
      )
    ).rejects.toBeInstanceOf(DraftExpiredError)
  } finally {
    whereSpy.mockRestore()
    nowSpy.mockRestore()
  }
  expect((await getDb().connectorDrafts.get(draft.id))?.status).toBe("expired")
  expect(
    await getDb().outboundQueue.where("conversationKey").equals("lark:a:ttl-race").count()
  ).toBe(0)
})

it("pre-warms execution admission modules outside the enqueue transaction so cold imports never suspend it", async () => {
  const { default: Dexie } = await import("dexie")
  const authority = await import("@/lib/execution/acting-authority")
  const parent = await authority.startToolExecutionRun("qq-preload-session", {
    localAuthorization: authority.LOCAL_PERSON_RUN,
  })
  const waitForSpy = jest.spyOn(Dexie, "waitFor")
  try {
    const row = await enqueueOutbound(
      {
        adapterId: "qq-1",
        conversationKey: "qq-official:qq-1:peer",
        source: "ai-run",
        request: makeRequest(),
      },
      { executionContext: { executionRunId: parent.id } }
    )
    expect(waitForSpy).not.toHaveBeenCalled()
    expect(await getDb().executionRuns.get(`execution:job:outbound:${row.id}`)).toMatchObject({
      id: `execution:job:outbound:${row.id}`,
      parentRunId: parent.id,
      status: "running",
    })
  } finally {
    waitForSpy.mockRestore()
  }
})
