/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { OutboundJobRow } from "@/lib/db/connector-types"
import type { TaskExecutionDeliverySummary } from "@/types/scheduler"

import { useSettledDelivery } from "./use-settled-delivery"

let mockTarget = "local"
jest.mock("./use-scheduler-host-target", () => ({
  useSchedulerHostTarget: () => ({ target: mockTarget }),
}))
afterEach(() => {
  mockTarget = "local"
})

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const job = (over: Partial<OutboundJobRow>): OutboundJobRow =>
  ({
    id: "job-1",
    adapterId: "a",
    conversationKey: "lark:a:oc_1",
    status: "pending",
    attempts: 0,
    createdAt: 1,
    updatedAt: 1,
    orderSeq: 1,
    nextAttemptAt: 1,
    idempotencyKey: "k-1",
    source: "ai-run",
    request: { segments: [], metadata: { idempotencyKey: "k-1" } },
    ...over,
  }) as unknown as OutboundJobRow

const delivery: TaskExecutionDeliverySummary = {
  status: "queued",
  eventType: "complete",
  updatedAt: 1,
  channels: [
    {
      channel: "im",
      status: "queued",
      eventType: "complete",
      attempts: 1,
      attemptedAt: 1,
      outboundJobId: "job-1",
    },
  ],
}

it.each(["app", "plugin"] as const)(
  "uses the paired %s ledger even when a local job with the same id was delivered",
  async (kind) => {
    await getDb().outboundQueue.add(job({ status: "sent", updatedAt: 7 }))
    const { result, rerender } = renderHook(({ source }) => useSettledDelivery(delivery, source), {
      initialProps: { source: kind as "app" | "plugin" | "connector" },
    })
    await waitFor(() => expect(result.current?.status).toBe("delivered"))
    mockTarget = "paired"
    rerender({ source: kind })
    expect(result.current).toBe(delivery)
    rerender({ source: "connector" })
    await waitFor(() => expect(result.current?.status).toBe("delivered"))
  }
)

it("follows the queued message to the platform's answer, over a reroute", async () => {
  await getDb().outboundQueue.add(job({}))
  const { result } = renderHook(() => useSettledDelivery(delivery))
  await waitFor(() => expect(result.current?.status).toBe("queued"))

  await act(async () => {
    await getDb().outboundQueue.add(
      job({ id: "job-2", idempotencyKey: "k-2", status: "sent", updatedAt: 7 })
    )
    await getDb().outboundQueue.update("job-1", {
      status: "deadlettered",
      reroutedToJobId: "job-2",
    })
  })
  await waitFor(() => expect(result.current?.status).toBe("delivered"))
  expect(result.current?.channels[0]).toMatchObject({ status: "delivered", deliveredAt: 7 })
})

it("turns a refusal by the platform into a failure", async () => {
  await getDb().outboundQueue.add(job({ status: "deadlettered", lastError: "chat not found" }))
  const { result } = renderHook(() => useSettledDelivery(delivery))
  await waitFor(() => expect(result.current?.status).toBe("failed"))
  expect(result.current?.channels[0].error).toBe("chat not found")
})

it("shows a missing queue record as unknown", async () => {
  const { result } = renderHook(() => useSettledDelivery(delivery))
  await waitFor(() => expect(result.current?.status).toBe("unknown"))
  expect(result.current?.channels[0].reason).toBe("queue-record-gone")
})

it("returns a ledger with nothing queued as it is", () => {
  const done = { ...delivery, status: "delivered" as const, channels: [] }
  expect(renderHook(() => useSettledDelivery(done)).result.current).toMatchObject(done)
  expect(renderHook(() => useSettledDelivery(undefined)).result.current).toBeUndefined()
})
