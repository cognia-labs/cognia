/**
 * @jest-environment jsdom
 *
 * What a run does when something interrupts it: the log refuses a write, a
 * person has to answer, a step is retried, a run is started from the middle.
 * The rule under test is always the same. A step that ran is never run again,
 * and a run that stopped has one outcome everywhere it is recorded.
 */
import "fake-indexeddb/auto"

jest.mock("./workflow-completion-fanout", () => ({
  emitWorkflowCompletedFanout: jest.fn(async () => undefined),
}))

import { RUN_EXECUTOR_ERROR_CODE, START_STEP_INVALID_CODE, runWorkflow } from "./orchestrator"
import { cancelWorkflowRun } from "./cancel-run"
import { listRunEvents, readStepResults } from "./event-log"
import { isRunLive } from "./run-cancel-registry"
import { heldRunIds } from "./run-lease"
import { runSingleNode } from "./run-single-node"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { beginRailBudget } from "@/lib/execution/run-budget-rail"
import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type {
  RunEventType,
  StepExecutionContext,
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowRunEventRow,
  WorkflowSettings,
} from "@cognia/plugin-contract/types/workflow/visual"

jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  await getDb().workflowRunEvents.clear()
  probe = async () => "ok"
})
afterEach(() => jest.restoreAllMocks())
afterAll(dbFixture.dispose)

/** What every `data.test.recovery` step does in the test that is running. */
let probe: (ctx: StepExecutionContext) => Promise<unknown>
const PROBE = "data.test.recovery" as WorkflowNodeKind
registerNodeExecutor({
  kind: PROBE,
  typeVersion: 1,
  execute: async (ctx) => ({ output: await probe(ctx) }),
})

/** The same step, declared as one that may not be tried twice. */
const FIXED_PROBE = "data.test.recovery.fixed" as WorkflowNodeKind
registerNodeExecutor({
  kind: FIXED_PROBE,
  typeVersion: 1,
  retryable: false,
  execute: async (ctx) => ({ output: await probe(ctx) }),
})

const fatal = (message: string) => Object.assign(new Error(message), { retryable: false })
const askHuman = () => Object.assign(fatal("ask a person"), { needsHuman: true })

const n = (
  id: string,
  type: WorkflowNodeKind = PROBE,
  params: Record<string, unknown> = {},
  parentId?: string
): WorkflowNode => ({
  id,
  type,
  typeVersion: type === "flow.branch" || type === "flow.loop" ? 2 : 1,
  position: { x: 0, y: 0 },
  data: { label: id, params },
  ...(parentId ? { parentId } : {}),
})
const start = n("start", "trigger.manual")
const loop = (params: Record<string, unknown> = {}) =>
  n("loop", "flow.loop", {
    mode: "forEach",
    source: "{{ $trigger.payload.items }}",
    ...params,
  })

/** `"a>b"` connects two steps, `"a>b:error"` leaves by a handle. */
function wf(
  nodes: WorkflowNode[],
  edges: string[],
  settings: Partial<WorkflowSettings> = {},
  pinData?: Record<string, unknown>
): VisualWorkflow {
  return {
    id: "wf_recovery",
    schemaVersion: 2,
    name: "recovery",
    createdAt: 0,
    updatedAt: 0,
    nodes,
    edges: edges.map((id) => {
      const [path, sourceHandle] = id.split(":")
      const [source, target] = path.split(">")
      return { id, source, target, ...(sourceHandle ? { sourceHandle } : {}) }
    }),
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      ...settings,
    },
    ...(pinData ? { pinData } : {}),
  }
}

const trigger: TriggerEvent = {
  workflowId: "wf_recovery",
  kind: "trigger.manual",
  payload: { items: ["X", "Y"] },
  originAt: 1,
}

const stepsWith = async (runId: string, type: RunEventType) =>
  (await listRunEvents(runId, type)).map((event) => event.stepId)
const completedSteps = (runId: string) => stepsWith(runId, "step_completed")

/** Make the run log refuse the next `times` batches that hold a `type` event. */
function refuseEvents(type: RunEventType, times = Number.POSITIVE_INFINITY): void {
  const table = getDb().workflowRunEvents
  const refuses = (rows: readonly WorkflowRunEventRow[]) =>
    times > 0 && rows.some((row) => row.type === type) && times-- > 0
  const bulkPut = table.bulkPut.bind(table)
  const put = table.put.bind(table)
  const refusal = () => Promise.reject(new Error("the log is full"))
  jest
    .spyOn(table, "bulkPut")
    .mockImplementation(((rows: WorkflowRunEventRow[]) =>
      refuses(rows) ? refusal() : bulkPut(rows)) as never)
  jest
    .spyOn(table, "put")
    .mockImplementation(((row: WorkflowRunEventRow) =>
      refuses([row]) ? refusal() : put(row)) as never)
}

describe("a run log that refuses a write", () => {
  it("records a finished step again instead of running it again", async () => {
    let effects = 0
    probe = async () => ++effects
    refuseEvents("step_completed", 1)
    const workflow = wf([n("write")], [], {
      retryDefaults: { attempts: 3, backoff: "fixed", baseMs: 0 },
    })
    const result = await runWorkflow({ workflow, trigger })
    expect(result.status).toBe("succeeded")
    expect(effects).toBe(1)
    expect(await completedSteps(result.runId)).toEqual(["write"])
  })

  it("ends the run when a finished step cannot be recorded at all", async () => {
    let effects = 0
    probe = async () => ++effects
    refuseEvents("step_completed")
    const workflow = wf([n("write"), n("after")], ["write>after"], {
      errorPolicy: "continue",
      retryDefaults: { attempts: 3, backoff: "fixed", baseMs: 0 },
    })
    const result = await runWorkflow({ workflow, trigger })
    expect(result).toMatchObject({
      status: "failed",
      error: { code: "step_completion_unrecorded" },
    })
    expect(effects).toBe(1)
  })

  it.each(["run_started", "run_completed"] as const)(
    "leaves one outcome and nothing held when %s is refused",
    async (type) => {
      refuseEvents(type, 1)
      const result = await runWorkflow({ workflow: wf([n("only")], []), trigger })
      const row = await getDb().workflowRuns.get(result.runId)
      expect(row?.status).toBe(result.status)
      expect(result).toMatchObject({ status: "failed", error: { code: RUN_EXECUTOR_ERROR_CODE } })
      expect(row?.lease).toBeUndefined()
      expect(isRunLive(result.runId)).toBe(false)
      expect(heldRunIds()).not.toContain(result.runId)
      const ends = (await listRunEvents(result.runId))
        .map((event) => event.type)
        .filter((it) => it === "run_completed" || it === "run_failed")
      expect(ends).toEqual(["run_failed"])
    }
  )
})

describe("resuming a run whose process died under a step", () => {
  /** Leave the run as a dead process would: the step began, and nothing says how it went. */
  const dieDuring = async (workflow: VisualWorkflow, stepId: string) => {
    const { runId } = await runWorkflow({ workflow, trigger })
    const cut = (await listRunEvents(runId)).find(
      (event) => event.type === "step_completed" && event.stepId === stepId
    )!
    await getDb()
      .workflowRunEvents.where("runId")
      .equals(runId)
      .filter((event) => event.sequence! >= cut.sequence!)
      .delete()
    await getDb().workflowRuns.update(runId, { status: "running", completedAt: undefined })
    return runId
  }
  let effects: number
  beforeEach(() => {
    effects = 0
    probe = async () => ++effects
  })

  it("does not repeat a step that may not be repeated, and says its outcome is unknown", async () => {
    const workflow = wf([n("before"), n("write", FIXED_PROBE)], ["before>write"])
    const runId = await dieDuring(workflow, "write")
    const result = await runWorkflow({ workflow, trigger, runId })
    expect(effects).toBe(2)
    expect(result).toMatchObject({
      status: "failed",
      error: { nodeId: "write", code: "step_outcome_unknown" },
    })
    // One attempt ran, and it is the one the log calls failed.
    const [started] = await listRunEvents(runId, "step_started").then((events) =>
      events.filter((event) => event.stepId === "write")
    )
    const [failed] = await listRunEvents(runId, "step_failed")
    const idOf = (event: WorkflowRunEventRow) =>
      (event.payload as { stepExecutionId: string }).stepExecutionId
    expect(idOf(failed)).toBe(idOf(started))
  })

  it("runs any other step again", async () => {
    const workflow = wf([n("write")], [])
    const runId = await dieDuring(workflow, "write")
    await expect(runWorkflow({ workflow, trigger, runId })).resolves.toMatchObject({
      status: "succeeded",
    })
    expect(effects).toBe(2)
  })

  it("holds the item of a loop that was cut off, and repeats none that finished", async () => {
    const workflow = wf([loop(), n("write", FIXED_PROBE, {}, "loop")], [])
    const { runId } = await runWorkflow({ workflow, trigger })
    expect(effects).toBe(2)
    const second = (await listRunEvents(runId, "step_completed")).filter(
      (event) => event.stepId === "write"
    )[1]
    await getDb()
      .workflowRunEvents.where("runId")
      .equals(runId)
      .filter((event) => event.sequence! >= second.sequence!)
      .delete()
    await getDb().workflowRuns.update(runId, { status: "running", completedAt: undefined })
    await expect(runWorkflow({ workflow, trigger, runId })).resolves.toMatchObject({
      status: "failed",
    })
    expect(effects).toBe(2)
  })
})

describe("cancelling a run while a step is still working", () => {
  it("commits `cancelled` once the step has stopped, not before", async () => {
    let entered = () => {}
    const working = new Promise<void>((resolve) => (entered = resolve))
    let stopped = false
    probe = (ctx) =>
      new Promise((_, reject) => {
        entered()
        ctx.signal.addEventListener("abort", () =>
          setTimeout(() => {
            stopped = true
            reject(fatal("aborted"))
          }, 30)
        )
      })
    const run = runWorkflow({ workflow: wf([n("slow")], []), trigger, runId: "run_cancel" })
    await working
    await cancelWorkflowRun("run_cancel", "test")
    expect(stopped).toBe(false)
    expect(await getDb().workflowRuns.get("run_cancel")).toMatchObject({
      status: "running",
      cancelRequestedAt: expect.any(Number),
    })
    expect((await run).status).toBe("cancelled")
    expect(stopped).toBe(true)
    expect((await getDb().workflowRuns.get("run_cancel"))?.status).toBe("cancelled")
    expect(await listRunEvents("run_cancel", "run_cancelled")).toHaveLength(1)
  })
})

describe("resuming a run that waited for a person", () => {
  /** Runs `ask` as a step that stops for a person the first time. */
  const asksOnce = (ask: string, others: (ctx: StepExecutionContext) => Promise<unknown>) => {
    let asked = false
    return async (ctx: StepExecutionContext) => {
      if (ctx.stepId !== ask) return others(ctx)
      if (!asked) {
        asked = true
        throw askHuman()
      }
      return "answered"
    }
  }

  it("keeps a failed loop on its error branch", async () => {
    probe = asksOnce("person", async () => "ran")
    const input = {
      workflow: wf(
        [start, loop({ source: "{{ $trigger.payload.missing }}" }), n("normal"), n("person")],
        ["start>loop", "loop>normal", "loop>person:error"],
        { errorPolicy: "branch" }
      ),
      trigger,
      runId: "run_branch",
    }
    expect((await runWorkflow(input)).status).toBe("waiting")
    expect((await runWorkflow(input)).status).toBe("succeeded")
    expect(await completedSteps("run_branch")).not.toContain("normal")
  })

  it("does not run an item again that its loop already settled as failed", async () => {
    const ran: unknown[] = []
    let asked = false
    probe = async (ctx) => {
      const item = ctx.upstream.$item
      ran.push(item)
      if (item === "X") throw fatal("X is broken")
      if (!asked) {
        asked = true
        throw askHuman()
      }
      return item
    }
    const input = {
      workflow: wf(
        [
          start,
          loop({ output: "{{ $node['body'] }}", onItemError: "continue-with-null" }),
          n("body", PROBE, {}, "loop"),
        ],
        ["start>loop"]
      ),
      trigger,
      runId: "run_items",
    }
    expect((await runWorkflow(input)).status).toBe("waiting")
    const result = await runWorkflow(input)
    expect(result.status).toBe("succeeded")
    expect(ran).toEqual(["X", "Y", "Y"])
    const output = (await readStepResults("run_items")).loop.output as { items: unknown[] }
    expect(output.items).toEqual([null, "Y"])
    expect(JSON.stringify(output)).toContain("X is broken")
  })

  it("returns what the same run returns without the wait", async () => {
    const build = () => ({
      workflow: wf([start, n("broken"), n("person")], ["start>broken", "start>person"], {
        maxConcurrency: 1,
        errorPolicy: "continue" as const,
      }),
      trigger,
    })
    const others = async () => {
      throw fatal("no")
    }
    probe = asksOnce("person", others)
    await runWorkflow({ ...build(), runId: "run_waited" })
    const resumed = await runWorkflow({ ...build(), runId: "run_waited" })
    const straight = await runWorkflow({ ...build(), runId: "run_straight" })
    expect(resumed.output).toBe("answered")
    expect(resumed.output).toEqual(straight.output)
  })
})

describe("branches and loops", () => {
  it.each([1, 2])("lets a race drop the losing branch with %i step(s) at a time", async (max) => {
    probe = (ctx) =>
      new Promise((resolve, reject) => {
        if (ctx.stepId !== "slow") return resolve(ctx.stepId)
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))
      })
    const { runId } = await runWorkflow({
      workflow: wf(
        [start, n("fast"), n("slow"), n("join", "flow.join", { joinPolicy: "race" })],
        ["start>fast", "start>slow", "fast>join", "slow>join"],
        { maxConcurrency: max }
      ),
      trigger,
    })
    expect(await completedSteps(runId)).toEqual(["start", "fast", "join"])
    expect((await readStepResults(runId)).join.output).toMatchObject({
      gathered: { fast: "fast" },
      upstreamCount: 1,
    })
  })

  it("takes only the normal edge out of a nested loop that succeeded", async () => {
    const { runId, status } = await runWorkflow({
      workflow: wf(
        [
          start,
          loop({ source: undefined, mode: "times", times: 1 }),
          n("inner", "flow.loop", { mode: "times", times: 1 }, "loop"),
          n("normal", PROBE, {}, "loop"),
          n("handler", PROBE, {}, "loop"),
        ],
        ["start>loop", "inner>normal", "inner>handler:error"],
        { errorPolicy: "branch" }
      ),
      trigger,
    })
    expect(status).toBe("succeeded")
    const done = await completedSteps(runId)
    expect(done).toContain("normal")
    expect(done).not.toContain("handler")
  })

  it("applies the workflow's error branch policy inside a loop", async () => {
    probe = async (ctx) => {
      if (ctx.stepId === "bad") throw fatal("fault")
      return "ok"
    }
    const { runId, status } = await runWorkflow({
      workflow: wf(
        [
          start,
          loop(),
          n("bad", PROBE, {}, "loop"),
          n("ok", PROBE, {}, "loop"),
          n("handler", PROBE, {}, "loop"),
        ],
        ["start>loop", "bad>ok", "bad>handler:error"],
        { errorPolicy: "branch" }
      ),
      trigger,
    })
    expect(status).toBe("succeeded")
    const done = await completedSteps(runId)
    expect(done.filter((id) => id === "handler")).toHaveLength(2)
    expect(done).not.toContain("ok")
  })

  it("joins only the branches of a loop's body, not its variables", async () => {
    const { runId } = await runWorkflow({
      workflow: wf(
        [
          start,
          loop({ output: "{{ $node['join'] }}" }),
          n("a", PROBE, {}, "loop"),
          n("b", PROBE, {}, "loop"),
          n("join", "flow.join", { joinPolicy: "all" }, "loop"),
        ],
        ["start>loop", "a>join", "b>join"]
      ),
      trigger,
    })
    const joined = (await listRunEvents(runId, "step_completed"))
      .filter((event) => event.stepId === "join")
      .map((event) => (event.payload as { output: unknown }).output)
    expect(joined).toHaveLength(2)
    for (const output of joined)
      expect(output).toMatchObject({ gathered: { a: "ok", b: "ok" }, upstreamCount: 2 })
  })

  it("ends the run when the budget refuses an item, whatever the loop does with failures", async () => {
    let charged = 0
    probe = async (ctx) => {
      if (ctx.stepId === "after") return "after"
      const hold = await beginRailBudget(
        workflowExecutionRunId(ctx.runId),
        { modelId: "gpt-5.4-mini" },
        { signal: ctx.signal }
      )
      charged += 1
      await hold?.finish({ costUsd: 1 }, true)
      return "ok"
    }
    const result = await runWorkflow({
      workflow: wf(
        [
          start,
          loop({ onItemError: "continue-with-null" }),
          n("spend", PROBE, {}, "loop"),
          n("after"),
        ],
        ["start>loop", "loop>after"],
        { maxCostUsd: 1 }
      ),
      trigger,
    })
    expect(result).toMatchObject({ status: "failed", error: { code: "budget_exhausted" } })
    expect(charged).toBe(1)
    expect(await completedSteps(result.runId)).not.toContain("after")
  })

  it("counts a loop as one top-level step and its items against the loop's own limit", async () => {
    const running = { items: 0, itemPeak: 0 }
    probe = async (ctx) => {
      if (ctx.stepId !== "body") return "ok"
      running.itemPeak = Math.max(running.itemPeak, ++running.items)
      await new Promise((resolve) => setTimeout(resolve, 20))
      running.items -= 1
      return "ok"
    }
    await runWorkflow({
      workflow: wf(
        [
          start,
          loop({ source: undefined, mode: "times", times: 6, iterationConcurrency: 3 }),
          n("body", PROBE, {}, "loop"),
        ],
        ["start>loop"],
        { maxConcurrency: 1 }
      ),
      trigger,
    })
    expect(running.itemPeak).toBe(3)
  })
})

describe("pinned results", () => {
  const branch = n("branch", "flow.branch", {
    conditions: { combinator: "all", conditions: [{ left: "x", operator: "truthy" }] },
  })
  const branching = (pin: unknown) =>
    wf(
      [start, branch, n("yes"), n("no")],
      ["start>branch", "branch>yes:true", "branch>no:false"],
      {},
      { branch: pin }
    )

  it("follow the route the pinned branch took", async () => {
    const workflow = branching({ decision: "true", conditionCount: 1 })
    const { runId } = await runWorkflow({ workflow, trigger, honorPinData: true })
    const done = await completedSteps(runId)
    expect(done).toContain("yes")
    expect(done).not.toContain("no")
  })

  it("refuse to guess when the pinned branch names no route", async () => {
    const result = await runWorkflow({
      workflow: branching({ conditionCount: 1 }),
      trigger,
      honorPinData: true,
    })
    expect(result).toMatchObject({ status: "failed" })
    expect(result.error?.message).toMatch(/does not say which branch to take/)
  })

  it("stand in for a whole loop, body included", async () => {
    const workflow = wf(
      [start, loop(), n("body", PROBE, {}, "loop"), n("after")],
      ["start>loop", "loop>after"],
      {},
      { loop: { items: ["pinned"] } }
    )
    const { runId } = await runWorkflow({ workflow, trigger, honorPinData: true })
    expect(await completedSteps(runId)).toEqual(["start", "loop", "after"])
  })
})

describe("running part of a workflow", () => {
  const chain = wf(
    [start, n("first"), n("second"), n("third")],
    ["start>first", "first>second", "second>third"]
  )

  it("runs the start step and what follows even when their old results are seeded", async () => {
    const ran: string[] = []
    probe = async (ctx) => {
      ran.push(ctx.stepId)
      return `new ${ctx.stepId}`
    }
    const { runId } = await runWorkflow({
      workflow: chain,
      trigger,
      startStepId: "second",
      seedOutputs: { start: {}, first: "old first", second: "old second", third: "old third" },
    })
    expect(ran).toEqual(["second", "third"])
    // The log of the new run answers for what it took over.
    expect(await readStepResults(runId)).toMatchObject({
      start: { output: {} },
      first: { output: "old first" },
      second: { output: "new second" },
      third: { output: "new third" },
    })
  })

  it("leaves a reused branch the way it left when it ran", async () => {
    const branch = n("branch", "flow.branch", {
      conditions: { combinator: "all", conditions: [{ left: "x", operator: "truthy" }] },
    })
    const { runId } = await runSingleNode({
      workflow: wf(
        [start, branch, n("yes"), n("no"), n("target")],
        ["start>branch", "branch>yes:true", "branch>no:false", "yes>target", "no>target"]
      ),
      nodeId: "target",
      latestResults: {
        start: { output: {} },
        branch: { output: { decision: "true" } },
        yes: { output: "kept" },
      },
    })
    expect(await completedSteps(runId)).toEqual(["target"])
  })

  it("does not run upstream steps again when a step is run twice in a row", async () => {
    const ran: string[] = []
    probe = async (ctx) => {
      ran.push(ctx.stepId)
      return ctx.stepId
    }
    await runWorkflow({ workflow: chain, trigger })
    ran.length = 0
    await runSingleNode({ workflow: chain, nodeId: "third" })
    await runSingleNode({ workflow: chain, nodeId: "third" })
    expect(ran).toEqual(["third", "third"])
  })

  it("refuses to start at a step that only runs inside a loop", async () => {
    const workflow = wf([start, loop(), n("body", PROBE, {}, "loop")], ["start>loop"])
    await expect(runSingleNode({ workflow, nodeId: "body" })).rejects.toMatchObject({
      code: "step_in_loop",
      loopId: "loop",
    })
    expect(await runWorkflow({ workflow, trigger, startStepId: "body" })).toMatchObject({
      status: "failed",
      error: { code: START_STEP_INVALID_CODE },
    })
  })
})
