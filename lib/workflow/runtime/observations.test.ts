import "fake-indexeddb/auto"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"

import { listRunEvents } from "./event-log"
import { recordedOutput } from "./observations"
import { runWorkflow } from "./orchestrator"

jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

const trigger: TriggerEvent = {
  workflowId: "wf_look",
  kind: "trigger.manual",
  payload: {},
  originAt: 1,
}
const LOOK = "action.test.look" as never
const USE = "action.test.use" as never

/** What moves on outside the run, and what the steps did with it. */
let outside = 1
let ran: string[] = []
let stopAt: string | undefined
let failLook = false

registerNodeExecutor({
  kind: LOOK,
  typeVersion: 1,
  retryable: false,
  observes: {
    record: (output) => ({ ...(output as object), token: undefined, image: "" }),
  },
  execute: async (ctx) => {
    ran.push(`${ctx.stepId}@${outside}`)
    if (failLook) throw new Error("window gone")
    return { output: { token: `t${outside}`, image: "x".repeat(512 * 1024), title: "Inbox" } }
  },
})
registerNodeExecutor({
  kind: USE,
  typeVersion: 1,
  retryable: false,
  execute: async (ctx) => {
    if (stopAt === `${ctx.stepId}${ctx.iteration?.iterationIndex ?? ""}`) {
      throw new Error("stopped here")
    }
    ran.push(`${ctx.stepId}(${String(ctx.params.token)})`)
    return { output: { used: ctx.params.token } }
  },
})

beforeEach(async () => {
  await dbFixture.restore()
  outside = 1
  ran = []
  stopAt = undefined
  failLook = false
})

const VERSIONS: Record<string, number> = { "flow.branch": 2, "flow.loop": 2 }
const node = (
  id: string,
  type: string,
  params: Record<string, unknown> = {},
  parentId?: string
): WorkflowNode => ({
  id,
  type: type as WorkflowNode["type"],
  typeVersion: VERSIONS[type] ?? 1,
  position: { x: 0, y: 0 },
  ...(parentId ? { parentId } : {}),
  data: { label: id, params },
})
const start = node("start", "trigger.manual")
const look = (id = "look", parentId?: string) => node(id, LOOK, {}, parentId)
const use = (id: string, of = "look", parentId?: string) =>
  node(id, USE, { token: `{{ $node['${of}'].token }}` }, parentId)
const edge = (source: string, target: string, sourceHandle?: string) => ({
  id: `${source}-${target}`,
  source,
  target,
  ...(sourceHandle ? { sourceHandle } : {}),
})
const graph = (nodes: WorkflowNode[], edges: VisualWorkflow["edges"]): VisualWorkflow => ({
  id: "wf_look",
  schemaVersion: 2,
  name: "Look",
  createdAt: 0,
  updatedAt: 0,
  nodes: [start, ...nodes],
  edges,
  settings: {
    errorPolicy: "stop",
    timeoutMs: 60_000,
    concurrency: 1,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
  },
})

/** Run until `stop`, let the outside world move on, and take the run up again. */
async function stopAndResume(workflow: VisualWorkflow, stop: string, runId = "run_look") {
  stopAt = stop
  await runWorkflow({ workflow, trigger, runId })
  await getDb().workflowRuns.update(runId, {
    status: "running",
    completedAt: undefined,
    error: undefined,
  })
  const before = ran
  ran = []
  stopAt = undefined
  outside = 2
  const resumed = await runWorkflow({ workflow, trigger, runId })
  expect(resumed.status).toBe("succeeded")
  return { before, after: ran }
}

it("keeps no image and no token in history, and gives the running run all of it", async () => {
  const workflow = graph([look(), use("act")], [edge("start", "look"), edge("look", "act")])
  const { runId } = await runWorkflow({ workflow, trigger })
  expect(ran).toEqual(["look@1", "act(t1)"])
  const [recorded] = (await listRunEvents(runId, "step_completed")).filter(
    (event) => event.stepId === "look"
  )
  expect((recorded.payload as { output: unknown }).output).toEqual({ image: "", title: "Inbox" })
})

it("records any other step's output as it is", () => {
  const output = { token: "t", image: "x" }
  expect(recordedOutput({ type: USE, typeVersion: 1 }, output)).toBe(output)
  expect(recordedOutput({ type: "no.such" as never, typeVersion: 1 }, output)).toBe(output)
  // A value pinned in the editor can be anything.
  expect(recordedOutput({ type: LOOK, typeVersion: 1 }, null)).toBeNull()
})

describe("a resumed run", () => {
  it("looks again before a remaining step uses what it saw", async () => {
    const workflow = graph(
      [look(), use("first"), use("second")],
      [edge("start", "look"), edge("look", "first"), edge("first", "second")]
    )
    const { before, after } = await stopAndResume(workflow, "second")
    expect(before).toEqual(["look@1", "first(t1)"])
    // The step that already acted is not repeated.
    expect(after).toEqual(["look@2", "second(t2)"])
  })

  it("does not look again when nothing left to run uses it", async () => {
    const other = node("other", USE, { token: "fixed" })
    const workflow = graph(
      [look(), use("act"), other],
      [edge("start", "look"), edge("look", "act"), edge("act", "other")]
    )
    expect((await stopAndResume(workflow, "other")).after).toEqual(["other(fixed)"])
  })

  it("does not look again for a way the run did not take", async () => {
    const branch = node("if", "flow.branch", {
      conditions: { combinator: "all", conditions: [{ left: "", operator: "truthy" }] },
    })
    const other = node("other", USE, { token: "fixed" })
    const workflow = graph(
      [look(), branch, use("yes"), other],
      [
        edge("start", "look"),
        edge("look", "if"),
        edge("if", "yes", "true"),
        edge("if", "other", "false"),
      ]
    )
    expect((await stopAndResume(workflow, "other")).after).toEqual(["other(fixed)"])
  })

  it("repeats an observation that another repeated one starts from", async () => {
    const detail = node("detail", LOOK, { of: "{{ $node['look'].title }}" })
    const workflow = graph(
      [look(), detail, use("act", "detail")],
      [edge("start", "look"), edge("look", "detail"), edge("detail", "act")]
    )
    expect((await stopAndResume(workflow, "act")).after).toEqual(["look@2", "detail@2", "act(t2)"])
  })

  it("keeps a failed observation the run already went on from", async () => {
    failLook = true
    const workflow = graph(
      [look(), node("rescue", USE, { token: "none" }), node("last", USE, { token: "fixed" })],
      [edge("start", "look"), edge("look", "rescue", "error"), edge("rescue", "last")]
    )
    workflow.settings.errorPolicy = "branch"
    const { before, after } = await stopAndResume(workflow, "rescue")
    expect(before).toEqual(["look@1"])
    expect(after).toEqual(["rescue(none)", "last(fixed)"])
  })

  it("looks again inside the unfinished round of a loop, not in the finished ones", async () => {
    const loop = node("loop", "flow.loop", { mode: "times", times: 2 })
    const workflow = graph(
      [loop, look("peek", "loop"), use("act", "peek", "loop")],
      [edge("start", "loop"), edge("peek", "act")]
    )
    const { before, after } = await stopAndResume(workflow, "act1")
    expect(before).toEqual(["peek@1", "act(t1)", "peek@1"])
    expect(after).toEqual(["peek@2", "act(t2)"])
  })

  it("looks again for a loop whose body uses what a step before it saw", async () => {
    const loop = node("loop", "flow.loop", { mode: "times", times: 2 })
    const workflow = graph(
      [look(), node("gap", USE, { token: "fixed" }), loop, use("act", "look", "loop")],
      [edge("start", "look"), edge("look", "gap"), edge("gap", "loop")]
    )
    expect((await stopAndResume(workflow, "act1")).after).toEqual(["look@2", "act(t2)"])
  })
})

it("looks again when a run starts from a step that uses what an earlier run saw", async () => {
  const workflow = graph(
    [look(), node("gap", USE, { token: "fixed" }), use("act")],
    [edge("start", "look"), edge("look", "gap"), edge("gap", "act")]
  )
  const result = await runWorkflow({
    workflow,
    trigger,
    startStepId: "act",
    seedOutputs: { start: {}, look: { image: "", title: "Inbox" }, gap: { used: "fixed" } },
  })
  expect(result.status).toBe("succeeded")
  // `gap` is reused, so only the reference makes `act` wait for the new look.
  expect(ran).toEqual(["look@1", "act(t1)"])
})
