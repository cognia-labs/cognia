/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

const mockSettle = jest.fn()
jest.mock("@/lib/connectors/inbox-writes", () => ({
  settleDraftFollowUp: (...args: unknown[]) => mockSettle(...args),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), warning: jest.fn() } }))

import { toast } from "sonner"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type { ConnectorDraftPostApprovalAction, ConnectorDraftRow } from "@/lib/db/connector-types"
import { DraftActionPlan, DraftFollowUpStatus } from "./draft-follow-up"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  jest.clearAllMocks()
  await restoreDb()
  const db = getDb()
  await db.agentTeams.put({ id: "team", name: "Release crew" } as never)
  await db.platformIdentities.put({
    id: "p1",
    platform: "lark",
    adapterId: "lk",
    remoteUserId: "ou_ana",
    displayName: "Ana",
    lastSeenAt: 1,
  } as never)
  await db.sessions.put({ id: "s", title: "Ops chat", createdAt: 1, updatedAt: 1 } as never)
})

const draft = (over: Partial<ConnectorDraftPostApprovalAction>): ConnectorDraftRow => ({
  id: "d",
  conversationKey: "lark:lk:c",
  sessionId: "s",
  segments: [{ type: "text", text: "【Ship】\nCut 2.0" }],
  status: "pending",
  createdAt: 1,
  postApprovalAction: {
    kind: "dispatch_task",
    conversationKey: "lark:lk:c",
    sessionId: "s",
    adapterId: "lk",
    briefTitle: "Ship",
    overridePatch: { squadId: "team" },
    teamRun: { teamId: "team", goal: "Cut 2.0", runId: "r" },
    ...over,
  },
})
const pendingChat = {
  platform: "lark",
  adapterId: "lk",
  title: "Launch",
  memberIds: ["ou_ana", "ou_x"],
  chatIdempotencyKey: "c",
} as ConnectorDraftPostApprovalAction["pendingChat"]

describe("DraftActionPlan (A02)", () => {
  const lines = () =>
    within(screen.getByTestId("draft-action-plan"))
      .getAllByRole("listitem")
      .map((line) => line.textContent)

  it("names the new group, everyone invited, who answers there and the task, before the decision", async () => {
    const row = draft({ pendingChat })
    const { rerender } = render(<DraftActionPlan draft={row} segments={row.segments} />)
    await waitFor(() =>
      expect(lines()).toEqual([
        "Creates the group “Launch”",
        "Invites 2 people: Ana, ou_x",
        "From then on the Squad “Release crew” answers there, instead of any workflow or character set for it",
        "Starts the Squad “Release crew” right away with this task:Cut 2.0",
      ])
    )
    // The task follows the text as it is edited.
    rerender(
      <DraftActionPlan draft={row} segments={[{ type: "text", text: "【Ship】\nOnly the docs" }]} />
    )
    expect(lines().at(-1)).toContain("Only the docs")
  })

  it("names the chat an existing conversation goes to", async () => {
    const row = draft({ teamRun: undefined })
    render(<DraftActionPlan draft={row} segments={row.segments} />)
    await waitFor(() => expect(lines()[0]).toBe("Sends to “Ops chat”"))
    expect(lines()).toHaveLength(2)
  })

  it("says nothing for a draft that only sends its text", () => {
    const row = { ...draft({}), postApprovalAction: undefined }
    const { container } = render(<DraftActionPlan draft={row} segments={row.segments} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe("DraftFollowUpStatus (A03)", () => {
  const undone = {
    ...draft({
      pendingChat,
      createdChat: {
        conversationKey: "lark:lk:new",
        sessionId: "s",
        chatId: "new",
        conversationRef: { platform: "lark", adapterId: "lk" },
        invalidMemberIds: ["ou_ana"],
      },
      responderBoundAt: 5,
      status: "failed" as const,
      lastReason: "not_ready",
    }),
    status: "approved" as const,
  }
  const run = (work: () => Promise<void>) => work()

  it("says what became of each step and who is missing", async () => {
    render(<DraftFollowUpStatus draft={undone} busy={false} onRunAction={run} />)
    expect(await screen.findByText("1 person could not be invited: Ana")).toBeVisible()
    expect(screen.getByText("The group “Launch” was created")).toBeVisible()
    expect(screen.getByText("Who answers there was changed")).toBeVisible()
    expect(
      screen.getByText(/The Squad “Release crew” did not start\. It still lacks something/)
    ).toBeVisible()
  })

  it("carries on, and says whether that was enough", async () => {
    mockSettle.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    render(<DraftFollowUpStatus draft={undone} busy={false} onRunAction={run} />)
    const retry = screen.getByRole("button", { name: "Finish these steps" })
    fireEvent.click(retry)
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith("Some steps still did not work"))
    fireEvent.click(retry)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Everything is done now"))
    expect(mockSettle).toHaveBeenCalledWith("d", "retry")
  })

  it("drops what is left when told to", async () => {
    mockSettle.mockResolvedValueOnce(true)
    render(<DraftFollowUpStatus draft={undone} busy={false} onRunAction={run} />)
    fireEvent.click(screen.getByRole("button", { name: "Leave as is" }))
    await waitFor(() => expect(mockSettle).toHaveBeenCalledWith("d", "dismiss"))
    expect(toast.success).toHaveBeenCalledWith("Left as is")
  })

  it("offers nothing where the connection does not run, and says why", () => {
    render(
      <DraftFollowUpStatus
        draft={undone}
        busy={false}
        disabledReason="Finish this on the host"
        onRunAction={run}
      />
    )
    for (const button of screen.getAllByRole("button")) {
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute("title", "Finish this on the host")
    }
  })
})
