import { getDb } from "./schema"
import { mergeTelegramAlbum } from "@/lib/connectors/adapters/telegram/album"
import { countRowsRead, createDbTestFixture } from "./test-fixture"
import {
  decideFailedWorkflowHandOff,
  listFailedWorkflowHandOffs,
  workflowTriggersOwedBefore,
  bindConnectorInboundJobExecutionRun,
  claimConnectorInboundJob,
  claimNextConnectorInboundJob,
  completeConnectorInboundJob,
  acceptConnectorAutomationFanOut,
  acceptConnectorSystemEvent,
  beginConnectorAutomationHandOff,
  deferConnectorAutomationFanOut,
  settleConnectorAutomationFanOut,
  listPendingConnectorAutomationFanOuts,
  conversationInboundJobs,
  countPendingConnectorInboundJobs,
  latestConversationInboundJob,
  recordTelegramAlbumEdit,
  continueConnectorInboundJobSafely,
  dismissConnectorInboundJobRecovery,
  readInboundRecoveryEffects,
  enqueueConnectorInboundJob,
  ensureConnectorInboundJob,
  recordConnectorInboundRecall,
  recordConnectorInboundEdit,
  findConnectorInboundMutation,
  listRecoverableConnectorInboundJobs,
  listPendingConnectorInboundJobs,
  markConnectorInboundJobHistoryOnly,
  markConnectorInboundJobRecoveryRequired,
  stampConnectorInboundJobPrincipal,
  recoverStaleConnectorInboundJobs,
  retryConnectorInboundJobFromStart,
  releaseConnectorInboundJob,
  sweepTerminalConnectorInboundJobs,
  updateConnectorInboundJobPayload,
  acknowledgeConnectorInboundMutation,
  listConnectorInboundMutationJobs,
  INBOUND_HISTORY_RETENTION_MS,
  INBOUND_RECOVERY_RETENTION_MS,
} from "./connector-inbound-jobs"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ConnectorInboundJobRow } from "./connector-types"
import type {
  ExecutionRunInterrupt,
  ExecutionRunStatus,
} from "@cognia/plugin-contract/types/execution/run"
import { createExecutionRun, INTERRUPT_CLAIM_MAX_AGE_MS } from "./execution-runs"
import { acceptDelegation } from "@/lib/execution/delegation"

function event(messageId: string, timestamp: number): NormalizedInboundEvent {
  return {
    platform: "lark",
    adapterId: "lk-1",
    selfId: "bot",
    messageId,
    conversationRef: { platform: "lark", adapterId: "lk-1", channelId: "oc-1" },
    conversationKey: "lark:lk-1:oc-1:omt-1",
    sender: { id: "u-1", platform: "lark", adapterId: "lk-1", remoteUserId: "ou-1" },
    channel: { id: "oc-1", kind: "thread" },
    segments: [{ type: "text", text: messageId }],
    plainText: messageId,
    mentions: { selfMentioned: false, users: [] },
    timestamp,
    raw: {},
  }
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

it("deduplicates individual and partial Telegram album redeliveries in the original chat", async () => {
  const parts = ["1", "2", "3"].map((id) => ({
    ...event(id, 1),
    platform: "telegram" as const,
    conversationKey: "telegram:bot:chat",
    segments: [{ type: "image" as const, url: "tg://file/" + id }],
  }))
  const job = await enqueueConnectorInboundJob(mergeTelegramAlbum(parts), "queue")
  await completeConnectorInboundJob(job.id)
  for (const delivery of [[parts[1]], [parts[2]], parts.slice(1), parts]) {
    const result = await ensureConnectorInboundJob(mergeTelegramAlbum(delivery), "queue")
    expect(result).toMatchObject({ inserted: false, job: { id: job.id } })
  }
  expect(await getDb().connectorInboundJobs.count()).toBe(1)
  const other = { ...mergeTelegramAlbum([parts[1]]), conversationKey: "telegram:bot:other" }
  expect((await ensureConnectorInboundJob(other, "queue")).inserted).toBe(true)
})

describe("reads that do not grow with history", () => {
  const HISTORY = 40
  const jobs = () => getDb().connectorInboundJobs

  async function seedHistory(create: NormalizedInboundEvent) {
    await jobs().bulkAdd(
      Array.from({ length: HISTORY }, (_, i) => ({
        id: `old-${i}`,
        adapterId: create.adapterId,
        platformMessageId: `${create.conversationKey}\u001fold-${i}`,
        sourceMessageId: `old-${i}`,
        conversationKey: create.conversationKey,
        event: { ...create, messageId: `old-${i}` },
        dispatchMode: "queue" as const,
        status: "completed" as const,
        attempts: 1,
        receivedAt: i,
        createdAt: i,
        updatedAt: i,
      }))
    )
  }

  it("counts, lists and claims what waits without reading what is finished", async () => {
    const create = event("waiting", 1_000)
    await seedHistory(create)
    await enqueueConnectorInboundJob(create, "queue")
    await enqueueConnectorInboundJob(event("steered", 999), "steer")
    const { conversationKey } = create

    expect(
      await countRowsRead(jobs(), async () =>
        expect(await countPendingConnectorInboundJobs(conversationKey)).toBe(2)
      )
    ).toBe(0)
    expect(
      await countRowsRead(jobs(), async () =>
        expect(
          (await listPendingConnectorInboundJobs(conversationKey)).map((job) => job.sourceMessageId)
        ).toEqual(["steered", "waiting"])
      )
    ).toBe(2)
    expect(
      await countRowsRead(jobs(), async () =>
        expect(
          (await claimNextConnectorInboundJob(conversationKey, { leaseOwner: "a", leaseMs: 1 }))
            ?.sourceMessageId
        ).toBe("steered")
      )
    ).toBeLessThanOrEqual(4)
    expect(await conversationInboundJobs(conversationKey, "running").count()).toBe(1)
    expect(
      await countRowsRead(jobs(), async () =>
        expect(
          (await latestConversationInboundJob(conversationKey, () => true))?.sourceMessageId
        ).toBe("waiting")
      )
    ).toBe(3)
  })

  it("claims two messages of one instant in the platform's own order", async () => {
    for (const id of ["10", "9"])
      await enqueueConnectorInboundJob(event(id, 5), "queue", { now: 5 })
    const { conversationKey } = event("9", 5)
    const claim = () =>
      claimNextConnectorInboundJob(conversationKey, { leaseOwner: "a", leaseMs: 1 })
    expect((await claim())?.sourceMessageId).toBe("9")
    expect((await claim())?.sourceMessageId).toBe("10")
    expect(await claim()).toBeUndefined()
  })

  it("finds an edited or recalled message, and the open mutations, by key", async () => {
    const create = event("source", 1_000)
    await seedHistory(create)
    await enqueueConnectorInboundJob(create, "queue")
    // The platform names the chat, not the thread the message was filed under.
    const chat = { ...create, conversationKey: "lark:lk-1:oc-1", replacesMessageId: "source" }

    const edited = await countRowsRead(jobs(), () =>
      recordConnectorInboundEdit({ ...chat, kind: "edit", messageId: "e1", plainText: "fixed" })
    )
    expect(edited).toBeLessThan(10)
    expect(
      await countRowsRead(jobs(), async () => {
        const open = await listConnectorInboundMutationJobs()
        expect(open.map((job) => job.pendingEdit?.plainText)).toEqual(
          expect.arrayContaining(["fixed"])
        )
      })
    ).toBeLessThanOrEqual(2)

    const recalled = await countRowsRead(jobs(), () =>
      recordConnectorInboundRecall({ ...chat, kind: "delete", messageId: "r1" }, 2_000)
    )
    expect(recalled).toBeLessThan(10)
    const row = await jobs()
      .where("[adapterId+sourceMessageId]")
      .equals(["lk-1", "source"])
      .toArray()
    expect(row.find((job) => job.conversationKey === create.conversationKey)?.recalledAt).toBe(
      2_000
    )
  })

  it("finds the album a photo belongs to without reading the conversation", async () => {
    const photo = (messageId: string): NormalizedInboundEvent => ({
      ...event(messageId, 1_000),
      platform: "telegram",
      conversationKey: "telegram:lk-1:chat",
      segments: [{ type: "image", mediaKey: messageId, url: "" } as never],
    })
    const parts = [photo("1"), photo("2"), photo("3")]
    await seedHistory(parts[0])
    const album = mergeTelegramAlbum(parts)
    const { job } = await ensureConnectorInboundJob(album, "queue")
    expect(job.coveredMessageIds).toEqual(["1", "2", "3"])

    expect(
      await countRowsRead(jobs(), async () =>
        expect(
          (await ensureConnectorInboundJob(mergeTelegramAlbum(parts.slice(1)), "queue")).inserted
        ).toBe(false)
      )
    ).toBe(1)
    // Another chat numbers its messages the same way.
    const elsewhere = { ...mergeTelegramAlbum(parts.slice(1)), conversationKey: "telegram:lk-1:b" }
    expect((await ensureConnectorInboundJob(elsewhere, "queue")).inserted).toBe(true)
    expect(
      await recordTelegramAlbumEdit({ ...parts[2], kind: "edit", replacesMessageId: "3" })
    ).toBeDefined()
    expect((await jobs().get(job.id))?.mutationPending).toBe(1)
  })
})

it("keeps a message whose platform gave no usable time", async () => {
  const create = event("no-time", Number.NaN)
  await enqueueConnectorInboundJob(create, "queue", { now: 7 })
  expect(await listPendingConnectorInboundJobs(create.conversationKey)).toMatchObject([
    { sourceMessageId: "no-time", receivedAt: 7 },
  ])
})

it("does not acknowledge a newer mutation using an older window's token", async () => {
  const create = event("ack-source", 1)
  const job = await enqueueConnectorInboundJob(create, "queue")
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    messageId: "edit-1",
    replacesMessageId: create.messageId,
    timestamp: 2,
  })
  const first = (await getDb().connectorInboundJobs.get(job.id))!
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    messageId: "edit-2",
    replacesMessageId: create.messageId,
    timestamp: 3,
  })
  await acknowledgeConnectorInboundMutation(job.id, first.mutationRevision)
  const latest = (await getDb().connectorInboundJobs.get(job.id))!
  expect(latest.mutationPending).toBe(1)
  expect(await listConnectorInboundMutationJobs()).toEqual([latest])
  await acknowledgeConnectorInboundMutation(job.id, latest.mutationRevision)
  expect(await listConnectorInboundMutationJobs()).toEqual([])
})

it("retains an unapplied mutation with canonical history until its exact ACK", async () => {
  const create = event("pinned-source", 1)
  const job = await enqueueConnectorInboundJob(create, "queue")
  await completeConnectorInboundJob(job.id)
  await getDb().messages.put({
    id: "pinned-row",
    sessionId: "pinned-session",
    role: "user",
    createdAt: 1,
    parts: [{ type: "text", text: "original" }],
    platformMessageId: create.messageId,
    metadata: {
      platformMessage: {
        messageId: create.messageId,
        platform: create.platform,
        adapterId: create.adapterId,
        conversationKey: create.conversationKey,
        sender: create.sender,
      },
    },
  })
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    messageId: "pinned-edit",
    replacesMessageId: create.messageId,
    timestamp: 2,
  })
  const current = (await getDb().connectorInboundJobs.get(job.id))!
  const now = current.updatedAt + INBOUND_HISTORY_RETENTION_MS + 1
  expect(await sweepTerminalConnectorInboundJobs({ now })).toBe(0)
  await acknowledgeConnectorInboundMutation(job.id, current.mutationRevision)
  expect(await sweepTerminalConnectorInboundJobs({ now })).toBe(1)
})

it.each(["edit", "delete"] as const)(
  "rolls back a new %s placeholder if its mutation write fails",
  async (kind) => {
    const mutation = { ...event(`atomic-${kind}`, 2), kind, replacesMessageId: "original" }
    const db = getDb()
    const write = jest
      .spyOn(db.connectorInboundJobs, "update")
      .mockRejectedValueOnce(new Error("injected mutation write failure"))
    try {
      await expect(
        kind === "edit"
          ? recordConnectorInboundEdit(mutation)
          : recordConnectorInboundRecall(mutation, 2)
      ).rejects.toThrow("injected mutation write failure")
    } finally {
      write.mockRestore()
    }
    db.close()
    await db.open()
    expect(await db.connectorInboundJobs.count()).toBe(0)
  }
)

it("removes a Matrix replacement redacted before its original or before the replacement", async () => {
  const create = {
    ...event("!r:s|$original", 1),
    platform: "matrix" as const,
    conversationKey: "matrix:lk-1:!r:s",
  }
  const edit = {
    ...create,
    kind: "edit" as const,
    messageId: "!r:s|$edit",
    replacesMessageId: create.messageId,
    timestamp: 2,
    raw: { event_id: "$edit" },
    plainText: "withdrawn",
  }
  const recall = {
    ...create,
    kind: "delete" as const,
    messageId: "!r:s|$redaction",
    replacesMessageId: edit.messageId,
    timestamp: 3,
  }
  await recordConnectorInboundRecall(recall, 3)
  await recordConnectorInboundEdit(edit)
  await ensureConnectorInboundJob(create, "queue")
  expect((await findConnectorInboundMutation(create))?.pendingEdit).toBeUndefined()
  expect((await findConnectorInboundMutation(create))?.recalledAt).toBeUndefined()
})

it("retains a threaded recall fence as long as its queued source survives", async () => {
  const create = {
    ...event("recall-retained-source", 100),
    platform: "matrix" as const,
    conversationKey: "matrix:lk-1:!room:srv:$thread",
  }
  const { job } = await ensureConnectorInboundJob(create, "queue", { now: 100 })
  await recordConnectorInboundRecall(
    {
      ...create,
      kind: "delete",
      replacesMessageId: create.messageId,
      conversationKey: "matrix:lk-1:!room:srv",
    },
    200
  )
  await sweepTerminalConnectorInboundJobs({ now: 200 + INBOUND_HISTORY_RETENTION_MS + 1 })
  expect((await getDb().connectorInboundJobs.get(job.id))?.status).toBe("queued")
  expect((await findConnectorInboundMutation(create))?.recalledAt).toBe(200)
})

it("rechecks a terminal retention snapshot before deleting a promoted late create", async () => {
  const create = event("sweep-promoted", 1)
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    replacesMessageId: create.messageId,
    timestamp: 2,
  })
  const db = getDb()
  const placeholder = (await db.connectorInboundJobs.toArray())[0]
  await db.connectorInboundJobs.update(placeholder.id, { updatedAt: 0 })
  const collection = db.connectorInboundJobs.toCollection()
  const prototype = Object.getPrototypeOf(collection) as { toArray: typeof collection.toArray }
  const original = prototype.toArray
  const read = jest.spyOn(prototype, "toArray").mockImplementation(async function (
    this: typeof collection
  ) {
    const rows = (await Reflect.apply(original, this, [])) as ConnectorInboundJobRow[]
    if (rows.some((row) => row.id === placeholder.id)) {
      read.mockRestore()
      await ensureConnectorInboundJob(create, "queue")
    }
    return rows
  } as never)
  try {
    await expect(
      sweepTerminalConnectorInboundJobs({ now: INBOUND_HISTORY_RETENTION_MS + 1 })
    ).resolves.toBe(0)
    expect((await db.connectorInboundJobs.get(placeholder.id))?.status).toBe("queued")
  } finally {
    read.mockRestore()
  }
})

it("keeps equal-clock Matrix edit ordering after recovery payload compaction", async () => {
  const create = { ...event("!room:srv|$original", 1), platform: "matrix" as const }
  const accepted = await ensureConnectorInboundJob(create, "queue")
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    messageId: "!room:srv|$z",
    replacesMessageId: create.messageId,
    timestamp: 20,
    raw: { event_id: "$z" },
    plainText: "newest",
  })
  await markConnectorInboundJobRecoveryRequired(accepted.job.id, "recovery")
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    messageId: "!room:srv|$a",
    replacesMessageId: create.messageId,
    timestamp: 20,
    raw: { event_id: "$a" },
    plainText: "stale",
  })
  expect((await findConnectorInboundMutation(create))?.pendingEdit?.plainText).toBe("newest")
})

it("keeps early Matrix edit candidates separate until the original author is known", async () => {
  const create = {
    ...event("!room:srv|$original", 1),
    platform: "matrix" as const,
    conversationKey: "matrix:lk-1:!room:srv",
    sender: { ...event("", 1).sender, remoteUserId: "@alice:srv" },
  }
  const forged = {
    ...create,
    kind: "edit" as const,
    messageId: "!room:srv|$z",
    replacesMessageId: create.messageId,
    timestamp: 3,
    sender: { ...create.sender, remoteUserId: "@mallory:srv" },
    plainText: "forged",
  }
  const valid = {
    ...create,
    kind: "edit" as const,
    messageId: "!room:srv|$a",
    replacesMessageId: create.messageId,
    timestamp: 2,
    plainText: "valid",
  }
  await recordConnectorInboundEdit(forged)
  await recordConnectorInboundEdit(valid)
  expect((await findConnectorInboundMutation(create))?.pendingEdit?.plainText).toBe("valid")
  const accepted = await ensureConnectorInboundJob(create, "queue")
  expect(accepted.job.pendingEdit?.plainText).toBe("valid")
  await recordConnectorInboundEdit({ ...forged, timestamp: 4 })
  expect((await findConnectorInboundMutation(create))?.pendingEdit?.plainText).toBe("valid")
})

it("promotes an edit that arrived before the create exactly once", async () => {
  const create = event("edit-before-enqueue", 1)
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    replacesMessageId: create.messageId,
    timestamp: 2,
    plainText: "edited",
  })
  const accepted = await ensureConnectorInboundJob(create, "queue")
  expect(accepted.inserted).toBe(true)
  expect(accepted.job.status).toBe("queued")
  expect(accepted.job.pendingEdit?.plainText).toBe("edited")
  expect((await ensureConnectorInboundJob(create, "queue")).inserted).toBe(false)
})

it("never promotes an early edit placeholder once the message has been recalled", async () => {
  const create = event("edit-then-recall", 1)
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    replacesMessageId: create.messageId,
    timestamp: 2,
  })
  await recordConnectorInboundRecall(
    { ...create, kind: "delete", replacesMessageId: create.messageId },
    3
  )
  expect((await ensureConnectorInboundJob(create, "queue")).inserted).toBe(false)
  expect((await findConnectorInboundMutation(create))?.recalledAt).toBe(3)
})

it("keeps only the newest queued edit and never replaces a recall with an edit", async () => {
  const create = event("pending-edit", 1)
  await ensureConnectorInboundJob(create, "queue")
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    replacesMessageId: create.messageId,
    timestamp: 3,
    plainText: "new",
  })
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    replacesMessageId: create.messageId,
    timestamp: 2,
    plainText: "old",
  })
  expect((await findConnectorInboundMutation(create))?.pendingEdit?.plainText).toBe("new")
  await recordConnectorInboundRecall(
    { ...create, kind: "delete", replacesMessageId: create.messageId },
    4
  )
  await recordConnectorInboundEdit({
    ...create,
    kind: "edit",
    replacesMessageId: create.messageId,
    timestamp: 5,
    plainText: "resurrect",
  })
  expect((await findConnectorInboundMutation(create))?.recalledAt).toBe(4)
})

it("fences a queued or delayed create after a threadless recall without crossing chat scope", async () => {
  const create = event("om-recalled", 1)
  await ensureConnectorInboundJob(create, "queue")
  await recordConnectorInboundRecall(
    {
      ...create,
      kind: "delete",
      replacesMessageId: create.messageId,
      conversationKey: "lark:lk-1:oc-1",
    },
    2
  )
  expect((await findConnectorInboundMutation(create))?.recalledAt).toBe(2)
  expect(
    (await findConnectorInboundMutation({ ...create, conversationKey: "lark:lk-1:oc-10" }))
      ?.recalledAt
  ).toBeUndefined()
  expect(
    (await findConnectorInboundMutation({ ...create, adapterId: "other" }))?.recalledAt
  ).toBeUndefined()
})

describe("connector inbound jobs", () => {
  it("deduplicates, claims in FIFO order, and completes durably", async () => {
    const first = await enqueueConnectorInboundJob(event("om-1", 10), "queue", { now: 100 })
    const duplicate = await enqueueConnectorInboundJob(event("om-1", 10), "queue", { now: 200 })
    await enqueueConnectorInboundJob(event("om-2", 20), "steer", { now: 300 })

    expect(duplicate).toEqual(first)
    expect(await listPendingConnectorInboundJobs(first.conversationKey)).toHaveLength(2)

    const claimed = await claimNextConnectorInboundJob(first.conversationKey, {
      leaseOwner: "runner-1",
      leaseMs: 30_000,
      now: 1_000,
    })
    expect(claimed).toEqual(
      expect.objectContaining({
        id: first.id,
        status: "running",
        leaseOwner: "runner-1",
        leaseExpiresAt: 31_000,
      })
    )

    await completeConnectorInboundJob(first.id, { executionRunId: "run-1", now: 2_000 })
    expect(await getDb().connectorInboundJobs.get(first.id)).toEqual(
      expect.objectContaining({ status: "completed", executionRunId: "run-1" })
    )
  })

  it("reports whether insertion won and scopes platform ids by conversation", async () => {
    const firstEvent = event("42", 10)
    const otherConversation = {
      ...event("42", 20),
      conversationKey: "lark:lk-1:oc-2:omt-2",
    }

    const first = await ensureConnectorInboundJob(firstEvent, "queue", { now: 100 })
    const duplicate = await ensureConnectorInboundJob(firstEvent, "steer", { now: 200 })
    const other = await ensureConnectorInboundJob(otherConversation, "queue", { now: 300 })

    expect(first.inserted).toBe(true)
    expect(duplicate).toEqual({ job: first.job, inserted: false })
    expect(other.inserted).toBe(true)
    expect(other.job.id).not.toBe(first.job.id)
    expect(first.job.sourceMessageId).toBe("42")
  })

  it("converges when another delivery wins the unique insert race", async () => {
    const db = getDb()
    const actualAdd = db.connectorInboundJobs.add.bind(db.connectorInboundJobs)
    jest.spyOn(db.connectorInboundJobs, "add").mockImplementationOnce((row) =>
      actualAdd(row).then(() => {
        throw new Error("ConstraintError")
      })
    )

    const result = await ensureConnectorInboundJob(event("om-race", 10), "queue", { now: 100 })

    expect(result.inserted).toBe(false)
    expect(result.job.sourceMessageId).toBe("om-race")
    expect(await db.connectorInboundJobs.count()).toBe(1)
  })

  it("surfaces an insert failure when no competing durable row exists", async () => {
    jest
      .spyOn(getDb().connectorInboundJobs, "add")
      .mockRejectedValueOnce(new Error("storage unavailable"))

    await expect(
      ensureConnectorInboundJob(event("om-failed-insert", 10), "queue", { now: 100 })
    ).rejects.toThrow("storage unavailable")
  })

  it("updates the durable payload, claims a specific job, and exposes recoverable work", async () => {
    const initial = await enqueueConnectorInboundJob(event("om-update", 10), "queue", { now: 100 })
    const transformed = {
      ...event("om-update", 10),
      plainText: "transformed",
      segments: [{ type: "text" as const, text: "transformed" }],
    }
    await updateConnectorInboundJobPayload(initial.id, transformed, "steer", { now: 200 })

    expect(await listRecoverableConnectorInboundJobs()).toEqual([
      expect.objectContaining({ id: initial.id, status: "steering", dispatchMode: "steer" }),
    ])
    await expect(
      claimConnectorInboundJob(initial.id, { leaseOwner: "runner", leaseMs: 100, now: 300 })
    ).resolves.toEqual(expect.objectContaining({ status: "running", event: transformed }))
  })

  it("does not mutate or claim missing and terminal jobs", async () => {
    await expect(countPendingConnectorInboundJobs("missing-conversation")).resolves.toBe(0)
    await expect(
      claimConnectorInboundJob("missing-job", { leaseOwner: "runner", leaseMs: 100, now: 1 })
    ).resolves.toBeUndefined()
    await expect(
      claimNextConnectorInboundJob("missing-conversation", {
        leaseOwner: "runner",
        leaseMs: 100,
        now: 1,
      })
    ).resolves.toBeUndefined()
    await updateConnectorInboundJobPayload("missing-job", event("missing", 1), "steer")

    const terminal = await enqueueConnectorInboundJob(event("om-terminal", 10), "queue")
    await completeConnectorInboundJob(terminal.id)
    await updateConnectorInboundJobPayload(terminal.id, event("om-terminal", 20), "steer")

    await expect(
      claimConnectorInboundJob(terminal.id, { leaseOwner: "runner", leaseMs: 100, now: 1 })
    ).resolves.toBeUndefined()
    await expect(bindConnectorInboundJobExecutionRun(terminal.id, "run-late")).resolves.toBe(false)
    expect(await getDb().connectorInboundJobs.get(terminal.id)).toMatchObject({
      status: "completed",
      dispatchMode: "queue",
    })
  })

  it("records non-executing overflow and ambiguous execution recovery states", async () => {
    const overflow = await enqueueConnectorInboundJob(event("om-overflow", 10), "queue")
    await markConnectorInboundJobHistoryOnly(overflow.id, "pending_limit_exceeded", { now: 200 })
    expect(await getDb().connectorInboundJobs.get(overflow.id)).toEqual(
      expect.objectContaining({ status: "history_only", recoveryReason: "pending_limit_exceeded" })
    )

    const ambiguous = await enqueueConnectorInboundJob(event("om-ambiguous", 20), "steer")
    await markConnectorInboundJobRecoveryRequired(ambiguous.id, "route_handler_failed", {
      error: "tool may have run",
      now: 300,
    })
    expect(await getDb().connectorInboundJobs.get(ambiguous.id)).toEqual(
      expect.objectContaining({
        status: "recovery_required",
        recoveryReason: "route_handler_failed",
        lastError: "tool may have run",
      })
    )
  })

  it("requires an explicit recovery action and distinguishes safe continuation from full retry", async () => {
    const continuing = await enqueueConnectorInboundJob(
      {
        ...event("om-continue", 10),
        channelData: { activeRunDispatchMode: "steer" },
      },
      "queue"
    )
    await markConnectorInboundJobRecoveryRequired(continuing.id, "ambiguous")
    await expect(
      continueConnectorInboundJobSafely(continuing.id, {
        now: 400,
        recoveryAnchor: { version: 1, attemptId: "attempt-2" },
      })
    ).resolves.toBe(true)
    expect(await getDb().connectorInboundJobs.get(continuing.id)).toEqual(
      expect.objectContaining({
        status: "steering",
        dispatchMode: "steer",
        recoveryReason: "operator_continue_at_safe_boundary",
        event: expect.objectContaining({
          channelData: expect.objectContaining({
            dispatchIntent: "steer-replay",
            recoveryIntent: "continue_safely",
            recoveryAnchor: { version: 1, attemptId: "attempt-2" },
          }),
          plainText: expect.not.stringContaining("om-continue"),
        }),
      })
    )
    expect(
      (await getDb().connectorInboundJobs.get(continuing.id))?.event.channelData
        ?.activeRunDispatchMode
    ).toBeUndefined()

    const retrying = await enqueueConnectorInboundJob(event("om-retry", 20), "steer")
    await markConnectorInboundJobRecoveryRequired(retrying.id, "ambiguous")
    await expect(
      retryConnectorInboundJobFromStart(retrying.id, { confirmed: true, expectedUpdatedAt: 0 })
    ).resolves.toBe(false)
    await expect(
      retryConnectorInboundJobFromStart(retrying.id, { confirmed: true, now: 500 })
    ).resolves.toBe(true)
    expect(await getDb().connectorInboundJobs.get(retrying.id)).toEqual(
      expect.objectContaining({
        status: "queued",
        dispatchMode: "queue",
        recoveryReason: "operator_retry_from_start",
      })
    )

    const dismissed = await enqueueConnectorInboundJob(event("om-dismiss", 30), "queue")
    await markConnectorInboundJobRecoveryRequired(dismissed.id, "ambiguous")
    await expect(
      dismissConnectorInboundJobRecovery(dismissed.id, { expectedUpdatedAt: 0 })
    ).resolves.toBe(false)
    await expect(dismissConnectorInboundJobRecovery(dismissed.id, { now: 600 })).resolves.toBe(true)
    expect(await getDb().connectorInboundJobs.get(dismissed.id)).toEqual(
      expect.objectContaining({ status: "dismissed", recoveryReason: "operator_dismissed" })
    )
  })

  it("marks an expired running lease as recovery-required instead of replaying it", async () => {
    const job = await enqueueConnectorInboundJob(event("om-crash", 10), "queue", { now: 100 })
    await claimNextConnectorInboundJob(job.conversationKey, {
      leaseOwner: "dead-runner",
      leaseMs: 100,
      now: 200,
    })

    await expect(recoverStaleConnectorInboundJobs({ now: 301 })).resolves.toBe(1)
    expect(await getDb().connectorInboundJobs.get(job.id)).toEqual(
      expect.objectContaining({
        status: "recovery_required",
        recoveryReason: "inbound_run_lease_expired",
      })
    )
  })

  it("reclaims every running job when a newly elected runtime owner starts", async () => {
    const job = await enqueueConnectorInboundJob(event("om-restart", 10), "queue", { now: 100 })
    await claimNextConnectorInboundJob(job.conversationKey, {
      leaseOwner: "dead-process",
      leaseMs: 20 * 60_000,
      now: 200,
    })

    expect(
      await recoverStaleConnectorInboundJobs({
        now: 300,
        reclaimAllRunning: true,
        exceptOwner: "dead-process",
      })
    ).toBe(0)
    expect(
      await recoverStaleConnectorInboundJobs({
        now: 300,
        reclaimAllRunning: true,
        onlyOwner: "other",
      })
    ).toBe(0)
    await expect(
      recoverStaleConnectorInboundJobs({ now: 300, reclaimAllRunning: true })
    ).resolves.toBe(1)
    expect(await getDb().connectorInboundJobs.get(job.id)).toEqual(
      expect.objectContaining({
        status: "recovery_required",
        recoveryReason: "inbound_runtime_restarted",
      })
    )
  })

  it("binds an execution run before completion and preserves it when completing", async () => {
    const job = await enqueueConnectorInboundJob(event("om-run", 10), "queue", { now: 100 })
    await claimNextConnectorInboundJob(job.conversationKey, {
      leaseOwner: "active-runner",
      leaseMs: 1_000,
      now: 150,
    })
    await bindConnectorInboundJobExecutionRun(job.id, "execution:run-1", { now: 200 })
    await completeConnectorInboundJob(job.id, { now: 300 })

    expect(await getDb().connectorInboundJobs.get(job.id)).toEqual(
      expect.objectContaining({ status: "completed", executionRunId: "execution:run-1" })
    )
  })

  it("does not overwrite a recovery-required handler outcome with completion", async () => {
    const job = await enqueueConnectorInboundJob(event("om-drift", 10), "queue", { now: 100 })
    await claimNextConnectorInboundJob(job.conversationKey, {
      leaseOwner: "active-runner",
      leaseMs: 1_000,
      now: 150,
    })
    await markConnectorInboundJobRecoveryRequired(job.id, "recovery_execution_drift", {
      now: 200,
    })

    await completeConnectorInboundJob(job.id, { now: 300 })

    expect(await getDb().connectorInboundJobs.get(job.id)).toEqual(
      expect.objectContaining({
        status: "recovery_required",
        recoveryReason: "recovery_execution_drift",
      })
    )
  })

  it("retains Telegram album segment boundaries when compacting the terminal job", async () => {
    const telegramAlbum = { messageIds: ["1", "2"], segmentCounts: [1, 1] }
    const job = await enqueueConnectorInboundJob(
      { ...event("1", 1), platform: "telegram", channelData: { telegramAlbum, temporary: true } },
      "queue"
    )
    await completeConnectorInboundJob(job.id)
    expect((await getDb().connectorInboundJobs.get(job.id))?.event.channelData).toEqual({
      telegramAlbum,
    })
  })

  it("compacts terminal payloads while retaining recovery identity", async () => {
    const richEvent: NormalizedInboundEvent = {
      ...event("om-compact", 10),
      raw: { token: "must-not-survive" },
      channelData: { dispatchIntent: "queue", recoveryCursor: "cursor-1" },
      segments: [
        {
          type: "image",
          url: "https://example.test/image.png",
          dataBase64: "aW5saW5lLWJ5dGVz",
          mimeType: "image/png",
          ocrText: "receipt",
        },
      ],
    }
    const completed = await enqueueConnectorInboundJob(richEvent, "queue", { now: 100 })
    await completeConnectorInboundJob(completed.id, { now: 200 })

    const storedCompleted = await getDb().connectorInboundJobs.get(completed.id)
    expect(storedCompleted?.event).toEqual(
      expect.objectContaining({
        adapterId: "lk-1",
        messageId: "om-compact",
        conversationKey: richEvent.conversationKey,
      })
    )
    expect("raw" in (storedCompleted?.event ?? {})).toBe(false)
    expect(storedCompleted?.event.channelData).toBeUndefined()
    expect(storedCompleted?.event.segments[0]).not.toHaveProperty("dataBase64")

    const recovery = await enqueueConnectorInboundJob(
      { ...richEvent, messageId: "om-recovery" },
      "queue",
      { now: 300 }
    )
    await markConnectorInboundJobRecoveryRequired(recovery.id, "ambiguous", { now: 400 })
    const storedRecovery = await getDb().connectorInboundJobs.get(recovery.id)
    expect("raw" in (storedRecovery?.event ?? {})).toBe(false)
    expect(storedRecovery?.event.channelData).toEqual(richEvent.channelData)
  })

  it("applies bounded 7/30-day terminal retention without deleting active leases", async () => {
    const now = 100 * 24 * 60 * 60 * 1_000
    const rows = await Promise.all(
      ["history-old", "history-edge", "recovery-old", "recovery-edge", "running"].map((id, index) =>
        enqueueConnectorInboundJob(event(id, index + 1), "queue", { now: index })
      )
    )
    await getDb().connectorInboundJobs.update(rows[0].id, {
      status: "completed",
      updatedAt: now - INBOUND_HISTORY_RETENTION_MS - 1,
    })
    await getDb().connectorInboundJobs.update(rows[1].id, {
      status: "history_only",
      updatedAt: now - INBOUND_HISTORY_RETENTION_MS + 1,
    })
    await getDb().connectorInboundJobs.update(rows[2].id, {
      status: "recovery_required",
      updatedAt: now - INBOUND_RECOVERY_RETENTION_MS - 1,
    })
    await getDb().connectorInboundJobs.update(rows[3].id, {
      status: "failed",
      updatedAt: now - INBOUND_RECOVERY_RETENTION_MS + 1,
    })
    await getDb().connectorInboundJobs.update(rows[4].id, {
      status: "running",
      updatedAt: 1,
      leaseExpiresAt: now + 1_000,
    })

    await expect(sweepTerminalConnectorInboundJobs({ now, batchLimit: 1 })).resolves.toBe(1)
    await expect(sweepTerminalConnectorInboundJobs({ now, batchLimit: 10 })).resolves.toBe(1)
    expect(await getDb().connectorInboundJobs.bulkGet(rows.map((row) => row.id))).toEqual([
      undefined,
      expect.objectContaining({ status: "history_only" }),
      undefined,
      expect.objectContaining({ status: "failed" }),
      expect.objectContaining({ status: "running" }),
    ])
  })

  it("stamps the resolved account/principal onto the job row", async () => {
    const job = await enqueueConnectorInboundJob(event("om-principal", 10), "queue", { now: 100 })
    await stampConnectorInboundJobPrincipal(
      job.id,
      { accountId: "acct_a", principalId: "fp_1" },
      { now: 200 }
    )
    expect(await getDb().connectorInboundJobs.get(job.id)).toEqual(
      expect.objectContaining({ accountId: "acct_a", principalId: "fp_1", updatedAt: 200 })
    )
  })
})

it("retains accepted observers through responder completion, long pause and recovery", async () => {
  const create = event("observer", 1)
  const job = await enqueueConnectorInboundJob(create, "queue")
  expect(await acceptConnectorAutomationFanOut(job.id)).toBe(true)
  await getDb().conversationOverrides.put({
    id: "control",
    conversationKey: create.conversationKey,
    sessionId: "s",
    automationPaused: true,
    createdAt: 1,
    updatedAt: 1,
  })
  await completeConnectorInboundJob(job.id)
  expect(await acceptConnectorAutomationFanOut(job.id)).toBe(true)
  await sweepTerminalConnectorInboundJobs({ now: Date.now() + INBOUND_RECOVERY_RETENTION_MS * 2 })
  expect((await listPendingConnectorAutomationFanOuts()).map((row) => row.id)).toEqual([job.id])
  const later = await enqueueConnectorInboundJob(event("while-paused", 2), "queue")
  expect(await acceptConnectorAutomationFanOut(later.id)).toBe(false)
  await settleConnectorAutomationFanOut(job.id)
  expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
})

it("persists a rejected observer intake decision across resume and recovery", async () => {
  const incoming = event("rejected-during-pause", 1)
  const job = await enqueueConnectorInboundJob(incoming, "queue")
  await getDb().conversationOverrides.put({
    id: "paused-intake",
    conversationKey: incoming.conversationKey,
    sessionId: "s",
    automationPaused: true,
    createdAt: 1,
    updatedAt: 1,
  })
  expect(await acceptConnectorAutomationFanOut(job.id)).toBe(false)
  await getDb().conversationOverrides.update("paused-intake", { automationPaused: false })
  expect(await acceptConnectorAutomationFanOut(job.id)).toBe(false)
  expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
})

it.each([
  { observerOwned: true, status: "queued" as const },
  { observerOwned: false, status: "queued" as const },
  { observerOwned: false, status: "running" as const },
  { observerOwned: true, status: "recovery_required" as const },
])(
  "settles observer ownership without overwriting another consumer: $observerOwned/$status",
  async ({ observerOwned, status }) => {
    const job = await enqueueConnectorInboundJob(
      event(`completion-owner-${observerOwned}-${status}`, 1),
      "queue"
    )
    await acceptConnectorAutomationFanOut(job.id, { completeJobOnSettle: observerOwned })
    await getDb().connectorInboundJobs.update(job.id, { status })
    await settleConnectorAutomationFanOut(job.id)
    const settled = await getDb().connectorInboundJobs.get(job.id)
    expect(settled).toMatchObject({
      status: observerOwned && status === "queued" ? "completed" : status,
      automationFanOut: { state: "settled" },
    })
    if (observerOwned) expect(settled?.event).not.toHaveProperty("raw")
    else expect(settled?.event).toHaveProperty("raw")
  }
)

describe("L04 & W08: inbound lease fences and recovery sweep reconciliation", () => {
  it("L04: fences stale claim owners from settling or binding a re-claimed job", async () => {
    const job = await enqueueConnectorInboundJob(event("fenced-1", 100), "queue", { now: 100 })
    const attempt1 = await claimConnectorInboundJob(job.id, {
      leaseOwner: "worker-1",
      now: 110,
      leaseMs: 1_000,
    })
    expect(attempt1?.attempts).toBe(1)

    // Lease expires and worker-2 re-claims (attempts = 2).
    await recoverStaleConnectorInboundJobs({ now: 2_000 })
    await continueConnectorInboundJobSafely(job.id, { now: 2_010 })
    const attempt2 = await claimConnectorInboundJob(job.id, {
      leaseOwner: "worker-2",
      now: 2_020,
      leaseMs: 1_000,
    })
    expect(attempt2?.attempts).toBe(2)

    const staleFence = { leaseOwner: "worker-1", attempts: 1 }
    expect(
      await bindConnectorInboundJobExecutionRun(job.id, "execution:stale", { claim: staleFence })
    ).toBe(false)
    expect(
      await markConnectorInboundJobRecoveryRequired(job.id, "stale_err", { claim: staleFence })
    ).toBe(false)
    expect(await completeConnectorInboundJob(job.id, { now: 2_050, claim: staleFence })).toBe(false)

    // Active worker-2 can bind & complete cleanly.
    const liveFence = { leaseOwner: "worker-2", attempts: 2 }
    expect(
      await bindConnectorInboundJobExecutionRun(job.id, "execution:live", { claim: liveFence })
    ).toBe(true)
    expect(await completeConnectorInboundJob(job.id, { now: 2_060, claim: liveFence })).toBe(true)
    expect(await getDb().connectorInboundJobs.get(job.id)).toMatchObject({
      status: "completed",
      executionRunId: "execution:live",
    })
  })

  it("W08: 30-day retention sweep reconciles orphaned recovery_required execution runs", async () => {
    const db = getDb()
    const job = await enqueueConnectorInboundJob(event("w08-sweep", 100), "queue", { now: 100 })
    await claimConnectorInboundJob(job.id, { leaseOwner: "worker-w08", now: 110, leaseMs: 1_000 })
    await bindConnectorInboundJobExecutionRun(job.id, "execution:agent-turn:w08-run", { now: 120 })
    await markConnectorInboundJobRecoveryRequired(job.id, "lease_expired", { now: 130 })

    await db.executionRuns.put({
      id: "execution:agent-turn:w08-run",
      kind: "agent-turn",
      status: "recovery_required",
      title: "Orphaned IM turn",
      origin: "im",
      sessionId: "sess-w08",
      createdAt: 110,
      updatedAt: 130,
      revision: 1,
      lastSeq: 1,
    } as never)
    await db.executionRunInterrupts.put({
      id: "int-w08",
      runId: "execution:agent-turn:w08-run",
      type: "tool_approval",
      status: "pending",
      title: "Approve write",
      createdAt: 120,
      updatedAt: 120,
    } as never)

    const deleted = await sweepTerminalConnectorInboundJobs({
      now: 130 + INBOUND_RECOVERY_RETENTION_MS + 1,
    })
    expect(deleted).toBeGreaterThanOrEqual(1)
    expect(await db.connectorInboundJobs.get(job.id)).toBeUndefined()
    const run = await db.executionRuns.get("execution:agent-turn:w08-run")
    expect(run?.status).toBe("cancelled")
    const interrupt = await db.executionRunInterrupts.get("int-w08")
    expect(interrupt?.status).toBe("expired")
  })
})

it.each(["retry", "continue", "dismiss"] as const)(
  "rolls back %s when its Host audit cannot be saved",
  async (action) => {
    const db = getDb()
    const job = await enqueueConnectorInboundJob(event("recover", 1), "queue")
    await markConnectorInboundJobRecoveryRequired(job.id, "interrupted", { now: 2 })
    const options = { expectedUpdatedAt: 2, audit: { callerDeviceId: "phone" } }
    const resolve = () =>
      action === "retry"
        ? retryConnectorInboundJobFromStart(job.id, { ...options, confirmed: true })
        : action === "continue"
          ? continueConnectorInboundJobSafely(job.id, options)
          : dismissConnectorInboundJobRecovery(job.id, options)
    const failure = jest
      .spyOn(db.connectorAudit, "add")
      .mockRejectedValueOnce(new Error("audit write failed"))
    try {
      await expect(resolve()).rejects.toThrow("audit write failed")
      expect(await db.connectorInboundJobs.get(job.id)).toMatchObject({
        status: "recovery_required",
        updatedAt: 2,
      })
    } finally {
      failure.mockRestore()
    }
    await expect(resolve()).resolves.toBe(true)
    await expect(resolve()).resolves.toBe(false)
    expect(await db.connectorAudit.toArray()).toMatchObject([
      { reason: "inbound_recovery", fields: { action, callerDeviceId: "phone", jobId: job.id } },
    ])
  }
)

describe("abandoning a stopped message", () => {
  const RUN = "execution:agent-turn:stopped"
  const NOW = 10_000_000

  async function seed(
    options: {
      runStatus?: ExecutionRunStatus
      parentRunId?: string
      approvals?: Array<Partial<ExecutionRunInterrupt> & { id: string }>
    } = {}
  ) {
    const job = await enqueueConnectorInboundJob(event("om-stopped", 1), "queue", { now: 100 })
    await claimConnectorInboundJob(job.id, { leaseOwner: "worker", now: 110, leaseMs: 1_000 })
    await bindConnectorInboundJobExecutionRun(job.id, RUN, { now: 120 })
    await markConnectorInboundJobRecoveryRequired(job.id, "inbound_run_lease_expired", { now: 130 })
    await createExecutionRun({
      id: RUN,
      kind: "agent-turn",
      sourceId: "stopped",
      title: "Answer the customer",
      status: options.runStatus ?? "recovery_required",
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      currentRevision: 0,
      startedAt: 110,
      updatedAt: 130,
    })
    await getDb().executionRunInterrupts.bulkAdd(
      (options.approvals ?? []).map(
        (approval) =>
          ({
            runId: RUN,
            type: "tool_approval",
            status: "pending",
            title: "Approve write",
            createdAt: 120,
            expiresAt: NOW * 2,
            ...approval,
          }) as ExecutionRunInterrupt
      )
    )
    return job.id
  }

  /** Everything a decision could have written. */
  async function stored() {
    const db = getDb()
    return {
      jobs: await db.connectorInboundJobs.toArray(),
      runs: await db.executionRuns.toArray(),
      events: await db.executionRunEvents.toArray(),
      interrupts: await db.executionRunInterrupts.toArray(),
      projection: await db.notificationProjectionWork.toArray(),
      audit: await db.connectorAudit.toArray(),
    }
  }

  it("ends the run and its approvals, and leaves the delegation asking for a person", async () => {
    const { runId: parentRunId } = await acceptDelegation({
      delegationId: "d-1",
      title: "Handle the refund",
      now: 100,
    })
    const id = await seed({ parentRunId, approvals: [{ id: "int-1" }, { id: "int-2" }] })
    expect(await readInboundRecoveryEffects(id, 130)).toEqual({
      run: { title: "Answer the customer" },
      pendingApprovals: 2,
      delegation: { title: "Handle the refund" },
    })

    await expect(
      dismissConnectorInboundJobRecovery(id, { now: NOW, expectedUpdatedAt: 130 })
    ).resolves.toBe(true)

    const db = getDb()
    expect((await db.connectorInboundJobs.get(id))?.status).toBe("dismissed")
    expect((await db.executionRuns.get(RUN))?.status).toBe("cancelled")
    expect((await db.executionRunInterrupts.toArray()).map((row) => row.status)).toEqual([
      "expired",
      "expired",
    ])
    // A delegation that lost its step is not over: someone retries it or takes over.
    expect((await db.executionRuns.get(parentRunId))?.status).toBe("recovery_required")
    expect(await readInboundRecoveryEffects(id)).toBeUndefined()
  })

  it("commits nothing and rejects when the run cannot be ended", async () => {
    const id = await seed({ approvals: [{ id: "int-1" }] })
    const before = await stored()
    const events = getDb().executionRunEvents
    const add = events.add.bind(events)
    // The approval's event is written; the run's own ending is what fails.
    const failure = jest
      .spyOn(events, "add")
      .mockImplementationOnce((row) => add(row))
      .mockRejectedValueOnce(new Error("disk full"))
    const options = { now: NOW, expectedUpdatedAt: 130, audit: { callerDeviceId: "phone" } }
    try {
      await expect(dismissConnectorInboundJobRecovery(id, options)).rejects.toThrow("disk full")
      expect(failure).toHaveBeenCalledTimes(2)
    } finally {
      failure.mockRestore()
    }
    expect(await stored()).toEqual(before)

    await expect(dismissConnectorInboundJobRecovery(id, options)).resolves.toBe(true)
    expect((await getDb().executionRuns.get(RUN))?.status).toBe("cancelled")
  })

  it.each([
    ["changed since it was shown", 129],
    ["retried elsewhere", 130],
  ])("refuses a message %s and ends nothing", async (_name, expectedUpdatedAt) => {
    const id = await seed({ approvals: [{ id: "int-1" }] })
    if (expectedUpdatedAt === 130) {
      await retryConnectorInboundJobFromStart(id, { confirmed: true, now: 200 })
    }
    const before = await stored()
    expect(await readInboundRecoveryEffects(id, expectedUpdatedAt)).toBeUndefined()
    await expect(
      dismissConnectorInboundJobRecovery(id, { now: NOW, expectedUpdatedAt })
    ).resolves.toBe(false)
    expect(await stored()).toEqual(before)
  })

  it("refuses while someone answers an approval, but not over a claim a crash left behind", async () => {
    const id = await seed({
      approvals: [{ id: "int-1", decidingClaim: { token: "live", at: NOW - 1 } as never }],
    })
    const before = await stored()
    await expect(dismissConnectorInboundJobRecovery(id, { now: NOW })).rejects.toThrow(
      /being answered/
    )
    expect(await stored()).toEqual(before)

    await expect(
      dismissConnectorInboundJobRecovery(id, { now: NOW + INTERRUPT_CLAIM_MAX_AGE_MS })
    ).resolves.toBe(true)
    expect((await getDb().executionRunInterrupts.get("int-1"))?.status).toBe("expired")
  })

  it.each(["running", "completed"] as const)(
    "names and touches no run that is %s",
    async (runStatus) => {
      const id = await seed({ runStatus })
      expect(await readInboundRecoveryEffects(id)).toEqual({ pendingApprovals: 0 })
      await expect(dismissConnectorInboundJobRecovery(id, { now: NOW })).resolves.toBe(true)
      expect((await getDb().executionRuns.get(RUN))?.status).toBe(runStatus)
    }
  )
})

it("hands a claimed message back in its place, but only to its own claim", async () => {
  const first = await enqueueConnectorInboundJob(event("first", 1), "queue")
  await enqueueConnectorInboundJob(event("second", 2), "queue")
  const claim = () =>
    claimNextConnectorInboundJob(first.conversationKey, { leaseOwner: "bus", leaseMs: 60_000 })
  const taken = (await claim())!
  expect(taken.id).toBe(first.id)
  const fence = { leaseOwner: "bus", attempts: taken.attempts }

  expect(await releaseConnectorInboundJob(first.id, { ...fence, attempts: 9 })).toBe(false)
  expect(await releaseConnectorInboundJob(first.id, { ...fence, leaseOwner: "other" })).toBe(false)
  expect(await releaseConnectorInboundJob(first.id, fence)).toBe(true)
  const released = await getDb().connectorInboundJobs.get(first.id)
  expect(released).toMatchObject({ status: "queued" })
  expect(released).not.toHaveProperty("leaseOwner")
  expect((await claim())!.id).toBe(first.id)
})

it("does not revoke a concurrent claim after a failed claim attempt", async () => {
  const job = await enqueueConnectorInboundJob(event("contended", 1), "queue")
  const winner = await claimConnectorInboundJob(job.id, { leaseOwner: "winner", leaseMs: 1000 })
  await expect(
    markConnectorInboundJobRecoveryRequired(job.id, "control_command_failed", { pendingOnly: true })
  ).resolves.toBe(false)
  expect(await getDb().connectorInboundJobs.get(job.id)).toEqual(winner)
})

describe("work owed to observers", () => {
  const recallOf = (messageId: string) => ({
    ...event(`recall-${messageId}`, 2),
    kind: "delete" as const,
    replacesMessageId: messageId,
  })
  const owed = async (messageId: string, options: { answered?: boolean; now?: number } = {}) => {
    const job = await enqueueConnectorInboundJob(event(messageId, 1), "queue", {
      now: options.now ?? 1,
    })
    await acceptConnectorAutomationFanOut(job.id, { completeJobOnSettle: !options.answered })
    if (options.answered) await completeConnectorInboundJob(job.id, { now: options.now ?? 1 })
    return job.id
  }

  it("cancels a recalled message nobody was handed, with the recall, and lets retention take it", async () => {
    const answered = await owed("answered", { answered: true })
    const observed = await owed("observed")
    await recordConnectorInboundRecall(recallOf("answered"), 10)
    await recordConnectorInboundRecall(recallOf("observed"), 10)
    expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
    expect(await getDb().connectorInboundJobs.get(answered)).toMatchObject({
      status: "completed",
      recalledAt: 10,
      automationFanOut: { state: "settled", cancelled: true },
    })
    // It had no other consumer, so it is history, not work to resume.
    expect(await getDb().connectorInboundJobs.get(observed)).toMatchObject({
      status: "history_only",
      recoveryReason: "source_recalled",
      automationFanOut: { state: "settled", cancelled: true },
    })
    expect(await listRecoverableConnectorInboundJobs()).toEqual([])
    expect(await beginConnectorAutomationHandOff(answered)).toBeUndefined()

    // The evidence of the recall stays for the history window, then goes.
    await sweepTerminalConnectorInboundJobs({ now: 10 + INBOUND_HISTORY_RETENTION_MS - 1 })
    expect(await getDb().connectorInboundJobs.get(answered)).toBeDefined()
    await sweepTerminalConnectorInboundJobs({ now: 10 + INBOUND_HISTORY_RETENTION_MS })
    expect(await getDb().connectorInboundJobs.get(answered)).toBeUndefined()
    expect(await getDb().connectorInboundJobs.get(observed)).toBeUndefined()
  })

  it("does not call a message cancelled once it was handed over", async () => {
    const id = await owed("handed", { answered: true })
    expect((await beginConnectorAutomationHandOff(id, 5))?.event.plainText).toBe("handed")
    await recordConnectorInboundRecall(recallOf("handed"), 10)
    expect((await getDb().connectorInboundJobs.get(id))?.automationFanOut).toMatchObject({
      state: "pending",
      handedOffAt: 5,
    })
    // A retry after the recall hands nothing over again, and closes the receipt.
    expect(await beginConnectorAutomationHandOff(id, 20)).toBeUndefined()
    const receipt = (await getDb().connectorInboundJobs.get(id))?.automationFanOut
    expect(receipt).toMatchObject({ state: "settled", handedOffAt: 5 })
    expect(receipt?.cancelled).toBeUndefined()
  })

  it("hands over an edited message as it reads now, after the responder finished too", async () => {
    const id = await owed("edited")
    await recordConnectorInboundEdit({
      ...event("edited", 3),
      kind: "edit",
      replacesMessageId: "edited",
      segments: [{ type: "text", text: "corrected" }],
      plainText: "corrected",
      raw: { edited: true },
    })
    await completeConnectorInboundJob(id)
    const handOff = await beginConnectorAutomationHandOff(id)
    expect(handOff?.event).toMatchObject({
      messageId: "edited",
      plainText: "corrected",
      segments: [{ type: "text", text: "corrected" }],
      raw: { edited: true },
    })
    expect(handOff?.event.kind ?? "create").toBe("create")
    await settleConnectorAutomationFanOut(id)
    const settled = await getDb().connectorInboundJobs.get(id)
    expect(settled?.event).not.toHaveProperty("raw")
    expect(settled?.pendingEdit).not.toHaveProperty("raw")
  })

  describe("workflows that could not be started", () => {
    const receiptOf = async (id: string) =>
      (await getDb().connectorInboundJobs.get(id))!.automationFanOut!
    const failed = { "wf:n": "wf" }

    it("settle for the message, stay for a person, and outlive the history window", async () => {
      const id = await owed("m1")
      await settleConnectorAutomationFanOut(id, failed)
      expect(await receiptOf(id)).toMatchObject({ state: "failed", failedWorkflows: failed })
      expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
      expect((await listFailedWorkflowHandOffs()).map((row) => row.id)).toEqual([id])
      await sweepTerminalConnectorInboundJobs({
        now: Date.now() + 2 * INBOUND_HISTORY_RETENTION_MS,
      })
      expect(await getDb().connectorInboundJobs.get(id)).toBeDefined()
    })

    it("are not owed for a recalled message", async () => {
      const id = await owed("m1")
      await beginConnectorAutomationHandOff(id, 5)
      await recordConnectorInboundRecall(recallOf("m1"), 10)
      await settleConnectorAutomationFanOut(id, failed)
      expect(await receiptOf(id)).toMatchObject({ state: "settled" })
      expect(await listFailedWorkflowHandOffs()).toEqual([])
    })

    it("are tried again, and only they, when a person says so", async () => {
      const id = await owed("m1")
      await settleConnectorAutomationFanOut(id, failed)
      const { failedAt } = await receiptOf(id)
      const audit = { callerDeviceId: "phone" }
      // Another failure than the one shown.
      expect(await decideFailedWorkflowHandOff(id, "retry", { failedAt: failedAt! - 1 })).toBe(
        false
      )
      expect(await decideFailedWorkflowHandOff(id, "retry", { failedAt: failedAt!, audit })).toBe(
        true
      )
      expect(await beginConnectorAutomationHandOff(id)).toMatchObject({
        taken: { bots: true },
        workflowAttempts: { "wf:n": 0 },
      })
      expect(await listFailedWorkflowHandOffs()).toEqual([])
      expect(await decideFailedWorkflowHandOff(id, "retry", { failedAt: failedAt! })).toBe(false)
      expect(await getDb().connectorAudit.toArray()).toEqual([
        expect.objectContaining({
          kind: "command.applied",
          reason: "workflow_start",
          fields: { action: "retry", callerDeviceId: "phone", jobId: id },
        }),
      ])
    })

    it("are left alone when a person says so", async () => {
      const id = await owed("m1")
      await settleConnectorAutomationFanOut(id, failed)
      const { failedAt } = await receiptOf(id)
      expect(await decideFailedWorkflowHandOff(id, "dismiss", { failedAt: failedAt! })).toBe(true)
      expect(await receiptOf(id)).toMatchObject({ state: "settled" })
      expect((await receiptOf(id)).failedWorkflows).toBeUndefined()
    })

    it("are shown and decided while the message still waits for a Bot", async () => {
      const id = await owed("m1")
      await deferConnectorAutomationFanOut(id, {
        taken: { workflows: true },
        retryInstallationIds: ["bot"],
        failedWorkflows: failed,
      })
      expect((await listFailedWorkflowHandOffs()).map((row) => row.id)).toEqual([id])
      const { failedAt } = await receiptOf(id)
      expect(await decideFailedWorkflowHandOff(id, "dismiss", { failedAt: failedAt! })).toBe(true)
      expect(await receiptOf(id)).toMatchObject({
        state: "pending",
        taken: { workflows: true },
        retryInstallationIds: ["bot"],
      })
      expect(await listFailedWorkflowHandOffs()).toEqual([])
    })
  })

  it("names the workflows an earlier message is still owed to", async () => {
    const nobody = () => false
    const first = await owed("1", { now: 1 })
    const second = await owed("2", { now: 2 })
    // Not offered yet: any workflow may still take it.
    expect(await workflowTriggersOwedBefore(first, nobody)).toEqual(new Set())
    expect(await workflowTriggersOwedBefore(second, nobody)).toBe("all")
    await deferConnectorAutomationFanOut(first, { workflowAttempts: { "wf:n": 1 } })
    expect(await workflowTriggersOwedBefore(second, nobody)).toEqual(new Set(["wf:n"]))
    // One that waits for its connection holds up nobody.
    expect(await workflowTriggersOwedBefore(second, (row) => row.id === first)).toEqual(new Set())
    await settleConnectorAutomationFanOut(first, { "wf:n": "wf" })
    expect(await workflowTriggersOwedBefore(second, nobody)).toEqual(new Set())
    expect(await workflowTriggersOwedBefore("gone", nobody)).toEqual(new Set())
  })

  it("reads owed messages in the order they were accepted, then limits", async () => {
    // Accepted in one millisecond: the platform's counter decides, not the text of the id.
    for (const id of ["10", "9", "11"]) await owed(id, { answered: true, now: 100 })
    await owed("2", { answered: true, now: 101 })
    await owed("30", { answered: true, now: 99 })
    const names = (rows: ConnectorInboundJobRow[]) => rows.map((row) => row.sourceMessageId)
    expect(names(await listPendingConnectorAutomationFanOuts())).toEqual([
      "30",
      "9",
      "10",
      "11",
      "2",
    ])
    expect(names(await listPendingConnectorAutomationFanOuts(2))).toEqual(["30", "9"])
    // A full page that is not ready hides nothing behind it.
    expect(
      names(
        await listPendingConnectorAutomationFanOuts(
          1,
          new Set(),
          (row) => row.sourceMessageId === "2"
        )
      )
    ).toEqual(["2"])
  })

  it("orders messages of one second by the platform's counter for the responder too", async () => {
    for (const id of ["10", "9"])
      await enqueueConnectorInboundJob(event(id, 1_000), "queue", { now: 5 })
    const names = (rows: ConnectorInboundJobRow[]) => rows.map((row) => row.sourceMessageId)
    expect(names(await listRecoverableConnectorInboundJobs())).toEqual(["9", "10"])
    expect(names(await listPendingConnectorInboundJobs("lark:lk-1:oc-1:omt-1"))).toEqual([
      "9",
      "10",
    ])
    const claimed = await claimNextConnectorInboundJob("lark:lk-1:oc-1:omt-1", {
      leaseOwner: "a",
      leaseMs: 1_000,
    })
    expect(claimed?.sourceMessageId).toBe("9")
  })

  it("reads no history when nothing is owed", async () => {
    const template = await getDb().connectorInboundJobs.get(await owed("settled"))
    await getDb().connectorInboundJobs.clear()
    await getDb().connectorInboundJobs.bulkAdd(
      Array.from({ length: 300 }, (_, index) => ({
        ...template!,
        id: `settled-${index}`,
        platformMessageId: `settled-${index}`,
        automationFanOut: { state: "settled" as const, acceptedAt: 1 },
      }))
    )
    let read = 0
    const count = <T>(row: T) => {
      read += 1
      return row
    }
    getDb().connectorInboundJobs.hook("reading", count)
    try {
      expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
      expect(read).toBe(0)
      await getDb().connectorInboundJobs.update("settled-7", {
        automationFanOut: { state: "pending", acceptedAt: 1 },
      })
      read = 0
      expect(await listPendingConnectorAutomationFanOuts()).toHaveLength(1)
      expect(read).toBe(1)
    } finally {
      getDb().connectorInboundJobs.hook("reading").unsubscribe(count)
    }
  })

  it("keeps who already has the message and who is still owed it", async () => {
    const id = await owed("partly", { answered: true })
    await beginConnectorAutomationHandOff(id, 5)
    await deferConnectorAutomationFanOut(id, {
      taken: { workflows: true },
      retryInstallationIds: ["late"],
      retryAt: 50,
    })
    expect(await beginConnectorAutomationHandOff(id, 60)).toMatchObject({
      taken: { workflows: true },
      retryInstallationIds: ["late"],
    })
    await settleConnectorAutomationFanOut(id)
    expect((await getDb().connectorInboundJobs.get(id))?.automationFanOut).toEqual({
      state: "settled",
      acceptedAt: 1,
      handedOffAt: 5,
      taken: { workflows: true },
    })
  })

  it("records a system event once per platform event and never as responder work", async () => {
    const gesture = {
      ...event("gesture", 1),
      kind: "system" as const,
      systemKind: "reaction_added" as const,
      originEventId: "evt-1",
    }
    const job = await acceptConnectorSystemEvent(gesture, 5)
    expect(job).toMatchObject({ automationFanOut: { state: "pending", acceptedAt: 5 } })
    expect(await acceptConnectorSystemEvent(gesture, 6)).toBeUndefined()
    expect(
      await acceptConnectorSystemEvent({ ...gesture, originEventId: "evt-2" }, 7)
    ).toBeDefined()
    expect(await listRecoverableConnectorInboundJobs()).toEqual([])
    expect(await listPendingConnectorAutomationFanOuts()).toHaveLength(2)
  })
})
