/**
 * @jest-environment jsdom
 *
 * Steps that end side by side: one fails, asks for a person, loses a race or is
 * cut off while another is doing something that must happen once. Which one
 * settles first must not decide what the run reports, nor what it does again
 * when it is resumed, repeated or retried.
 */
import "fake-indexeddb/auto"

jest.mock("@/lib/workflow/runtime/workflow-completion-fanout", () => ({
  emitWorkflowCompletedFanout: jest.fn(async () => undefined),
}))

import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import { cancelWorkflowRun } from "@/lib/workflow/runtime/cancel-run"
import { listRunEvents, readStepResults } from "@/lib/workflow/runtime/event-log"
import { readSeedHistory } from "@/lib/workflow/runtime/seed-history"
import { __setStopConfirmGraceMsForTesting } from "@/lib/workflow/runtime/step-executor"
import { RunBudgetError } from "@/lib/execution/run-ledger"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type {
  RunEventType,
  StepExecutionContext,
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
  WorkflowNodeErrorHandling,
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
  ran = []
  __setStopConfirmGraceMsForTesting(20)
})
afterEach(() => {
  jest.restoreAllMocks()
  __setStopConfirmGraceMsForTesting(null)
})
afterAll(dbFixture.dispose)

/** What every step of the test that is running does, and which ones began. */
let probe: (ctx: StepExecutionContext) => Promise<unknown>
let ran: string[]
/** `PROBE` may run again after an unknown outcome; `ONCE` says that it may not. */
const PROBE = "data.test.concurrent" as WorkflowNodeKind
const ONCE = "data.test.concurrent-once" as WorkflowNodeKind
for (const kind of [PROBE, ONCE]) {
  registerNodeExecutor({
    kind,
    typeVersion: 1,
    ...(kind === ONCE ? { retryable: false } : {}),
    execute: async (ctx) => {
      ran.push(ctx.stepId)
      return { output: await probe(ctx) }
    },
  })
}
const timesRan = (stepId: string) => ran.filter((id) => id === stepId).length

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const fatal = (message: string) => Object.assign(new Error(message), { retryable: false })
const askHuman = () => Object.assign(fatal("ask a person"), { needsHuman: true })

const n = (
  id: string,
  type: WorkflowNodeKind = PROBE,
  params: Record<string, unknown> = {},
  more: { parentId?: string; errorHandling?: WorkflowNodeErrorHandling } = {}
): WorkflowNode => ({
  id,
  type,
  typeVersion: type === "flow.branch" || type === "flow.loop" ? 2 : 1,
  position: { x: 0, y: 0 },
  data: {
    label: id,
    params,
    ...(more.errorHandling ? { errorHandling: more.errorHandling } : {}),
  },
  ...(more.parentId ? { parentId: more.parentId } : {}),
})
const start = n("start", "trigger.manual")
const yes = { combinator: "all", conditions: [{ left: "x", operator: "truthy" }] }

/** `"a>b"` connects two steps, `"a>b:error"` leaves by a handle. */
const wf = (
  nodes: WorkflowNode[],
  edges: string[],
  settings: Partial<WorkflowSettings> = {}
): VisualWorkflow => ({
  id: "wf_concurrent_failures",
  schemaVersion: 2,
  name: "concurrent failures",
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
    maxConcurrency: 4,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    ...settings,
  },
})

const trigger: TriggerEvent = {
  workflowId: "wf_concurrent_failures",
  kind: "trigger.manual",
  payload: { items: ["X", "Y"] },
  originAt: 1,
}

const stepsWith = async (runId: string, type: RunEventType) =>
  (await listRunEvents(runId, type)).map((event) => event.stepId)

/** Make the run log refuse every completion of one step. */
function refuseCompletionOf(stepId: string): void {
  const table = getDb().workflowRunEvents
  const bulkPut = table.bulkPut.bind(table)
  jest
    .spyOn(table, "bulkPut")
    .mockImplementation(((rows: WorkflowRunEventRow[]) =>
      rows.some((row) => row.type === "step_completed" && row.stepId === stepId)
        ? Promise.reject(new Error("the log is full"))
        : bulkPut(rows)) as never)
}

describe("a step whose outcome nobody knows", () => {
  const late = async (ctx: StepExecutionContext) => {
    if (ctx.stepId === "late") await sleep(120)
    return ctx.stepId
  }

  it.each(["defaultValue", "continue", "errorBranch"] as const)(
    "ends the run although the step handles its failures with %s",
    async (onError) => {
      probe = late
      const result = await runWorkflow({
        workflow: wf(
          [
            start,
            n("late", PROBE, {}, { errorHandling: { onError, defaultValue: "proceed" } }),
            n("next"),
          ],
          ["start>late", onError === "errorBranch" ? "late>next:error" : "late>next"],
          { timeoutMs: 10 }
        ),
        trigger,
      })
      expect(result).toMatchObject({
        status: "failed",
        error: { nodeId: "late", code: "step_outcome_unknown", retryable: false },
      })
      expect(ran).toEqual(["late"])
    }
  )

  it("ends the run whatever the workflow does with failures, and whatever the loop does", async () => {
    probe = late
    const settings = { timeoutMs: 10, errorPolicy: "continue" as const }
    const flat = await runWorkflow({
      workflow: wf([start, n("late"), n("beside")], ["start>late", "start>beside"], settings),
      trigger,
    })
    expect(flat.error?.code).toBe("step_outcome_unknown")
    const loop = n("loop", "flow.loop", {
      mode: "forEach",
      source: "{{ $trigger.payload.items }}",
      onItemError: "continue-with-null",
    })
    const looped = await runWorkflow({
      workflow: wf(
        [start, loop, n("late", PROBE, {}, { parentId: "loop" })],
        ["start>loop"],
        settings
      ),
      trigger,
    })
    expect(looped.error?.code).toBe("step_outcome_unknown")
    expect(timesRan("late")).toBe(2)
  })

  it("is named by a cancelled run, so that nobody starts the work again unaware", async () => {
    let entered = () => {}
    const working = new Promise<void>((resolve) => (entered = resolve))
    probe = async () => {
      entered()
      await sleep(120)
    }
    const run = runWorkflow({ workflow: wf([n("late")], []), trigger, runId: "run_open" })
    await working
    await cancelWorkflowRun("run_open", "test")
    const open = { nodeId: "late", code: "step_outcome_unknown" }
    expect(await run).toMatchObject({ status: "cancelled", error: open })
    expect(await getDb().workflowRuns.get("run_open")).toMatchObject({
      status: "cancelled",
      error: open,
    })
    const [event] = await listRunEvents("run_open", "run_cancelled")
    expect(event.payload).toMatchObject({ reason: "test", error: open })
  })

  it("leaves a cancelled run without an error when every step stopped", async () => {
    let entered = () => {}
    const working = new Promise<void>((resolve) => (entered = resolve))
    probe = (ctx) =>
      new Promise((_, reject) => {
        entered()
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))
      })
    const run = runWorkflow({ workflow: wf([n("quick")], []), trigger, runId: "run_clean" })
    await working
    await cancelWorkflowRun("run_clean", "test")
    expect(await run).toEqual({ runId: "run_clean", status: "cancelled" })
  })
})

describe("a run that needs a person while other steps work", () => {
  /** `gate` asks after `askAt` the first time it runs. */
  const withGate = (others: (ctx: StepExecutionContext) => Promise<unknown>, askAt = 20) => {
    let asked = false
    return async (ctx: StepExecutionContext) => {
      if (ctx.stepId !== "gate") return others(ctx)
      if (!asked) {
        asked = true
        await sleep(askAt)
        throw askHuman()
      }
      return "answered"
    }
  }
  const forked = (kind: WorkflowNodeKind = PROBE) =>
    wf(
      [start, n("write", kind), n("gate"), n("after")],
      ["start>gate", "start>write", "write>after"]
    )

  it("lets a step that is working end, and does not do its work again", async () => {
    probe = withGate(async (ctx) => {
      if (ctx.stepId === "write") await sleep(90)
      return ctx.stepId
    })
    const input = { workflow: forked(), trigger, runId: "run_parks" }
    expect((await runWorkflow(input)).status).toBe("waiting")
    expect(ran).toEqual(expect.arrayContaining(["write", "gate"]))
    expect(ran).not.toContain("after")
    expect((await runWorkflow(input)).status).toBe("succeeded")
    expect(timesRan("write")).toBe(1)
    expect(timesRan("after")).toBe(1)
  })

  it("fails instead of waiting when that step's work cannot be recorded", async () => {
    probe = withGate(async (ctx) => ctx.stepId, 60)
    refuseCompletionOf("write")
    const input = { workflow: forked(), trigger, runId: "run_unrecorded" }
    expect(await runWorkflow(input)).toMatchObject({
      status: "failed",
      error: { nodeId: "write", code: "step_completion_unrecorded", retryable: false },
    })
    await runWorkflow(input)
    expect(timesRan("write")).toBe(1)
  })

  it("still stops a step at work when the run is cancelled meanwhile", async () => {
    let stopped = false
    probe = withGate(
      (ctx) =>
        new Promise((_, reject) =>
          ctx.signal.addEventListener("abort", () => {
            stopped = true
            reject(ctx.signal.reason)
          })
        )
    )
    const run = runWorkflow({ workflow: forked(), trigger, runId: "run_cancel_parking" })
    await sleep(60)
    expect(stopped).toBe(false)
    await cancelWorkflowRun("run_cancel_parking", "test")
    expect((await run).status).toBe("cancelled")
    expect(stopped).toBe(true)
  })

  it("keeps waiting when a step fails that may simply run again", async () => {
    let failures = 0
    probe = withGate(async (ctx) => {
      if (ctx.stepId !== "write") return ctx.stepId
      await sleep(50)
      if (++failures === 1) throw new Error("try again")
      return "written"
    })
    const input = { workflow: forked(), trigger, runId: "run_soft" }
    expect((await runWorkflow(input)).status).toBe("waiting")
    expect((await runWorkflow(input)).status).toBe("succeeded")
  })

  it("fails at once when a step fails that must not run again", async () => {
    probe = withGate(async () => {
      await sleep(50)
      throw new Error("maybe done")
    })
    const result = await runWorkflow({ workflow: forked(ONCE), trigger })
    expect(result).toMatchObject({
      status: "failed",
      error: { nodeId: "write", message: "maybe done", retryable: false },
    })
  })

  const inLoop = (stop: () => Error) => {
    probe = async (ctx) => {
      if (ctx.stepId === "ordinary") throw fatal("ordinary")
      if (ctx.stepId !== "gate") return ctx.stepId
      await sleep(20)
      if (timesRan("gate") === 1) throw stop()
      return "answered"
    }
    return {
      workflow: wf(
        [
          start,
          n("loop", "flow.loop", {
            mode: "forEach",
            source: "{{ $trigger.payload.items }}",
            onItemError: "continue-with-null",
          }),
          n("ordinary", ONCE, {}, { parentId: "loop" }),
          n("gate", PROBE, {}, { parentId: "loop" }),
          n("after"),
        ],
        ["start>loop", "loop>after"]
      ),
      trigger,
    }
  }

  it("is asked although the same round of a loop already failed on its own", async () => {
    const input = { ...inLoop(askHuman), runId: "run_loop_asks" }
    expect((await runWorkflow(input)).status).toBe("waiting")
    expect(ran).not.toContain("after")
    expect(timesRan("gate")).toBe(1)
    const resumed = await runWorkflow(input)
    expect(resumed.status).toBe("succeeded")
    // The first round's failure stands: that step said it must not run again.
    expect(timesRan("ordinary")).toBe(2)
    const { items } = (await readStepResults("run_loop_asks")).loop.output as { items: unknown[] }
    expect(items).toEqual([null, null])
  })

  it("stops the loop when the budget is spent beside a failed step", async () => {
    const result = await runWorkflow(inLoop(() => new RunBudgetError("budget_exhausted")))
    expect(result.status).toBe("failed")
    expect(ran).not.toContain("after")
    expect(timesRan("gate")).toBe(1)
  })
})

describe("whether a failed run may be repeated as a whole", () => {
  const beside = (kind: WorkflowNodeKind) =>
    wf([start, n("write", kind), n("bad")], ["start>bad", "start>write"])
  const failingBeside = (write: (ctx: StepExecutionContext) => Promise<unknown>) => {
    probe = async (ctx) => {
      if (ctx.stepId === "write") return write(ctx)
      await sleep(30)
      throw new Error("temporary")
    }
  }

  it("is no when a step beside the failed one never stopped", async () => {
    failingBeside(() => sleep(150))
    expect((await runWorkflow({ workflow: beside(PROBE), trigger })).error).toMatchObject({
      code: "step_outcome_unknown",
      retryable: false,
    })
  })

  it("is no when a step beside it did its work and the log does not say so", async () => {
    failingBeside(async () => "written")
    refuseCompletionOf("write")
    expect((await runWorkflow({ workflow: beside(PROBE), trigger })).error).toMatchObject({
      code: "step_completion_unrecorded",
      retryable: false,
    })
  })

  it.each([
    [PROBE, undefined],
    [ONCE, false],
  ])("follows what %s says when it was cut off", async (kind, retryable) => {
    failingBeside(
      (ctx) =>
        new Promise((_, reject) =>
          ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))
        )
    )
    const { error } = await runWorkflow({ workflow: beside(kind), trigger })
    expect(error).toMatchObject({ nodeId: "bad", message: "temporary" })
    expect(error?.retryable).toBe(retryable)
  })
})

describe("a race", () => {
  const race = (first: string, second: string) =>
    wf(
      [
        start,
        n(first),
        n(second),
        n("join", "flow.join", { joinPolicy: "race" }),
        n("gate"),
        n("side"),
      ],
      [`start>${first}`, `start>${second}`, "fast>join", "slow>join", "join>gate", "slow>side"]
    )

  it.each([
    ["slow", "fast"],
    ["fast", "slow"],
  ])("keeps the branch it dropped dropped when the run goes on (%s first)", async (a, b) => {
    __setStopConfirmGraceMsForTesting(200)
    probe = async (ctx) => {
      if (ctx.stepId === "slow") await sleep(60)
      if (ctx.stepId === "gate" && timesRan("gate") === 1) {
        await sleep(100)
        throw askHuman()
      }
      return ctx.stepId
    }
    const input = { workflow: race(a, b), trigger, runId: "run_race" }
    expect((await runWorkflow(input)).status).toBe("waiting")
    // The loser finished while it was being stopped.
    expect(await stepsWith("run_race", "step_completed")).toContain("slow")
    const resumed = await runWorkflow(input)
    expect(resumed.status).toBe("succeeded")
    expect(ran).not.toContain("side")
    expect(timesRan("slow")).toBe(1)
    expect((await readStepResults("run_race")).join.output).toMatchObject({
      gathered: { fast: "fast" },
    })
  })

  it("is settled by the log alone when the process died before it noted the losers", async () => {
    __setStopConfirmGraceMsForTesting(200)
    probe = async (ctx) => {
      if (ctx.stepId === "slow") await sleep(60)
      return ctx.stepId
    }
    const workflow = race("slow", "fast")
    await runWorkflow({ workflow, trigger, runId: "run_dead" })
    await getDb()
      .workflowRunEvents.where("runId")
      .equals("run_dead")
      .filter(
        (event) =>
          event.type === "step_skipped" ||
          event.type === "run_completed" ||
          event.stepId === "join" ||
          event.stepId === "gate"
      )
      .delete()
    await getDb().workflowRuns.update("run_dead", { status: "running", completedAt: undefined })
    expect((await runWorkflow({ workflow, trigger, runId: "run_dead" })).status).toBe("succeeded")
    expect(ran).not.toContain("side")
  })

  it("reports a loser that did its work and could not be recorded", async () => {
    __setStopConfirmGraceMsForTesting(200)
    probe = async (ctx) => {
      if (ctx.stepId === "slow") await sleep(40)
      return ctx.stepId
    }
    refuseCompletionOf("slow")
    expect((await runWorkflow({ workflow: race("fast", "slow"), trigger })).error).toMatchObject({
      nodeId: "slow",
      code: "step_completion_unrecorded",
    })
  })

  it("goes on without a loser that would not stop", async () => {
    probe = async (ctx) => {
      if (ctx.stepId === "slow") await sleep(150)
      return ctx.stepId
    }
    const result = await runWorkflow({ workflow: race("fast", "slow"), trigger })
    expect(result.status).toBe("succeeded")
    expect(ran).not.toContain("side")
  })

  it("is won inside a loop, round by round", async () => {
    __setStopConfirmGraceMsForTesting(200)
    probe = async (ctx) => {
      if (ctx.stepId === "slow") await sleep(40)
      return ctx.stepId
    }
    const inside = { parentId: "loop" }
    const { runId, status } = await runWorkflow({
      workflow: wf(
        [
          start,
          n("loop", "flow.loop", {
            mode: "forEach",
            source: "{{ $trigger.payload.items }}",
            output: "{{ $node['join'].gathered }}",
          }),
          n("slow", PROBE, {}, inside),
          n("fast", PROBE, {}, inside),
          n("join", "flow.join", { joinPolicy: "race" }, inside),
          n("side", PROBE, {}, inside),
        ],
        ["start>loop", "fast>join", "slow>join", "slow>side"]
      ),
      trigger,
    })
    expect(status).toBe("succeeded")
    expect(ran).not.toContain("side")
    expect((await readStepResults(runId)).loop.output).toMatchObject({
      items: [{ fast: "fast" }, { fast: "fast" }],
    })
  })
})

describe("starting again from the step that failed", () => {
  const retryFrom = async (workflow: VisualWorkflow, startStepId: string, seedRunId: string) =>
    runWorkflow({
      workflow,
      trigger,
      startStepId,
      ...(await readSeedHistory({ workflow, startStepId, seedRunId })),
    })

  it("joins only what the first run would have joined", async () => {
    probe = async (ctx) => {
      if (ctx.stepId === "chosen" && timesRan("chosen") === 1) throw new Error("try again")
      return ctx.stepId
    }
    const workflow = wf(
      [
        start,
        n("branch", "flow.branch", { conditions: yes }),
        n("chosen"),
        n("join", "flow.join", { joinPolicy: "all" }),
      ],
      ["start>branch", "branch>chosen:true", "branch>join:false", "chosen>join"]
    )
    const first = await runWorkflow({ workflow, trigger })
    const again = await retryFrom(workflow, "chosen", first.runId)
    const straight = await runWorkflow({ workflow, trigger })
    expect(again.status).toBe("succeeded")
    expect(again.output).toEqual(straight.output)
  })

  it("leaves a handled failure by its error route", async () => {
    probe = async (ctx) => {
      if (ctx.stepId === "broken") throw fatal("no")
      if (ctx.stepId === "repair" && timesRan("repair") === 1) throw new Error("try again")
      return ctx.stepId
    }
    const workflow = wf(
      [start, n("broken"), n("repair"), n("join", "flow.join", { joinPolicy: "all" })],
      ["start>broken", "broken>repair:error", "broken>join", "repair>join"],
      { errorPolicy: "branch" }
    )
    const first = await runWorkflow({ workflow, trigger })
    expect(first.error?.nodeId).toBe("repair")
    const again = await retryFrom(workflow, "repair", first.runId)
    expect(again.output).toMatchObject({ gathered: { repair: "repair" }, upstreamCount: 1 })
  })

  it("runs a step that a reused result still leads to when its other branch is left", async () => {
    probe = async (ctx) => {
      if (ctx.stepId === "flaky" && timesRan("flaky") === 1) throw new Error("try again")
      return ctx.stepId
    }
    const workflow = wf(
      [
        start,
        n("kept"),
        n("flaky"),
        n("branch", "flow.branch", { conditions: yes }),
        n("other"),
        n("end"),
      ],
      ["start>kept", "kept>flaky", "flaky>branch", "branch>other:false", "other>end", "kept>end"],
      { maxConcurrency: 1 }
    )
    const first = await runWorkflow({ workflow, trigger })
    const again = await retryFrom(workflow, "flaky", first.runId)
    expect(again.status).toBe("succeeded")
    expect(await stepsWith(again.runId, "step_completed")).toEqual(["flaky", "branch", "end"])
  })
})
