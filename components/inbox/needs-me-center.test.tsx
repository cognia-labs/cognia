/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { NeedsMeCenter } from "./needs-me-center"
import { usePersonalResponsibilities } from "@/hooks/inbox/use-personal-responsibilities"
import type { PersonalResponsibilityItem } from "@/lib/inbox/responsibilities"
import type { ResponsibilityList } from "@/hooks/inbox/responsibility-feed"
import type { InboxWriteRoute } from "@/lib/connectors/inbox-writes/route"
import { mutateConversationOverride } from "@/lib/connectors/inbox-writes"
import { ConversationStateConflictError } from "@/lib/db/conversation-overrides"
import { respondRunApproval } from "@/lib/execution/run-approvals"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import { respondToApproval } from "@/lib/workflow/runtime/approval-registry"
import { toast } from "sonner"
import en from "@/i18n/messages/en/inbox.json"

const mockPush = jest.fn()
let mockSearch = ""
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))
const mockFocusSession = jest.fn<Promise<boolean>, [string]>()
jest.mock("@/lib/chat/focus-session", () => ({
  CHAT_ROUTE: "/",
  focusSessionInItsWorkspace: (id: string) => mockFocusSession(id),
}))
const mockTransportCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockTransportCall(...args) },
}))
let mockReadiness: { route: string; availability: { state: string } }
jest.mock("@/lib/connectors/inbox-writes/use-inbox-write-route", () => ({
  ...jest.requireActual("@/lib/connectors/inbox-writes/use-inbox-write-route"),
  useInboxWriteReadiness: () => mockReadiness,
}))
jest.mock("@/hooks/companion/use-companion-config", () => ({
  useCompanionConfig: () => ({ config: { hostName: "Studio Mac" } }),
}))
let mockNow = 0
jest.mock("@/hooks/fleet/use-now-ticker", () => ({ useNowTicker: () => mockNow }))
jest.mock("./assistant-readiness", () => ({
  AssistantReadinessSheet: ({ remote }: { remote: boolean }) => (
    <div data-testid="stub-readiness">{remote ? "host" : "here"}</div>
  ),
}))
jest.mock("./draft-editor", () => ({
  DraftEditor: ({ draft }: { draft: { id: string } }) => (
    <div data-testid={`stub-draft-editor-${draft.id}`} />
  ),
}))
jest.mock("@/components/radar/radar-suggestions", () => ({
  RadarSuggestionCard: (props: { suggestion: { id: string }; text: string }) => (
    <pre data-testid={`stub-radar-${props.suggestion.id}`}>{JSON.stringify(props)}</pre>
  ),
}))
jest.mock("@/hooks/inbox/use-personal-responsibilities", () => ({
  usePersonalResponsibilities: jest.fn(),
}))
jest.mock("@/lib/connectors/inbox-writes", () => ({
  mutateConversationOverride: jest.fn(async () => ({ route: "local" })),
}))
jest.mock("@/lib/execution/run-approvals", () => ({
  respondRunApproval: jest.fn(async () => ({ ok: true, status: "approved" })),
}))
jest.mock("@/lib/workflow/runtime/approval-registry", () => ({
  respondToApproval: jest.fn(async () => ({ ok: true })),
}))
const mockAbandon = jest.fn()
const mockEffects = jest.fn()
jest.mock("@/lib/db/connector-inbound-jobs", () => ({
  ...jest.requireActual("@/lib/db/connector-inbound-jobs"),
  dismissConnectorInboundJobRecovery: (...args: unknown[]) => mockAbandon(...args),
  readInboundRecoveryEffects: (...args: unknown[]) => mockEffects(...args),
}))
const mockShowScheduleOf = jest.fn()
jest.mock("@/lib/scheduler/scheduler-host-target", () => ({
  showScheduleOf: (...args: unknown[]) => mockShowScheduleOf(...args),
}))

type Approval = Extract<PersonalResponsibilityItem, { kind: "hitl_approval" }>
const approval = (id: string, over: Partial<Approval> = {}, type = "tool_approval"): Approval => ({
  id: `hitl:${id}`,
  kind: "hitl_approval",
  priority: "urgent",
  title: `Approve ${id}`,
  createdAt: 10,
  origin: "local",
  attention: {
    id: `run:${id}`,
    source: "run",
    kind: "run-approval",
    title: `Approve ${id}`,
    openedAt: 10,
    stale: false,
    interrupt: { id, runId: "run", type, status: "pending" } as never,
  },
  ...over,
})
const overdue = (id: string): PersonalResponsibilityItem => ({
  id: `sla:${id}`,
  kind: "sla_overdue",
  priority: "urgent",
  title: `Thread ${id}`,
  createdAt: 20,
  dueAt: 60_000,
  conversationKey: id,
  sessionId: "s1",
  override: {
    id,
    conversationKey: id,
    sessionId: "s1",
    nextResponseDueAt: 60_000,
    slaInboundMessageId: "m1",
  } as never,
})
const unknownDelivery: PersonalResponsibilityItem = {
  id: "delivery:j1",
  kind: "delivery_unknown",
  priority: "high",
  title: "Support chat",
  subtitle: "Your order was cancelled.",
  createdAt: 15,
  conversationKey: "slack:bot:C1",
  job: {
    id: "j1",
    status: "delivery_unknown",
    conversationKey: "slack:bot:C1",
    request: { segments: [] },
    createdAt: 15,
  } as never,
}
const radar = (
  reportId: string,
  state: "pending" | "dispatch-failed" = "pending"
): PersonalResponsibilityItem => ({
  id: `radar:${reportId}`,
  kind: "radar_suggestion",
  priority: "normal",
  title: `Suggestion of ${reportId}`,
  createdAt: 30,
  suggestion: {
    reportId,
    generatedAt: 30,
    suggestionId: `${reportId}:action:0`,
    text: `Suggestion of ${reportId}`,
    sources: [],
    state,
  },
})
const blocked = (
  commitment: Extract<PersonalResponsibilityItem, { kind: "blocked_commitment" }>["commitment"]
): PersonalResponsibilityItem => ({
  id: `blocked:${commitment.kind}`,
  kind: "blocked_commitment",
  priority: "high",
  title: `Blocked ${commitment.kind}`,
  createdAt: 2,
  commitment,
})

const refresh = jest.fn(async () => undefined)
function show(
  items: PersonalResponsibilityItem[],
  over: Partial<ResponsibilityList> & { route?: InboxWriteRoute } = {}
) {
  const countsByKind = {
    outbound_draft: 0,
    hitl_approval: 0,
    sla_overdue: 0,
    blocked_commitment: 0,
    delivery_unknown: 0,
    result_verdict: 0,
    radar_suggestion: 0,
  }
  for (const item of items) countsByKind[item.kind] += 1
  ;(usePersonalResponsibilities as jest.Mock).mockReturnValue({
    loading: false,
    gaps: [],
    route: "local",
    refresh,
    items,
    countsByKind,
    ...over,
  })
  return render(<NeedsMeCenter />)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSearch = ""
  mockNow = 0
  useRemoteHostStore.setState({ activeHostId: null, hosts: [] })
  mockReadiness = { route: "local", availability: { state: "available" } }
})

it("shows a message nobody knows the fate of, with what a person can say about it (G01)", () => {
  show([unknownDelivery, overdue("a")])
  fireEvent.click(screen.getByTestId("needs-me-filter-delivery_unknown"))
  expect(screen.queryByText("Thread a")).toBeNull()
  const card = within(screen.getByTestId("needs-me-item-delivery:j1"))
  expect(card.getByText("Your order was cancelled.")).toBeVisible()
  expect(card.getByText("The platform did not say whether it arrived.")).toBeVisible()
  for (const name of ["It arrived", "Send again", "Give up"])
    expect(card.getByRole("button", { name })).toBeEnabled()
  fireEvent.click(card.getByRole("button", { name: "Open conversation" }))
  expect(mockPush).toHaveBeenCalledWith(expect.stringContaining("slack%3Abot%3AC1"))
})

it.each([
  ["local", "available"],
  ["remote", "available"],
  ["remote", "offline"],
  ["remote", "unsupported"],
] as const)(
  "shows an approval with a step that did not work, to finish while the bot's device can be told (A03, %s, %s)",
  (route, state) => {
    mockReadiness = { route, availability: { state } }
    show(
      [
        blocked({
          kind: "draft_follow_up",
          draft: {
            id: "d1",
            conversationKey: "lark:b:c",
            sessionId: "s1",
            segments: [],
            status: "approved",
            createdAt: 1,
            postApprovalAction: {
              kind: "dispatch_task",
              conversationKey: "lark:b:c",
              sessionId: "s1",
              adapterId: "b",
              overridePatch: {},
              teamRun: { teamId: "crew", goal: "Ship" },
              status: "failed",
              lastReason: "team_not_found",
            },
          },
        }),
      ],
      { route }
    )
    const card = within(screen.getByTestId("needs-me-item-blocked:draft_follow_up"))
    expect(card.getByText(/The Squad “crew” did not start\. It no longer exists\./)).toBeVisible()
    for (const name of ["Finish these steps", "Leave as is"]) {
      const button = card.getByRole("button", { name })
      if (state === "available") expect(button).toBeEnabled()
      else expect(button).toBeDisabled()
    }
    fireEvent.click(card.getByRole("button", { name: "Open conversation" }))
    expect(mockPush).toHaveBeenCalledWith(expect.stringContaining("lark%3Ab%3Ac"))
  }
)

describe("what an empty list means (N09)", () => {
  it("is all caught up only when every queue answered and nothing waits", () => {
    show([])
    expect(screen.getByTestId("needs-me-empty-clear")).toHaveTextContent("All caught up")
  })

  it("is just an empty category while something waits in another", () => {
    show([overdue("a")])
    fireEvent.click(screen.getByTestId("needs-me-filter-radar_suggestion"))
    const empty = screen.getByTestId("needs-me-empty-category")
    expect(empty).toHaveTextContent("Nothing in Radar")
    expect(empty).not.toHaveTextContent("All caught up")
    fireEvent.click(within(empty).getByRole("button", { name: "Show all (1)" }))
    expect(screen.getByText("Thread a")).toBeInTheDocument()
  })

  it("is not known yet while a queue has not answered", () => {
    show([overdue("a")], { loading: true })
    fireEvent.click(screen.getByTestId("needs-me-filter-outbound_draft"))
    expect(screen.getByTestId("needs-me-empty-checking")).toBeInTheDocument()
  })

  it("shows the list as loading before anything answered", () => {
    show([], { loading: true })
    expect(screen.getByTestId("needs-me-loading")).toBeInTheDocument()
  })
})

describe("queues that could not be read (N03, N04)", () => {
  it("names them, says how old their rows are, and asks again", async () => {
    let done!: () => void
    refresh.mockImplementationOnce(
      () => new Promise((resolve) => (done = () => resolve(undefined)))
    )
    show([], {
      gaps: [
        { source: "goals", reason: "failed" },
        { source: "drafts", reason: "failed", readAt: Date.UTC(2026, 11, 25, 9) },
        { source: "tasks", reason: "not-permitted" },
      ],
    })
    const gaps = within(screen.getByTestId("needs-me-gaps"))
    expect(gaps.getByText("Goals: could not be read")).toBeInTheDocument()
    expect(gaps.getByText(/^Drafts: could not be read; shown as of .*2026/)).toBeInTheDocument()
    expect(gaps.getByText(/^Scheduled tasks: this device has no permission/)).toBeInTheDocument()
    expect(screen.getByTestId("needs-me-empty-unsure")).toBeInTheDocument()

    const retry = gaps.getByRole("button", { name: "Try again" })
    fireEvent.click(retry)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(retry).toBeDisabled()
    await act(async () => done())
    expect(retry).toBeEnabled()
  })

  it("offers no retry for what only a permission can change", () => {
    show([], { gaps: [{ source: "tasks", reason: "not-permitted" }] })
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
  })
})

describe("Radar suggestions (N08, N10)", () => {
  it("shows the whole suggestion where it is decided, and one whose task did not start", () => {
    show([radar("r1"), radar("r2", "dispatch-failed")])
    expect(JSON.parse(screen.getByTestId("stub-radar-r1:action:0").textContent!)).toEqual({
      reportId: "r1",
      suggestion: { id: "r1:action:0", status: "pending" },
      text: "Suggestion of r1",
      sources: [],
    })
    expect(JSON.parse(screen.getByTestId("stub-radar-r2:action:0").textContent!)).toMatchObject({
      suggestion: { status: "accepted", dispatchError: "dispatch-failed" },
    })
    expect(screen.getAllByText(/^From the briefing of /)).toHaveLength(2)
  })

  it("opens a notification's briefing first and marks it", () => {
    mockSearch = "report=r2"
    show([overdue("a"), radar("r1"), radar("r2")])
    expect(screen.queryByText("Thread a")).not.toBeInTheDocument()
    const cards = screen.getAllByTestId(/^needs-me-item-radar:/)
    expect(cards.map((card) => card.dataset.testid)).toEqual([
      "needs-me-item-radar:r2",
      "needs-me-item-radar:r1",
    ])
    expect(cards[0]!.closest("[aria-current]")).not.toBeNull()
    expect(cards[1]!.closest("[aria-current]")).toBeNull()
  })

  it("follows a second notification while the page is open", () => {
    const { rerender } = show([overdue("a"), radar("r1")])
    expect(screen.getByText("Thread a")).toBeInTheDocument()
    mockSearch = "report=r1"
    rerender(<NeedsMeCenter />)
    expect(screen.queryByText("Thread a")).not.toBeInTheDocument()
  })

  it("says when a briefing has nothing left to decide, once that is known", () => {
    mockSearch = "report=gone"
    const { unmount } = show([radar("r1")])
    expect(screen.getByText("This briefing has nothing left to decide.")).toBeInTheDocument()
    unmount()
    show([radar("r1")], { gaps: [{ source: "suggestions", reason: "failed" }] })
    expect(screen.queryByText("This briefing has nothing left to decide.")).not.toBeInTheDocument()
  })

  // D04: a paired device was sent to a Host that may have no screen.
  it("lets the paired Host's suggestions be decided here", () => {
    mockSearch = "report=r1"
    const { unmount } = show([radar("r1")], { route: "remote" })
    expect(screen.getByTestId(/^stub-radar-/)).toHaveTextContent('"onHost"')
    unmount()
    show([radar("r1")])
    expect(screen.getByTestId(/^stub-radar-/)).not.toHaveTextContent('"onHost"')
  })

  it("says when a list is short of what the Host holds, or cannot tell", () => {
    show([], {
      route: "remote",
      gaps: [
        { source: "suggestions", reason: "not-supported" },
        { source: "approvals", reason: "more", readAt: 5 },
      ],
    })
    const gaps = screen.getByTestId("needs-me-gaps")
    expect(gaps).toHaveTextContent("Radar suggestions: the host's version cannot list them here")
    expect(gaps).toHaveTextContent("Approvals on the host: there are more than are shown")
    // Asking again changes neither.
    expect(within(gaps).queryByRole("button")).toBeNull()
    expect(screen.getByTestId("needs-me-empty-unsure")).toBeInTheDocument()
  })
})

describe("answering an approval", () => {
  it("answers this device's own ask here, also while it drives a remote Host (#6a)", async () => {
    show([approval("mine")], { route: "remote" })
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:mine"))
    await waitFor(() =>
      expect(respondRunApproval).toHaveBeenCalledWith(
        expect.objectContaining({ interruptId: "mine", decision: "approve" })
      )
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Approval granted"))
    expect(mockTransportCall).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("answers the Host's ask on the Host and reads the list again (F27)", async () => {
    mockTransportCall.mockResolvedValueOnce({ ok: true, status: "denied" })
    show([approval("theirs", { origin: "remote" })], { route: "remote" })
    fireEvent.click(screen.getByTestId("needs-me-deny-hitl:theirs"))
    await waitFor(() =>
      expect(mockTransportCall).toHaveBeenCalledWith("execution_run_approval_respond", {
        interruptId: "theirs",
        decision: "deny",
      })
    )
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(respondRunApproval).not.toHaveBeenCalled()
  })

  it("answers a workflow's approval step on the machine that waits for it (N05)", async () => {
    const workflow = { kind: "approval" as const, id: "apr", workflowId: "wf" }
    const ask = (origin: "local" | "remote") => {
      const item = approval("w", { origin, workflow })
      return { ...item, attention: { ...item.attention, runId: "run", interrupt: undefined } }
    }
    mockTransportCall.mockResolvedValueOnce({ ok: true })
    const { unmount } = show([ask("remote")], { route: "remote" })
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:w"))
    await waitFor(() =>
      expect(mockTransportCall).toHaveBeenCalledWith("workflow_approval_respond", {
        approvalId: "apr",
        decision: "approved",
      })
    )
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    expect(mockPush).toHaveBeenCalledWith("/workflows/run?id=wf&runId=run")
    unmount()

    ;(respondToApproval as jest.Mock).mockResolvedValueOnce({ ok: false, reason: "expired" })
    show([ask("local")])
    fireEvent.click(screen.getByTestId("needs-me-deny-hitl:w"))
    await waitFor(() =>
      expect(respondToApproval).toHaveBeenCalledWith("apr", {
        decision: "rejected",
        respondedBy: "desktop-needs-me",
      })
    )
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith("Request already resolved or expired")
    )
  })

  it("opens a workflow form instead of offering a yes or no", () => {
    show(
      [
        approval("f", {
          origin: "remote",
          workflow: { kind: "form", id: "form 1", workflowId: "wf" },
        }),
      ],
      { route: "remote" }
    )
    expect(screen.queryByTestId("needs-me-approve-hitl:f")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Fill in form" }))
    expect(mockPush).toHaveBeenCalledWith("/workflows?form=form+1")
  })

  it("answers inline only what has a yes or no: not a squad plan (A6.2)", () => {
    show([approval("plan", {}, "plan_approval"), approval("bot", {}, "bot_approval")])
    expect(screen.queryByTestId("needs-me-approve-hitl:plan")).not.toBeInTheDocument()
    expect(screen.queryByTestId("needs-me-deny-hitl:plan")).not.toBeInTheDocument()
    expect(screen.getByTestId("needs-me-approve-hitl:bot")).toBeInTheDocument()
    expect(screen.getByTestId("needs-me-deny-hitl:bot")).toBeInTheDocument()
  })

  it("shows who it reaches, and words a refusal for people (B4, B8)", async () => {
    mockTransportCall.mockResolvedValueOnce({ ok: false, reason: "revision_conflict" })
    show(
      [
        approval("mail", {
          origin: "remote",
          risk: "high",
          outbound: {
            recipients: [{ kind: "mail", channel: "gmail", recipient: "partner@example.com" }],
            allowForRequest: false,
          },
        }),
      ],
      { route: "remote" }
    )
    expect(screen.getByTestId("outbound-recipient")).toHaveTextContent("partner@example.com")
    expect(screen.getByTestId("outbound-deny-fences")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:mail"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect((toast.error as jest.Mock).mock.calls[0]?.[0]).not.toContain("revision_conflict")
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("locks each card on its own (C1)", async () => {
    const answers: Record<string, (value: unknown) => void> = {}
    ;(respondRunApproval as jest.Mock).mockImplementation(
      ({ interruptId }: { interruptId: string }) =>
        new Promise((resolve) => (answers[interruptId] = resolve))
    )
    show([approval("a"), approval("b")])
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:a"))
    fireEvent.click(screen.getByTestId("needs-me-approve-hitl:b"))
    expect(screen.getByTestId("needs-me-approve-hitl:a")).toBeDisabled()
    expect(screen.getByTestId("needs-me-approve-hitl:b")).toBeDisabled()
    answers.a!({ ok: true, status: "approved" })
    await waitFor(() => expect(screen.getByTestId("needs-me-approve-hitl:a")).toBeEnabled())
    expect(screen.getByTestId("needs-me-approve-hitl:b")).toBeDisabled()
    answers.b!({ ok: true, status: "approved" })
    await waitFor(() => expect(screen.getByTestId("needs-me-approve-hitl:b")).toBeEnabled())
  })
})

it("counts on how long a conversation is overdue, and marks it resolved", async () => {
  mockNow = 60_000 + 15 * 60_000
  const { rerender } = show([overdue("lark:b1:c1")])
  expect(screen.getByText("Response SLA overdue by 15 min")).toBeInTheDocument()
  mockNow += 60_000
  rerender(<NeedsMeCenter />)
  expect(screen.getByText("Response SLA overdue by 16 min")).toBeInTheDocument()
  fireEvent.click(screen.getByTestId("needs-me-resolve-sla-sla:lark:b1:c1"))
  await waitFor(() =>
    expect(mutateConversationOverride).toHaveBeenCalledWith({
      kind: "setStatus",
      conversationKey: "lark:b1:c1",
      sessionId: "s1",
      status: "resolved",
      expectedWait: { nextResponseDueAt: 60_000, slaInboundMessageId: "m1" },
    })
  )
  expect(toast.success).toHaveBeenCalledWith("Conversation marked resolved")
})

// D07
it("says when the Host has yet to resolve it, and when something else waits by now", async () => {
  const resolve = jest.mocked(mutateConversationOverride)
  const { unmount } = show([overdue("lark:b1:c1")], { route: "remote" })
  resolve.mockResolvedValueOnce({ route: "remote", conversationKey: "lark:b1:c1" })
  fireEvent.click(screen.getByTestId("needs-me-resolve-sla-sla:lark:b1:c1"))
  await waitFor(() =>
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/^Sent to the host/))
  )
  expect(toast.success).not.toHaveBeenCalled()
  unmount()

  show([overdue("lark:b1:c1")])
  resolve.mockRejectedValueOnce(new ConversationStateConflictError("lark:b1:c1", "a", "b"))
  fireEvent.click(screen.getByTestId("needs-me-resolve-sla-sla:lark:b1:c1"))
  await waitFor(() =>
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/changed in the meantime/))
  )
  expect(toast.error).not.toHaveBeenCalled()
})

it("lets nothing be decided while no Host is reachable (A6.1)", () => {
  show([approval("u"), overdue("a")], { route: "unavailable" })
  expect(screen.getByTestId("needs-me-host-unavailable")).toBeInTheDocument()
  expect(screen.getByTestId("needs-me-approve-hitl:u")).toBeDisabled()
  expect(screen.getByTestId("needs-me-deny-hitl:u")).toBeDisabled()
  expect(screen.getByTestId("needs-me-resolve-sla-sla:a")).toBeDisabled()
})

describe("results and stuck board tasks (U03)", () => {
  const result = (
    over: Extract<PersonalResponsibilityItem, { kind: "result_verdict" }>["result"]
  ): PersonalResponsibilityItem => ({
    id: "result:x",
    kind: "result_verdict",
    priority: "high",
    title: over.title,
    subtitle: "Fixed the login",
    createdAt: 5,
    result: over,
  })

  it.each([
    [
      "the issue",
      { kind: "issue", issueId: "i 1", runId: "r", title: "MERC-1: Login", since: 5 } as const,
      "/issues?id=i%201",
    ],
    [
      "the card",
      { kind: "agent_task", taskId: "t1", agentId: "a", title: "Notes", since: 5 } as const,
      "/agents?id=a&mode=tasks&task=t1",
    ],
  ])("opens the result on %s, and decides nothing here", (_name, waiting, href) => {
    show([result(waiting)])
    expect(screen.getByText("Fixed the login")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Review result" }))
    expect(mockPush).toHaveBeenCalledWith(href)
  })

  it.each([
    [{ title: "Set up the server" }, /Waits for “Set up the server”, which was cancelled/],
    [null, /Waits for a task that no longer exists/],
  ])("says what a stuck task waits for and opens its card", (waitsFor, text) => {
    show([
      blocked({
        kind: "agent_task",
        task: { id: "t1", agentId: "a", title: "Ship", updatedAt: 5, waitsFor },
      }),
    ])
    expect(screen.getByText(text)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Open task" }))
    expect(mockPush).toHaveBeenCalledWith("/agents?id=a&mode=tasks&task=t1")
  })
})

describe("blocked work (N02)", () => {
  it("says in the reader's words why it stopped", () => {
    show([
      blocked({
        kind: "goal",
        goal: { id: "g", sessionId: "s", status: "paused", awaitingAcceptance: true } as never,
      }),
      blocked({ kind: "scheduled_task", taskId: "t", needsApproval: false, error: "ENOENT" }),
    ])
    expect(screen.getByText("awaiting acceptance")).toBeInTheDocument()
    expect(screen.getByText("The last run failed")).toBeInTheDocument()
    expect(screen.getByText("ENOENT")).toBeInTheDocument()
  })

  it("does not call a task that waits for approval a failure", () => {
    show([blocked({ kind: "scheduled_task", taskId: "t", needsApproval: true })])
    expect(screen.getByText("Stopped because a step needs your approval")).toBeInTheDocument()
    expect(screen.queryByText("The last run failed")).not.toBeInTheDocument()
  })

  it.each([
    ["goes to the chat of a goal", true],
    ["stays here when the goal's chat cannot be opened", false],
  ])("%s", async (_name, opened) => {
    mockFocusSession.mockResolvedValue(opened)
    show([
      blocked({
        kind: "goal",
        goal: { id: "g", sessionId: "s-goal", status: "paused" },
      } as unknown as Parameters<typeof blocked>[0]),
    ])
    fireEvent.click(screen.getByRole("button", { name: "Open goal" }))
    await waitFor(() => expect(mockFocusSession).toHaveBeenCalledWith("s-goal"))
    await act(async () => {})
    expect(mockPush.mock.calls).toEqual(opened ? [["/"]] : [])
  })

  it("opens the Host's task in the Host's schedule (N06)", () => {
    const task = blocked({ kind: "scheduled_task", taskId: "t 1", needsApproval: false })
    const { unmount } = show([task])
    fireEvent.click(screen.getByRole("button", { name: "Open task" }))
    expect(mockShowScheduleOf).toHaveBeenLastCalledWith("local")
    unmount()
    show([task], { route: "remote" })
    fireEvent.click(screen.getByRole("button", { name: "Open task" }))
    expect(mockShowScheduleOf).toHaveBeenLastCalledWith("paired")
    expect(mockPush).toHaveBeenLastCalledWith("/scheduler?taskId=t%201")
  })

  it("offers confirmed Host recovery even without a local conversation", async () => {
    mockTransportCall.mockResolvedValueOnce({ changed: true })
    const { __setInboxWriteRouteDepsForTests } = await import("@/lib/connectors/inbox-writes/route")
    const restore = __setInboxWriteRouteDepsForTests({ isRemoteHostActive: () => true })
    try {
      show(
        [
          blocked({
            kind: "inbound_recovery",
            job: { id: "j", conversationKey: "room", sourceMessageId: "source", updatedAt: 2 },
          }),
        ],
        { route: "remote" }
      )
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

  it("names a workflow that did not get its message, and offers to leave it out", () => {
    show([
      blocked({
        kind: "inbound_recovery",
        job: {
          id: "workflows:j",
          conversationKey: "room",
          sourceMessageId: "source",
          updatedAt: 2,
          recoveryReason: "workflow_start_failed",
          workflows: ["File a ticket"],
        },
      }),
    ])
    const reason = screen.getAllByText(/The workflow File a ticket did not get message/)[0]
    expect(reason).toBeVisible()
    // One line on a phone hides why.
    expect(reason).not.toHaveClass("truncate")
    expect(screen.getByRole("button", { name: "Don't start" })).toBeVisible()
    expect(screen.queryByRole("button", { name: "Abandon" })).toBeNull()
  })

  describe("abandoning a stopped message", () => {
    const texts = en.inboundRecovery
    const item = blocked({
      kind: "inbound_recovery",
      job: { id: "j", conversationKey: "room", sourceMessageId: "source", updatedAt: 2 },
    })
    const ask = async () => {
      show([item])
      fireEvent.click(screen.getByRole("button", { name: "Abandon" }))
      return screen.findByRole("alertdialog", { name: "Abandon this message?" })
    }
    beforeEach(() => {
      mockAbandon.mockResolvedValue(true)
      mockEffects.mockResolvedValue({
        run: { title: "Answer the customer" },
        pendingApprovals: 1,
        delegation: { title: "Handle the refund" },
      })
    })

    it("lists what ends with it, and does nothing when declined", async () => {
      const dialog = await ask()
      expect(mockEffects).toHaveBeenCalledWith("j", 2)
      expect(
        within(dialog)
          .getAllByRole("listitem")
          .map((line) => line.textContent)
      ).toEqual([
        "The run “Answer the customer” ends",
        "1 open approval or question expires",
        "The delegation “Handle the refund” stays open and waits for someone to retry it or take over",
      ])
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
      expect(mockAbandon).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })

    it.each([
      ["ended", () => mockAbandon.mockResolvedValueOnce(true), "success", texts.abandonDone],
      [
        "already changed elsewhere",
        () => mockAbandon.mockResolvedValueOnce(false),
        "info",
        texts.refusals["inbound-job-not-recoverable"],
      ],
      [
        "failed",
        () => mockAbandon.mockRejectedValueOnce(new Error("disk full")),
        "error",
        texts.abandonFailed,
      ],
    ] as const)("reports that it %s", async (_name, arrange, level, text) => {
      arrange()
      const dialog = await ask()
      fireEvent.click(within(dialog).getByRole("button", { name: "Abandon" }))
      await waitFor(() => expect(toast[level]).toHaveBeenCalledWith(text))
      expect(mockAbandon).toHaveBeenCalledWith("j", { expectedUpdatedAt: 2 })
      for (const other of (["success", "info", "error"] as const).filter((l) => l !== level)) {
        expect(toast[other]).not.toHaveBeenCalled()
      }
      await waitFor(() =>
        expect(screen.getByTestId(`needs-me-abandon-recovery-${item.id}`)).toBeEnabled()
      )
    })
  })
})
