/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NeedsMeCenter } from "./needs-me-center"
import { usePersonalResponsibilities } from "@/hooks/inbox/use-personal-responsibilities"
import { mutateConversationOverride } from "@/lib/connectors/inbox-writes"
import { decideRadarSuggestion } from "@/lib/radar/suggestions"
import { toast } from "sonner"
import { respondRunApproval } from "@/lib/execution/run-approvals"

const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))
const mockTransportCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockTransportCall(...args) },
}))
jest.mock("./draft-editor", () => ({
  DraftEditor: ({ draft }: { draft: { id: string } }) => (
    <div data-testid={`stub-draft-editor-${draft.id}`} />
  ),
}))
jest.mock("@/hooks/inbox/use-personal-responsibilities", () => ({
  usePersonalResponsibilities: jest.fn(),
}))
jest.mock("@/lib/connectors/inbox-writes", () => ({
  mutateConversationOverride: jest.fn(async () => undefined),
}))
jest.mock("@/lib/radar/suggestions", () => ({
  decideRadarSuggestion: jest.fn(async () => ({ status: "accepted" })),
}))
jest.mock("@/lib/execution/run-approvals", () => ({
  respondRunApproval: jest.fn(async () => ({ ok: true, status: "approved" })),
}))

const mockHook = usePersonalResponsibilities as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
})

describe("NeedsMeCenter (F10)", () => {
  it("renders the empty state when nothing requires operator action", () => {
    mockHook.mockReturnValue({
      loading: false,
      items: [],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 0,
        sla_overdue: 0,
        blocked_commitment: 0,
        radar_suggestion: 0,
      },
    })
    render(<NeedsMeCenter />)
    expect(screen.getByTestId("needs-me-empty")).toBeInTheDocument()
  })

  it("filters across responsibility categories and executes inline HITL, SLA, and Radar actions", async () => {
    mockHook.mockReturnValue({
      loading: false,
      items: [
        {
          id: "hitl:int_1",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Send email to partner",
          createdAt: 10,
          attention: {
            id: "run:int_1",
            source: "run",
            kind: "run-approval",
            title: "Send email to partner",
            openedAt: 10,
            stale: false,
            interrupt: { id: "int_1", runId: "run_1", type: "tool_approval", status: "pending" },
          },
        },
        {
          id: "sla:lark:b1:c1",
          kind: "sla_overdue",
          priority: "urgent",
          title: "Escalated VIP thread",
          createdAt: 20,
          dueAt: 5,
          overdueMinutes: 15,
          conversationKey: "lark:b1:c1",
          sessionId: "s1",
          override: { id: "co1", conversationKey: "lark:b1:c1", sessionId: "s1" },
        },
        {
          id: "radar:r1:action:0",
          kind: "radar_suggestion",
          priority: "normal",
          title: "Follow up Q4 pricing",
          createdAt: 30,
          radar: {
            reportId: "r1",
            generatedAt: 30,
            suggestionId: "r1:action:0",
            actionIndex: 0,
            text: "Follow up Q4 pricing",
            verdict: "Pricing thread stalled",
          },
        },
      ],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 1,
        sla_overdue: 1,
        blocked_commitment: 0,
        radar_suggestion: 1,
      },
    })

    render(<NeedsMeCenter />)
    expect(screen.getByTestId("needs-me-total-badge")).toHaveTextContent("3")

    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:int_1"))
    await waitFor(() =>
      expect(respondRunApproval).toHaveBeenCalledWith(
        expect.objectContaining({ interruptId: "int_1", decision: "approve" })
      )
    )

    fireEvent.click(screen.getByTestId("needs-me-resolve-sla-sla:lark:b1:c1"))
    await waitFor(() =>
      expect(mutateConversationOverride).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "upsert",
          input: expect.objectContaining({
            conversationKey: "lark:b1:c1",
            status: "resolved",
          }),
        })
      )
    )

    fireEvent.click(screen.getByTestId("needs-me-filter-radar_suggestion"))
    expect(screen.queryByText("Escalated VIP thread")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("needs-me-accept-radar-radar:r1:action:0"))
    await waitFor(() =>
      expect(decideRadarSuggestion).toHaveBeenCalledWith("r1", "r1:action:0", "accepted")
    )
  })

  it("relays HITL approvals over execution_run_approval_respond and guards host-only Radar actions on a paired thin client (F27)", async () => {
    const refreshRemoteApprovals = jest.fn(async () => undefined)
    mockTransportCall.mockResolvedValueOnce({ ok: true, status: "approved" })
    mockHook.mockReturnValue({
      loading: false,
      route: "remote",
      refreshRemoteApprovals,
      items: [
        {
          id: "hitl:run:int_remote",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Approve remote mail",
          createdAt: 10,
          attention: {
            id: "run:int_remote",
            source: "run",
            kind: "run-approval",
            title: "Approve remote mail",
            openedAt: 10,
            stale: false,
            interrupt: {
              id: "int_remote",
              runId: "run_9",
              type: "tool_approval",
              status: "pending",
            },
          },
        },
        {
          id: "radar:r9:action:0",
          kind: "radar_suggestion",
          priority: "normal",
          title: "Host-only suggestion",
          createdAt: 20,
          radar: {
            reportId: "r9",
            generatedAt: 20,
            suggestionId: "r9:action:0",
            actionIndex: 0,
            text: "Host-only suggestion",
            verdict: "Verdict",
          },
        },
      ],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 1,
        sla_overdue: 0,
        blocked_commitment: 0,
        radar_suggestion: 1,
      },
    })

    render(<NeedsMeCenter />)
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:run:int_remote"))
    await waitFor(() =>
      expect(mockTransportCall).toHaveBeenCalledWith("execution_run_approval_respond", {
        interruptId: "int_remote",
        decision: "approve",
      })
    )
    expect(respondRunApproval).not.toHaveBeenCalled()
    expect(refreshRemoteApprovals).toHaveBeenCalledTimes(1)

    expect(screen.getByTestId("needs-me-accept-radar-radar:r9:action:0")).toBeDisabled()
    expect(screen.getByTestId("needs-me-dismiss-radar-radar:r9:action:0")).toBeDisabled()
  })

  it("disables HITL and SLA mutations and renders a notice when route is unavailable (A6.1)", () => {
    mockHook.mockReturnValue({
      loading: false,
      route: "unavailable",
      items: [
        {
          id: "hitl:int_u1",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Unpaired HITL",
          createdAt: 10,
          attention: {
            id: "run:int_u1",
            source: "run",
            kind: "run-approval",
            title: "Unpaired HITL",
            openedAt: 10,
            stale: false,
            interrupt: { id: "int_u1", runId: "run_u1", type: "tool_approval", status: "pending" },
          },
        },
        {
          id: "sla:lark:b1:c1",
          kind: "sla_overdue",
          priority: "urgent",
          title: "Unpaired SLA",
          createdAt: 20,
          dueAt: 5,
          overdueMinutes: 15,
          conversationKey: "lark:b1:c1",
          sessionId: "s1",
          override: { id: "co1", conversationKey: "lark:b1:c1", sessionId: "s1" },
        },
      ],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 1,
        sla_overdue: 1,
        blocked_commitment: 0,
        radar_suggestion: 0,
      },
    })

    render(<NeedsMeCenter />)
    expect(screen.getByTestId("needs-me-host-unavailable")).toBeInTheDocument()
    expect(screen.getByTestId("needs-me-approve-hitl:int_u1")).toBeDisabled()
    expect(screen.getByTestId("needs-me-deny-hitl:int_u1")).toBeDisabled()
    expect(screen.getByTestId("needs-me-resolve-sla-sla:lark:b1:c1")).toBeDisabled()
    expect(respondRunApproval).not.toHaveBeenCalled()
    expect(mutateConversationOverride).not.toHaveBeenCalled()
  })

  it("hides inline Approve/Deny for non-run-approval interrupts such as plan_approval and workflow_approval (A6.2)", () => {
    mockHook.mockReturnValue({
      loading: false,
      route: "local",
      items: [
        {
          id: "hitl:plan_1",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Review squad plan",
          createdAt: 10,
          attention: {
            id: "run:plan_1",
            source: "run",
            kind: "run-approval",
            title: "Review squad plan",
            openedAt: 10,
            stale: false,
            runId: "run_plan",
            interrupt: {
              id: "plan_1",
              runId: "run_plan",
              type: "plan_approval",
              status: "pending",
            },
          },
        },
        {
          id: "hitl:bot_1",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Bot approval step",
          createdAt: 11,
          attention: {
            id: "run:bot_1",
            source: "run",
            kind: "run-approval",
            title: "Bot approval step",
            openedAt: 11,
            stale: false,
            runId: "run_bot",
            interrupt: { id: "bot_1", runId: "run_bot", type: "bot_approval", status: "pending" },
          },
        },
      ],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 2,
        sla_overdue: 0,
        blocked_commitment: 0,
        radar_suggestion: 0,
      },
    })

    render(<NeedsMeCenter />)
    expect(screen.queryByTestId("needs-me-approve-hitl:plan_1")).not.toBeInTheDocument()
    expect(screen.queryByTestId("needs-me-deny-hitl:plan_1")).not.toBeInTheDocument()
    expect(screen.getByTestId("needs-me-approve-hitl:bot_1")).toBeInTheDocument()
    expect(screen.getByTestId("needs-me-deny-hitl:bot_1")).toBeInTheDocument()
  })

  it("renders OutboundRecipients and shows localized refused toast instead of raw machine reason codes (B4, B8)", async () => {
    const refreshRemoteApprovals = jest.fn(async () => undefined)
    mockTransportCall.mockResolvedValueOnce({ ok: false, reason: "revision_conflict" })
    mockHook.mockReturnValue({
      loading: false,
      route: "remote",
      refreshRemoteApprovals,
      items: [
        {
          id: "hitl:run:int_mail",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Send outbound email",
          createdAt: 10,
          risk: "high",
          outbound: {
            recipients: [{ kind: "mail", channel: "gmail", recipient: "partner@example.com" }],
            allowForRequest: false,
          },
          attention: {
            id: "run:int_mail",
            source: "run",
            kind: "run-approval",
            title: "Send outbound email",
            openedAt: 10,
            stale: false,
            interrupt: {
              id: "int_mail",
              runId: "run_mail",
              type: "tool_approval",
              status: "pending",
            },
          },
        },
      ],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 1,
        sla_overdue: 0,
        blocked_commitment: 0,
        radar_suggestion: 0,
      },
    })

    render(<NeedsMeCenter />)
    expect(screen.getByTestId("outbound-recipients")).toBeInTheDocument()
    expect(screen.getByTestId("outbound-recipient")).toHaveTextContent("partner@example.com")
    expect(screen.getByTestId("outbound-deny-fences")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:run:int_mail"))
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledTimes(1)
    })
    const msg = (toast.error as jest.Mock).mock.calls[0]?.[0] as string
    expect(msg).not.toBe("revision_conflict")
    expect(refreshRemoteApprovals).toHaveBeenCalledTimes(1)
  })

  it("tracks busy state per card so concurrent actions on two cards lock independently (C1)", async () => {
    let resolveFirst!: (val: { ok: true; status: "approved" }) => void
    let resolveSecond!: (val: { ok: true; status: "approved" }) => void
    ;(respondRunApproval as jest.Mock)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          })
      )

    mockHook.mockReturnValue({
      loading: false,
      route: "local",
      items: [
        {
          id: "hitl:int_a",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Card A",
          createdAt: 10,
          attention: {
            id: "run:int_a",
            source: "run",
            kind: "run-approval",
            title: "Card A",
            openedAt: 10,
            stale: false,
            interrupt: { id: "int_a", runId: "r_a", type: "tool_approval", status: "pending" },
          },
        },
        {
          id: "hitl:int_b",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Card B",
          createdAt: 20,
          attention: {
            id: "run:int_b",
            source: "run",
            kind: "run-approval",
            title: "Card B",
            openedAt: 20,
            stale: false,
            interrupt: { id: "int_b", runId: "r_b", type: "tool_approval", status: "pending" },
          },
        },
      ],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 2,
        sla_overdue: 0,
        blocked_commitment: 0,
        radar_suggestion: 0,
      },
    })

    render(<NeedsMeCenter />)
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:int_a"))
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:int_b"))

    expect(screen.getByTestId("needs-me-approve-hitl:int_a")).toBeDisabled()
    expect(screen.getByTestId("needs-me-approve-hitl:int_b")).toBeDisabled()

    resolveFirst({ ok: true, status: "approved" })
    await waitFor(() => {
      expect(screen.getByTestId("needs-me-approve-hitl:int_a")).not.toBeDisabled()
    })
    // Card B must STILL remain disabled until its own promise resolves.
    expect(screen.getByTestId("needs-me-approve-hitl:int_b")).toBeDisabled()

    resolveSecond({ ok: true, status: "approved" })
    await waitFor(() => {
      expect(screen.getByTestId("needs-me-approve-hitl:int_b")).not.toBeDisabled()
    })
  })

  it("routes local-origin HITL interrupts locally even when Desktop is connected to a remote host (Wave 7 #6a)", async () => {
    const refreshRemoteApprovals = jest.fn(async () => undefined)
    mockHook.mockReturnValue({
      loading: false,
      route: "remote",
      refreshRemoteApprovals,
      items: [
        {
          id: "hitl:run:int_local_on_desktop",
          kind: "hitl_approval",
          priority: "urgent",
          title: "Local desktop interrupt",
          createdAt: 10,
          origin: "local",
          attention: {
            id: "run:int_local_on_desktop",
            source: "run",
            kind: "run-approval",
            title: "Local desktop interrupt",
            openedAt: 10,
            stale: false,
            interrupt: {
              id: "int_local_on_desktop",
              runId: "run_local",
              type: "tool_approval",
              status: "pending",
            },
          },
        },
      ],
      countsByKind: {
        outbound_draft: 0,
        hitl_approval: 1,
        sla_overdue: 0,
        blocked_commitment: 0,
        radar_suggestion: 0,
      },
    })

    render(<NeedsMeCenter />)
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:run:int_local_on_desktop"))
    await waitFor(() =>
      expect(respondRunApproval).toHaveBeenCalledWith(
        expect.objectContaining({ interruptId: "int_local_on_desktop", decision: "approve" })
      )
    )
    expect(mockTransportCall).not.toHaveBeenCalled()
    expect(refreshRemoteApprovals).not.toHaveBeenCalled()
  })
})

it("offers confirmed Host recovery even without a local conversation", async () => {
  mockHook.mockReturnValue({
    route: "remote",
    items: [
      {
        id: "recovery:j",
        kind: "blocked_commitment",
        priority: "high",
        title: "Host room",
        createdAt: 2,
        commitmentKind: "inbound_recovery",
        inboundJob: { id: "j", conversationKey: "room", sourceMessageId: "source", updatedAt: 2 },
      },
    ],
    countsByKind: { blocked_commitment: 1 },
  })
  mockTransportCall.mockResolvedValueOnce({ changed: true })
  const { __setInboxWriteRouteDepsForTests } = await import("@/lib/connectors/inbox-writes/route")
  const restore = __setInboxWriteRouteDepsForTests({ isRemoteHostActive: () => true })
  try {
    render(<NeedsMeCenter />)
    fireEvent.click(screen.getByRole("button", { name: "Retry from start" }))
    expect(mockTransportCall).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: "Retry from start" }))
    await waitFor(() =>
      expect(mockTransportCall).toHaveBeenCalledWith(
        "connector_inbound_recovery_resolve",
        expect.objectContaining({ id: "j", action: "retry", confirmed: true }),
        expect.anything()
      )
    )
  } finally {
    restore()
  }
})
