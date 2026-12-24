/**
 * Every iteration of a step in a loop is an execution of its own, nested loops
 * included: it calls, waits, asks and delivers for itself. And a step that
 * waits never holds the slot its own work needs.
 */
import "fake-indexeddb/auto"

jest.mock("@/lib/workflow/runtime/human-input-notify", () => ({
  notifyHumanInputRequested: jest.fn(),
  notifyHumanInputResolved: jest.fn(),
}))

import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createWorkflow } from "@/lib/db/workflows"
import { submitHumanInput } from "@/lib/db/workflow-human-input"
import { createWorkflowWaitEvent, emitWorkflowWaitEvent } from "@/lib/db/workflow-waitpoints"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import { cancelWorkflowRun } from "./cancel-run"
import { listRunEvents } from "./event-log"
import { runWorkflow } from "./orchestrator"
import { __setGlobalRunGateForTesting, ConcurrencyGate } from "./run-concurrency-gate"

jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(() => dbFixture.restore())
afterEach(() => __setGlobalRunGateForTesting(null))
afterAll(dbFixture.dispose)

const trigger: TriggerEvent = {
  workflowId: "wf_i",
  kind: "trigger.manual",
  payload: {},
  originAt: 1,
}

const VERSIONS: Record<string, number> = { "flow.loop": 2, "annotation.group": 2 }
function node(
  id: string,
  type = "flow.set",
  params: Record<string, unknown> = { variable: id, value: id },
  parentId?: string
): WorkflowNode {
  return {
    id,
    type: type as WorkflowNode["type"],
    typeVersion: VERSIONS[type] ?? 1,
    position: { x: 0, y: 0 },
    data: { label: id, params },
    ...(parentId ? { parentId } : {}),
  }
}
const start = node("start", "trigger.manual", {})
const edge = (source: string, target: string) => ({ id: `${source}-${target}`, source, target })
const loop = (id: string, times: number, parentId?: string, iterationConcurrency = 1) =>
  node(id, "flow.loop", { mode: "times", times, iterationConcurrency }, parentId)
function graph(nodes: WorkflowNode[], edges: VisualWorkflow["edges"]): VisualWorkflow {
  return {
    id: "wf_i",
    schemaVersion: 2,
    name: "Iterations",
    createdAt: 0,
    updatedAt: 0,
    nodes: [start, ...nodes],
    edges,
    settings: {
      errorPolicy: "stop",
      timeoutMs: 20_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  }
}
const childRuns = (workflowId: string) =>
  getDb().workflowRuns.where("workflowId").equals(workflowId).toArray()
async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await read()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("nothing arrived")
}
async function publishedChild(nodes: WorkflowNode[], edges: VisualWorkflow["edges"], more = {}) {
  const child = await createWorkflow({ name: "Child", nodes: [start, ...nodes], edges })
  if (Object.keys(more).length > 0) {
    await getDb().workflows.update(child.id, { settings: { ...child.settings, ...more } })
  }
  await publishWorkflow(child.id, Date.now())
  return child
}

describe("nested iterations", () => {
  it("calls a sub-workflow once per iteration of both loops", async () => {
    const child = await publishedChild([node("work")], [edge("start", "work")])
    const result = await runWorkflow({
      trigger,
      workflow: graph(
        [
          loop("outer", 2),
          loop("inner", 2, "outer"),
          node("call", "flow.subworkflow", { workflowId: child.id }, "inner"),
        ],
        [edge("start", "outer")]
      ),
    })
    expect(result.status).toBe("succeeded")
    expect(await childRuns(child.id)).toHaveLength(4)
  })

  it("takes one event per iteration", async () => {
    for (const data of ["first", "second"]) {
      await emitWorkflowWaitEvent(
        createWorkflowWaitEvent({
          key: "ready",
          source: "test",
          data,
          emittedAt: Date.now() + 5_000,
        })
      )
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    const wait = node("wait", "flow.wait", { mode: "event", eventKey: "ready" }, "loop")
    const looped = loop("loop", 2)
    looped.data.params.output = "{{ $node['wait'].data }}"
    const result = await runWorkflow({
      trigger,
      workflow: graph([looped, wait], [edge("start", "loop")]),
    })
    expect((result.output as { items: unknown[] }).items).toEqual(["first", "second"])
  })

  it("asks a person again in the next iteration", async () => {
    const ask = node(
      "ask",
      "action.humanInput.request",
      {
        title: "Which?",
        fields: [{ id: "answer", type: "long-text", label: "Answer", required: true }],
        actions: [{ id: "ok", label: "OK" }],
        assignees: [{ kind: "member", id: "me" }],
        completionPolicy: { mode: "any" },
      },
      "loop"
    )
    const looped = loop("loop", 2)
    looped.data.params.output = "{{ $node['ask'].values.answer }}"
    const running = runWorkflow({
      trigger,
      workflow: graph([looped, ask], [edge("start", "loop")]),
    })
    for (const answer of ["one", "two"]) {
      const request = await until(async () =>
        (await getDb().workflowHumanInputRequests.toArray()).find((r) => r.status === "pending")
      )
      await submitHumanInput({
        requestId: request.id,
        actor: { id: "me" },
        actionId: "ok",
        values: { answer },
      })
    }
    expect(((await running).output as { items: unknown[] }).items).toEqual(["one", "two"])
  })
})

describe("a step that waits holds no slot", () => {
  it("finishes nested loops wider than the gate", async () => {
    __setGlobalRunGateForTesting(new ConcurrencyGate(2))
    const result = await runWorkflow({
      trigger,
      workflow: graph(
        [
          loop("outer", 4, undefined, 4),
          loop("inner", 2, "outer", 2),
          node("work", undefined, undefined, "inner"),
        ],
        [edge("start", "outer")]
      ),
    })
    expect(result.status).toBe("succeeded")
    const events = await listRunEvents(result.runId)
    expect(events.filter((e) => e.type === "step_completed" && e.stepId === "work")).toHaveLength(8)
  })

  it("finishes a called workflow whose own loop needs the slot", async () => {
    __setGlobalRunGateForTesting(new ConcurrencyGate(1))
    const child = await publishedChild(
      [loop("inner", 2), node("work", undefined, undefined, "inner")],
      [edge("start", "inner")]
    )
    const result = await runWorkflow({
      trigger,
      workflow: graph(
        [loop("outer", 1), node("call", "flow.subworkflow", { workflowId: child.id }, "outer")],
        [edge("start", "outer")]
      ),
    })
    expect(result.status).toBe("succeeded")
  })
})

describe("a called workflow that has to queue", () => {
  let release: (() => void) | undefined
  beforeEach(() => (release = undefined))
  registerNodeExecutor({
    kind: "action.test.blocked" as never,
    typeVersion: 1,
    execute: (ctx) =>
      new Promise((resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        release = () => resolve({ output: "released" })
      }),
  })

  async function queuedBehindOne() {
    const child = await publishedChild(
      [node("hold", "action.test.blocked", {})],
      [edge("start", "hold")],
      { concurrency: 1, overflow: { mode: "queue", maxQueueDepth: 5 } }
    )
    const { executeDeployedWorkflow } = await import("./execution-authority")
    const first = executeDeployedWorkflow({
      workflowId: child.id,
      entrypoint: "desktop",
      caller: "test",
      triggerKind: "trigger.manual",
      payload: {},
    })
    await until(async () => release)
    const releaseFirst = release!
    release = undefined
    const parent = graph(
      [node("call", "flow.subworkflow", { workflowId: child.id })],
      [edge("start", "call")]
    )
    const running = runWorkflow({ trigger, workflow: parent, runId: "run_parent" })
    const queued = await until(async () =>
      (await childRuns(child.id)).find((run) => run.queuedAt !== undefined)
    )
    return { child, first, releaseFirst, running, queued }
  }

  it("is waited for, and its result is the step's result", async () => {
    const { first, releaseFirst, running, queued } = await queuedBehindOne()
    releaseFirst()
    await first
    await until(async () => release)
    release!()
    expect(await running).toMatchObject({
      status: "succeeded",
      output: { runId: queued.id, status: "succeeded" },
    })
  })

  it("is cancelled with its parent, and never starts", async () => {
    const { first, releaseFirst, running, queued } = await queuedBehindOne()
    await cancelWorkflowRun("run_parent", "stop")
    expect((await running).status).toBe("cancelled")
    await until(async () => (await getDb().workflowRuns.get(queued.id))?.status === "cancelled")
    releaseFirst()
    await first
    expect(release).toBeUndefined()
  })
})
