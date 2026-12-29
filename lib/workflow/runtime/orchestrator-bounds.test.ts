/**
 * What bounds a run: which steps it may enter, how long it may take, and that
 * only one executor drives it.
 */
import "fake-indexeddb/auto"
jest.mock("./tauri-bridge", () => {
  const actual = jest.requireActual("./tauri-bridge")
  return { ...actual, persistRunState: jest.fn(actual.persistRunState) }
})
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
  WorkflowSettings,
} from "@cognia/plugin-contract/types/workflow/visual"
import { listRunEvents } from "./event-log"
import { runWorkflow } from "./orchestrator"
import { DEFAULT_LEASE_TTL_MS } from "./run-lease"
import { persistRunState } from "./tauri-bridge"

jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(() => dbFixture.restore())
afterAll(dbFixture.dispose)

const trigger: TriggerEvent = {
  workflowId: "wf_b",
  kind: "trigger.manual",
  payload: {},
  originAt: 1,
}

/** Attempts per slow step, so a test can see one driver or two. */
const slowRuns: string[] = []
registerNodeExecutor({
  kind: "action.test.slow" as never,
  typeVersion: 1,
  execute: async (ctx) => {
    slowRuns.push(ctx.stepId)
    // Told to stop, it stops halfway. One that resolves would have finished its work.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, Number(ctx.params.ms ?? 200))
      const stop = () => (clearTimeout(timer), reject(ctx.signal.reason))
      ctx.signal.addEventListener("abort", stop, { once: true })
    })
    return { output: { slow: true } }
  },
})
beforeEach(() => void slowRuns.splice(0))

const VERSIONS: Record<string, number> = {
  "flow.branch": 2,
  "flow.loop": 2,
  "annotation.group": 2,
}
function node(
  id: string,
  type = "flow.set",
  params: Record<string, unknown> = { variable: id, value: id },
  extra: Partial<WorkflowNode> & { disabled?: boolean } = {}
): WorkflowNode {
  const { disabled, ...rest } = extra
  return {
    id,
    type: type as WorkflowNode["type"],
    typeVersion: VERSIONS[type] ?? 1,
    position: { x: 0, y: 0 },
    data: { label: id, params, ...(disabled ? { disabled } : {}) },
    ...rest,
  }
}
const start = node("start", "trigger.manual", {})
const edge = (source: string, target: string, sourceHandle?: string) => ({
  id: `${source}-${target}-${sourceHandle ?? ""}`,
  source,
  target,
  ...(sourceHandle ? { sourceHandle } : {}),
})
function graph(
  nodes: WorkflowNode[],
  edges: VisualWorkflow["edges"],
  settings: Partial<WorkflowSettings> = {}
): VisualWorkflow {
  return {
    id: "wf_b",
    schemaVersion: 2,
    name: "Bounds",
    createdAt: 0,
    updatedAt: 0,
    nodes,
    edges,
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      ...settings,
    },
  }
}
async function run(workflow: VisualWorkflow, input: { runId?: string; startStepId?: string } = {}) {
  const result = await runWorkflow({ workflow, trigger, ...input })
  const events = await listRunEvents(result.runId)
  const of = (type: string) => events.filter((e) => e.type === type).map((e) => e.stepId)
  return { ...result, completed: of("step_completed"), skipped: of("step_skipped"), events }
}

describe("steps a run enters", () => {
  it("skips a step no trigger leads to, as the editor says of it", async () => {
    const wf = graph([start, node("linked"), node("orphan")], [edge("start", "linked")])
    const result = await run(wf)
    expect(result.status).toBe("succeeded")
    expect(result.completed).toEqual(["start", "linked"])
    expect(result.skipped).toEqual(["orphan"])
  })

  it("still runs a step an orphan also leads to, without the orphan's output", async () => {
    const wf = graph(
      [start, node("linked"), node("orphan")],
      [edge("start", "linked"), edge("orphan", "linked")]
    )
    expect((await run(wf)).completed).toEqual(["start", "linked"])
  })

  it("starts a graph without a trigger from every root, and runs an orphan it is told to", async () => {
    const loose = graph([node("a"), node("b"), node("c")], [edge("a", "b")])
    expect((await run(loose)).completed.sort()).toEqual(["a", "b", "c"])
    const wf = graph([start, node("linked"), node("orphan")], [edge("start", "linked")])
    expect((await run(wf, { startStepId: "orphan" })).completed).toEqual(["orphan"])
  })

  it("does not start the route a branch left while the branch is still being saved", async () => {
    // `other` finishes first and wakes the scheduler while the save is running.
    jest.mocked(persistRunState).mockImplementation(async (state) => {
      if (state.lastStepId === "branch") await new Promise((resolve) => setTimeout(resolve, 250))
    })
    const wf = graph(
      [
        start,
        node("branch", "flow.branch", {
          conditions: { combinator: "all", conditions: [{ left: "yes", operator: "truthy" }] },
        }),
        node("other", "action.test.slow", { ms: 60 }),
        node("taken"),
        node("left"),
      ],
      [
        edge("start", "branch"),
        edge("start", "other"),
        edge("branch", "taken", "true"),
        edge("branch", "left", "false"),
      ],
      { maxConcurrency: 4 }
    )
    try {
      const result = await run(wf)
      expect(persistRunState).toHaveBeenCalledWith(
        expect.objectContaining({ lastStepId: "branch" })
      )
      expect(result.completed.sort()).toEqual(["branch", "other", "start", "taken"])
      expect(result.skipped).toEqual(["left"])
    } finally {
      jest.mocked(persistRunState).mockImplementation(async () => undefined)
    }
  })

  it("leaves the catch path alone when the run succeeds", async () => {
    const wf = graph(
      [start, node("work"), node("rescue", "flow.catch", {}), node("tell")],
      [edge("start", "work"), edge("rescue", "tell")]
    )
    expect((await run(wf)).completed).toEqual(["start", "work"])
  })

  it("never runs a note or a group frame, and runs what the frame holds", async () => {
    const wf = graph(
      [
        start,
        node("note", "annotation.note", { text: "why" }),
        node("frame", "annotation.group", {}),
        node("framed", "flow.set", undefined, { parentId: "frame" }),
      ],
      [edge("start", "framed")]
    )
    const result = await run(wf)
    expect(result).toMatchObject({ status: "succeeded", completed: ["start", "framed"] })
    expect(result.skipped).toEqual([])
  })

  it("does not ask for what a step it never enters would need", async () => {
    const wf = graph(
      [
        start,
        node("linked"),
        node("orphan", "action.git.commit", {}),
        node("off", "action.git.commit", {}, { disabled: true }),
      ],
      [edge("start", "linked"), edge("linked", "off")]
    )
    expect(await run(wf)).toMatchObject({ status: "succeeded", completed: ["start", "linked"] })
  })

  describe("with several triggers", () => {
    const needy = (id: string) => node(id, "action.git.commit", {})
    const cron = node("cron", "trigger.cron", { cron: "0 9 * * *" })
    const fire = async (workflow: VisualWorkflow, triggerId?: string) => {
      const result = await runWorkflow({
        workflow,
        trigger: { ...trigger, kind: "trigger.cron", ...(triggerId ? { triggerId } : {}) },
      })
      return { status: result.status, code: result.error?.code }
    }

    it("does not ask for what the branch of another trigger would need", async () => {
      const wf = graph(
        [start, cron, node("own"), needy("theirs")],
        [edge("cron", "own"), edge("start", "theirs")]
      )
      expect(await fire(wf, "cron")).toEqual({ status: "succeeded", code: undefined })
      expect(await fire(wf)).toEqual({ status: "succeeded", code: undefined })
    })

    it("still asks before the first step for what a shared step needs", async () => {
      const wf = graph(
        [start, cron, node("own"), needy("shared")],
        [edge("cron", "own"), edge("own", "shared"), edge("start", "shared")]
      )
      expect(await fire(wf, "cron")).toMatchObject({
        status: "failed",
        code: expect.stringContaining("capability-missing:"),
      })
    })
  })

  it("asks only for what the steps it was told to start from need", async () => {
    const wf = graph(
      [start, node("before", "action.git.commit", {}), node("from")],
      [edge("start", "before"), edge("before", "from")]
    )
    expect(await run(wf, { startStepId: "from" })).toMatchObject({
      status: "succeeded",
      completed: ["from"],
    })
  })
})

describe("the time a run may take", () => {
  it.each(["stop", "continue", "branch"] as const)(
    "fails the run when its time is up under the %s policy",
    async (errorPolicy) => {
      const wf = graph(
        [start, node("slow", "action.test.slow", { ms: 5_000 }), node("after"), node("handler")],
        [
          edge("start", "slow"),
          edge("slow", "after"),
          ...(errorPolicy === "branch" ? [edge("slow", "handler", "error")] : []),
        ],
        { errorPolicy, timeoutMs: 80 }
      )
      const result = await run(wf)
      expect(result).toMatchObject({ status: "failed", error: { code: "timeout", nodeId: "slow" } })
      expect(result.completed).toEqual(["start"])
    }
  )

  it("does not let a step's own error handling outlive the run", async () => {
    const slow = node("slow", "action.test.slow", { ms: 5_000 })
    const loop = node("loop", "flow.loop", { mode: "times", times: 1 })
    const inLoop = node("inLoop", "action.test.slow", { ms: 5_000 }, { parentId: "loop" })
    for (const n of [slow, inLoop]) n.data.errorHandling = { onError: "continue" }
    const wf = graph([start, slow, loop, inLoop], [edge("start", "slow"), edge("start", "loop")], {
      timeoutMs: 80,
      maxConcurrency: 4,
    })
    const result = await run(wf)
    expect(result).toMatchObject({ status: "failed", error: { code: "timeout" } })
    expect(result.completed).toEqual(["start"])
  })

  it("gives a resumed run what is left of its time, not counting time nobody drove it", async () => {
    const work = graph(
      [start, node("slow", "action.test.slow", { ms: 300 })],
      [edge("start", "slow")],
      {
        timeoutMs: 10_000,
      }
    )
    const row = {
      id: "run_resumed",
      workflowId: work.id,
      status: "running" as const,
      triggerKind: trigger.kind,
      triggerPayload: {},
      workflowSnapshot: work,
      attempt: 1,
    }
    const now = Date.now()
    const lease = (drivenMs: number, agoMs: number) => ({
      ownerId: "exec_gone",
      claimedAt: now - agoMs - drivenMs,
      expiresAt: now - agoMs + DEFAULT_LEASE_TTL_MS,
    })
    // Driven for 9.9 s, then gone for an hour: 0.1 s is left.
    await getDb().workflowRuns.put({ ...row, startedAt: 1, lease: lease(9_900, 3_600_000) })
    expect(await run(work, { runId: row.id })).toMatchObject({
      status: "failed",
      error: { code: "timeout" },
    })
    // Driven for 1 s and gone just as long: the rest is enough.
    await getDb().workflowRuns.put({ ...row, startedAt: 1, lease: lease(1_000, 3_600_000) })
    expect(await run(work, { runId: row.id })).toMatchObject({ status: "succeeded" })
  })

  it("starts nothing in a run whose time was already spent", async () => {
    const work = graph([start, node("slow", "action.test.slow")], [edge("start", "slow")], {
      timeoutMs: 1_000,
    })
    await getDb().workflowRuns.put({
      id: "run_spent",
      workflowId: work.id,
      status: "running",
      triggerKind: trigger.kind,
      triggerPayload: {},
      workflowSnapshot: work,
      startedAt: 1,
      attempt: 1,
      drivenMs: 1_000,
    })
    const result = await run(work, { runId: "run_spent" })
    expect(result).toMatchObject({ status: "failed", error: { code: "timeout" } })
    expect(slowRuns).toEqual([])
  })
})

describe("one driver per run", () => {
  it("drives a run once when it is entered twice at the same time", async () => {
    const wf = graph([start, node("slow", "action.test.slow", { ms: 50 })], [edge("start", "slow")])
    const results = await Promise.all([
      runWorkflow({ workflow: wf, trigger, runId: "run_twice" }),
      runWorkflow({ workflow: wf, trigger, runId: "run_twice" }),
    ])
    expect(slowRuns).toEqual(["slow"])
    expect(results.map((r) => r.status).sort()).toEqual(["running", "succeeded"])
    expect((await getDb().workflowRuns.get("run_twice"))?.status).toBe("succeeded")
  })

  it("leaves a running run alone when it is entered again later", async () => {
    const wf = graph(
      [start, node("slow", "action.test.slow", { ms: 150 })],
      [edge("start", "slow")]
    )
    const first = runWorkflow({ workflow: wf, trigger, runId: "run_again" })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect((await runWorkflow({ workflow: wf, trigger, runId: "run_again" })).status).toBe(
      "running"
    )
    expect((await first).status).toBe("succeeded")
    expect(slowRuns).toEqual(["slow"])
  })
})

describe("how long a join waits", () => {
  const joined = (params: Record<string, unknown>, settings: Partial<WorkflowSettings> = {}) =>
    graph(
      [
        start,
        node("fast"),
        node("slow", "action.test.slow", { ms: 400 }),
        node("join", "flow.join", params),
        node("after"),
      ],
      [
        edge("start", "fast"),
        edge("start", "slow"),
        edge("fast", "join"),
        edge("slow", "join"),
        edge("join", "after"),
      ],
      { maxConcurrency: 2, ...settings }
    )

  it("gives up on a branch that does not arrive in time", async () => {
    const result = await run(joined({ joinPolicy: "all", timeoutMs: 40 }))
    expect(result).toMatchObject({ status: "failed", error: { nodeId: "join" } })
    expect(result.error?.message).toContain("slow")
    expect(result.completed).not.toContain("after")
  })

  it("gives up although every slot is taken, and lets the run's error policy decide", async () => {
    const result = await run(
      joined({ joinPolicy: "all", timeoutMs: 40 }, { maxConcurrency: 1, errorPolicy: "continue" })
    )
    expect(result.status).toBe("succeeded")
    expect(result.events.filter((e) => e.type === "step_failed").map((e) => e.stepId)).toEqual([
      "join",
    ])
    expect(result.completed).not.toContain("after")
  })

  it.each([
    ["enough time", { joinPolicy: "all", timeoutMs: 5_000 }],
    ["no limit", { joinPolicy: "all", timeoutMs: 0 }],
    ["the first arrival is enough", { joinPolicy: "any", timeoutMs: 1 }],
  ])("goes on when %s", async (_name, params) => {
    const result = await run(joined(params))
    expect(result.status).toBe("succeeded")
    expect(result.completed).toContain("after")
  })
})
