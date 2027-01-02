/**
 * flow.loop — container sub-canvas execution. Covers the
 * consensus semantics: forEach/times/while modes, explicit output mapping
 * into `items[]`, `$item`/`$loop` reset per iteration, staticData
 * accumulation across iterations, break/continue (innermost only),
 * iteration concurrency under the global gate, and abort mid-iteration.
 */
import "@/lib/workflow/nodes/built-ins"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { runLoopContainer } from "./loop-container"
import { IdempotencyCache, iterationCacheKey } from "./idempotency"
import { createRunLogger, listRunEvents } from "./event-log"
import { RiskGateRejected } from "./risk-gate"
import { NoopSecretResolver } from "./secret-resolver"
import { ConcurrencyGate, __setGlobalRunGateForTesting } from "./run-concurrency-gate"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowEdge,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import type { WorkflowHookRun } from "@cognia/plugin-contract/types/plugin/plugin-hooks"
import type { WorkflowExecutionBinding } from "@cognia/plugin-contract/types/workflow/deployment"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  __setGlobalRunGateForTesting(null)
})
afterAll(dbFixture.dispose)

afterEach(() => __setGlobalRunGateForTesting(null))

const trigger: TriggerEvent = {
  workflowId: "wf",
  kind: "trigger.manual",
  payload: { items: ["a", "b", "c"], n: 2, pairs: ["x", "y"], five: ["a", "b", "c", "d", "e"] },
  originAt: 1,
}

function node(
  id: string,
  type: WorkflowNode["type"],
  params: Record<string, unknown>,
  parentId?: string,
  typeVersion = 1
): WorkflowNode {
  return {
    id,
    type,
    typeVersion,
    ...(parentId ? { parentId } : {}),
    position: { x: 0, y: 0 },
    data: { label: id, params },
  }
}

function loopWorkflow(
  loopParams: Record<string, unknown>,
  children: WorkflowNode[],
  childEdges: WorkflowEdge[] = []
): { workflow: VisualWorkflow; loopNode: WorkflowNode } {
  const loopNode = node("loop1", "flow.loop", loopParams, undefined, 2)
  const workflow: VisualWorkflow = {
    id: "wf",
    schemaVersion: 2,
    name: "loop test",
    createdAt: 0,
    updatedAt: 0,
    nodes: [loopNode, ...children],
    edges: childEdges,
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  }
  return { workflow, loopNode }
}

async function run(
  workflow: VisualWorkflow,
  loopNode: WorkflowNode,
  opts: {
    upstream?: Record<string, unknown>
    inputs?: Record<string, unknown>
    signal?: AbortSignal
    cache?: IdempotencyCache
    runId?: string
    executionBinding?: WorkflowExecutionBinding
    traceId?: string
    lineage?: Parameters<typeof runLoopContainer>[0]["lineage"]
    securityContext?: Parameters<typeof runLoopContainer>[0]["securityContext"]
    triggeredBy?: Parameters<typeof runLoopContainer>[0]["triggeredBy"]
    origin?: Parameters<typeof runLoopContainer>[0]["origin"]
    approvedApprovalIds?: ReadonlySet<string>
  } = {}
) {
  const runId = opts.runId ?? "run_loop_test"
  return runLoopContainer({
    workflow,
    node: loopNode,
    trigger,
    upstream: opts.upstream ?? {},
    inputs: opts.inputs ?? opts.upstream ?? {},
    runId,
    signal: opts.signal ?? new AbortController().signal,
    cache: opts.cache ?? new IdempotencyCache(),
    retryPolicy: workflow.settings.retryDefaults,
    secretResolver: NoopSecretResolver,
    logger: createRunLogger(runId),
    executionBinding: opts.executionBinding,
    traceId: opts.traceId,
    lineage: opts.lineage,
    securityContext: opts.securityContext,
    ...(opts.triggeredBy ? { triggeredBy: opts.triggeredBy } : {}),
    ...(opts.origin ? { origin: opts.origin } : {}),
    approvedApprovalIds: opts.approvedApprovalIds ?? new Set(),
    hookRun: { runId, attempt: 1 },
  })
}

describe("plugin node hooks", () => {
  /** Every node hook the run fired, as `event node source rounds`. */
  function recordNodeHooks() {
    const hooks = getPluginEventHooks()
    const events: string[] = []
    const add = (event: string, nodeId: string, hookRun: WorkflowHookRun) =>
      events.push(
        [
          event,
          nodeId,
          hookRun.source,
          (hookRun.iterations ?? []).map((round) => `${round.loopId}#${round.index}`).join("/"),
        ].join(" ")
      )
    jest
      .spyOn(hooks, "dispatchWorkflowNodeStart")
      .mockImplementation((_wf, id, _type, hookRun) => void add("start", id, hookRun))
    jest
      .spyOn(hooks, "dispatchWorkflowNodeComplete")
      .mockImplementation((_wf, id, _type, _output, hookRun) => void add("done", id, hookRun))
    jest
      .spyOn(hooks, "dispatchWorkflowNodeError")
      .mockImplementation((_wf, id, _error, hookRun) => void add("error", id, hookRun))
    return events
  }
  afterEach(() => jest.restoreAllMocks())

  it("report each step of each round, and a restored step as a replay", async () => {
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 1 }, [
      node("inner", "flow.loop", { mode: "times", times: 2 }, "loop1", 2),
      node("step", "flow.set", { variable: "v", value: 1 }, "inner"),
    ])
    const events = recordNodeHooks()
    const cache = new IdempotencyCache()
    cache.set(`loop1#0#${iterationCacheKey("inner", 1, "step")}`, { variable: "v", value: 1 })
    await run(workflow, loopNode, { cache })
    expect(events).toEqual([
      "start inner native loop1#0",
      "start step native loop1#0/inner#0",
      "done step native loop1#0/inner#0",
      "start step replay loop1#0/inner#1",
      "done step replay loop1#0/inner#1",
      "done inner native loop1#0",
    ])
  })

  it("report the step that failed and the loop it failed", async () => {
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 1 }, [
      node("inner", "flow.loop", { mode: "times", times: 1 }, "loop1", 2),
      node("step", "acme.missing" as never, {}, "inner"),
    ])
    const events = recordNodeHooks()
    await expect(run(workflow, loopNode)).rejects.toThrow()
    expect(events).toEqual([
      "start inner native loop1#0",
      "start step native loop1#0/inner#0",
      "error step native loop1#0/inner#0",
      "error inner native loop1#0",
    ])
  })
})

describe("forEach mode", () => {
  it("iterates the source array once per element", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['body'].value }}",
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect(result.output).toMatchObject({ count: 3 })
  })

  it("threads the formal execution binding into every child iteration", async () => {
    const contexts: Array<{
      iteration?: unknown
      executionBinding?: unknown
      traceId?: string
      lineage?: unknown
      securityContext?: unknown
    }> = []
    registerNodeExecutor({
      kind: "testplugin.capturebinding" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        contexts.push({
          iteration: ctx.iteration,
          executionBinding: ctx.executionBinding,
          traceId: ctx.traceId,
          lineage: ctx.lineage,
          securityContext: ctx.securityContext,
        })
        return { output: null }
      },
    })
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 2 }, [
      node("capture", "testplugin.capturebinding" as never, {}, "loop1"),
    ])
    const executionBinding: WorkflowExecutionBinding = {
      versionId: "wfv_parent_1",
      deploymentId: "wfd_parent",
      deploymentRevision: 4,
      entrypoint: "http",
      caller: "test",
      dependencyLock: { workflows: {}, indexes: {} },
    }

    const lineage = { rootRunId: "root-1", parentRunId: "parent-1" }
    const securityContext = {
      piiEgressRequired: true,
      sourceTriggerKind: "trigger.connector.inbound" as const,
    }
    await run(workflow, loopNode, {
      executionBinding,
      traceId: "trace-1",
      lineage,
      securityContext,
    })

    expect(contexts).toEqual([
      {
        iteration: { loopId: "loop1", iterationIndex: 0 },
        executionBinding,
        traceId: "trace-1",
        lineage,
        securityContext,
      },
      {
        iteration: { loopId: "loop1", iterationIndex: 1 },
        executionBinding,
        traceId: "trace-1",
        lineage,
        securityContext,
      },
    ])
  })
})

describe("output mapping + $item/$loop scope", () => {
  it("pushes the resolved output expression into items[] each iteration", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['body'].value }}",
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual(["a", "b", "c"])
  })

  it("falls back to the iteration index when no output expression is set", async () => {
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 3 }, [
      node("body", "flow.set", { variable: "v", value: "x" }, "loop1"),
    ])
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual([0, 1, 2])
  })

  it("exposes $loop.index / $loop.isFirst / $loop.isLast to the body", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['body'].value }}",
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $loop.index }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual([0, 1, 2])
  })
})

describe("times / while modes", () => {
  it("times mode supports expression counts", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "times", times: "{{ $trigger.payload.n }}" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode, {})
    expect((result.output as { count: number }).count).toBe(2)
  })

  it("while mode with an initially-falsy condition runs zero iterations", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "{{ $static.go }}", maxIterations: 10 },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number; items: unknown[] }).count).toBe(0)
    expect((result.output as { items: unknown[] }).items).toEqual([])
  })

  it("while mode condition can be turned off by the body via $static", async () => {
    // Seed $static.go = "yes" via initial staticData on the workflow; the body
    // overwrites it with "" on the first round so round 2 never starts.
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "{{ $static.go }}", maxIterations: 10 },
      [node("body", "flow.set", { variable: "go", value: "" }, "loop1")]
    )
    workflow.staticData = { go: "yes" }
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(1)
  })

  describe("says why it ran no more rounds", () => {
    const body = (params: Record<string, unknown> = {}) =>
      node("body", "flow.set", { variable: "v", value: "x", ...params }, "loop1")
    const endOf = async (
      params: Record<string, unknown>,
      children = [body()],
      edges: WorkflowEdge[] = []
    ) => {
      const { workflow, loopNode } = loopWorkflow(params, children, edges)
      return (await run(workflow, loopNode)).output
    }
    const each = { mode: "forEach", source: "{{ $trigger.payload.items }}" }

    it("when the source was used up, or cut short by the limit", async () => {
      expect(await endOf(each)).toMatchObject({ count: 3, endedBy: "completed", total: 3 })
      expect(await endOf({ ...each, maxIterations: 3 })).toMatchObject({ endedBy: "completed" })
      expect(await endOf({ ...each, maxIterations: 2 })).toMatchObject({
        count: 2,
        endedBy: "max-iterations",
        total: 3,
      })
      expect(await endOf({ mode: "times", times: 4, maxIterations: 1 })).toMatchObject({
        count: 1,
        endedBy: "max-iterations",
        total: 4,
      })
      const logs = await listRunEvents("run_loop_test", "run_log")
      expect(logs.map((event) => (event.payload as { message: string }).message)).toContain(
        "Loop loop1 stopped at its limit of 2 rounds"
      )
    })

    it.each(["pre", "post"])(
      "when a condition (%s) turned false exactly at the limit",
      async (t) => {
        const until = (value: string) =>
          endOf(
            {
              mode: "while",
              whileExpression: "{{ $static.go }}",
              conditionTiming: t,
              maxIterations: 1,
            },
            [node("first", "flow.set", { variable: "go", value }, "loop1")]
          )
        if (t === "post") {
          expect(await until("")).toMatchObject({ count: 1, endedBy: "completed" })
          expect(await until("yes")).toMatchObject({ count: 1, endedBy: "max-iterations" })
        } else {
          expect(await until("yes")).toMatchObject({ count: 0, endedBy: "completed" })
        }
      }
    )

    it("when a step broke out or a failed item did", async () => {
      registerNodeExecutor({
        kind: "action.test.loop-end-fails" as never,
        typeVersion: 1,
        execute: async () => {
          throw Object.assign(new Error("no"), { retryable: false })
        },
      })
      expect(await endOf(each, [node("out", "flow.break", {}, "loop1")])).toMatchObject({
        endedBy: "break",
      })
      const fails = node("body", "action.test.loop-end-fails" as never, {}, "loop1")
      for (const iterationConcurrency of [1, 3]) {
        expect(
          await endOf({ ...each, onItemError: "break", iterationConcurrency }, [fails])
        ).toMatchObject({ endedBy: "item-error" })
      }
    })
  })

  it("while mode honors maxIterations as a hard stop", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "always", maxIterations: 5 },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(5)
  })
})

describe("staticData accumulation", () => {
  it("flow.set writes accumulate across iterations and survive into the output", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $static.last }}",
      },
      [node("body", "flow.set", { variable: "last", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as { items: unknown[]; staticData: Record<string, unknown> }
    expect(out.items).toEqual(["a", "b", "c"])
    expect(out.staticData.last).toBe("c")
  })
})

describe("break / continue", () => {
  it("flow.break stops the loop after the current iteration", async () => {
    // Body: branch on $loop.index >= 1 → break; else set.
    const children = [
      node(
        "br",
        "flow.branch",
        {
          conditions: {
            combinator: "all",
            conditions: [{ left: "{{ $loop.index }}", operator: "gte", right: "1" }],
          },
        },
        "loop1",
        2
      ),
      node("stop", "flow.break", {}, "loop1"),
      node("work", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1"),
    ]
    const edges: WorkflowEdge[] = [
      { id: "e1", source: "br", sourceHandle: "true", target: "stop" },
      { id: "e2", source: "br", sourceHandle: "false", target: "work" },
    ]
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['work'].value }}",
      },
      children,
      edges
    )
    const result = await run(workflow, loopNode)
    const out = result.output as { items: unknown[]; count: number }
    // Iteration 0 completes ("a"); iteration 1 enters, hits break (no item),
    // and the loop ends — iteration 2 never starts.
    expect(out.items).toEqual(["a"])
    expect(out.count).toBe(2)
  })

  it("flow.continue skips the rest of the iteration without ending the loop", async () => {
    const children = [
      node(
        "br",
        "flow.branch",
        {
          conditions: {
            combinator: "all",
            conditions: [{ left: "{{ $item }}", operator: "eq", right: "b" }],
          },
        },
        "loop1",
        2
      ),
      node("skip", "flow.continue", {}, "loop1"),
      node("work", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1"),
    ]
    const edges: WorkflowEdge[] = [
      { id: "e1", source: "br", sourceHandle: "true", target: "skip" },
      { id: "e2", source: "br", sourceHandle: "false", target: "work" },
    ]
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['work'].value }}",
      },
      children,
      edges
    )
    const result = await run(workflow, loopNode)
    const out = result.output as { items: unknown[]; count: number }
    // "b" was skipped — no item pushed for it; loop still visits "c".
    expect(out.items).toEqual(["a", "c"])
    expect(out.count).toBe(3)
  })
})

describe("iteration concurrency", () => {
  it("runs forEach iterations in parallel up to iterationConcurrency", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $item }}",
        iterationConcurrency: 4,
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    // Order of items[] stays source-ordered even with parallel iterations.
    expect((result.output as { items: unknown[] }).items).toEqual(["a", "b", "c"])
  })

  it("caps work by the global gate even when iterationConcurrency is larger", async () => {
    __setGlobalRunGateForTesting(new ConcurrencyGate(1))
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $item }}",
        iterationConcurrency: 8,
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual(["a", "b", "c"])
  })
})

describe("failure / abort / cache", () => {
  it("a failing child fails the container", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}" },
      // flow.set with empty variable name throws.
      [node("body", "flow.set", { variable: "  ", value: "x" }, "loop1")]
    )
    await expect(run(workflow, loopNode)).rejects.toThrow(/variableName|non-empty/)
  })

  it("per-node onError=continue inside the body keeps the iteration alive", async () => {
    registerNodeExecutor({
      kind: "data.loopfail" as never,
      typeVersion: 1,
      execute: async () => {
        throw new Error("body boom")
      },
    })
    const failing = node("bad", "data.loopfail" as never, {}, "loop1")
    failing.data.errorHandling = { onError: "continue" }
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['after'].value }}",
      },
      [
        failing,
        node("after", "flow.set", { variable: "v", value: "{{ $node['bad'].error }}" }, "loop1"),
      ],
      [{ id: "be1", source: "bad", target: "after" }]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as { items: unknown[]; count: number }
    // Every iteration completed; downstream saw the error-shaped output.
    expect(out.count).toBe(3)
    expect(out.items).toEqual(["body boom", "body boom", "body boom"])
  })

  it("per-node onError=defaultValue inside the body substitutes the output", async () => {
    registerNodeExecutor({
      kind: "data.loopfail2" as never,
      typeVersion: 1,
      execute: async () => {
        throw new Error("nope")
      },
    })
    const failing = node("bad", "data.loopfail2" as never, {}, "loop1")
    failing.data.errorHandling = { onError: "defaultValue", defaultValue: { value: "fallback" } }
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['bad'].value }}",
      },
      [failing]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual([
      "fallback",
      "fallback",
      "fallback",
    ])
  })

  it("rejects a non-array forEach source with a clear error", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.missing }}" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    await expect(run(workflow, loopNode)).rejects.toThrow(/array/i)
  })

  it("aborts between iterations when the signal fires", async () => {
    const ac = new AbortController()
    ac.abort()
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    await expect(run(workflow, loopNode, { signal: ac.signal })).rejects.toThrow(/abort/i)
  })

  it("container cache-hits when the whole loop already completed", async () => {
    const cache = new IdempotencyCache()
    cache.set("loop1", { items: ["cached"], count: 1 })
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode, { cache })
    expect(result.fromCache).toBe(true)
    expect((result.output as { items: unknown[] }).items).toEqual(["cached"])
  })

  it("resumes mid-loop: completed iterations replay from the cache", async () => {
    const cache = new IdempotencyCache()
    // Iteration 0's body already completed before the crash.
    cache.set(iterationCacheKey("loop1", 0, "body"), { variable: "v", value: "seeded" })
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['body'].value }}",
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode, { cache })
    const out = result.output as { items: unknown[] }
    expect(out.items).toEqual(["seeded", "b", "c"])
  })
})

describe("edge cases", () => {
  it("rejects a non-numeric times value", async () => {
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: "not-a-number" }, [
      node("body", "flow.set", { variable: "v", value: "x" }, "loop1"),
    ])
    await expect(run(workflow, loopNode)).rejects.toThrow(/non-negative number/)
  })

  it("reports the resolved type when forEach source is not an array", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.n }}" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    await expect(run(workflow, loopNode)).rejects.toThrow(/got number/)
  })

  it("skips disabled children (and their downstream) inside the body", async () => {
    const disabled = node("dead", "flow.set", { variable: "x", value: "1" }, "loop1")
    disabled.data.disabled = true
    const after = node("after", "flow.set", { variable: "y", value: "2" }, "loop1")
    const live = node("live", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        output: "{{ $node['live'].value }}",
      },
      [disabled, after, live],
      [{ id: "e1", source: "dead", target: "after" }]
    )
    const runId = "run_loop_disabled"
    const result = await run(workflow, loopNode, { runId })
    expect((result.output as { items: unknown[] }).items).toEqual(["a", "b", "c"])
    const steps = (await listRunEvents(runId)).map((e) => e.stepId)
    expect(steps).toContain("live")
    expect(steps).not.toContain("dead")
    expect(steps).not.toContain("after")
  })

  it.each([
    ["the detour", "x", ["if", "extra", "merge"]],
    ["the direct way", "", ["if", "merge"]],
  ])("runs the body step both ways lead to after taking %s", async (_way, left, ran) => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "times", times: 1, output: "{{ $node['merge'].gathered }}" },
      [
        node(
          "if",
          "flow.branch",
          { conditions: { combinator: "all", conditions: [{ left, operator: "truthy" }] } },
          "loop1",
          2
        ),
        node("extra", "flow.set", { variable: "x", value: "1" }, "loop1"),
        node("merge", "flow.join", { joinPolicy: "all" }, "loop1"),
      ],
      [
        { id: "e1", source: "if", target: "extra", sourceHandle: "true" },
        { id: "e2", source: "extra", target: "merge" },
        { id: "e3", source: "if", target: "merge", sourceHandle: "false" },
      ]
    )
    const runId = `run_loop_rejoin_${ran.length}`
    const result = await run(workflow, loopNode, { runId })
    expect(
      (await listRunEvents(runId))
        .filter((e) => e.type === "step_completed" && e.stepId !== "loop1")
        .map((e) => e.stepId)
    ).toEqual(ran)
    const [gathered] = (result.output as { items: Record<string, unknown>[] }).items
    // Only the way that was taken reached the merge, next to the loop's own scope.
    expect(Object.keys(gathered).filter((key) => !key.startsWith("$"))).toEqual([ran.at(-2)])
  })

  it("while mode defaults its max to 1000 when unset (falsy condition exits immediately)", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "{{ $static.never }}" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(0)
  })

  it("a failing child fails the container under parallel iterations too", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        iterationConcurrency: 3,
      },
      [node("body", "flow.set", { variable: "  ", value: "x" }, "loop1")]
    )
    await expect(run(workflow, loopNode)).rejects.toThrow(/variableName|non-empty/)
  })

  it("reports null sources distinctly", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.nul }}" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    await expect(
      runLoopContainer({
        workflow,
        node: loopNode,
        trigger: { ...trigger, payload: { nul: null } },
        upstream: {},
        inputs: {},
        runId: "run_null",
        signal: new AbortController().signal,
        cache: new IdempotencyCache(),
        retryPolicy: workflow.settings.retryDefaults,
        secretResolver: NoopSecretResolver,
        logger: createRunLogger("run_null"),
        hookRun: { runId: "run_null", attempt: 1 },
        approvedApprovalIds: new Set(),
      })
    ).rejects.toThrow(/got null/)
  })

  it("a nested container cache-hits per outer iteration via the prefixed cache", async () => {
    const inner = node("inner", "flow.loop", { mode: "times", times: 2 }, "loop1", 2)
    const innerBody = node("ib", "flow.set", { variable: "q", value: "x" }, "inner")
    const cache = new IdempotencyCache()
    // Outer iteration 0's inner container completed before the crash.
    cache.set("loop1#0#inner", { items: ["pre"], count: 99, staticData: {} })
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.pairs }}",
        output: "{{ $node['inner'].count }}",
      },
      [inner, innerBody]
    )
    const result = await run(workflow, loopNode, { cache })
    expect((result.output as { items: unknown[] }).items).toEqual([99, 2])
  })

  it("a loop node without params fails cleanly (default forEach, empty source)", async () => {
    const loopNode = node(
      "loop1",
      "flow.loop",
      undefined as unknown as Record<string, unknown>,
      undefined,
      2
    )
    loopNode.data = { label: "loop1", params: undefined as unknown as Record<string, unknown> }
    const workflow: VisualWorkflow = {
      id: "wf",
      schemaVersion: 2,
      name: "t",
      createdAt: 0,
      updatedAt: 0,
      nodes: [loopNode, node("body", "flow.set", { variable: "v", value: "x" }, "loop1")],
      edges: [],
      settings: {
        errorPolicy: "stop",
        timeoutMs: 60_000,
        concurrency: 1,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      },
    }
    await expect(run(workflow, loopNode)).rejects.toThrow(/array/i)
  })

  it("break works inside a while loop", async () => {
    const children = [node("stop", "flow.break", {}, "loop1")]
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "yes", maxIterations: 50 },
      children
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(1)
  })

  it("break under parallel iterations stops launching new ones", async () => {
    const children = [node("stop", "flow.break", {}, "loop1")]
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}", iterationConcurrency: 2 },
      children
    )
    const result = await run(workflow, loopNode)
    // With concurrency 2 the first window (0,1) may both enter before the
    // break lands; iteration 2 must never start.
    expect((result.output as { count: number }).count).toBeLessThanOrEqual(2)
  })

  it("times mode supports parallel iterations", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "times", times: 3, iterationConcurrency: 2, output: "{{ $loop.index }}" },
      [node("body", "flow.set", { variable: "v", value: "{{ $loop.index }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual([0, 1, 2])
  })

  it("abort fired mid-iteration stops a while loop before the next round", async () => {
    const ac = new AbortController()
    registerNodeExecutor({
      kind: "testplugin.abort" as never,
      typeVersion: 1,
      execute: async () => {
        ac.abort()
        return { output: { done: true } }
      },
    })
    const children = [node("aborter", "testplugin.abort" as never, {}, "loop1")]
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "yes", maxIterations: 50 },
      children
    )
    await expect(run(workflow, loopNode, { signal: ac.signal })).rejects.toThrow(/abort/i)
  })

  it("abort fired mid-iteration stops parallel forEach scheduling", async () => {
    const ac = new AbortController()
    registerNodeExecutor({
      kind: "testplugin.abort2" as never,
      typeVersion: 1,
      execute: async () => {
        ac.abort()
        return { output: { done: true } }
      },
    })
    const children = [node("aborter", "testplugin.abort2" as never, {}, "loop1")]
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}", iterationConcurrency: 2 },
      children
    )
    await expect(run(workflow, loopNode, { signal: ac.signal })).rejects.toThrow(/abort/i)
  })

  it("a body whose deps can never become ready exits the round instead of hanging", async () => {
    // a → b → a forms a cycle inside the body; neither becomes ready. The
    // scheduler detects zero progress and ends the iteration gracefully.
    const children = [
      node("a", "flow.set", { variable: "x", value: "1" }, "loop1"),
      node("b", "flow.set", { variable: "y", value: "2" }, "loop1"),
    ]
    const edges: WorkflowEdge[] = [
      { id: "e1", source: "a", target: "b" },
      { id: "e2", source: "b", target: "a" },
    ]
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 2 }, children, edges)
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(2)
  })

  it("forEach truncates the source at maxIterations", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}", maxIterations: 2 },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(2)
  })
})

describe("do-while (conditionTiming: post)", () => {
  it("runs the body at least once when the condition is initially falsy", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "while",
        whileExpression: "{{ $static.never }}",
        conditionTiming: "post",
        maxIterations: 10,
      },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    // Pre-timing would run 0 iterations (see the existing while test); post
    // enters the body once before the first check.
    expect((result.output as { count: number }).count).toBe(1)
  })

  it("continues while truthy and honors maxIterations as a hard stop", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "always", conditionTiming: "post", maxIterations: 4 },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(4)
  })

  it("stops when the body flips the condition flag (visible to the post-check)", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "{{ $static.go }}", conditionTiming: "post" },
      [node("body", "flow.set", { variable: "go", value: "" }, "loop1")]
    )
    workflow.staticData = { go: "yes" }
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(1)
  })

  it("flow.break exits a post-timed loop immediately", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "always", conditionTiming: "post", maxIterations: 50 },
      [node("stop", "flow.break", {}, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(1)
  })

  it("pre timing stays the default when conditionTiming is omitted", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "while", whileExpression: "{{ $static.never }}", maxIterations: 10 },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { count: number }).count).toBe(0)
  })
})

describe("forEach batching (batchSize)", () => {
  it("exposes $loop.batchIndex per sequential batch", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.five }}",
        batchSize: 2,
        output: "{{ $loop.batchIndex }}",
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as { items: unknown[]; count: number }
    expect(out.items).toEqual([0, 0, 1, 1, 2])
    expect(out.count).toBe(5)
  })

  it("exposes $loop.batchCount across the run", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.five }}",
        batchSize: 2,
        output: "{{ $loop.batchCount }}",
      },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual([3, 3, 3, 3, 3])
  })

  it("keeps $loop.index global (not batch-relative)", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        batchSize: 2,
        output: "{{ $loop.index }}",
      },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual([0, 1, 2])
  })

  it("composes with iterationConcurrency (parallel inside a batch, ordered output)", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.five }}",
        batchSize: 2,
        iterationConcurrency: 2,
        output: "{{ $item }}",
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect((result.output as { items: unknown[] }).items).toEqual(["a", "b", "c", "d", "e"])
  })

  it("a break inside an early batch prevents later batches from starting", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.five }}",
        batchSize: 2,
        iterationConcurrency: 2,
      },
      [node("stop", "flow.break", {}, "loop1")]
    )
    const result = await run(workflow, loopNode)
    // Batch 0 = iterations 0,1 — both may enter before the break lands;
    // batch 1 (iterations 2,3) and batch 2 must never start.
    expect((result.output as { count: number }).count).toBeLessThanOrEqual(2)
  })

  it("resumes mid-batch: completed iterations replay from the cache", async () => {
    const cache = new IdempotencyCache()
    cache.set(iterationCacheKey("loop1", 0, "body"), { variable: "v", value: "seeded" })
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        batchSize: 2,
        output: "{{ $node['body'].value }}",
      },
      [node("body", "flow.set", { variable: "v", value: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode, { cache })
    expect((result.output as { items: unknown[] }).items).toEqual(["seeded", "b", "c"])
  })
})

describe("loop-level error handling (onItemError)", () => {
  beforeAll(() => {
    registerNodeExecutor({
      kind: "testplugin.victimfail" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        const victim = (ctx.params as { victim?: unknown }).victim
        if (victim === "b") throw new Error("victim boom")
        return { output: { ok: victim } }
      },
    })
    registerNodeExecutor({
      kind: "testplugin.notbfail" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        const victim = (ctx.params as { victim?: unknown }).victim
        if (victim !== "b") throw new Error(`boom:${String(victim)}`)
        return { output: { ok: victim } }
      },
    })
  })

  it("remove-failed: omits the failed item, collects errors[], and finishes the loop", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        onItemError: "remove-failed",
        output: "{{ $node['bad'].ok }}",
      },
      [node("bad", "testplugin.victimfail" as never, { victim: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as {
      items: unknown[]
      count: number
      errors?: Array<{ index: number; item?: unknown; error: string }>
    }
    expect(out.items).toEqual(["a", "c"])
    expect(out.count).toBe(3)
    expect(out.errors).toHaveLength(1)
    expect(out.errors?.[0]).toMatchObject({ index: 1, item: "b" })
    expect(out.errors?.[0]?.error).toMatch(/victim boom/)
  })

  it("continue-with-null: preserves the failed source position and records the error", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        onItemError: "continue-with-null",
        output: "{{ $node['bad'].ok }}",
      },
      [node("bad", "testplugin.victimfail" as never, { victim: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as {
      items: unknown[]
      errors?: Array<{ index: number; item?: unknown; error: string }>
    }

    expect(out.items).toEqual(["a", null, "c"])
    expect(out.errors).toEqual([
      expect.objectContaining({ index: 1, item: "b", error: "victim boom" }),
    ])
  })

  it("remove-failed: compacts failed items out of items[]", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        onItemError: "remove-failed",
        output: "{{ $node['bad'].ok }}",
      },
      [node("bad", "testplugin.victimfail" as never, { victim: "{{ $item }}" }, "loop1")]
    )
    await expect(run(workflow, loopNode)).resolves.toMatchObject({
      output: { items: ["a", "c"], count: 3 },
    })
  })

  it("break: stops the loop with partial items and the error recorded", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        onItemError: "break",
        output: "{{ $node['bad'].ok }}",
      },
      [node("bad", "testplugin.victimfail" as never, { victim: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as {
      items: unknown[]
      count: number
      errors?: Array<{ index: number }>
    }
    expect(out.items).toEqual(["a"])
    expect(out.count).toBe(2)
    expect(out.errors).toHaveLength(1)
    expect(out.errors?.[0]?.index).toBe(1)
  })

  it("fail (default): the first error still rejects the container", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}" },
      [node("bad", "testplugin.victimfail" as never, { victim: "{{ $item }}" }, "loop1")]
    )
    await expect(run(workflow, loopNode)).rejects.toThrow(/victim boom/)
  })

  it("child-level onError=continue handles first — container records no error", async () => {
    // NB: per-node error handling only applies to supported kinds
    // (supportsErrorHandling) — use a data.* kind, not testplugin.*.
    registerNodeExecutor({
      kind: "data.victimfail" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        const victim = (ctx.params as { victim?: unknown }).victim
        if (victim === "b") throw new Error("victim boom")
        return { output: { ok: victim } }
      },
    })
    const failing = node("bad", "data.victimfail" as never, { victim: "{{ $item }}" }, "loop1")
    failing.data.errorHandling = { onError: "continue" }
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        onItemError: "remove-failed",
        output: "{{ $loop.index }}",
      },
      [failing]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as { items: unknown[]; count: number; errors?: unknown[] }
    expect(out.count).toBe(3)
    expect(out.items).toEqual([0, 1, 2])
    expect("errors" in out).toBe(false)
  })

  it("remove-failed under parallel iterations keeps errors[] ordered by index", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.items }}",
        onItemError: "remove-failed",
        iterationConcurrency: 3,
        output: "{{ $node['bad'].ok }}",
      },
      [node("bad", "testplugin.notbfail" as never, { victim: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as {
      items: unknown[]
      errors?: Array<{ index: number; error: string }>
    }
    expect(out.items).toEqual(["b"])
    expect(out.errors?.map((e) => e.index)).toEqual([0, 2])
    expect(out.errors?.[0]?.error).toMatch(/boom:a/)
    expect(out.errors?.[1]?.error).toMatch(/boom:c/)
  })

  it("break under parallel iterations drains without rejecting", async () => {
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.five }}",
        onItemError: "break",
        iterationConcurrency: 2,
        output: "{{ $node['bad'].ok }}",
      },
      [node("bad", "testplugin.notbfail" as never, { victim: "{{ $item }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as { count: number; errors?: unknown[] }
    expect(out.count).toBeLessThanOrEqual(2)
    expect(out.errors?.length).toBeGreaterThanOrEqual(1)
  })

  it("remove-failed applies to while mode too (iteration error does not end the loop)", async () => {
    registerNodeExecutor({
      kind: "testplugin.idxfail" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        const idx = (ctx.params as { idx?: unknown }).idx
        if (idx === 1) throw new Error("mid boom")
        return { output: { ok: idx } }
      },
    })
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "while",
        whileExpression: "always",
        maxIterations: 3,
        onItemError: "remove-failed",
        output: "{{ $node['bad'].ok }}",
      },
      [node("bad", "testplugin.idxfail" as never, { idx: "{{ $loop.index }}" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    const out = result.output as {
      items: unknown[]
      count: number
      errors?: Array<{ index: number }>
    }
    expect(out.count).toBe(3)
    expect(out.items).toEqual([0, 2])
    expect(out.errors?.map((e) => e.index)).toEqual([1])
  })

  it("success path output carries NO errors key (backward compatible shape)", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "forEach", source: "{{ $trigger.payload.items }}", onItemError: "remove-failed" },
      [node("body", "flow.set", { variable: "v", value: "x" }, "loop1")]
    )
    const result = await run(workflow, loopNode)
    expect("errors" in (result.output as Record<string, unknown>)).toBe(false)
  })
})

describe("nested loops", () => {
  it("an inner loop container runs per outer iteration; break affects the inner only", async () => {
    // outer forEach over [x, y]; inner times 2 with its own body.
    const inner = node(
      "inner",
      "flow.loop",
      { mode: "times", times: 2, output: "{{ $loop.index }}" },
      "loop1",
      2
    )
    const innerBody = node("ib", "flow.set", { variable: "q", value: "{{ $loop.index }}" }, "inner")
    const { workflow, loopNode } = loopWorkflow(
      {
        mode: "forEach",
        source: "{{ $trigger.payload.pairs }}",
        output: "{{ $node['inner'].count }}",
      },
      [inner, innerBody]
    )
    const result = await run(workflow, loopNode, {})
    const out = result.output as { items: unknown[] }
    expect(out.items).toEqual([2, 2])
  })
})

describe("what belongs to a loop's body", () => {
  it("runs what a visual group inside the loop holds, and never the group", async () => {
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 2 }, [
      node("frame", "annotation.group", {}, "loop1", 2),
      node("note", "annotation.note", { text: "why" }, "frame"),
      node("framed", "flow.set", { variable: "v", value: "1" }, "frame"),
    ])
    const runId = "run_loop_group"
    await run(workflow, loopNode, { runId })
    const completed = (await listRunEvents(runId)).filter((e) => e.type === "step_completed")
    expect(completed.map((e) => e.stepId)).toEqual(["framed", "framed", "loop1"])
  })

  it("allocates no more rounds than it may run", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "times", times: 2 ** 32, maxIterations: 1 },
      [node("body", "flow.set", { variable: "v", value: "1" }, "loop1")]
    )
    expect((await run(workflow, loopNode)).output).toMatchObject({ count: 1 })
  })

  it("fails a round whose join gave up on a branch", async () => {
    registerNodeExecutor({
      kind: "action.test.slow-branch" as never,
      typeVersion: 1,
      execute: () => new Promise((resolve) => setTimeout(() => resolve({ output: 1 }), 150)),
    })
    const { workflow, loopNode } = loopWorkflow(
      { mode: "times", times: 1 },
      [
        node("fast", "flow.set", { variable: "v", value: "1" }, "loop1"),
        node("slow", "action.test.slow-branch" as never, {}, "loop1"),
        node("join", "flow.join", { timeoutMs: 20 }, "loop1"),
      ],
      [
        { id: "e1", source: "fast", target: "join" },
        { id: "e2", source: "slow", target: "join" },
      ]
    )
    await expect(run(workflow, loopNode)).rejects.toThrow(/Join join waited 20ms.*slow/)
  })
})

describe("per-iteration identity, gating and routing replay", () => {
  it("gives every iteration's step its own execution key", async () => {
    const keys: Array<string | undefined> = []
    registerNodeExecutor({
      kind: "data.keyprobe" as never,
      typeVersion: 1,
      execute: async (ctx) => {
        keys.push(ctx.stepKey)
        return { output: ctx.stepKey }
      },
    })
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 2 }, [
      node("body", "data.keyprobe" as never, {}, "loop1"),
    ])
    await run(workflow, loopNode)
    // An approval or checkpoint keyed on `stepKey ?? stepId` is per item.
    expect(keys).toEqual([
      iterationCacheKey("loop1", 0, "body"),
      iterationCacheKey("loop1", 1, "body"),
    ])
  })

  it("applies the risk gate to loop-body nodes, failing closed with nobody watching", async () => {
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 1 }, [
      node("risky", "action.desktop.performAction", {}, "loop1"),
    ])
    workflow.settings.riskGating = true
    await expect(
      run(workflow, loopNode, { triggeredBy: { source: "trigger" } })
    ).rejects.toBeInstanceOf(RiskGateRejected)
  })

  it("asks nobody in the loop of a run that a schedule's run started", async () => {
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 1 }, [
      node("risky", "action.desktop.performAction", {}, "loop1"),
    ])
    workflow.settings.riskGating = true
    await expect(run(workflow, loopNode, { origin: { attended: false } })).rejects.toBeInstanceOf(
      RiskGateRejected
    )
  })

  it("gives every body step the directory of the run", async () => {
    const kind = "action.test.loop-place" as never
    const seen: unknown[] = []
    registerNodeExecutor({
      kind,
      typeVersion: 1,
      execute: async (ctx) => {
        seen.push(ctx.origin)
        return { output: null }
      },
    })
    const { workflow, loopNode } = loopWorkflow({ mode: "times", times: 2 }, [
      node("body", kind, {}, "loop1"),
    ])
    const origin = { attended: true, workspaceRoot: "/worktrees/task" }
    await run(workflow, loopNode, { origin })
    expect(seen).toEqual([origin, origin])
  })

  it("does not run a body step's error branch when that step succeeds", async () => {
    const { workflow, loopNode } = loopWorkflow(
      { mode: "times", times: 1 },
      [
        {
          ...node("works", "data.template", { template: "t" }, "loop1"),
          data: {
            label: "works",
            params: { template: "t" },
            errorHandling: { onError: "errorBranch" as const },
          },
        },
        node("ok", "flow.set", { variable: "v", value: "ok" }, "loop1"),
        node("handled", "flow.set", { variable: "v", value: "handled" }, "loop1"),
      ],
      [
        { id: "e_ok", source: "works", target: "ok" },
        { id: "e_err", source: "works", target: "handled", sourceHandle: "error" },
      ]
    )
    const runId = "run_loop_success_route"
    await run(workflow, loopNode, { runId })
    expect(
      (await listRunEvents(runId)).filter((e) => e.type === "step_completed").map((e) => e.stepId)
    ).toEqual(expect.arrayContaining(["works", "ok"]))
    expect((await listRunEvents(runId)).some((e) => e.stepId === "handled")).toBe(false)
  })

  it("records a body error-branch failure with its route and replays it without re-running", async () => {
    let failures = 0
    registerNodeExecutor({
      kind: "action.test.loop-fails" as never,
      typeVersion: 1,
      execute: async () => {
        failures += 1
        throw Object.assign(new Error("boom"), { retryable: false })
      },
    })
    const fails = {
      ...node("fails", "action.test.loop-fails" as never, {}, "loop1"),
      data: { label: "fails", params: {}, errorHandling: { onError: "errorBranch" as const } },
    }
    const { workflow, loopNode } = loopWorkflow(
      { mode: "times", times: 1 },
      [
        fails,
        node("ok", "flow.set", { variable: "v", value: "ok" }, "loop1"),
        node("handled", "flow.set", { variable: "v", value: "handled" }, "loop1"),
      ],
      [
        { id: "e_ok", source: "fails", target: "ok" },
        { id: "e_err", source: "fails", target: "handled", sourceHandle: "error" },
      ]
    )
    const runId = "run_loop_route"
    await run(workflow, loopNode, { runId })
    expect(failures).toBe(1)
    const recorded = (await listRunEvents(runId)).find(
      (event) => event.type === "step_completed" && event.stepId === "fails"
    )
    expect(recorded?.payload).toMatchObject({
      route: "error",
      cacheKey: iterationCacheKey("loop1", 0, "fails"),
    })

    // Re-entry: only the body's own completions are known (the container did
    // not finish). The failure is replayed with its route, not re-executed.
    const cache = new IdempotencyCache()
    cache.set(iterationCacheKey("loop1", 0, "fails"), { failed: true }, { route: "error" })
    const replayRunId = "run_loop_route_replay"
    await run(workflow, loopNode, { runId: replayRunId, cache })
    expect(failures).toBe(1)
    const replayed = (await listRunEvents(replayRunId))
      .filter((event) => event.type === "step_completed")
      .map((event) => event.stepId)
    expect(replayed).toContain("handled")
    expect(replayed).not.toContain("ok")
  })
})
