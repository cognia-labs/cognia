/** @jest-environment jsdom */
import type {
  ConnectorDraftRow,
  ConversationOverrideRow,
  OutboundJobRow,
} from "@/lib/db/connector-types"
import { FOLLOW_UP_STALL_MS } from "@/lib/connectors/draft-follow-up"
import {
  __resetRunApprovalOutboundForTesting,
  rememberRunApprovalOutbound,
} from "@/lib/execution/run-approval-outbound"
import type { RunApprovalSummary } from "@/lib/execution/run-approvals"
import type { ScheduledTask } from "@/types/scheduler"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import {
  buildPersonalResponsibilities,
  nextDeadline,
  type PersonalResponsibilityItem,
} from "./responsibilities"
import type { AttentionItem } from "@/lib/attention/types"

const NOW = 1_000_000

const draft = (over: Partial<ConnectorDraftRow> = {}) =>
  ({
    id: "d1",
    conversationKey: "lark:b1:c1",
    sessionId: "s1",
    segments: [],
    status: "pending",
    createdAt: 5_000,
    updatedAt: 5_000,
    ...over,
  }) as ConnectorDraftRow
const conversation = (over: Partial<ConversationOverrideRow> = {}) =>
  ({
    id: "co1",
    conversationKey: "lark:b1:c1",
    sessionId: "s1",
    nextResponseDueAt: NOW - 180_000,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  }) as ConversationOverrideRow
const ask = (id: string, interrupt: Record<string, unknown> = {}) =>
  ({
    id: `run:${id}`,
    source: "run",
    kind: "run-approval",
    title: id,
    openedAt: 6_000,
    stale: false,
    interrupt: { id, runId: "r", type: "tool_approval", status: "pending", ...interrupt },
  }) as unknown as AttentionItem
const hostApproval = (id: string, over: Partial<RunApprovalSummary> = {}): RunApprovalSummary => ({
  interruptId: id,
  runId: "r2",
  type: "bot_approval",
  title: id,
  runTitle: "Assistant",
  runKind: "bot",
  createdAt: 200,
  expiresAt: NOW + 600,
  ...over,
})
const suggestion = (state: "pending" | "dispatch-failed" = "pending") => ({
  reportId: "r1",
  generatedAt: 9_000,
  suggestionId: `r1:${state}`,
  text: "Consolidate weekly notes",
  sources: [],
  state,
})
const only = <K extends PersonalResponsibilityItem["kind"]>(
  items: PersonalResponsibilityItem[],
  kind: K
) =>
  items.filter(
    (item): item is Extract<PersonalResponsibilityItem, { kind: K }> => item.kind === kind
  )

beforeEach(() => __resetRunApprovalOutboundForTesting())

it("puts what is urgent first, then what is held up, then suggestions", () => {
  const items = buildPersonalResponsibilities({
    now: NOW,
    titles: new Map([["lark:b1:c1", "VIP Support"]]),
    drafts: [draft()],
    conversations: [conversation()],
    goals: [{ id: "g1", sessionId: "s1", rawObjective: "Ship Q4 memo", status: "paused" } as Goal],
    attention: [ask("int_1")],
    suggestions: [suggestion()],
  })
  expect(items.map((item) => [item.id, item.title])).toEqual([
    ["sla:lark:b1:c1", "VIP Support"],
    ["hitl:run:int_1", "int_1"],
    ["draft:d1", "VIP Support"],
    ["goal:g1", "Ship Q4 memo"],
    ["radar:r1:pending", "Consolidate weekly notes"],
  ])
})

it("lists a message nobody knows the fate of by its chat and what it said (G01)", () => {
  const job = {
    id: "j1",
    conversationKey: "lark:b1:c1",
    status: "delivery_unknown",
    request: { segments: [{ type: "text", text: "Your order was cancelled." }] },
    createdAt: 1,
    claimedAt: 40,
  } as unknown as OutboundJobRow
  const [item] = buildPersonalResponsibilities({
    now: NOW,
    titles: new Map([["lark:b1:c1", "VIP Support"]]),
    unknownDeliveries: [job],
  })
  expect(item).toMatchObject({
    id: "delivery:j1",
    kind: "delivery_unknown",
    title: "VIP Support",
    subtitle: "Your order was cancelled.",
    createdAt: 40,
    job,
  })
})

it("keeps an approval whose steps did not all work until they are done or dropped (A03)", () => {
  const followUp = (id: string, action: object, updatedAt = 40) =>
    draft({
      id,
      status: "approved",
      updatedAt,
      conversationKey: `lark:b1:${id}`,
      postApprovalAction: { kind: "dispatch_task", briefTitle: "Ship", ...action } as never,
    })
  const followUps = [
    followUp("failed", { status: "failed" }),
    followUp("done", { status: "completed" }),
    followUp("dropped", { status: "failed", dismissedAt: 1 }),
    followUp("running", { status: "pending" }, NOW),
  ]
  expect(buildPersonalResponsibilities({ now: NOW, followUps })).toMatchObject([
    {
      id: "follow-up:failed",
      kind: "blocked_commitment",
      title: "Ship",
      createdAt: 40,
      commitment: { kind: "draft_follow_up", draft: { id: "failed" } },
    },
  ])
  // One that is still running is looked at again when it should have ended.
  expect(nextDeadline({ now: NOW, followUps })).toBe(NOW + FOLLOW_UP_STALL_MS)
})

it("drops what ran out and keeps what still can be answered (N01)", () => {
  const items = buildPersonalResponsibilities({
    now: NOW,
    drafts: [draft({ id: "gone", expiresAt: NOW }), draft({ id: "live", expiresAt: NOW + 1 })],
    conversations: [
      conversation({ conversationKey: "later", nextResponseDueAt: NOW + 1 }),
      conversation({ conversationKey: "over", nextResponseDueAt: NOW - 1 }),
    ],
    attention: [ask("expired", { expiresAt: NOW - 1 }), ask("open", { expiresAt: NOW + 1 })],
    approvals: [hostApproval("host-expired", { expiresAt: NOW })],
    workflowApprovals: [
      {
        approvalId: "w1",
        runId: "r",
        workflowId: "w",
        stepId: "s",
        title: "w1",
        requestedAt: 1,
        timeoutAt: NOW,
      },
    ],
  })
  expect(items.map((item) => item.id).sort()).toEqual(["draft:live", "hitl:run:open", "sla:over"])
})

it("keeps an ask a person is only late with (O12)", () => {
  const late = { type: "human_handoff" as never, expiresAt: NOW - 1 }
  expect(
    buildPersonalResponsibilities({
      now: NOW,
      attention: [ask("here", late)],
      approvals: [hostApproval("host", late)],
    }).map((item) => item.id)
  ).toEqual(expect.arrayContaining(["hitl:run:here", "hitl:run:host"]))
})

it("lists results to judge, and tasks that wait for something that cannot finish (U03)", () => {
  const issue = {
    kind: "issue",
    issueId: "i",
    runId: "r",
    title: "MERC-1: Login",
    since: 30,
  } as const
  const own = {
    kind: "agent_task",
    taskId: "t",
    agentId: "a",
    title: "Notes",
    preview: "Wrote them",
    since: 20,
  } as const
  const stuck = { id: "s", agentId: "a", title: "Ship", updatedAt: 10, waitsFor: null }
  expect(
    buildPersonalResponsibilities({ now: NOW, results: [issue, own], stuckTasks: [stuck] })
  ).toMatchObject([
    {
      id: "result:i",
      kind: "result_verdict",
      title: "MERC-1: Login",
      createdAt: 30,
      result: issue,
    },
    { id: "result:t", kind: "result_verdict", title: "Notes", subtitle: "Wrote them", result: own },
    {
      id: "agent-task:s",
      kind: "blocked_commitment",
      title: "Ship",
      commitment: { kind: "agent_task", task: stuck },
    },
  ])
})

it("names the next moment something runs out or becomes overdue (N01)", () => {
  const inputs = {
    now: NOW,
    drafts: [draft({ expiresAt: NOW + 500 }), draft({ expiresAt: NOW - 5 })],
    attention: [ask("a", { expiresAt: NOW + 400 })],
    approvals: [hostApproval("h", { expiresAt: NOW + 300 })],
  }
  expect(nextDeadline(inputs)).toBe(NOW + 300)
  expect(nextDeadline(inputs, NOW + 200)).toBe(NOW + 200)
  expect(
    nextDeadline({
      ...inputs,
      workflowForms: [
        { id: "f", runId: "r", workflowId: "w", title: "f", createdAt: 1, expiresAt: NOW + 100 },
      ],
    })
  ).toBe(NOW + 100)
  expect(nextDeadline({ now: NOW, drafts: [draft()] })).toBeUndefined()
})

it("lists one ask once when this device and the Host both hold it", () => {
  const items = buildPersonalResponsibilities({
    now: NOW,
    attention: [ask("both")],
    approvals: [hostApproval("both"), hostApproval("host-only")],
  })
  // The Host's carries a deadline, so it sorts ahead of the undated one.
  expect(only(items, "hitl_approval").map(({ id, origin }) => [id, origin])).toEqual([
    ["hitl:run:host-only", "remote"],
    ["hitl:run:both", "local"],
  ])
})

it("lists workflow approvals and the forms still to fill in, on whichever machine they are (N05)", () => {
  const workflow = {
    workflowApprovals: [
      {
        approvalId: "apr",
        runId: "run",
        workflowId: "wf",
        stepId: "gate",
        title: "Deploy?",
        message: "v2",
        requestedAt: 10,
      },
    ],
    workflowForms: [
      {
        id: "form",
        runId: "run",
        workflowId: "wf",
        title: "Budget",
        createdAt: 5,
        expiresAt: NOW + 9,
      },
      {
        id: "answered",
        runId: "run",
        workflowId: "wf",
        title: "Done",
        createdAt: 5,
        expiresAt: NOW + 9,
        responded: true,
      },
    ],
  }
  const items = only(
    buildPersonalResponsibilities({ now: NOW, origin: "remote", ...workflow }),
    "hitl_approval"
  )
  expect(items.map((item) => [item.title, item.origin, item.workflow])).toEqual([
    ["Budget", "remote", { kind: "form", id: "form", workflowId: "wf" }],
    ["Deploy?", "remote", { kind: "approval", id: "apr", workflowId: "wf" }],
  ])
  expect(items[1]).toMatchObject({ subtitle: "v2", attention: { runId: "run" } })
  expect(
    only(buildPersonalResponsibilities({ now: NOW, ...workflow }), "hitl_approval")[0]?.origin
  ).toBe("local")
})

it("keeps who an outbound request reaches, its risk and its detail", () => {
  const partner = { kind: "mail" as const, channel: "gmail", recipient: "ceo@example.com" }
  rememberRunApprovalOutbound("mail", {
    enforced: true,
    targets: [partner],
    unauthorized: [partner],
  })
  const slack = { kind: "conversation" as const, channel: "slack", recipient: "C123" }
  const items = only(
    buildPersonalResponsibilities({
      now: NOW,
      attention: [ask("mail", { approvalRisk: "high", approvalDetail: { subject: "Q4" } })],
      approvals: [
        hostApproval("dm", {
          risk: "medium",
          detail: { channel: "C123" },
          outbound: { recipients: [slack], allowForRequest: true },
        }),
      ],
    }),
    "hitl_approval"
  )
  expect(items.find((item) => item.id === "hitl:run:mail")).toMatchObject({
    risk: "high",
    detail: { subject: "Q4" },
    outbound: { recipients: [partner] },
  })
  expect(items.find((item) => item.id === "hitl:run:dm")).toMatchObject({
    risk: "medium",
    detail: { channel: "C123" },
    outbound: { recipients: [slack], allowForRequest: true },
  })
})

it("tells a task stopped for approval from one that broke (N02)", () => {
  const task = (id: string, lastTerminalReason?: string, lastError?: string) =>
    ({
      id,
      name: id,
      updatedAt: new Date(NOW),
      lastTerminalReason,
      lastError,
    }) as unknown as ScheduledTask
  const items = only(
    buildPersonalResponsibilities({
      now: NOW,
      tasks: [task("broken", undefined, "ENOENT"), task("waiting", "needs-approval")],
    }),
    "blocked_commitment"
  )
  expect(items.map((item) => item.commitment)).toEqual([
    { kind: "scheduled_task", taskId: "broken", needsApproval: false, error: "ENOENT" },
    { kind: "scheduled_task", taskId: "waiting", needsApproval: true },
  ])
})

it("puts an accepted suggestion whose task did not start above the undecided ones (N10)", () => {
  const items = buildPersonalResponsibilities({
    now: NOW,
    suggestions: [suggestion(), suggestion("dispatch-failed")],
  })
  expect(items.map((item) => [item.id, item.priority])).toEqual([
    ["radar:r1:dispatch-failed", "high"],
    ["radar:r1:pending", "normal"],
  ])
})
