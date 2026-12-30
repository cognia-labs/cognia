import type { TaskChannelDeliveryRecord, TaskExecutionDeliverySummary } from "@/types/scheduler"
import {
  aggregateDeliveryStatus,
  mergeDeliverySummary,
  settleQueuedChannel,
} from "./delivery-status"

const queued: TaskChannelDeliveryRecord = {
  channel: "im",
  status: "queued",
  eventType: "complete",
  attempts: 1,
  attemptedAt: 1,
  outboundJobId: "job-1",
}

it("T104 retains the issuer of the original notice without upgrading unversioned history", () => {
  const initial: TaskExecutionDeliverySummary = {
    eventType: "complete",
    status: "queued",
    updatedAt: 1,
    channels: [queued],
  }
  const actionTarget = {
    taskId: "task",
    createdAt: new Date(0).toISOString(),
    definitionRevision: "original",
  }
  const first = mergeDeliverySummary(undefined, { ...initial, actionTarget })
  const retry = {
    ...initial,
    actionTarget: { ...actionTarget, definitionRevision: "later" },
  }
  expect(first.actionTarget).toEqual(actionTarget)
  expect(mergeDeliverySummary(first, retry, true).actionTarget).toEqual(actionTarget)
  expect(mergeDeliverySummary(initial, retry, true).actionTarget).toBeUndefined()
})

describe("aggregateDeliveryStatus", () => {
  it.each([
    [["delivered", "delivered"], "delivered"],
    [["delivered", "queued"], "queued"],
    [["queued", "skipped"], "queued"],
    [["queued", "failed"], "partial"],
    [["unknown"], "unknown"],
    [["delivered", "unknown"], "unknown"],
    [["delivered", "failed"], "partial"],
    [["failed", "skipped"], "failed"],
    [["skipped"], "skipped"],
    [[], "skipped"],
  ] as const)("%j reads as %s", (statuses, expected) => {
    expect(aggregateDeliveryStatus(statuses.map((status) => ({ status })))).toBe(expected)
  })
})

describe("settleQueuedChannel", () => {
  it("keeps an unresolved platform receipt pending at its replacement ID", () => {
    expect(
      settleQueuedChannel(queued, {
        id: "replacement",
        status: "delivery_unknown",
        pendingReceipt: { id: "receipt", acceptedAt: 4 },
      })
    ).toMatchObject({ status: "queued", outboundJobId: "replacement" })
  })
  it("is delivered only once the platform took it", () => {
    expect(settleQueuedChannel(queued, { status: "sent", updatedAt: 9 })).toMatchObject({
      status: "delivered",
      deliveredAt: 9,
    })
    for (const status of ["pending", "sending", "failed"] as const) {
      expect(settleQueuedChannel(queued, { status, updatedAt: 9 }).status).toBe("queued")
    }
  })

  it("fails with the queue's own error", () => {
    expect(
      settleQueuedChannel(queued, { status: "deadlettered", lastError: "chat not found" })
    ).toMatchObject({ status: "failed", error: "chat not found" })
  })

  it("does not claim an arrival nobody confirmed", () => {
    expect(settleQueuedChannel(queued, { status: "delivery_unknown" })).toMatchObject({
      status: "unknown",
      reason: "platform-unconfirmed",
    })
    expect(settleQueuedChannel(queued, undefined)).toMatchObject({
      status: "unknown",
      reason: "queue-record-gone",
    })
  })

  it("leaves every other channel as it was recorded", () => {
    const skipped = { ...queued, status: "skipped", reason: "opt-in-off" } as const
    expect(settleQueuedChannel(skipped, { status: "sent" })).toBe(skipped)
  })
})
