const mockCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))

const mockResumeJob = jest.fn(async (_id: string) => ({ resumed: 1, recoveryRequired: 0 }))
jest.mock("./bus", () => ({ getBus: () => ({ resumeInboundJob: mockResumeJob }) }))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  onRemoteRecoveryResolved,
  resolveLocalRecovery,
  resolveRemoteRecovery,
  toInboundRecoveryJob,
} from "./inbound-recovery"
import { buildAutomatedRoomTurnEvent } from "./room/automated-room-turn"
import type { ConnectorInboundJobRow } from "@/lib/db/connector-types"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"

const job = { id: "job", sourceMessageId: "m", conversationKey: "room", updatedAt: 123 }

describe("a decision on a job kept here (A13)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    mockResumeJob.mockClear()
    await getDb().connectorInboundJobs.put({
      id: "job",
      adapterId: "a",
      conversationKey: "lark:a:c",
      sourceMessageId: "m",
      platformMessageId: "m",
      event: { messageId: "m", plainText: "hi", segments: [], sender: { id: "u" } },
      dispatchMode: "fifo",
      status: "recovery_required",
      recoveryReason: "inbound_run_lease_expired",
      attempts: 1,
      receivedAt: 1,
      createdAt: 1,
      updatedAt: 123,
    } as never)
  })
  afterAll(dbFixture.dispose)

  it.each(["retry", "dismiss"] as const)(
    "does not let an old %s answer a failure that came after it was asked",
    async (action) => {
      // Somebody else retried while the question was open, and it failed again.
      await getDb().connectorInboundJobs.update("job", { attempts: 2, updatedAt: 456 })
      await expect(resolveLocalRecovery(job, action)).resolves.toEqual({
        changed: false,
        reason: "inbound-job-not-recoverable",
      })
      expect(await getDb().connectorInboundJobs.get("job")).toMatchObject({
        status: "recovery_required",
        updatedAt: 456,
      })
      expect(mockResumeJob).not.toHaveBeenCalled()

      await expect(resolveLocalRecovery({ ...job, updatedAt: 456 }, action)).resolves.toEqual({
        changed: true,
      })
      expect(mockResumeJob).toHaveBeenCalledTimes(action === "retry" ? 1 : 0)
    }
  )
})

it("sends a decision bound to the revision the person saw", async () => {
  mockCall.mockResolvedValueOnce({ changed: true })
  await expect(resolveRemoteRecovery(job, "retry")).resolves.toEqual({ changed: true })
  expect(mockCall).toHaveBeenCalledWith(
    "connector_inbound_recovery_resolve",
    { id: "job", conversationKey: "room", action: "retry", confirmed: true, updatedAt: 123 },
    { idempotencyKey: expect.any(String) }
  )
})

it("tells every open list to read again, also when the Host refused", async () => {
  const listener = jest.fn()
  const off = onRemoteRecoveryResolved(listener)
  mockCall.mockResolvedValueOnce({ changed: false, reason: "lease-held" })
  await expect(resolveRemoteRecovery(job, "dismiss")).resolves.toEqual({
    changed: false,
    reason: "lease-held",
  })
  expect(listener).toHaveBeenCalledTimes(1)

  mockCall.mockRejectedValueOnce(new Error("offline"))
  await expect(resolveRemoteRecovery(job, "dismiss")).rejects.toThrow("offline")
  expect(listener).toHaveBeenCalledTimes(2)

  off()
  mockCall.mockResolvedValueOnce({ changed: true })
  await resolveRemoteRecovery(job, "continue")
  expect(listener).toHaveBeenCalledTimes(2)
})

describe("what a person is shown to decide", () => {
  const row = (event: Partial<NormalizedInboundEvent>) =>
    ({
      ...job,
      recoveryReason: "crashed",
      executionRunId: "run",
      status: "recovery_required",
      event: { sender: { id: "u" }, messageId: "m", plainText: "private text", ...event },
    }) as unknown as ConnectorInboundJobRow

  it("leaves the message itself where the job is", () => {
    const shown = toInboundRecoveryJob(row({}))
    expect(shown).toEqual({ ...job, recoveryReason: "crashed", executionRunId: "run" })
  })

  it("names who a result was for", () => {
    const receiver = { chat: "Launch room", members: ["Ada"] }
    const event = buildAutomatedRoomTurnEvent(
      {
        binding: { platform: "lark", adapterId: "a", conversationKey: "room" } as never,
        text: "Done",
        sessionId: "s",
        receiver,
        deliveryId: "d",
        producer: "background-result",
      } as never,
      "bot",
      1
    )
    expect(toInboundRecoveryJob(row(event)).receiver).toEqual(receiver)
  })
})
