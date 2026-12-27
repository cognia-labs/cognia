/** @jest-environment jsdom */

const ADMITTED = { kind: "admitted", receipt: { kind: "run", runId: "r1" } }
const dispatchTrigger = jest.fn()
jest.mock("./trigger-bridge", () => ({
  dispatchTrigger: (args: unknown) => dispatchTrigger(args),
}))
const getIssue = jest.fn(async (_id: string): Promise<unknown> => ({
  id: "i1",
  identifier: "MERC-1",
  title: "One",
  status: "todo",
  projectId: "w1",
  issueProjectId: "p1",
}))
jest.mock("@/lib/db/issues", () => ({ getIssue: (id: string) => getIssue(id) }))

import {
  _injectIssueEventForTest,
  disposeIssueEventTrigger,
  initIssueEventTrigger,
} from "./issue-event-trigger"
import { _seedTriggerSubscriptionsForTest } from "./trigger-subscriptions"
import type { IssueEvent } from "@cognia/plugin-contract/types/issues/index"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

function workflow(id: string, params: Record<string, unknown> = {}): WorkflowRow {
  return {
    id,
    nodes: [{ id: `${id}-n1`, type: "trigger.issue.event", data: { params } }],
  } as unknown as WorkflowRow
}

function event(kind: IssueEvent["kind"], over: Partial<IssueEvent> = {}): IssueEvent {
  return {
    id: "e1",
    issueId: "i1",
    kind,
    ts: 1000,
    payload: { kind } as IssueEvent["payload"],
    ...over,
  }
}

let clock = 0

beforeEach(() => {
  dispatchTrigger.mockReset().mockResolvedValue(ADMITTED)
  getIssue.mockClear()
  clock = 100_000
  initIssueEventTrigger({ now: () => clock })
})

afterEach(() => disposeIssueEventTrigger())

describe("trigger.issue.event runner", () => {
  it("fires a matching workflow with the issue's identity and the trail entry", async () => {
    _seedTriggerSubscriptionsForTest([workflow("wf1", { kinds: ["commented"] })])
    await _injectIssueEventForTest(
      event("commented", {
        payload: { kind: "commented", commentId: "c", body: "hi", by: { kind: "human" } },
      })
    )
    expect(dispatchTrigger).toHaveBeenCalledTimes(1)
    expect(dispatchTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "wf1",
        kind: "trigger.issue.event",
        triggerId: "wf1-n1",
        payload: expect.objectContaining({
          kind: "commented",
          issueId: "i1",
          identifier: "MERC-1",
          issueProjectId: "p1",
          event: expect.objectContaining({ body: "hi" }),
        }),
      })
    )
  })

  it("does not read the issue when no workflow subscribes the kind", async () => {
    _seedTriggerSubscriptionsForTest([workflow("wf1", { kinds: ["created"] })])
    await _injectIssueEventForTest(event("commented"))
    expect(getIssue).not.toHaveBeenCalled()
    expect(dispatchTrigger).not.toHaveBeenCalled()
  })

  it("fires a node that filters on the project alone, without another workflow's help", async () => {
    _seedTriggerSubscriptionsForTest([workflow("mine", { issueProjectId: "p1" })])
    await _injectIssueEventForTest(event("created"))
    expect(dispatchTrigger).toHaveBeenCalledTimes(1)
  })

  it("honours the container filter and matches every kind without one", async () => {
    _seedTriggerSubscriptionsForTest([
      workflow("other", { issueProjectId: "p2" }),
      workflow("mine", { issueProjectId: "p1" }),
      workflow("any"),
    ])
    await _injectIssueEventForTest(event("status_changed"))
    const fired = dispatchTrigger.mock.calls.map((c) => (c[0] as { workflowId: string }).workflowId)
    expect(fired.sort()).toEqual(["any", "mine"])
  })

  it("counts the cooldown per trigger node", async () => {
    const two = workflow("wf1", { cooldownMs: 5_000 })
    two.nodes.push({ ...two.nodes[0], id: "wf1-n2", data: { params: { cooldownMs: 0 } } } as never)
    _seedTriggerSubscriptionsForTest([two])
    const firedNodes = () =>
      dispatchTrigger.mock.calls.map((c) => (c[0] as { triggerId: string }).triggerId)

    await _injectIssueEventForTest(event("created"))
    expect(firedNodes()).toEqual(["wf1-n1", "wf1-n2"])
    clock += 1_000
    await _injectIssueEventForTest(event("created", { id: "e2" }))
    expect(firedNodes()).toEqual(["wf1-n1", "wf1-n2", "wf1-n2"])
    clock += 5_000
    await _injectIssueEventForTest(event("created", { id: "e3" }))
    expect(firedNodes()).toHaveLength(5)
  })

  it("hands an independent event on while the workflow is still running", async () => {
    _seedTriggerSubscriptionsForTest([workflow("wf1", { cooldownMs: 0 })])
    let finish: (value: unknown) => void = () => {}
    dispatchTrigger.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const first = _injectIssueEventForTest(event("created"))
    await _injectIssueEventForTest(event("created", { id: "e2", issueId: "i2" }))
    expect(dispatchTrigger).toHaveBeenCalledTimes(2)
    finish(ADMITTED)
    await first
  })

  it("does not start the workflow that wrote the entry, and starts the others", async () => {
    _seedTriggerSubscriptionsForTest([workflow("wf1"), workflow("wf2")])
    await _injectIssueEventForTest(
      event("commented", {
        payload: {
          kind: "commented",
          commentId: "c",
          body: "done",
          by: { kind: "agent", id: "workflow:wf1", label: "Workflow" },
        },
      })
    )
    expect(dispatchTrigger).toHaveBeenCalledTimes(1)
    expect(dispatchTrigger.mock.calls[0][0]).toMatchObject({ workflowId: "wf2" })
  })

  it("stays silent after dispose", async () => {
    _seedTriggerSubscriptionsForTest([workflow("wf1")])
    disposeIssueEventTrigger()
    await _injectIssueEventForTest(event("created"))
    expect(dispatchTrigger).not.toHaveBeenCalled()
  })
})
