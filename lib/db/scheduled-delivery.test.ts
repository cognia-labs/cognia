import {
  deserializeDelivery,
  parseRunReceipts,
  queuedJobIds,
  reconcileQueuedChannels,
  settleQueuedChannel,
} from "./scheduled-delivery"

it("looks up each queued job once and skips channels without a queue receipt", () => {
  const raw = JSON.stringify({
    status: "queued",
    channels: [
      { status: "queued", outboundJobId: "first" },
      { status: "queued", outboundJobId: "first" },
      { status: "delivered", outboundJobId: "done" },
      { status: "queued" },
      { status: "queued", outboundJobId: "second" },
    ],
  })
  expect(queuedJobIds(deserializeDelivery(raw).delivery)).toEqual(["first", "second"])
  expect(queuedJobIds(deserializeDelivery("invalid").delivery)).toEqual([])
})

it("reads matching channels from both receipt formats even if another channel is damaged", () => {
  const channel = { status: "queued", outboundJobId: "remaining" }
  const delivery = { status: "partial", channels: [null, channel] }
  const run = {
    id: "run",
    runRevision: "first",
    originRunRevision: "root",
    status: "completed",
    startedAt: "2026-12-27",
    delivery,
  }
  const stored = parseRunReceipts(JSON.stringify([run]))[0]
  expect(stored.runRevision).toBe("first")
  expect(stored.originRunRevision).toBe("root")
  const expected = { status: "queued", channels: [channel] }
  expect(deserializeDelivery(JSON.stringify(delivery)).delivery).toEqual(expected)
  expect(parseRunReceipts(JSON.stringify([run]))[0].delivery).toEqual(expected)
})

it("preserves archived receipts while following a confirmed retry of a linked job", () => {
  const queued = {
    channel: "im",
    eventType: "start",
    status: "queued",
    attemptedAt: 10,
    attempts: 1,
    outboundJobId: "first",
  } as const
  const failed = settleQueuedChannel(queued, { status: "deadlettered", lastError: "refused" })
  const unknown = settleQueuedChannel(queued, { status: "delivery_unknown" })
  for (const prior of [failed, unknown]) {
    expect(settleQueuedChannel(prior, undefined)).toBe(prior)
    expect(settleQueuedChannel(prior, { status: "pending" })).toEqual(queued)
    expect(
      settleQueuedChannel(prior, { id: "replacement", status: "sent", updatedAt: 30 })
    ).toEqual({
      ...queued,
      outboundJobId: "replacement",
      status: "delivered",
      deliveredAt: 30,
    })
  }
  const direct = { ...failed, outboundJobId: undefined }
  expect(settleQueuedChannel(direct, { status: "pending" })).toBe(direct)
})

it("T097 never borrows an older outcome from a resend in the same millisecond", () => {
  const record = {
    channel: "im" as const,
    eventType: "start" as const,
    attempts: 1,
    attemptedAt: 1,
    targetId: "one",
  }
  const summary = { eventType: record.eventType, updatedAt: 1 }
  const delivered = { ...record, status: "delivered" as const, outboundJobId: "old" }
  const before = { ...summary, status: delivered.status, channels: [delivered] }
  const queued = { ...record, status: "queued" as const, outboundJobId: "new" }
  const current = { ...summary, status: queued.status, channels: [queued] }
  expect(reconcileQueuedChannels(current, before, before)).toEqual(current)
  const archived = {
    ...before,
    channels: [{ ...delivered, attempts: 2, outboundJobId: "rerouted" }],
  }
  expect(reconcileQueuedChannels(current, archived, before)).toMatchObject({
    status: "delivered",
    channels: [{ attempts: 1, status: "delivered", outboundJobId: "rerouted" }],
  })
})
