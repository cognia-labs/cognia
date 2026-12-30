/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { conversationKeyPrefix, reapAdapterResidue } from "./adapter-residue"
import {
  activateAccountDatabase,
  activeDatabaseName,
  captureDatabaseScope,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import { createDraft, listAllPendingDrafts } from "@/lib/db/connector-drafts"
import { enqueueOutbound, markFailed, markSent } from "@/lib/db/outbound-jobs"
import { removeAdapterInstance } from "./remove-adapter-instance"

jest.mock("@/lib/scheduler/im-push-orphans", () => {
  const actual = jest.requireActual<typeof import("@/lib/scheduler/im-push-orphans")>(
    "@/lib/scheduler/im-push-orphans"
  )
  return { ...actual, pauseImPushTasksOf: jest.fn(actual.pauseImPushTasksOf) }
})

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const KEEP = "other-adapter"
const TARGET = { id: "tg-1", type: "telegram" }

/** Seed one row per table the reaper touches, for the target AND a bystander. */
async function seed(): Promise<void> {
  const db = getDb()
  await db.connectorAudit.bulkPut([
    { id: "a1", adapterId: TARGET.id, kind: "inbound.received", at: 1 },
    { id: "a2", adapterId: KEEP, kind: "inbound.received", at: 1 },
  ] as never)
  await db.inboundLedger.bulkPut([
    { id: "l1", adapterId: TARGET.id, platformMessageId: "m1", receivedAt: 1 },
    { id: "l2", adapterId: KEEP, platformMessageId: "m1", receivedAt: 1 },
  ] as never)
  await db.connectorInboundJobs.bulkPut([
    {
      id: "j1",
      adapterId: TARGET.id,
      platformMessageId: "m1",
      sourceMessageId: "m1",
      conversationKey: `telegram:${TARGET.id}:42`,
      event: {},
      dispatchMode: "fifo",
      status: "completed",
      attempts: 1,
      receivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "j2",
      adapterId: KEEP,
      platformMessageId: "m2",
      sourceMessageId: "m2",
      conversationKey: `telegram:${KEEP}:42`,
      event: {},
      dispatchMode: "fifo",
      status: "completed",
      attempts: 1,
      receivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ] as never)
  await db.outboundQueue.bulkPut([
    {
      id: "o1",
      adapterId: TARGET.id,
      conversationKey: `telegram:${TARGET.id}:42`,
      status: "pending",
      createdAt: 1,
      orderSeq: 1,
    },
    {
      id: "o2",
      adapterId: KEEP,
      conversationKey: `telegram:${KEEP}:42`,
      status: "pending",
      createdAt: 1,
      orderSeq: 1,
    },
  ] as never)
  await db.platformIdentities.bulkPut([
    {
      id: "p1",
      platform: "telegram",
      adapterId: TARGET.id,
      remoteUserId: "7",
      lastSeenAt: 1,
    },
    { id: "p2", platform: "telegram", adapterId: KEEP, remoteUserId: "7", lastSeenAt: 1 },
  ] as never)
  await db.larkMessageImports.bulkPut([
    {
      id: "i1",
      adapterId: TARGET.id,
      chatId: "oc_1",
      sourceHash: "h1",
      sessionId: "s1",
      createdAt: 1,
    },
    { id: "i2", adapterId: KEEP, chatId: "oc_1", sourceHash: "h2", sessionId: "s2", createdAt: 1 },
  ] as never)
  await db.conversationOverrides.bulkPut([
    { id: "c1", conversationKey: `telegram:${TARGET.id}:42`, updatedAt: 1 },
    { id: "c2", conversationKey: `telegram:${KEEP}:42`, updatedAt: 1 },
  ] as never)
  await db.connectorCleanupJobs.bulkPut([
    {
      id: "k1",
      adapterId: TARGET.id,
      reason: "adapter_removed",
      cacheKey: "deadbeef",
      attempts: 0,
      nextAttemptAt: 1,
      createdAt: 1,
    },
  ] as never)
}

describe("conversationKeyPrefix", () => {
  it("uses the same separator conversation keys are built with", () => {
    expect(conversationKeyPrefix(TARGET)).toBe("telegram:tg-1:")
  })

  it("is undefined without a platform kind", () => {
    expect(conversationKeyPrefix({ id: "tg-1" })).toBeUndefined()
  })
})

describe("reapAdapterResidue", () => {
  it("settles waiting and retrying outbound executions through real adapter removal", async () => {
    const db = getDb()
    await db.adapterInstances.put({ id: TARGET.id, type: TARGET.type } as never)
    const create = (adapterId: string) =>
      enqueueOutbound({
        adapterId,
        conversationKey: `telegram:${adapterId}:42`,
        source: "manual",
        nextAttemptAt: Date.now() + 86_400_000,
        request: {
          conversationRef: { platform: "telegram", adapterId, channelId: "42" },
          segments: [{ type: "text", text: "queued" }],
          metadata: { idempotencyKey: crypto.randomUUID() },
        },
      })
    const waiting = await create(TARGET.id)
    const retrying = await create(TARGET.id)
    await markFailed(retrying.id, "offline", "retry later", Date.now() + 86_400_000)
    const sent = await create(TARGET.id)
    await markSent(sent.id, "remote-message")
    const keep = await create(KEEP)

    const result = await removeAdapterInstance(TARGET)

    expect(result.residue.failed).not.toContain("outboundQueue")
    expect(result.residue.reaped.outboundQueue).toBe(3)
    expect(await db.adapterInstances.get(TARGET.id)).toBeUndefined()
    expect((await db.outboundQueue.toArray()).map((row) => row.id)).toEqual([keep.id])
    for (const job of [waiting, retrying, sent, keep]) {
      expect(await db.executionRuns.get(`execution:job:outbound:${job.id}`)).toMatchObject({
        status: job.id === keep.id ? "running" : job.id === sent.id ? "completed" : "cancelled",
      })
    }
    expect(
      (await db.syncTombstones.where("table").equals("outboundQueue").toArray()).map(
        (row) => row.id
      )
    ).toEqual(expect.arrayContaining([waiting.id, retrying.id, sent.id]))
  })

  it("removes the target's rows from every adapter-keyed table", async () => {
    await seed()
    const report = await reapAdapterResidue(TARGET)

    const db = getDb()
    expect(await db.connectorAudit.where("adapterId").equals(TARGET.id).count()).toBe(0)
    expect(await db.inboundLedger.where("adapterId").equals(TARGET.id).count()).toBe(0)
    expect(await db.connectorInboundJobs.where("adapterId").equals(TARGET.id).count()).toBe(0)
    expect(report.reaped["connectorAudit"]).toBe(1)
  })

  it("leaves every other adapter's rows alone", async () => {
    await seed()
    await reapAdapterResidue(TARGET)

    const db = getDb()
    expect(await db.connectorAudit.where("adapterId").equals(KEEP).count()).toBe(1)
    expect(await db.inboundLedger.where("adapterId").equals(KEEP).count()).toBe(1)
    expect(await db.connectorInboundJobs.where("adapterId").equals(KEEP).count()).toBe(1)
    expect(
      await db.outboundQueue.where("[adapterId+status]").equals([KEEP, "pending"]).count()
    ).toBe(1)
    expect(await db.conversationOverrides.get("c2")).toBeDefined()
  })

  it("reaps the compound-indexed tables over the whole adapter", async () => {
    await seed()
    await reapAdapterResidue(TARGET)

    const db = getDb()
    expect(await db.outboundQueue.get("o1")).toBeUndefined()
    expect(await db.platformIdentities.get("p1")).toBeUndefined()
    expect(await db.platformIdentities.get("p2")).toBeDefined()
    expect(await db.larkMessageImports.get("i1")).toBeUndefined()
    expect(await db.larkMessageImports.get("i2")).toBeDefined()
  })

  it("actually executes the [adapterId, minKey]...[adapterId, maxKey] range", async () => {
    // `reap` swallows a throwing range into `failed`, so a key range the engine
    // rejects looks exactly like a table that reaped nothing. Both halves are
    // asserted here. The counts prove rows were matched, and the empty `failed`
    // proves the range ran rather than throwing `DataError`.
    //
    // `Dexie.minKey` is `-Infinity`, which is a valid IndexedDB key. The spec's
    // value-to-key algorithm rejects only `NaN` among numbers. What throws is
    // `undefined` in a key position, and every cursor bound in this repo guards
    // against that.
    await seed()
    const report = await reapAdapterResidue(TARGET)

    expect(report.reaped["outboundQueue"]).toBe(1)
    expect(report.reaped["platformIdentities"]).toBe(1)
    expect(report.reaped["larkMessageImports"]).toBe(1)
    expect(report.failed).toEqual([])
  })

  it("reaps per-conversation policy for this adapter's conversations only", async () => {
    await seed()
    await reapAdapterResidue(TARGET)

    const db = getDb()
    expect(await db.conversationOverrides.get("c1")).toBeUndefined()
    expect(await db.conversationOverrides.get("c2")).toBeDefined()
  })

  it("KEEPS the attachment cleanup ledger — those retries must outlive the bot", async () => {
    // Reaping them would strand the encrypted blob on disk with nothing left
    // that knows which key it belongs to.
    await seed()
    await reapAdapterResidue(TARGET)

    expect(await getDb().connectorCleanupJobs.get("k1")).toBeDefined()
  })

  it("reports conversation tables as unreachable when the platform kind is unknown", async () => {
    await seed()
    const report = await reapAdapterResidue({ id: TARGET.id })

    // "Could not look" must be distinguishable from "nothing to reap".
    expect(report.failed).toContain("conversationOverrides")
    expect(await getDb().conversationOverrides.get("c1")).toBeDefined()
    // The adapter-keyed tables still went.
    expect(await getDb().connectorAudit.where("adapterId").equals(TARGET.id).count()).toBe(0)
  })

  it("omits tables that had nothing to delete", async () => {
    const report = await reapAdapterResidue(TARGET)
    expect(report.reaped).toEqual({})
  })

  it("deletes the adapter's connection:* scheduled tasks through the live scheduler", async () => {
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    const now = new Date()
    const task = (id: string, adapterId: string) => ({
      id,
      name: id,
      type: "connection:presence:refresh" as const,
      trigger: { type: "interval" as const, intervalMs: 60_000 },
      payload: { adapterId },
      config: { maxRetries: 3 } as never,
      notification: {} as never,
      status: "active" as const,
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    await schedulerDb.createTask(task("t-target", TARGET.id))
    await schedulerDb.createTask(task("t-keep", KEEP))

    const report = await reapAdapterResidue(TARGET)

    expect(await schedulerDb.getTask("t-target")).toBeNull()
    expect(await schedulerDb.getTask("t-keep")).not.toBeNull()
    expect(report.reaped["scheduledTasks"]).toBe(1)
  })

  it("leaves nothing to approve or to route by, and keeps the drafts themselves (A10)", async () => {
    const db = getDb()
    const key = `telegram:${TARGET.id}:42`
    const other = `telegram:${KEEP}:42`
    await db.connectorConversationStates.bulkPut([
      { conversationKey: key, adapterId: TARGET.id, activationStatus: "active", updatedAt: 1 },
      { conversationKey: other, adapterId: KEEP, activationStatus: "active", updatedAt: 1 },
    ] as never)
    await createDraft({ conversationKey: key, sessionId: "s", segments: [] })
    await createDraft({ conversationKey: other, sessionId: "s", segments: [] })

    const report = await reapAdapterResidue(TARGET)

    expect(report).toEqual({
      reaped: { connectorConversationStates: 1, connectorDrafts: 1 },
      failed: [],
    })
    expect((await listAllPendingDrafts()).map((row) => row.conversationKey)).toEqual([other])
    expect(await db.connectorDrafts.count()).toBe(2)
    expect(await db.connectorConversationStates.toCollection().primaryKeys()).toEqual([other])
  })

  it("pauses scheduled messages to the connection's chats and says why (A11)", async () => {
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    const { CONNECTION_REMOVED_ERROR } = await import("@/lib/scheduler/attention")
    const now = new Date()
    const task = (id: string, adapterId: string) => ({
      id,
      name: id,
      type: "im-push" as const,
      trigger: { type: "interval" as const, intervalMs: 60_000 },
      payload: { conversationKey: `telegram:${adapterId}:42`, text: "standup" },
      config: { maxRetries: 3 } as never,
      notification: {} as never,
      status: "active" as const,
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    await schedulerDb.createTask(task("push-target", TARGET.id))
    await schedulerDb.createTask(task("push-keep", KEEP))

    const scope = captureDatabaseScope()
    const { pauseImPushTasksOf } = await import("@/lib/scheduler/im-push-orphans")
    const report = await reapAdapterResidue(TARGET, scope)
    expect(report.reaped).toEqual({ scheduledTasks: 1 })
    expect(jest.mocked(pauseImPushTasksOf).mock.lastCall?.[2]).toBe(scope)
    expect(await schedulerDb.getTask("push-target")).toMatchObject({
      status: "paused",
      lastTerminalReason: "auto-paused",
      lastError: CONNECTION_REMOVED_ERROR,
      payload: { text: "standup" },
    })
    expect((await schedulerDb.getTask("push-keep"))?.status).toBe("active")
  })

  it("never throws, and names a table it could not reap", async () => {
    const db = getDb() as unknown as Record<string, unknown>
    const original = db["connectorAudit"]
    db["connectorAudit"] = {
      where: () => ({
        equals: () => ({
          delete: () => Promise.reject(new Error("boom")),
        }),
      }),
    }
    try {
      const report = await reapAdapterResidue(TARGET)
      expect(report.failed).toContain("connectorAudit")
    } finally {
      db["connectorAudit"] = original
    }
  })

  it("stops after the first table when another account owns an adapter with the same ID", async () => {
    const { AccountContentCipher, activateAccountContentCipher, lockAccountContentCipher } =
      await import("@/lib/accounts/content-cipher")
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const scheduler = getTaskScheduler()
    const task = await scheduler.createTask({
      name: "kept",
      status: "paused",
      type: "connection:presence:refresh",
      payload: { adapterId: TARGET.id },
      trigger: { type: "interval", intervalMs: 60000 },
    })
    await seed()
    const account = "adapter-residue-test"
    try {
      activateAccountDatabase(account)
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting(account, activeDatabaseName())
      )
      const audit = getDb().connectorAudit
      const where = audit.where.bind(audit)
      jest.spyOn(audit, "where").mockImplementationOnce(
        () =>
          ({
            equals: (id: string) => ({
              delete: async () => {
                const count = await where("adapterId").equals(id).delete()
                clearAccountDatabaseSelection()
                lockAccountContentCipher()
                return count
              },
            }),
          }) as never
      )
      await expect(reapAdapterResidue(TARGET)).rejects.toMatchObject({
        code: "database_scope_changed",
      })
      expect(await getDb().inboundLedger.get("l1")).toBeDefined()
      expect(await getDb().outboundQueue.get("o1")).toBeDefined()
      expect(await scheduler.getTask(task.id)).toMatchObject({ id: task.id, status: "paused" })
    } finally {
      clearAccountDatabaseSelection()
      lockAccountContentCipher()
    }
  })
})
