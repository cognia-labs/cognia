import type { ConnectorDraftPostApprovalAction, ConnectorDraftRow } from "@/lib/db/connector-types"

import {
  FOLLOW_UP_STALL_MS,
  briefGoalOf,
  followUpStallsAt,
  hasUnfinishedFollowUp,
} from "./draft-follow-up"

const action = (
  over: Partial<ConnectorDraftPostApprovalAction> = {}
): ConnectorDraftPostApprovalAction => ({
  kind: "dispatch_task",
  conversationKey: "lark:lk:c",
  sessionId: "s",
  adapterId: "lk",
  briefTitle: "Ship",
  overridePatch: { squadId: "team" },
  teamRun: { teamId: "team", goal: "Original", runId: "run" },
  status: "pending",
  ...over,
})
const draft = (
  over: Partial<ConnectorDraftPostApprovalAction> = {},
  row: Partial<ConnectorDraftRow> = {}
): ConnectorDraftRow => ({
  id: "d",
  conversationKey: "lark:lk:c",
  sessionId: "s",
  segments: [],
  status: "approved",
  createdAt: 1,
  updatedAt: 1_000,
  postApprovalAction: action(over),
  ...row,
})

describe("briefGoalOf", () => {
  it("is the task as edited, without the headline the brief carries", () => {
    expect(briefGoalOf(action(), undefined)).toBe("Original")
    expect(briefGoalOf(action(), [{ type: "text", text: "【Ship】\nOnly the API" }])).toBe(
      "Only the API"
    )
    expect(briefGoalOf(action(), [{ type: "text", text: "Another headline" }])).toBe(
      "Another headline"
    )
    expect(briefGoalOf(action(), [{ type: "text", text: "  " }])).toBe("Original")
  })
})

describe("what an approval left undone (A03)", () => {
  const later = 1_000 + FOLLOW_UP_STALL_MS

  it("is a Squad that did not start, people who were not invited, or a run that stopped", () => {
    expect(hasUnfinishedFollowUp(draft({ status: "failed" }), 1_001)).toBe(true)
    const createdChat = {
      conversationKey: "k",
      sessionId: "s",
      chatId: "c",
      conversationRef: { platform: "lark" as const, adapterId: "lk" },
    }
    expect(
      hasUnfinishedFollowUp(
        draft({ status: "completed", createdChat: { ...createdChat, invalidMemberIds: ["u"] } }),
        1_001
      )
    ).toBe(true)
    expect(followUpStallsAt(draft())).toBe(later)
    expect(hasUnfinishedFollowUp(draft(), later - 1)).toBe(false)
    expect(hasUnfinishedFollowUp(draft(), later)).toBe(true)
  })

  it("is nothing once it is done, dropped, or not decided here", () => {
    expect(hasUnfinishedFollowUp(draft({ status: "completed" }), later)).toBe(false)
    expect(hasUnfinishedFollowUp(draft({ status: "failed", dismissedAt: 5 }), later)).toBe(false)
    expect(hasUnfinishedFollowUp(draft({}, { status: "pending" }), later)).toBe(false)
    expect(hasUnfinishedFollowUp(draft({}, { postApprovalAction: undefined }), later)).toBe(false)
    const relayDecision = {
      queueId: "q",
      action: "approve" as const,
      state: "awaiting_host" as const,
      previousUpdatedAt: 1,
    }
    expect(hasUnfinishedFollowUp(draft({ status: "failed" }, { relayDecision }), later)).toBe(false)
    expect(followUpStallsAt(draft({}, { relayDecision }))).toBeUndefined()
  })
})
