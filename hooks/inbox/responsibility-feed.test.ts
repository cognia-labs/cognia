/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { resolveRemoteRecovery } from "@/lib/connectors/inbound-recovery"
import type { ConnectorDraftRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import {
  enqueueOutbound,
  markDeliveryUnknown,
  markSending,
  resolveUnknownDelivery,
} from "@/lib/db/outbound-jobs"
import { getDb } from "@/lib/db/schema"
import {
  pairedSchedulerHostIdentity,
  publishPairedTaskChanges,
} from "@/lib/scheduler/scheduler-host-target"
import { setTransport, transport } from "@/lib/tauri/transport-instance"
import {
  listPendingApprovals,
  registerPendingApproval,
  respondToApproval,
} from "@/lib/workflow/runtime/approval-registry"
import { localHumanInputSource } from "@/lib/workflow/runs/human-input-source"
import {
  getResponsibilities,
  refreshResponsibilities,
  subscribeResponsibilities,
  UNREAD_RESPONSIBILITIES,
  type ResponsibilityScope,
} from "./responsibility-feed"

jest.mock("@/lib/workflow/runtime/approval-registry", () => {
  const actual = jest.requireActual("@/lib/workflow/runtime/approval-registry")
  return { ...actual, listPendingApprovals: jest.fn(actual.listPendingApprovals) }
})

const local: ResponsibilityScope = { epoch: 0, route: "local", host: "" }
const remote: ResponsibilityScope = { epoch: 0, route: "remote", host: "host-a" }

const cleanups: (() => void)[] = []
const open = (scope: ResponsibilityScope, listener: () => void = () => {}) => {
  const off = subscribeResponsibilities(scope, listener)
  cleanups.push(off)
  return off
}
const ids = (scope: ResponsibilityScope) => getResponsibilities(scope).items.map((item) => item.id)
async function until(check: () => void | Promise<void>): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    try {
      return await check()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}
const settled = (scope: ResponsibilityScope) =>
  until(() => expect(getResponsibilities(scope).loading).toBe(false))

const draft = (id: string, over: Partial<ConnectorDraftRow> = {}) =>
  ({
    id,
    conversationKey: "lark:b:c",
    sessionId: "s",
    segments: [],
    status: "pending",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }) as ConnectorDraftRow
const conversation = (id: string, nextResponseDueAt: number) =>
  ({
    id,
    conversationKey: id,
    sessionId: id,
    nextResponseDueAt,
    createdAt: 1,
    updatedAt: 1,
  }) as ConversationOverrideRow

beforeEach(async () => {
  const db = getDb()
  await Promise.all(
    [
      db.connectorDrafts,
      db.conversationOverrides,
      db.chatGoals,
      db.scheduledTasks,
      db.scheduledTaskRuns,
      db.connectorInboundJobs,
      db.radarReports,
      db.workflowWaitpoints,
      db.workflowHumanInputRequests,
      db.sessions,
      db.outboundQueue,
      db.issues,
      db.issueRuns,
      db.agentTasks,
    ].map((table) => table.clear())
  )
}, 30_000)
afterEach(() => {
  for (const off of cleanups.splice(0)) off()
  jest.restoreAllMocks()
})

describe("this device's queues", () => {
  it("reads them once for everyone who shows them (B07)", async () => {
    await getDb().connectorDrafts.put(draft("d"))
    const reads = jest.spyOn(getDb().connectorDrafts, "where")
    const page = jest.fn()
    const badge = jest.fn()
    open(local, page)
    const closeBadge = open(local, badge)
    await settled(local)
    expect(ids(local)).toEqual(["draft:d"])
    // The open drafts, and what approvals left undone.
    expect(reads).toHaveBeenCalledTimes(2)

    closeBadge()
    badge.mockClear()
    await getDb().connectorDrafts.put(draft("e"))
    await until(() => expect(ids(local)).toEqual(["draft:d", "draft:e"]))
    expect(badge).not.toHaveBeenCalled()
  })

  it("forgets everything once nobody shows it", async () => {
    await getDb().connectorDrafts.put(draft("d"))
    const close = open(local)
    await until(() => expect(ids(local)).toEqual(["draft:d"]))
    close()
    expect(getResponsibilities(local)).toBe(UNREAD_RESPONSIBILITIES)
  })

  it("lets a draft run out and a conversation go overdue while the page stays open (N01)", async () => {
    const soon = Date.now() + 400
    await getDb().connectorDrafts.put(draft("d", { expiresAt: soon }))
    await getDb().conversationOverrides.put(conversation("c", soon))
    open(local)
    await settled(local)
    expect(ids(local)).toEqual(["draft:d"])
    await until(() => expect(ids(local)).toEqual(["sla:c"]))
  })

  it("names the queue that could not be read and keeps what it last gave (N03)", async () => {
    await getDb().connectorDrafts.put(draft("d"))
    const goals = jest.spyOn(getDb().chatGoals, "where").mockImplementation(() => {
      throw new Error("closed")
    })
    open(local)
    await settled(local)
    expect(ids(local)).toEqual(["draft:d"])
    expect(getResponsibilities(local).gaps).toEqual([{ source: "goals", reason: "failed" }])

    goals.mockRestore()
    await refreshResponsibilities(local)
    await until(() => expect(getResponsibilities(local).gaps).toEqual([]))

    jest.spyOn(getDb().connectorDrafts, "where").mockImplementation(() => {
      throw new Error("closed")
    })
    await refreshResponsibilities(local)
    await until(() =>
      expect(getResponsibilities(local).gaps).toEqual([
        { source: "drafts", reason: "failed", readAt: expect.any(Number) },
        { source: "followUps", reason: "failed", readAt: expect.any(Number) },
      ])
    )
    expect(ids(local)).toEqual(["draft:d"])
  })

  it("lists this device's workflow approvals until one is answered (N05)", async () => {
    await registerPendingApproval({
      approvalId: "apr",
      runId: "run",
      workflowId: "wf",
      stepId: "gate",
      title: "Deploy?",
      requestedAt: 1,
    })
    open(local)
    await until(() => expect(ids(local)).toEqual(["hitl:workflow-approval:apr"]))
    await respondToApproval("apr", { decision: "approved", respondedBy: "me" })
    await until(() => expect(ids(local)).toEqual([]))
  })

  // D02
  it("does not call the workflow approvals read before the desktop shell answered", async () => {
    let answer!: () => void
    const native = jest.mocked(listPendingApprovals)
    native.mockClear()
    native
      .mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve([]))))
      .mockRejectedValueOnce(new Error("native plane is down"))
    open(local)
    await until(() => expect(getResponsibilities(local).gaps).toEqual([]))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(getResponsibilities(local).loading).toBe(true)
    answer()
    await settled(local)

    await refreshResponsibilities(local)
    expect(getResponsibilities(local).gaps).toEqual([
      { source: "workflowApprovals", reason: "failed", readAt: expect.any(Number) },
    ])
    await refreshResponsibilities(local)
    await until(() => expect(getResponsibilities(local).gaps).toEqual([]))
    expect(native).toHaveBeenCalledTimes(3)
  })

  // D05
  it("asks the runs again on a retry", async () => {
    const where = jest.spyOn(getDb().executionRunInterrupts, "where").mockImplementationOnce(() => {
      throw new Error("closed")
    })
    open(local)
    await until(() =>
      expect(getResponsibilities(local).gaps).toEqual([{ source: "attention", reason: "failed" }])
    )
    await refreshResponsibilities(local)
    await until(() => expect(getResponsibilities(local).gaps).toEqual([]))
    where.mockRestore()
  })

  it("lists the forms this device's workflows wait on, and only those for its person", async () => {
    const form = (id: string, over: object = {}) => ({
      id,
      accountId: "a",
      waitpointId: id,
      status: "pending" as const,
      runId: "run",
      workflowId: "wf",
      stepId: "ask",
      title: "Release notes",
      fields: [],
      actions: [{ id: "send", label: "Send" }],
      assignees: [{ kind: "initiator" as const }],
      completionPolicy: { mode: "any" as const },
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
      updatedAt: 1,
      ...over,
    })
    await getDb().workflowHumanInputRequests.bulkPut([
      form("here"),
      form("portal", { initiatorId: "someone" }),
    ])
    open(local)
    await until(() => expect(ids(local)).toEqual(["hitl:workflow-form:here"]))
    await localHumanInputSource.submit({ requestId: "here", actionId: "send", values: {} })
    await until(() => expect(ids(local)).toEqual([]))
  })

  it("lists a sent message nobody knows the fate of until somebody says (G01)", async () => {
    const job = await enqueueOutbound({
      adapterId: "bot",
      conversationKey: "lark:bot:c",
      request: {
        conversationRef: { platform: "lark", adapterId: "bot" },
        segments: [{ type: "text", text: "hello" }],
        metadata: { idempotencyKey: "k-unknown" },
      },
      source: "manual",
    })
    await markSending(job.id, 1_000)
    open(local)
    await settled(local)
    expect(ids(local)).toEqual([])
    await markDeliveryUnknown(job.id, 1_000, "network", "no answer")
    await until(() => expect(ids(local)).toEqual([`delivery:${job.id}`]))
    expect(getResponsibilities(local).countsByKind.delivery_unknown).toBe(1)
    await resolveUnknownDelivery(job.id, "delivered")
    await until(() => expect(ids(local)).toEqual([]))
  })

  it("lists an approval with a step that did not work until it is dropped (A03)", async () => {
    const action = {
      kind: "dispatch_task",
      conversationKey: "lark:bot:c",
      sessionId: "s",
      adapterId: "bot",
      overridePatch: {},
      status: "failed",
    }
    await getDb().connectorDrafts.put({
      ...draft("held"),
      status: "approved",
      updatedAt: Date.now(),
      postApprovalAction: action,
    } as never)
    open(local)
    await until(() => expect(ids(local)).toEqual(["follow-up:held"]))
    await getDb().connectorDrafts.update("held", {
      postApprovalAction: { ...action, dismissedAt: 1 },
    } as never)
    await until(() => expect(ids(local)).toEqual([]))
  })

  // The paired Host's boards are mirrored here, so both routes read the same rows.
  it.each([
    ["this device's", local],
    ["the paired Host's", remote],
  ])(
    "lists %s results until somebody judges them, and tasks that are stuck (U03)",
    async (_, scope) => {
      const boardTask = (id: string, over: object) =>
        ({ id, agentId: "a", title: id, dependencies: [], updatedAt: 1, ...over }) as never
      await getDb().agentTasks.bulkPut([
        boardTask("judge", { status: "review" }),
        boardTask("stuck", { status: "blocked", dependencies: ["gone"] }),
      ])
      open(scope)
      await until(() => expect(ids(scope).sort()).toEqual(["agent-task:stuck", "result:judge"]))
      expect(getResponsibilities(scope).countsByKind).toMatchObject({
        result_verdict: 1,
        blocked_commitment: 1,
      })
      await getDb().agentTasks.update("judge", { status: "completed" })
      await getDb().agentTasks.update("stuck", { status: "pending", dependencies: [] })
      await until(() => expect(ids(scope)).toEqual([]))
    }
  )

  it("titles a conversation, and keeps the title current", async () => {
    await getDb().sessions.put({ id: "s", title: "VIP" } as never)
    await getDb().connectorDrafts.put(draft("d"))
    open(local)
    await until(() => expect(getResponsibilities(local).items[0]?.title).toBe("VIP"))
    await getDb().sessions.update("s", { title: "Renamed" })
    await until(() => expect(getResponsibilities(local).items[0]?.title).toBe("Renamed"))
  })
})

describe("the paired Host's queues", () => {
  const original = transport
  let answers: Record<string, () => unknown>
  let handlers: Map<string, () => void>
  const call = jest.fn(async (command: string, _args?: unknown, _options?: unknown) => {
    const answer = answers[command]
    if (!answer) throw new Error(`unknown command: ${command}`)
    return answer()
  })
  const connect = () => {
    handlers = new Map()
    setTransport({
      kind: "companion",
      call,
      subscribe: (channel: string, handler: () => void) => {
        handlers.set(channel, handler)
        return () => handlers.delete(channel)
      },
      subscribeConnectionState: () => () => {},
      connectionState: () => "online",
    } as never)
  }
  const approval = (interruptId: string) => ({
    interruptId,
    runId: "r",
    type: "tool_approval",
    title: interruptId,
    runTitle: "Run",
    runKind: "bot",
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
  })

  beforeEach(() => {
    call.mockClear()
    answers = {
      execution_run_approval_list: () => ({ items: [approval("a")] }),
      radar_suggestion_list: () => ({ suggestions: [], more: false }),
    }
    connect()
  })
  afterEach(() => setTransport(original))

  it("takes a queue an older Host does not have as empty, not as unread", async () => {
    open(remote)
    await settled(remote)
    expect(ids(remote)).toEqual(["hitl:run:a"])
    expect(getResponsibilities(remote).gaps).toEqual([])
  })

  it("reads its approvals, workflow asks, stalled messages and failed tasks (N05, N06)", async () => {
    const task = { type: "chat", trigger: { type: "manual" }, updatedAt: "2026-12-25T00:00:00Z" }
    Object.assign(answers, {
      workflow_approval_list: () => ({
        approvals: [
          {
            approvalId: "w",
            runId: "r",
            workflowId: "wf",
            stepId: "s",
            title: "w",
            requestedAt: 1,
          },
        ],
      }),
      workflow_human_input_list: () => ({
        requests: [
          {
            id: "f",
            runId: "r",
            workflowId: "wf",
            title: "f",
            createdAt: 1,
            expiresAt: Date.now() + 60_000,
          },
        ],
      }),
      connector_inbound_recovery_get: () => ({
        jobs: [{ id: "j", conversationKey: "room", sourceMessageId: "m", updatedAt: 2 }],
      }),
      scheduled_task_list: () => [
        { ...task, id: "t", name: "Digest", status: "error", consecutiveFailures: 1 },
      ],
      radar_suggestion_list: () => ({
        suggestions: [
          {
            reportId: "r",
            generatedAt: 1,
            suggestionId: "s",
            text: "Answer Lee",
            sources: [],
            state: "pending",
          },
        ],
        more: false,
      }),
    })
    // This device's own schedule is another machine's answer.
    await getDb().scheduledTasks.put({
      id: "mine",
      name: "mine",
      type: "chat",
      status: "error",
      failureCount: 1,
      updatedAt: new Date(),
    } as never)
    open(remote)
    await settled(remote)
    expect([...ids(remote)].sort()).toEqual([
      "hitl:run:a",
      "hitl:workflow-approval:w",
      "hitl:workflow-form:f",
      "radar:s",
      "recovery:j",
      "task:t",
    ])
    // The Host tells which of its tasks failed, and no run is asked for one by one (E02).
    expect(call).toHaveBeenCalledWith("scheduled_task_list", { filter: { waiting: true } })
    expect(call).not.toHaveBeenCalledWith("scheduled_task_runs", expect.anything())
    expect(call).toHaveBeenCalledWith("connector_inbound_recovery_get", { all: true })
  })

  it("lists the Host's unconfirmed messages, and never this device's own (G01)", async () => {
    await getDb().outboundQueue.bulkPut(
      [{ id: "theirs", syncedFromHost: true }, { id: "mine" }].map(
        (row, index) =>
          ({
            ...row,
            adapterId: "b",
            conversationKey: "lark:b:c",
            idempotencyKey: row.id,
            status: "delivery_unknown",
            source: "manual",
            attempts: 1,
            nextAttemptAt: 0,
            createdAt: index,
            updatedAt: index,
            request: { conversationRef: { platform: "lark", adapterId: "b" }, segments: [] },
          }) as never
      )
    )
    open(remote)
    await settled(remote)
    const shown = ids(remote).filter((id) => /theirs|mine/.test(id))
    expect(shown).toEqual([expect.stringContaining("theirs")])
  })

  it("reads one queue again when the Host says it changed", async () => {
    open(remote)
    await settled(remote)
    call.mockClear()
    answers.execution_run_approval_list = () => ({ items: [] })
    handlers.get("run://approval-resolved")!()
    await until(() => expect(ids(remote)).toEqual([]))
    expect(call.mock.calls.map(([command]) => command)).toEqual(["execution_run_approval_list"])
  })

  // D04
  it("says when the Host is too old to tell of its suggestions", async () => {
    delete answers.radar_suggestion_list
    open(remote)
    await settled(remote)
    expect(getResponsibilities(remote).gaps).toEqual([
      { source: "suggestions", reason: "not-supported" },
    ])
  })

  // D01: the 201st approval was neither listed nor missed.
  it("says that more approvals wait than it lists, and reads on when those run out", async () => {
    const soon = Date.now() + 700
    const page = Array.from({ length: 200 }, (_, i) => ({ ...approval(`a${i}`), expiresAt: soon }))
    answers.execution_run_approval_list = () => ({ items: page, nextPageToken: "ra:1:a199" })
    open(remote)
    await settled(remote)
    expect(ids(remote)).toHaveLength(200)
    expect(getResponsibilities(remote).gaps).toEqual([
      { source: "approvals", reason: "more", readAt: expect.any(Number) },
    ])
    answers.execution_run_approval_list = () => ({ items: [approval("last")] })
    await until(() => expect(ids(remote)).toEqual(["hitl:run:last"]))
    expect(getResponsibilities(remote).gaps).toEqual([])
  })

  // D03: a failed task showed up only once the person pressed refresh.
  describe("the queues the Host announces nothing about", () => {
    const commands = () => call.mock.calls.map(([command]) => command).sort()
    const tick = async (ms: number) => {
      await jest.advanceTimersByTimeAsync(ms)
    }
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] })
    })
    afterEach(() => jest.useRealTimers())

    it("are asked again every 30 seconds, once at a time", async () => {
      answers.scheduled_task_list = () => new Promise(() => {})
      open(remote)
      await tick(1_000)
      call.mockClear()
      await tick(30_000)
      expect(commands()).toEqual(["connector_inbound_recovery_get", "radar_suggestion_list"])
      answers.scheduled_task_list = () => []
      await refreshResponsibilities(remote)
      call.mockClear()
      await tick(30_000)
      expect(commands()).toEqual([
        "connector_inbound_recovery_get",
        "radar_suggestion_list",
        "scheduled_task_list",
      ])
    })

    it("are asked at once when this device changed the Host's schedule", async () => {
      open(remote)
      await tick(1_000)
      call.mockClear()
      publishPairedTaskChanges(pairedSchedulerHostIdentity())
      await tick(0)
      expect(commands()).toEqual(["scheduled_task_list"])
    })
  })

  it("says a queue could not be read, and since when, until it can (N03, N04)", async () => {
    open(remote)
    await settled(remote)
    answers.execution_run_approval_list = () => {
      throw new Error("offline")
    }
    await refreshResponsibilities(remote)
    expect(ids(remote)).toEqual(["hitl:run:a"])
    expect(getResponsibilities(remote).gaps).toEqual([
      { source: "approvals", reason: "failed", readAt: expect.any(Number) },
    ])
    answers.execution_run_approval_list = () => ({ items: [approval("b")] })
    await refreshResponsibilities(remote)
    expect(ids(remote)).toEqual(["hitl:run:b"])
    expect(getResponsibilities(remote).gaps).toEqual([])
  })

  it("drops what another link gave, and an answer that arrives after it (N06)", async () => {
    open(remote)
    await settled(remote)
    let answerLate!: (value: unknown) => void
    answers.execution_run_approval_list = () => new Promise((resolve) => (answerLate = resolve))
    void refreshResponsibilities(remote)
    await until(() => expect(answerLate).toBeDefined())
    const late = answerLate
    answers.execution_run_approval_list = () => ({ items: [approval("next-host")] })
    connect()
    expect(ids(remote)).toEqual([])
    late({ items: [approval("stale")] })
    await until(() => expect(ids(remote)).toEqual(["hitl:run:next-host"]))
    expect(handlers.has("run://approval-pending")).toBe(true)
  })

  it("asks for the stalled messages again after a decision on one", async () => {
    answers.connector_inbound_recovery_get = () => ({
      jobs: [{ id: "j", conversationKey: "room", sourceMessageId: "m", updatedAt: 2 }],
    })
    answers.connector_inbound_recovery_resolve = () => ({ changed: true })
    open(remote)
    await until(() => expect(ids(remote)).toContain("recovery:j"))
    answers.connector_inbound_recovery_get = () => ({ jobs: [] })
    await resolveRemoteRecovery(
      { id: "j", conversationKey: "room", sourceMessageId: "m", updatedAt: 2 },
      "dismiss"
    )
    await until(() => expect(ids(remote)).not.toContain("recovery:j"))
  })
})
