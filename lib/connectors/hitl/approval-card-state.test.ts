import * as personalSinkHost from "@/lib/execution/personal-sink"
import { settleApprovalCard } from "./approval-card-state"
import { buildLarkClosedApprovalSegment } from "@/lib/connectors/adapters/lark/approval-card"
import { enqueueGoverned } from "@/lib/connectors/delivery-gateway"
import { settleOrCancelOutboundCardJob, waitForOutboundTerminal } from "@/lib/db/outbound-jobs"
import { appendAudit } from "@/lib/connectors/audit"
jest.mock("@/lib/connectors/delivery-gateway", () => ({ enqueueGoverned: jest.fn() }))
jest.mock("@/lib/db/outbound-jobs", () => ({
  waitForOutboundTerminal: jest.fn(),
  settleOrCancelOutboundCardJob: jest.fn(),
}))
jest.mock("@/lib/connectors/audit", () => ({ appendAudit: jest.fn(async () => undefined) }))
const input = {
  personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
  adapterId: "lark-1",
  conversationKey: "chat",
  conversationRef: { platform: "lark" as const, adapterId: "lark-1" },
  surfaceId: "approval-1",
  state: "approved" as const,
}
beforeEach(() => jest.clearAllMocks())
it("edits the original delivered message through the durable queue", async () => {
  jest.mocked(settleOrCancelOutboundCardJob).mockResolvedValue({
    action: "edit",
    job: {
      adapterId: "lark-1",
      conversationKey: "chat",
      platformMessageId: "om-1",
      request: { conversationRef: input.conversationRef },
    } as never,
  })
  await settleApprovalCard({ ...input, jobId: "job" })
  expect(enqueueGoverned).toHaveBeenCalledWith(
    expect.objectContaining({
      request: expect.objectContaining({
        editTargetMessageId: "om-1",
        segments: [buildLarkClosedApprovalSegment("approved")],
      }),
      // ADR-0239: an edit of the card in its own conversation.
      authorization: { kind: "system-notice", inboundConversationKey: "chat" },
    })
  )
})
it("W03: cancels an unsent card job or defers an in-flight card without waiting 5s", async () => {
  jest.mocked(settleOrCancelOutboundCardJob).mockResolvedValueOnce({
    action: "cancelled",
    job: {} as never,
  })
  await settleApprovalCard({ ...input, jobId: "unsent-job" })
  expect(enqueueGoverned).not.toHaveBeenCalled()

  jest.mocked(settleOrCancelOutboundCardJob).mockResolvedValueOnce({
    action: "deferred",
    job: {} as never,
  })
  await settleApprovalCard({ ...input, jobId: "inflight-job" })
  expect(enqueueGoverned).not.toHaveBeenCalled()

  // Even on platforms without closedApprovalSegment, an unsent job is cancelled.
  jest.mocked(settleOrCancelOutboundCardJob).mockResolvedValueOnce({
    action: "cancelled",
    job: {} as never,
  })
  await settleApprovalCard({
    ...input,
    conversationRef: { platform: "telegram", adapterId: "tg" },
    jobId: "tg-unsent",
  })
  expect(settleOrCancelOutboundCardJob).toHaveBeenCalledWith("tg-unsent")
})
it("uses callback message identity without waiting for delivery", async () => {
  await settleApprovalCard({ ...input, messageId: "om-2" })
  expect(waitForOutboundTerminal).not.toHaveBeenCalled()
  expect(enqueueGoverned).toHaveBeenCalledWith(
    expect.objectContaining({ request: expect.objectContaining({ editTargetMessageId: "om-2" }) })
  )
})
it("does not send a duplicate card when the message is unknown or the platform differs", async () => {
  await settleApprovalCard(input)
  await settleApprovalCard({
    ...input,
    conversationRef: { platform: "telegram", adapterId: "tg" },
    messageId: "m",
  })
  expect(enqueueGoverned).not.toHaveBeenCalled()
})
it("audits a queue failure without reversing the approval", async () => {
  jest.mocked(enqueueGoverned).mockRejectedValueOnce(new Error("offline"))
  await expect(settleApprovalCard({ ...input, messageId: "om" })).resolves.toBeUndefined()
  expect(appendAudit).toHaveBeenCalledWith(
    expect.objectContaining({ reason: "approval_card_update_failed" })
  )
})
