/**
 * Tests for lib/notifications/conversation-notify.ts — the proactive IM helper.
 * The Notification Center runtime is mocked so we assert only the input shape.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
const receipt = { id: "rec_1", channels: { im: { status: "queued", jobId: "job-1" } } }
const notifyMock = jest.fn(async (..._args: unknown[]) => receipt)
jest.mock("./runtime", () => ({
  __esModule: true,
  notifyWithReceipt: (...args: unknown[]) => notifyMock(...(args as [])),
}))

import { notifyConversationOverIM } from "./conversation-notify"

beforeEach(() => notifyMock.mockClear())

describe("notifyConversationOverIM", () => {
  it("forwards Host provenance separately from public content", async () => {
    await notifyConversationOverIM(
      { conversationKey: "lark:a:oc_group", title: "Result" },
      {
        personalContext: { executionRunId: "host-run" },
      }
    )
    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Result" }), {
      personalContext: { executionRunId: "host-run" },
    })
  })
  it("funnels through the center with center+im channels and a conversation sourceRef", async () => {
    const answer = await notifyConversationOverIM(
      {
        conversationKey: "telegram:tg-1:9",
        title: "Done",
        body: "Build finished",
      },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
    expect(answer).toBe(receipt)
    const input = notifyMock.mock.calls[0][0] as Record<string, unknown>
    expect(input).toMatchObject({
      source: "connector",
      level: "info",
      title: "Done",
      body: "Build finished",
      channels: ["center", "im"],
      sourceRef: { kind: "conversation", id: "telegram:tg-1:9" },
    })
  })

  it("honors an explicit level + source + dedupeKey + directed", async () => {
    await notifyConversationOverIM(
      {
        conversationKey: "telegram:tg-1:9",
        title: "Need input",
        level: "warning",
        source: "agent-team",
        dedupeKey: "k1",
        directed: true,
      },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
    const input = notifyMock.mock.calls[0][0] as Record<string, unknown>
    expect(input).toMatchObject({
      level: "warning",
      source: "agent-team",
      dedupeKey: "k1",
      directed: true,
    })
  })

  it("records in the center only when the caller already answered the conversation", async () => {
    await notifyConversationOverIM(
      {
        conversationKey: "telegram:tg-1:9",
        title: "Reply failed",
        centerOnly: true,
      },
      { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
    )
    const input = notifyMock.mock.calls[0][0] as Record<string, unknown>
    expect(input.channels).toEqual(["center"])
  })
})
