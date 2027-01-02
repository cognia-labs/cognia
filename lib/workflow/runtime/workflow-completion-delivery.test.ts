/**
 * @jest-environment jsdom
 *
 * Which runs start the workflows that wait for them, over published workflows
 * and a real database. One rule throughout: the published workflow at work
 * starts them, exactly once, whatever happens to the process; a test of it
 * starts nothing.
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createWorkflow, updateWorkflow } from "@/lib/db/workflows"
import { createHostDispatchRunner } from "@/lib/placement/host-dispatch-runner"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import "@/lib/workflow/nodes/triggers"
import { publishWorkflow, publishWorkflowToStaging } from "@/lib/workflow/publish/publish-workflow"
import type {
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { publishTopic } from "@/lib/runtime/topics"
import { executeDeployedWorkflow, retryWorkflowRun } from "./execution-authority"
import { listRunEvents } from "./event-log"
import { runWorkflow } from "./orchestrator"
import { failUnstartedWorkflowRun } from "./run-queue"
import { disposeTriggerSubscriptions } from "./trigger-subscriptions"
import {
  deliverWorkflowCompletion,
  registerWorkflowCompletionDelivery,
} from "./workflow-completion-delivery"
import { MAX_WORKFLOW_CHAIN_DEPTH } from "./workflow-completion-fanout"

jest.setTimeout(30_000)

const restoreDb = setupDbTestFixture()
beforeEach(restoreDb)
afterEach(disposeTriggerSubscriptions)

registerNodeExecutor({
  kind: "data.test.break" as WorkflowNodeKind,
  typeVersion: 1,
  execute: async () => {
    throw Object.assign(new Error("broken"), { retryable: false })
  },
})

const node = (id: string, type: WorkflowNodeKind, params: object = {}): WorkflowNode => ({
  id,
  type,
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: id, params: params as Record<string, unknown> },
})
const start = node("start", "trigger.manual")
const call = (workflowId: string) => node("call", "flow.subworkflow", { workflowId })
const listensTo = (workflowId: string) =>
  node("listen", "trigger.workflow.completed", { workflowId, status: "succeeded" })
const inOrder = (nodes: WorkflowNode[]): WorkflowEdge[] =>
  nodes.slice(1).map((target, i) => ({
    id: `e${i}`,
    source: nodes[i].id,
    target: target.id,
  }))

const create = (name: string, nodes: WorkflowNode[]) =>
  createWorkflow({ name, nodes, edges: inOrder(nodes) })
/** Its steps in a row, published. */
async function published(name: string, nodes: WorkflowNode[]): Promise<string> {
  const { id } = await create(name, nodes)
  await publishWorkflow(id, Date.now())
  return id
}

/** Fails at once; its handler calls `child`. */
const failing = (child: string) =>
  createWorkflow({
    name: "fails",
    nodes: [
      start,
      node("broken", "data.test.break" as WorkflowNodeKind),
      node("catch", "flow.catch"),
      call(child),
    ],
    edges: [
      { id: "a", source: "start", target: "broken" },
      { id: "b", source: "catch", target: "call" },
    ],
  })

const run = (workflowId: string, environment = "production") =>
  executeDeployedWorkflow({
    workflowId,
    environment,
    entrypoint: "desktop",
    caller: "test",
    triggerKind: "trigger.manual",
    payload: {},
  })
const runsOf = (workflowId: string): Promise<WorkflowRunRow[]> =>
  getDb().workflowRuns.where("workflowId").equals(workflowId).sortBy("startedAt")

/** Everything that was owed is told, and everything that started has ended. */
async function settled(): Promise<void> {
  const db = getDb()
  for (let quiet = 0, i = 0; quiet < 5; i += 1) {
    if (i > 2_000) throw new Error("never settled")
    await new Promise((resolve) => setTimeout(resolve, 5))
    const open = await Promise.all([
      db.hostDispatchQueue.where("status").anyOf("pending", "inflight").count(),
      db.workflowRuns
        .toCollection()
        .filter((row) => ["pending", "running"].includes(row.status))
        .count(),
    ])
    quiet = open.every((count) => count === 0) ? quiet + 1 : 0
  }
}

describe("who waits for a workflow is started", () => {
  it("once by a production run, and never by a staging run", async () => {
    const source = await published("source", [start])
    const listener = await published("listener", [listensTo(source)])
    await publishWorkflowToStaging(source, Date.now())

    const staged = await run(source, "staging")
    await settled()
    expect(staged.result.status).toBe("succeeded")
    expect(staged.executionBinding.environment).toBe("staging")
    expect(await runsOf(listener)).toEqual([])

    const live = await run(source)
    await settled()
    expect(await runsOf(listener)).toMatchObject([
      { status: "succeeded", triggerPayload: { runId: live.runId, chainDepth: 1 } },
    ])
  })

  it("by nothing a draft's test calls, at any depth", async () => {
    const inner = await published("inner", [start])
    const outer = await published("outer", [start, call(inner)])
    const listeners = [
      await published("on inner", [listensTo(inner)]),
      await published("on outer", [listensTo(outer)]),
    ]
    const draft = await create("draft", [start, call(outer)])
    const tested = await runWorkflow({
      workflow: draft,
      trigger: { workflowId: draft.id, kind: "trigger.manual", payload: {}, originAt: 1 },
      honorPinData: true,
    })
    await settled()
    expect(tested.status).toBe("succeeded")
    expect(await runsOf(inner)).toMatchObject([{ status: "succeeded", lineage: { preview: true } }])
    for (const listener of listeners) expect(await runsOf(listener)).toEqual([])

    // The same version again is the same test; the newest one is the real thing.
    const [called] = await runsOf(outer)
    await retryWorkflowRun({ runId: called.id, mode: "original-version", operatedBy: "test" })
    await settled()
    for (const listener of listeners) expect(await runsOf(listener)).toEqual([])
    await run(outer)
    await settled()
    for (const listener of listeners) expect(await runsOf(listener)).toHaveLength(1)
  })

  it("by a handler's calls when a published run fails, but not when a test does", async () => {
    const child = await published("child", [start])
    const listener = await published("listener", [listensTo(child)])
    const { id } = await failing(child)
    await publishWorkflow(id, Date.now())
    const workflow = (await getDb().workflows.get(id))!
    await runWorkflow({
      workflow,
      trigger: { workflowId: id, kind: "trigger.manual", payload: {}, originAt: 1 },
      honorPinData: true,
    })
    await settled()
    expect(await runsOf(child)).toHaveLength(1)
    expect(await runsOf(listener)).toEqual([])
    await run(id)
    await settled()
    expect(await runsOf(child)).toHaveLength(2)
    expect(await runsOf(listener)).toHaveLength(1)
  })
})

describe("a run goes back to the environment it came from", () => {
  it("also when it is run again on the newest version", async () => {
    const id = await published("v1", [start])
    await updateWorkflow(id, { name: "v2" })
    const { deploymentId } = await publishWorkflowToStaging(id, Date.now())
    const first = await run(id, "staging")
    for (const mode of ["current-deployment", "original-version"] as const) {
      const again = await retryWorkflowRun({ runId: first.runId, mode, operatedBy: "test" })
      expect(again.executionBinding).toMatchObject({ environment: "staging", deploymentId })
    }
  })

  it("and so does what its handler calls when it fails", async () => {
    const child = await published("child", [start])
    await publishWorkflowToStaging(child, Date.now())
    const { id } = await failing(child)
    await publishWorkflowToStaging(id, Date.now())
    await run(id, "staging")
    expect(await runsOf(child)).toMatchObject([{ executionBinding: { environment: "staging" } }])
  })
})

it("ends a loop over calls and triggers at the depth limit", async () => {
  const { id: a } = await create("a", [start])
  await publishWorkflow(a, Date.now())
  // `b` waits for `a` and calls it: each end of `a` leads to the next one.
  const b = await published("b", [listensTo(a), call(a)])
  await run(a)
  await settled()
  const depths = (await runsOf(b)).map(
    (row) => (row.triggerPayload as { chainDepth: number }).chainDepth
  )
  expect(depths).toEqual(Array.from({ length: MAX_WORKFLOW_CHAIN_DEPTH }, (_, i) => i + 1))
  expect((await runsOf(a)).at(-1)?.lineage?.chainDepth).toBe(MAX_WORKFLOW_CHAIN_DEPTH)
})

describe("the end of a run stays owed until it is told", () => {
  /** A finished run whose process stopped before it told anyone. */
  async function endedUntold() {
    const source = await published("source", [start])
    const { runId } = await run(source)
    await settled()
    const db = getDb()
    await db.hostDispatchQueue.update(`workflow-completion:${runId}`, { status: "pending" })
    return { source, runId }
  }
  const afterRestart = async () => {
    const unregister = registerWorkflowCompletionDelivery()
    const runner = createHostDispatchRunner({ accountId: getActiveAccountId() })
    await runner.kick()
    await settled()
    unregister()
  }

  it("is told after a restart, with an index that is not loaded yet, and only once", async () => {
    const { source, runId } = await endedUntold()
    const listener = await published("listener", [listensTo(source)])
    disposeTriggerSubscriptions()
    await afterRestart()
    expect(await runsOf(listener)).toMatchObject([{ triggerPayload: { runId } }])
    // It stopped again, after the listener had started and before it was noted.
    await getDb().hostDispatchQueue.update(`workflow-completion:${runId}`, { status: "pending" })
    await deliverWorkflowCompletion(runId)
    await settled()
    expect(await runsOf(listener)).toHaveLength(1)
  })

  it("waits while a start holds its left-over work", async () => {
    const { source, runId } = await endedUntold()
    const listener = await published("listener", [listensTo(source)])
    await getDb().hostDispatchQueue.update(`workflow-completion:${runId}`, { createdAt: 1 })
    publishTopic("recovery.boot", { allowed: false } as never)
    try {
      await deliverWorkflowCompletion(runId)
      expect(await runsOf(listener)).toEqual([])
      expect(await getDb().hostDispatchQueue.get(`workflow-completion:${runId}`)).toMatchObject({
        status: "pending",
        attempts: 1,
      })
    } finally {
      publishTopic("recovery.boot", { allowed: true } as never)
    }
  })

  it("has nothing left to tell once the run's history is deleted", async () => {
    const { runId } = await endedUntold()
    await getDb().workflowRuns.delete(runId)
    await deliverWorkflowCompletion(runId)
    expect(await getDb().hostDispatchQueue.get(`workflow-completion:${runId}`)).toMatchObject({
      status: "succeeded",
    })
  })

  it("covers a run that could not even be started", async () => {
    const source = await published("source", [start])
    const waits = node("listen", "trigger.workflow.completed", { workflowId: source })
    const listener = await published("listener", [waits])
    const { runId } = await run(source)
    await settled()
    const unstarted = { ...(await getDb().workflowRuns.get(runId))!, id: "run_unstarted" }
    await getDb().workflowRuns.put({ ...unstarted, status: "pending" })
    await failUnstartedWorkflowRun("run_unstarted", { code: "x", message: "no runner" })
    await settled()
    expect((await runsOf(listener)).map((row) => row.triggerPayload)).toContainEqual(
      expect.objectContaining({ runId: "run_unstarted", status: "failed" })
    )
  })

  it("names a listener that refused in the log of the run that ended", async () => {
    const source = await published("source", [start])
    const needy = await create("busy", [listensTo(source)])
    await updateWorkflow(needy.id, { settings: { ...needy.settings, concurrency: 1 } })
    await publishWorkflow(needy.id, Date.now())
    const first = await run(source)
    await settled()
    const [busy] = await runsOf(needy.id)
    await getDb().workflowRuns.update(busy.id, { status: "waiting" })
    const second = await run(source)
    for (let i = 0; i < 100; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (
        (await getDb().hostDispatchQueue.get(`workflow-completion:${second.runId}`))?.status ===
        "succeeded"
      )
        break
    }
    expect(await listRunEvents(first.runId, "run_log")).toEqual([])
    expect(await listRunEvents(second.runId, "run_log")).toMatchObject([
      { level: "warn", payload: { data: { workflowId: needy.id } } },
    ])
  })
})
