/**
 * @jest-environment jsdom
 */
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  resolveStepRetryPolicy,
  runStep,
  executeWorkflowEgress,
  stepExecutionMetaOf,
  __setStopConfirmGraceMsForTesting,
  type RunStepInput,
} from "./step-executor"
import { StepOutcomeUnknownError } from "./run-stop"
import "@/lib/workflow/nodes/data/flow"
import { getExecutor, registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { IdempotencyCache } from "./idempotency"
import { createRunLogger, listRunEvents } from "./event-log"
import { targetGrantId } from "./target-grants"
import { NoopSecretResolver } from "./secret-resolver"
import { CircuitOpenError, resetCircuitBreaker } from "./circuit-breaker"
import { addPluginCatalogEntry, __resetPluginCatalogForTesting } from "@/lib/workflow/nodes/catalog"
import { workflowVersionDigest } from "@/lib/workflow/versioning/version-snapshot"
import {
  installTeamWorkflowNodes,
  __resetTeamWorkflowNodesForTesting,
  type TeamWorkflowNodes,
} from "@/lib/workflow/nodes/teams/team-runtime-port"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type StepExecutionContext,
  type TriggerEvent,
  type VisualWorkflow,
  type WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"

const branchExecutor = getExecutor("flow.branch", 2)!

const execSpy = jest.fn(async (_ctx: StepExecutionContext) => ({ output: { real: true } }))

// Register once for this isolated module registry. Cast because the test kind
// reuses a real union member but supplies its own spy executor.
registerNodeExecutor({ kind: "data.code", typeVersion: 1, execute: execSpy })

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

beforeEach(async () => {
  await dbFixture.restore()
  execSpy.mockClear()
  resetCircuitBreaker()
  __resetPluginCatalogForTesting()
  // A timed-out attempt gets this long to stop before its outcome is unknown.
  __setStopConfirmGraceMsForTesting(60)
}, 15_000)
afterAll(() => __setStopConfirmGraceMsForTesting(null))

const node: WorkflowNode = {
  id: "n1",
  type: "data.code",
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: "n1", params: { code: "return null" } },
}

function makeWorkflow(pinData?: Record<string, unknown>): VisualWorkflow {
  return {
    id: "wf",
    schemaVersion: 2,
    name: "t",
    createdAt: 0,
    updatedAt: 0,
    nodes: [node],
    edges: [],
    settings: DEFAULT_WORKFLOW_SETTINGS,
    ...(pinData ? { pinData } : {}),
  }
}

const trigger: TriggerEvent = { workflowId: "wf", kind: "trigger.manual", payload: {}, originAt: 0 }

async function buildInput(opts: {
  honorPinData?: boolean
  pinData?: Record<string, unknown>
  iterationMeta?: { loopId: string; iterationIndex: number }
  executionBinding?: RunStepInput["executionBinding"]
  traceId?: string
  lineage?: RunStepInput["lineage"]
  securityContext?: RunStepInput["securityContext"]
}): Promise<RunStepInput> {
  const runId = "run_1"
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const source = await startToolExecutionRun("workflow-step-fixture", {
    localAuthorization:
      LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
  })
  const id = `execution:workflow:${runId}`
  await getDb().executionRuns.put({
    ...source,
    id,
    actingIdentity: { ...source.actingIdentity!, rootRunId: id },
  })
  return {
    workflow: makeWorkflow(opts.pinData),
    node,
    trigger,
    upstream: {},
    runId,
    signal: new AbortController().signal,
    cache: await IdempotencyCache.hydrate(runId),
    retryPolicy: DEFAULT_WORKFLOW_SETTINGS.retryDefaults,
    secretResolver: NoopSecretResolver,
    logger: createRunLogger(runId),
    honorPinData: opts.honorPinData,
    iterationMeta: opts.iterationMeta,
    executionBinding: opts.executionBinding,
    traceId: opts.traceId,
    lineage: opts.lineage,
    securityContext: opts.securityContext,
  }
}

describe("team dispatch automatic retry", () => {
  afterEach(__resetTeamWorkflowNodesForTesting)
  const teamInput = async () => {
    const input = await buildInput({})
    const teamNode: WorkflowNode = {
      ...node,
      type: "action.team.task.dispatch",
      data: {
        label: "dispatch",
        params: { teamId: "t", taskId: "task", title: "task", description: "work" },
      },
    }
    return {
      ...input,
      node: teamNode,
      workflow: { ...input.workflow, nodes: [teamNode] },
      retryPolicy: { attempts: 2, backoff: "fixed" as const, baseMs: 0 },
    }
  }
  it("refuses teammate rotation without proof even after the executor rejected", async () => {
    const execute = jest.fn(async () => {
      throw new Error("connection closed")
    })
    const assertDispatchRetry = jest.fn(async () => {
      throw new Error("stop_unconfirmed")
    })
    installTeamWorkflowNodes(async () => ({ assertDispatchRetry }) as unknown as TeamWorkflowNodes)
    registerNodeExecutor({
      kind: "action.team.task.dispatch",
      typeVersion: 1,
      retryable: true,
      execute,
    })
    await expect(runStep(await teamInput())).rejects.toMatchObject({
      name: "NeedsHumanError",
      needsHuman: true,
      retryable: false,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(assertDispatchRetry).toHaveBeenCalledWith(expect.anything(), true)
  })
  it("does not treat a timeout after abort as settlement", async () => {
    let end!: () => void
    const execute = jest.fn(
      () =>
        new Promise<{ output: unknown }>((resolve) => {
          end = () => resolve({ output: "late" })
        })
    )
    const assertDispatchRetry = jest.fn(async () => undefined)
    installTeamWorkflowNodes(async () => ({ assertDispatchRetry }) as unknown as TeamWorkflowNodes)
    registerNodeExecutor({
      kind: "action.team.task.dispatch",
      typeVersion: 1,
      retryable: true,
      timeoutMs: 5,
      execute,
    })
    await expect(runStep(await teamInput())).rejects.toMatchObject({ name: "NeedsHumanError" })
    expect(assertDispatchRetry).toHaveBeenCalledWith(expect.anything(), false)
    expect(execute).toHaveBeenCalledTimes(1)
    end()
  })
  it("retries after both settlement and the installed task gate pass", async () => {
    const execute = jest
      .fn()
      .mockRejectedValueOnce(new Error("provider unavailable"))
      .mockResolvedValueOnce({ output: "new teammate" })
    const assertDispatchRetry = jest.fn(async () => undefined)
    installTeamWorkflowNodes(async () => ({ assertDispatchRetry }) as unknown as TeamWorkflowNodes)
    registerNodeExecutor({
      kind: "action.team.task.dispatch",
      typeVersion: 1,
      retryable: true,
      execute,
    })
    expect((await runStep(await teamInput())).output).toBe("new teammate")
    expect(execute).toHaveBeenCalledTimes(2)
    expect(assertDispatchRetry).toHaveBeenCalledTimes(1)
  })
})

describe("runStep and what a stopped executor reported", () => {
  const uncertain = Object.assign(new Error("The input may have been delivered"), {
    code: "desktop_action_uncertain",
    retryable: false,
  })
  const slowNode: WorkflowNode = {
    ...node,
    id: "n_slow",
    type: "data.template",
    data: { label: "slow", params: { template: "t" } },
  }
  const stepInput = async (execute: jest.Mock) => {
    registerNodeExecutor({
      kind: "data.template",
      typeVersion: 1,
      timeoutMs: 5,
      execute: execute as never,
    })
    const input = await buildInput({})
    return {
      ...input,
      node: slowNode,
      workflow: { ...input.workflow, nodes: [slowNode] },
      retryPolicy: { attempts: 2, backoff: "fixed" as const, baseMs: 0 },
    }
  }

  it("keeps the report beside the timeout and does not repeat what it forbids", async () => {
    const execute = jest.fn(
      (ctx: { signal: AbortSignal }) =>
        new Promise((_, reject) =>
          ctx.signal.addEventListener("abort", () => reject(uncertain), { once: true })
        )
    )
    await expect(runStep(await stepInput(execute))).rejects.toMatchObject({
      name: "TimeoutError",
      retryable: false,
      cause: uncertain,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    const failed = (await listRunEvents("run_1")).filter((event) => event.type === "step_failed")
    expect(failed.at(-1)?.payload).toMatchObject({
      name: "TimeoutError",
      cause: { message: uncertain.message },
    })
  })

  it("repeats a step that only did as it was told", async () => {
    const execute = jest
      .fn()
      .mockImplementationOnce(
        (ctx: { signal: AbortSignal }) =>
          new Promise((_, reject) =>
            ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })
          )
      )
      .mockResolvedValueOnce({ output: "second" })
    expect((await runStep(await stepInput(execute))).output).toBe("second")
  })
})

describe("runStep pin short-circuit", () => {
  it("stamps one identity per actual execution rather than trusting executor-supplied identities", async () => {
    execSpy.mockImplementationOnce(async (ctx) => {
      ctx.reportUsage?.({
        stepExecutionId: "untrusted",
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        costUsd: 0.01,
      })
      ctx.reportUsage?.({ inputTokens: 2, outputTokens: 2, totalTokens: 4, costUsd: 0.02 })
      return { output: { real: true } }
    })
    execSpy.mockImplementationOnce(async (ctx) => {
      ctx.reportUsage?.({ inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.01 })
      ctx.reportUsage?.({ inputTokens: 2, outputTokens: 2, totalTokens: 4, costUsd: 0.02 })
      return { output: { real: true } }
    })
    await runStep(await buildInput({}))
    const second = await buildInput({})
    second.cacheKey = "second-iteration"
    await runStep(second)
    const events = (await listRunEvents("run_1")).filter((event) => event.type === "step_usage")
    const identities = events.map(
      (event) => (event.payload as { stepExecutionId?: string }).stepExecutionId
    )
    expect(identities).toHaveLength(4)
    expect(identities[0]).toBeTruthy()
    expect(identities[0]).not.toBe("untrusted")
    expect(identities[0]).toBe(identities[1])
    expect(identities[2]).toBe(identities[3])
    expect(identities[0]).not.toBe(identities[2])
  })
  it("returns the pinned value WITHOUT invoking the executor when honorPinData is true", async () => {
    const input = await buildInput({ honorPinData: true, pinData: { n1: { pinned: 1 } } })
    const result = await runStep(input)

    expect(execSpy).not.toHaveBeenCalled()
    expect(result.output).toEqual({ pinned: 1 })
    expect(result.fromCache).toBe(false)
    expect(input.cache.get("n1")).toEqual({ pinned: 1 })

    const events = await listRunEvents("run_1")
    expect(events.find((e) => e.type === "step_started")).toBeDefined()
    const completed = events.find((e) => e.type === "step_completed")
    expect((completed?.payload as { output?: unknown })?.output).toEqual({ pinned: 1 })
  })

  it("ignores pin data when honorPinData is falsy (production-style run)", async () => {
    const input = await buildInput({ pinData: { n1: { pinned: 1 } } })
    const result = await runStep(input)

    expect(execSpy).toHaveBeenCalledTimes(1)
    expect(result.output).toEqual({ real: true })
  })

  it("runs the executor when honorPinData is true but the node has no pin", async () => {
    const input = await buildInput({ honorPinData: true, pinData: { otherNode: {} } })
    const result = await runStep(input)

    expect(execSpy).toHaveBeenCalledTimes(1)
    expect(result.output).toEqual({ real: true })
  })

  it("threads loop, trace, security, and formal-run provenance into the executor context", async () => {
    const executionBinding: NonNullable<RunStepInput["executionBinding"]> = {
      versionId: "wfv_parent_1",
      deploymentId: "wfd_parent",
      deploymentRevision: 3,
      entrypoint: "http",
      caller: "test",
      dependencyLock: { workflows: {}, indexes: {} },
    }
    const input = await buildInput({
      iterationMeta: { loopId: "loop1", iterationIndex: 2 },
      executionBinding,
      traceId: "trace-1",
      lineage: { rootRunId: "root-1", parentRunId: "parent-1" },
      securityContext: {
        piiEgressRequired: true,
        sourceTriggerKind: "trigger.connector.inbound",
      },
    })

    await runStep(input)

    expect(execSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        iteration: { loopId: "loop1", iterationIndex: 2 },
        executionBinding,
        traceId: "trace-1",
        lineage: { rootRunId: "root-1", parentRunId: "parent-1" },
        securityContext: {
          piiEgressRequired: true,
          sourceTriggerKind: "trigger.connector.inbound",
        },
      })
    )
  })

  it("coalesces commentary through a dedicated runtime event sink", async () => {
    execSpy.mockImplementationOnce(async (ctx) => {
      ctx.emitCommentary?.("Checking ")
      ctx.emitCommentary?.("the repository")
      return { output: { real: true } }
    })
    const input = await buildInput({})
    const commentarySpy = jest.spyOn(input.logger, "stepCommentary")

    await runStep(input)

    expect(commentarySpy).toHaveBeenCalledWith(
      "n1",
      "Checking the repository",
      0,
      expect.objectContaining({ attempt: 1, stepExecutionId: expect.any(String) })
    )
  })
})

describe("circuit breaker integration", () => {
  it("fail-fasts with CircuitOpenError once the node's breaker trips, skipping the executor", async () => {
    const always = jest.fn(async () => {
      throw new Error("boom")
    })
    registerNodeExecutor({ kind: "io.http", typeVersion: 1, execute: always })

    const cbNode: WorkflowNode = {
      id: "n_cb",
      type: "io.http",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: {
        label: "cb",
        params: { url: "https://example.com" },
        errorHandling: {
          // No retries (terminal on the first throw) + breaker trips after 2.
          retry: { maxRetries: 0, retryIntervalMs: 0, backoff: "fixed" },
          circuitBreaker: { threshold: 2, cooldownMs: 60_000 },
        },
      },
    }

    const run = async (runId: string) => {
      const { startToolExecutionRun, LOCAL_PERSON_RUN } =
        await import("@/lib/execution/acting-authority")
      const source = await startToolExecutionRun(`circuit:${runId}`, {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      const id = `execution:workflow:${runId}`
      await getDb().executionRuns.put({
        ...source,
        id,
        actingIdentity: { ...source.actingIdentity!, rootRunId: id },
      })
      return runStep({
        workflow: { ...makeWorkflow(), nodes: [cbNode] },
        node: cbNode,
        trigger,
        upstream: {},
        runId,
        signal: new AbortController().signal,
        cache: await IdempotencyCache.hydrate(runId),
        retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
        secretResolver: NoopSecretResolver,
        logger: createRunLogger(runId),
      })
    }

    await expect(run("cb_1")).rejects.toThrow("boom")
    await expect(run("cb_2")).rejects.toThrow("boom")
    // Breaker now open — third call short-circuits before the executor runs.
    await expect(run("cb_3")).rejects.toBeInstanceOf(CircuitOpenError)
    expect(always).toHaveBeenCalledTimes(2)

    const events = await listRunEvents("cb_3")
    const failed = events.find((e) => e.type === "step_failed")
    expect((failed?.payload as { message?: string })?.message).toMatch(/circuit breaker/i)
  })

  it("a success resets the breaker counter", async () => {
    const seq = jest
      .fn()
      .mockRejectedValueOnce(new Error("e1"))
      .mockResolvedValueOnce({ output: { ok: true } })
      .mockRejectedValueOnce(new Error("e2"))
    registerNodeExecutor({ kind: "ai.embed", typeVersion: 1, execute: seq })

    const cbNode: WorkflowNode = {
      id: "n_cb2",
      type: "ai.embed",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: {
        label: "cb2",
        params: { input: "breaker reset" },
        errorHandling: {
          retry: { maxRetries: 0, retryIntervalMs: 0, backoff: "fixed" },
          circuitBreaker: { threshold: 2, cooldownMs: 60_000 },
        },
      },
    }
    const run = async (runId: string) =>
      runStep({
        workflow: { ...makeWorkflow(), nodes: [cbNode] },
        node: cbNode,
        trigger,
        upstream: {},
        runId,
        signal: new AbortController().signal,
        cache: await IdempotencyCache.hydrate(runId),
        retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
        secretResolver: NoopSecretResolver,
        logger: createRunLogger(runId),
      })

    await expect(run("r1")).rejects.toThrow("e1") // 1 failure
    await expect(run("r2")).resolves.toMatchObject({ output: { ok: true } }) // reset
    await expect(run("r3")).rejects.toThrow("e2") // 1 failure again — still closed
    // Breaker never opened, so the executor ran all three times.
    expect(seq).toHaveBeenCalledTimes(3)
  })
})

describe("resolveStepRetryPolicy", () => {
  const workflowDefault = {
    attempts: 3,
    backoff: "exponential" as const,
    baseMs: 1000,
    maxMs: 30_000,
  }

  it("falls back to the workflow default without node errorHandling", () => {
    expect(resolveStepRetryPolicy(node, workflowDefault)).toBe(workflowDefault)
  })

  it("maps node retry settings (maxRetries = extra attempts)", () => {
    const withRetry: WorkflowNode = {
      ...node,
      data: {
        ...node.data,
        errorHandling: {
          retry: { maxRetries: 2, retryIntervalMs: 500, backoff: "fixed", maxIntervalMs: 4000 },
        },
      },
    }
    expect(resolveStepRetryPolicy(withRetry, workflowDefault)).toEqual({
      attempts: 3,
      backoff: "fixed",
      baseMs: 500,
      maxMs: 4000,
    })
  })

  it("maxRetries 0 disables retries even when the workflow default retries", () => {
    const noRetry: WorkflowNode = {
      ...node,
      data: {
        ...node.data,
        errorHandling: { retry: { maxRetries: 0, retryIntervalMs: 0, backoff: "fixed" } },
      },
    }
    expect(resolveStepRetryPolicy(noRetry, workflowDefault).attempts).toBe(1)
  })
})

describe("per-node retry runtime", () => {
  it("honors the node retry policy and emits step_retrying before each wait", async () => {
    const flaky = jest
      .fn()
      .mockRejectedValueOnce(new Error("transient 1"))
      .mockResolvedValueOnce({ output: { ok: true } })
    registerNodeExecutor({ kind: "data.template", typeVersion: 1, execute: flaky })

    const retryNode: WorkflowNode = {
      id: "n_retry",
      type: "data.template",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: {
        label: "flaky",
        params: { template: "retry me" },
        errorHandling: { retry: { maxRetries: 1, retryIntervalMs: 0, backoff: "fixed" } },
      },
    }
    const runId = "run_retry"
    const result = await runStep({
      workflow: { ...makeWorkflow(), nodes: [retryNode] },
      node: retryNode,
      trigger,
      upstream: {},
      runId,
      signal: new AbortController().signal,
      cache: await IdempotencyCache.hydrate(runId),
      // Workflow default says NO retries — the node's own policy must win.
      retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
      secretResolver: NoopSecretResolver,
      logger: createRunLogger(runId),
    })

    expect(result.output).toEqual({ ok: true })
    expect(flaky).toHaveBeenCalledTimes(2)
    const events = await listRunEvents(runId)
    const retrying = events.filter((e) => e.type === "step_retrying")
    expect(retrying).toHaveLength(1)
    expect(retrying[0].payload).toEqual(
      expect.objectContaining({ attempt: 1, maxAttempts: 2, error: "transient 1" })
    )
  })
})

describe("a failure that does not say whether the work was done", () => {
  const attemptsOf = async (
    type: WorkflowNode["type"],
    error: () => Error,
    maxRetries?: number
  ) => {
    let attempts = 0
    const before = getExecutor(type, 1)!
    registerNodeExecutor({
      kind: type,
      typeVersion: 1,
      execute: async () => {
        attempts += 1
        throw error()
      },
    })
    try {
      const input = await buildInput({})
      const failing: WorkflowNode = {
        ...node,
        type,
        data: {
          label: "x",
          params: { url: "https://example.com", method: "POST" },
          ...(maxRetries === undefined
            ? {}
            : {
                errorHandling: {
                  retry: { maxRetries, retryIntervalMs: 0, backoff: "fixed" as const },
                },
              }),
        },
      }
      await expect(
        runStep({
          ...input,
          node: failing,
          workflow: { ...input.workflow, nodes: [failing] },
          retryPolicy: resolveStepRetryPolicy(failing, {
            attempts: 3,
            backoff: "fixed",
            baseMs: 0,
          }),
        })
      ).rejects.toThrow()
      return attempts
    } finally {
      registerNodeExecutor(before)
    }
  }

  it("does not repeat a second effect under the workflow's default retries", async () => {
    await expect(attemptsOf("io.http", () => new Error("socket hang up"))).resolves.toBe(1)
  })

  it("repeats it when the step asks for retries, or the executor says it may", async () => {
    await expect(attemptsOf("io.http", () => new Error("socket hang up"), 1)).resolves.toBe(2)
    await expect(
      attemptsOf("io.http", () => Object.assign(new Error("not sent"), { retryable: true }))
    ).resolves.toBe(3)
  })
})

describe("runtime parameter and timeout integrity", () => {
  it("blocks stale plugin arguments and resolves matching legacy templates as structured values", async () => {
    const execute = jest.fn(async (_ctx: StepExecutionContext) => ({ output: "ok" }))
    registerNodeExecutor({ kind: "action.plugin.invoke", typeVersion: 99, execute })
    const args = { text: '{{ $trigger.payload["text"] }}', count: "{{ $trigger.payload.count }}" }
    const payload = { text: 'two "quoted" words', count: 2 }
    const run = async (argsJson: string) => {
      const input = await buildInput({})
      const pluginNode: WorkflowNode = {
        ...node,
        type: "action.plugin.invoke",
        typeVersion: 99,
        data: { label: "invoke", params: { pluginId: "p", toolName: "echo", args, argsJson } },
      }
      return runStep({
        ...input,
        node: pluginNode,
        workflow: { ...input.workflow, nodes: [pluginNode] },
        trigger: { ...trigger, payload },
      })
    }
    await expect(run("{")).rejects.toThrow(/Invalid params.*argsJson/)
    expect(execute).not.toHaveBeenCalled()
    await run(JSON.stringify(args))
    const expected = { pluginId: "p", toolName: "echo", args: payload }
    const events = await listRunEvents("run_1")
    const started = events.find((event) => event.type === "step_started")
    expect(started?.payload).toMatchObject({ inputs: expected })
    expect(started?.payload).not.toHaveProperty("inputs.argsJson")
    expect(execute.mock.calls[0][0].params).toEqual(expected)
  })

  it("rejects invalid authored params before invoking the executor", async () => {
    const execute = jest.fn(async () => ({ output: "should not run" }))
    registerNodeExecutor({ kind: "action.character.send", typeVersion: 99, execute })
    const invalidNode: WorkflowNode = {
      id: "n_invalid_params",
      type: "action.character.send",
      typeVersion: 99,
      position: { x: 0, y: 0 },
      data: { label: "invalid", params: {} },
    }
    const runId = "run_invalid_params"

    await expect(
      runStep({
        workflow: { ...makeWorkflow(), nodes: [invalidNode] },
        node: invalidNode,
        trigger,
        upstream: {},
        runId,
        signal: new AbortController().signal,
        cache: await IdempotencyCache.hydrate(runId),
        retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
        secretResolver: NoopSecretResolver,
        logger: createRunLogger(runId),
      })
    ).rejects.toThrow(/Invalid params.*characterId/i)
    expect(execute).not.toHaveBeenCalled()
  })

  it("rejects and aborts a non-cooperative executor at its effective timeout", async () => {
    let executorSignal: AbortSignal | undefined
    const execute = jest.fn(
      async (ctx: { signal: AbortSignal }) =>
        new Promise<{ output: unknown }>(() => {
          executorSignal = ctx.signal
        })
    )
    registerNodeExecutor({
      kind: "data.code",
      typeVersion: 99,
      execute: execute as never,
      timeoutMs: 20,
      retryable: false,
    })
    const slowNode: WorkflowNode = {
      id: "n_timeout",
      type: "data.code",
      typeVersion: 99,
      position: { x: 0, y: 0 },
      data: { label: "slow", params: { code: "return null" } },
    }
    const runId = "run_timeout"

    await expect(
      runStep({
        workflow: { ...makeWorkflow(), nodes: [slowNode] },
        node: slowNode,
        trigger,
        upstream: {},
        runId,
        signal: new AbortController().signal,
        cache: await IdempotencyCache.hydrate(runId),
        retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
        secretResolver: NoopSecretResolver,
        logger: createRunLogger(runId),
      })
    ).rejects.toThrow(/Step exceeded timeout \(20ms\)/)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(executorSignal?.aborted).toBe(true)
  })

  it("never starts a retry while the timed-out attempt is still running", async () => {
    let running = 0
    let peak = 0
    const execute = jest.fn(
      async () =>
        new Promise<{ output: unknown }>(() => {
          // Ignores its abort signal and never settles: a side effect may
          // still land, so it must not be run a second time alongside it.
          running += 1
          peak = Math.max(peak, running)
        })
    )
    registerNodeExecutor({
      kind: "data.code",
      typeVersion: 98,
      execute: execute as never,
      timeoutMs: 20,
    })
    const slowNode: WorkflowNode = {
      id: "n_stuck",
      type: "data.code",
      typeVersion: 98,
      position: { x: 0, y: 0 },
      data: { label: "stuck", params: { code: "return null" } },
    }
    const runId = "run_stuck"

    const error = await runStep({
      workflow: { ...makeWorkflow(), nodes: [slowNode] },
      node: slowNode,
      trigger,
      upstream: {},
      runId,
      signal: new AbortController().signal,
      cache: await IdempotencyCache.hydrate(runId),
      retryPolicy: { attempts: 3, backoff: "fixed", baseMs: 0 },
      secretResolver: NoopSecretResolver,
      logger: createRunLogger(runId),
    }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(StepOutcomeUnknownError)
    expect(error).toMatchObject({ code: "step_outcome_unknown", retryable: false })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(peak).toBe(1)
  })

  it("retries a timed-out attempt once it has actually stopped", async () => {
    let running = 0
    let peak = 0
    const execute = jest.fn(async (ctx: { signal: AbortSignal }) => {
      running += 1
      peak = Math.max(peak, running)
      try {
        if (execute.mock.calls.length > 1) return { output: "second" }
        // Honours the abort, but only a little after the deadline.
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener("abort", () => setTimeout(resolve, 10), { once: true })
        )
        throw new Error("stopped")
      } finally {
        running -= 1
      }
    })
    registerNodeExecutor({
      kind: "data.code",
      typeVersion: 97,
      execute: execute as never,
      timeoutMs: 20,
    })
    const lateNode: WorkflowNode = {
      id: "n_late",
      type: "data.code",
      typeVersion: 97,
      position: { x: 0, y: 0 },
      data: { label: "late", params: { code: "return null" } },
    }
    const runId = "run_late"

    const result = await runStep({
      workflow: { ...makeWorkflow(), nodes: [lateNode] },
      node: lateNode,
      trigger,
      upstream: {},
      runId,
      signal: new AbortController().signal,
      cache: await IdempotencyCache.hydrate(runId),
      retryPolicy: { attempts: 2, backoff: "fixed", baseMs: 0 },
      secretResolver: NoopSecretResolver,
      logger: createRunLogger(runId),
    })

    expect(result.output).toBe("second")
    expect(execute).toHaveBeenCalledTimes(2)
    expect(peak).toBe(1)
  })

  it("takes the result of an attempt that succeeds right after its deadline", async () => {
    let effects = 0
    registerNodeExecutor({
      kind: "data.code",
      typeVersion: 96,
      execute: async (ctx: { signal: AbortSignal }) => {
        // The write had gone out before the deadline and still lands.
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener("abort", () => setTimeout(resolve, 10), { once: true })
        )
        return { output: ++effects }
      },
      timeoutMs: 20,
    })
    const node: WorkflowNode = {
      id: "n_landed",
      type: "data.code",
      typeVersion: 96,
      position: { x: 0, y: 0 },
      data: { label: "landed", params: { code: "return null" } },
    }
    const runId = "run_landed"
    const result = await runStep({
      workflow: { ...makeWorkflow(), nodes: [node] },
      node,
      trigger,
      upstream: {},
      runId,
      signal: new AbortController().signal,
      cache: await IdempotencyCache.hydrate(runId),
      retryPolicy: { attempts: 3, backoff: "fixed", baseMs: 0 },
      secretResolver: NoopSecretResolver,
      logger: createRunLogger(runId),
    })
    expect(result.output).toBe(1)
    expect(effects).toBe(1)
    expect((await listRunEvents(runId)).map((event) => event.type)).toEqual([
      "step_started",
      "step_completed",
    ])
  })

  it("enforces a plugin node's registered JSON params schema at runtime", async () => {
    const kind = "demo.action.secure" as WorkflowNode["type"]
    const execute = jest.fn(async () => ({ output: "should not run" }))
    addPluginCatalogEntry({
      kind,
      typeVersion: 3,
      category: "plugin",
      label: "Secure",
      description: "Requires a token",
      iconName: "Lock",
      keywords: [],
      pluginId: "demo",
      paramsSchema: {
        type: "object",
        required: ["token"],
        properties: { token: { type: "string" } },
      },
    })
    registerNodeExecutor({ kind, typeVersion: 3, execute })
    const pluginNode: WorkflowNode = {
      id: "n_plugin_params",
      type: kind,
      typeVersion: 3,
      position: { x: 0, y: 0 },
      data: { label: "secure", params: {} },
    }
    const runId = "run_plugin_params"

    await expect(
      runStep({
        workflow: { ...makeWorkflow(), nodes: [pluginNode] },
        node: pluginNode,
        trigger,
        upstream: {},
        runId,
        signal: new AbortController().signal,
        cache: await IdempotencyCache.hydrate(runId),
        retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
        secretResolver: NoopSecretResolver,
        logger: createRunLogger(runId),
      })
    ).rejects.toThrow(/Invalid params.*token/i)
    expect(execute).not.toHaveBeenCalled()
  })

  it("holds each version of a plugin node to its own whole params contract", async () => {
    const kind = "demo.action.resize" as WorkflowNode["type"]
    const execute = jest.fn(async (ctx: { params: unknown }) => ({ output: ctx.params }))
    const register = (typeVersion: number, properties: Record<string, unknown>) => {
      addPluginCatalogEntry({
        kind,
        typeVersion,
        category: "plugin",
        label: "Resize",
        description: "",
        iconName: "Box",
        keywords: [],
        pluginId: "demo",
        paramsSchema: {
          type: "object",
          required: Object.keys(properties),
          additionalProperties: false,
          properties,
        },
      })
      registerNodeExecutor({ kind, typeVersion, execute: execute as never })
    }
    register(1, { width: { type: "number", minimum: 1 } })
    register(2, { size: { type: "string", enum: ["s", "m"] } })

    const run = async (typeVersion: number, params: Record<string, unknown>) => {
      const pluginNode: WorkflowNode = {
        id: "n_versioned",
        type: kind,
        typeVersion,
        position: { x: 0, y: 0 },
        data: { label: "resize", params },
      }
      const runId = `run_versioned_${typeVersion}_${JSON.stringify(params)}`
      return runStep({
        workflow: { ...makeWorkflow(), nodes: [pluginNode] },
        node: pluginNode,
        trigger: { ...trigger, payload: { width: 0, size: "m" } },
        upstream: {},
        runId,
        signal: new AbortController().signal,
        cache: await IdempotencyCache.hydrate(runId),
        retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
        secretResolver: NoopSecretResolver,
        logger: createRunLogger(runId),
      })
    }

    await expect(run(1, { width: 4 })).resolves.toMatchObject({ output: { width: 4 } })
    await expect(run(2, { size: "{{ $trigger.payload.size }}" })).resolves.toMatchObject({
      output: { size: "m" },
    })
    execute.mockClear()
    await expect(run(1, { width: "{{ $trigger.payload.width }}" })).rejects.toThrow(/width/)
    await expect(run(2, { size: "xl" })).rejects.toThrow(/size/)
    await expect(run(2, { size: "s", width: 4 })).rejects.toThrow(/width/)
    expect(execute).not.toHaveBeenCalled()
  })
})

describe("runStep with no registered executor", () => {
  async function inputForKind(kind: string): Promise<RunStepInput> {
    const base = await buildInput({})
    const missing: WorkflowNode = { ...node, type: kind as WorkflowNode["type"] }
    return { ...base, node: missing, workflow: { ...base.workflow, nodes: [missing] } }
  }

  it("names the replacement of a retired kind a built-in kind replaces", async () => {
    await expect(runStep(await inputForKind("action.twin.rag"))).rejects.toThrow(
      /action\.twin\.rag was removed in 1\.0\.0 .*Re-author this step with retrieval\.search\./
    )
    await expect(runStep(await inputForKind("ai.council"))).rejects.toThrow(
      /ai\.council was removed in 1\.0\.0 .*Re-author this step with ai\.prompt\./
    )
  })

  it("does not tell the user to install a compatibility plugin for a retired kind without one", async () => {
    await expect(runStep(await inputForKind("ai.ensemble"))).rejects.toThrow(
      /ai\.ensemble was removed in 1\.0\.0 and has no executor\. Re-author this step\.$/
    )
    await expect(runStep(await inputForKind("ai.ensemble"))).rejects.not.toThrow(
      /compatibility plugin|Install the plugin/
    )
  })

  it("tells the user a retired kind was removed instead of naming a plugin to install", async () => {
    const input = await inputForKind("action.github.runIssueLoop")
    await expect(runStep(input)).rejects.toThrow(
      /action\.github\.runIssueLoop was removed in 0\.2\.0/
    )
    // The advice for an uninstalled plugin would be actionable; for a retired
    // kind it is not, so it must not appear.
    await expect(runStep(await inputForKind("action.github.runIssueLoop"))).rejects.not.toThrow(
      /No executor registered/
    )
  })

  it("keeps the install-the-plugin message for an unavailable kind that was never retired", async () => {
    const input = await inputForKind("action.acme.doThing")
    await expect(runStep(input)).rejects.toThrow(/No executor registered for action\.acme\.doThing/)
  })

  it("records the failure as non-retryable on the run timeline", async () => {
    await expect(runStep(await inputForKind("action.github.runIssueLoop"))).rejects.toThrow()
    const events = await listRunEvents("run_1")
    const failed = events.find((e) => e.type === "step_failed")
    expect(failed).toBeDefined()
    expect((failed?.payload as { retryable?: boolean })?.retryable).toBe(false)
    expect((failed?.payload as { message?: string })?.message).toMatch(/removed in 0\.2\.0/)
  })
})

describe("plugin dependency lock enforcement", () => {
  it("rejects a drifted custom plugin before invoking its executor", async () => {
    const kind = "demo.plugin.action.locked" as WorkflowNode["type"]
    const execute = jest.fn(async () => ({ output: "unreachable" }))
    registerNodeExecutor({ kind, typeVersion: 1, execute, pluginId: "demo.plugin" })
    const manifest = {
      id: "demo.plugin",
      version: "2.0.0",
      name: "Demo",
      description: "Demo",
      type: "frontend",
      capabilities: ["workflow"],
    }
    await getDb().plugins.put({
      id: "demo.plugin",
      name: "Demo",
      version: "2.0.0",
      status: "enabled",
      source: "builtin",
      type: "frontend",
      enabled: true,
      capabilities: ["workflow"],
      path: "builtin://demo.plugin",
      manifest,
      createdAt: 1,
      updatedAt: 1,
    })
    const pluginNode: WorkflowNode = {
      id: "n_locked",
      type: kind,
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "Locked", params: {} },
    }
    const base = await buildInput({})

    await expect(
      runStep({
        ...base,
        node: pluginNode,
        workflow: { ...base.workflow, nodes: [pluginNode] },
        executionBinding: {
          versionId: "version-1",
          deploymentId: "deployment-1",
          deploymentRevision: 1,
          entrypoint: "portal",
          caller: "portal",
          dependencyLock: {
            workflows: {},
            indexes: {},
            plugins: {
              "demo.plugin": {
                pluginId: "demo.plugin",
                version: "1.0.0",
                manifestDigest: workflowVersionDigest(manifest),
                capabilities: ["workflow"],
                runtimeProfile: "headless",
              },
            },
          },
        },
      })
    ).rejects.toMatchObject({ code: "plugin-version-drift", retryable: false })
    expect(execute).not.toHaveBeenCalled()
  })
})

/**
 * Credential bindings live on the node's `data`, not its `params`, so the
 * step executor has to hand them to the context explicitly. Without this the
 * whole workflow-credentials feature was inert: the settings panel declared
 * refs, `checkCredentials` validated them, and no executor could ever read one.
 */
describe("credential refs reach the executor", () => {
  it("passes the node's credentialRefs into the execution context", async () => {
    const input = await buildInput({})
    const withRefs: WorkflowNode = {
      ...node,
      data: { ...node.data, credentialRefs: { apiKey: "keyring:wf:openai" } },
    }
    await runStep({
      ...input,
      node: withRefs,
      workflow: { ...input.workflow, nodes: [withRefs] },
    })
    expect(execSpy).toHaveBeenCalledTimes(1)
    expect(execSpy.mock.calls[0]![0].credentialRefs).toEqual({ apiKey: "keyring:wf:openai" })
  })

  it("leaves the field absent when the node binds nothing", async () => {
    await runStep(await buildInput({}))
    expect(execSpy.mock.calls[0]![0].credentialRefs).toBeUndefined()
  })
})

describe("flow.branch params", () => {
  it.each([
    [3, "false"],
    [10, "true"],
    [17, "true"],
  ] as const)("executes the real branch for value %s as %s", async (value, decision) => {
    registerNodeExecutor(branchExecutor)
    const input = await buildInput({})
    input.trigger = { ...trigger, payload: { value } }
    input.node = {
      ...node,
      type: "flow.branch",
      typeVersion: 2,
      data: {
        label: "Branch",
        params: {
          conditions: {
            combinator: "all",
            conditions: [{ left: "{{ $trigger.payload.value }}", operator: "gte", right: "10" }],
          },
        },
      },
    }
    input.workflow = { ...input.workflow, nodes: [input.node] }
    const result = await runStep(input)
    expect(result.decision).toBe(decision)
    expect(result.output).toMatchObject({ decision })
  })

  it("rejects unstructured params before executing a branch", async () => {
    const execute = jest.fn(async () => ({ output: { decision: "false" } }))
    registerNodeExecutor({ kind: "flow.branch", typeVersion: 2, execute })
    const input = await buildInput({})
    input.node = {
      ...node,
      type: "flow.branch",
      typeVersion: 2,
      data: { label: "Branch", params: { condition: "true" } },
    }
    input.workflow = { ...input.workflow, nodes: [input.node] }
    await expect(runStep(input)).rejects.toThrow(/Invalid params.*conditions/i)
    expect(execute).not.toHaveBeenCalled()
  })
})

it("S2 workflow URL attempt gate uses the canonical live run and preserves clear dispatch", async () => {
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const run = await startToolExecutionRun("s2-workflow-source", {
    localAuthorization:
      LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
  })
  const id = "execution:workflow:s2-workflow"
  await getDb().executionRuns.put({
    ...run,
    id,
    actingIdentity: { ...run.actingIdentity!, rootRunId: id },
  })
  const ctx = { runId: "s2-workflow" } as StepExecutionContext
  const execute = jest.fn(async () => ({ output: "sent" }))
  await expect(executeWorkflowEgress(ctx, false, execute)).resolves.toEqual({ output: "sent" })
  await getDb().executionRuns.update(id, {
    personalMarks: [{ person: { kind: "local-person" }, source: "s2", markedAt: 1 }],
  })
  await expect(executeWorkflowEgress(ctx, false, execute)).rejects.toMatchObject({
    code: "personal-egress-denied",
  })
  expect(execute).toHaveBeenCalledTimes(1)
})

describe("step event evidence (resolved inputs, execution identity, error detail)", () => {
  it("records the resolved inputs the executor received, not the scheduling metadata", async () => {
    const templNode: WorkflowNode = {
      id: "n_tmpl",
      type: "data.code",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "tmpl", params: { code: "{{ $node['up'].value }}" } },
    }
    let received: Record<string, unknown> | undefined
    execSpy.mockImplementationOnce(async (ctx) => {
      received = ctx.params
      return { output: { real: true } }
    })
    const input = await buildInput({})
    input.node = templNode
    input.workflow = { ...input.workflow, nodes: [templNode] }
    input.upstream = { up: { value: "resolved-code" } }
    await runStep(input)
    const started = (await listRunEvents("run_1")).find((e) => e.type === "step_started")
    const payload = started?.payload as { inputs?: unknown; attempt?: number; params?: unknown }
    expect(received).toEqual({ code: "resolved-code" })
    expect(payload.inputs).toEqual(received)
    expect(payload.attempt).toBe(1)
    expect(payload.params).toBeUndefined()
  })

  it("labels a pinned short-circuit as pinned, with no inputs", async () => {
    await runStep(await buildInput({ honorPinData: true, pinData: { n1: { pinned: 1 } } }))
    const events = await listRunEvents("run_1")
    const started = events.find((e) => e.type === "step_started")?.payload as Record<
      string,
      unknown
    >
    const completed = events.find((e) => e.type === "step_completed")?.payload as Record<
      string,
      unknown
    >
    expect(started.pinned).toBe(true)
    expect(started).not.toHaveProperty("inputs")
    expect(typeof started.stepExecutionId).toBe("string")
    expect(completed.stepExecutionId).toBe(started.stepExecutionId)
  })

  it("stamps every event of an attempt with that attempt's identity across a retry", async () => {
    const flaky = jest
      .fn()
      .mockImplementationOnce(async (ctx: StepExecutionContext) => {
        ctx.log("info", "first try")
        ctx.emitStream?.("partial")
        throw new Error("transient")
      })
      .mockResolvedValueOnce({ output: { ok: true } })
    registerNodeExecutor({ kind: "data.template", typeVersion: 1, execute: flaky })
    const retryNode: WorkflowNode = {
      id: "n_retry_id",
      type: "data.template",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: {
        label: "flaky",
        params: { template: "t" },
        errorHandling: { retry: { maxRetries: 1, retryIntervalMs: 0, backoff: "fixed" } },
      },
    }
    const runId = "run_retry_id"
    await runStep({
      workflow: { ...makeWorkflow(), nodes: [retryNode] },
      node: retryNode,
      trigger,
      upstream: {},
      runId,
      signal: new AbortController().signal,
      cache: await IdempotencyCache.hydrate(runId),
      retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
      secretResolver: NoopSecretResolver,
      logger: createRunLogger(runId),
      iterationMeta: { loopId: "L", iterationIndex: 2 },
    })
    const events = (await listRunEvents(runId)).filter((e) => e.stepId === "n_retry_id")
    const idOf = (e: (typeof events)[number]) =>
      (e.payload as { stepExecutionId?: string }).stepExecutionId
    const [firstStart, secondStart] = events.filter((e) => e.type === "step_started")
    const first = idOf(firstStart)
    const second = idOf(secondStart)
    expect(first).toBeTruthy()
    expect(second).toBeTruthy()
    expect(first).not.toBe(second)
    const byType = (type: string) => events.filter((e) => e.type === type).map(idOf)
    expect(byType("step_failed")).toEqual([first])
    expect(byType("step_retrying")).toEqual([first])
    expect(byType("step_stream")).toEqual([first])
    expect(byType("step_completed")).toEqual([second])
    const firstTryLog = events.find(
      (e) => e.type === "run_log" && (e.payload as { message?: string }).message === "first try"
    )
    expect(firstTryLog && idOf(firstTryLog)).toBe(first)
    expect(firstStart.payload).toEqual(
      expect.objectContaining({ attempt: 1, loopId: "L", iterationIndex: 2 })
    )
    expect(secondStart.payload).toEqual(expect.objectContaining({ attempt: 2 }))
  })

  it("keeps the thrown error's name, stack and cause on step_failed and tags the error", async () => {
    const root = new RangeError("index 9 out of range")
    const thrown = new TypeError("cannot read rows", { cause: root })
    ;(thrown as Error & { retryable?: boolean }).retryable = false
    execSpy.mockImplementationOnce(async () => {
      throw thrown
    })
    const caught = await runStep(await buildInput({})).catch((err: unknown) => err)
    expect(caught).toBe(thrown)
    const failed = (await listRunEvents("run_1")).find((e) => e.type === "step_failed")
    const payload = failed?.payload as {
      name?: string
      message?: string
      stack?: string
      cause?: { name?: string; message?: string }
      retryable?: boolean
      stepExecutionId?: string
    }
    expect(payload.name).toBe("TypeError")
    expect(payload.message).toBe("cannot read rows")
    expect(payload.stack).toContain("cannot read rows")
    expect(payload.stack).toMatch(/step-executor\.test\.ts/)
    expect(payload.cause).toEqual(
      expect.objectContaining({ name: "RangeError", message: "index 9 out of range" })
    )
    expect(payload.retryable).toBe(false)
    expect(stepExecutionMetaOf(caught)?.stepExecutionId).toBe(payload.stepExecutionId)
  })

  it("gives a failure before any attempt its own execution identity", async () => {
    const missing: WorkflowNode = { ...node, id: "n_missing", type: "data.missing" as never }
    const input = await buildInput({})
    input.node = missing
    const caught = await runStep(input).catch((err: unknown) => err)
    const failed = (await listRunEvents("run_1")).find((e) => e.type === "step_failed")
    const payload = failed?.payload as { stepExecutionId?: string; retryable?: boolean }
    expect(payload.retryable).toBe(false)
    expect(payload.stepExecutionId).toBeTruthy()
    expect(stepExecutionMetaOf(caught)?.stepExecutionId).toBe(payload.stepExecutionId)
  })
})

describe("runStep routing replay (resume)", () => {
  const branchNode: WorkflowNode = {
    id: "n_branch",
    type: "flow.branch",
    typeVersion: 2,
    position: { x: 0, y: 0 },
    data: {
      label: "branch",
      params: {
        conditions: {
          combinator: "all",
          conditions: [{ left: "{{ $trigger.payload.yes }}", operator: "truthy" }],
        },
      },
    },
  }
  const branchInput = async (runId: string, cache: IdempotencyCache): Promise<RunStepInput> => ({
    workflow: { ...makeWorkflow(), nodes: [branchNode] },
    node: branchNode,
    trigger: { ...trigger, payload: { yes: false } },
    upstream: {},
    runId,
    signal: new AbortController().signal,
    cache,
    retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
    secretResolver: NoopSecretResolver,
    logger: createRunLogger(runId),
  })

  it("records a branch decision with its completion and replays it from the log", async () => {
    registerNodeExecutor(branchExecutor)
    const runId = "run_branch_replay"
    const fresh = await runStep(await branchInput(runId, await IdempotencyCache.hydrate(runId)))
    expect(fresh.fromCache).toBe(false)
    expect(fresh.decision).toBe("false")

    // A crashed run is re-entered: the cache comes back from the durable log.
    const replayed = await runStep(await branchInput(runId, await IdempotencyCache.hydrate(runId)))
    expect(replayed).toMatchObject({ fromCache: true, decision: "false" })
  })

  it("runs work that was put off again, now and after a restart", async () => {
    const runId = "run_put_off"
    const execute = jest
      .fn()
      .mockResolvedValueOnce({ output: { putOff: true }, putOff: true })
      .mockResolvedValue({ output: "done" })
    registerNodeExecutor({ ...branchExecutor, execute })
    const cache = await IdempotencyCache.hydrate(runId)
    expect(await runStep(await branchInput(runId, cache))).toMatchObject({ fromCache: false })
    // The next pass of the same process, then one that read the durable log.
    expect(cache.get("n_branch")).toBeUndefined()
    const reread = await IdempotencyCache.hydrate(runId)
    expect(await runStep(await branchInput(runId, reread))).toMatchObject({
      fromCache: false,
      output: "done",
    })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it("replays a handled failure's route from the cache", async () => {
    const runId = "run_route_replay"
    const cache = await IdempotencyCache.hydrate(runId)
    cache.set("n1", { failed: true, error: "x" }, { route: "error" })
    const replayed = await runStep({
      workflow: makeWorkflow(),
      node,
      trigger,
      upstream: {},
      runId,
      signal: new AbortController().signal,
      cache,
      retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
      secretResolver: NoopSecretResolver,
      logger: createRunLogger(runId),
    })
    expect(replayed).toMatchObject({ fromCache: true, route: "error" })
    expect(execSpy).not.toHaveBeenCalled()
  })
})

describe("a step that names what it acts on", () => {
  const kind = "demo.action.tap" as WorkflowNode["type"]
  const execute = jest.fn(async (ctx: StepExecutionContext) => ({ output: { on: ctx.target } }))
  const target = jest.fn<Promise<unknown>, [StepExecutionContext]>()
  const phone = { id: "phone-1", label: "Test phone" }

  async function tapInput(over: Partial<RunStepInput> = {}): Promise<RunStepInput> {
    registerNodeExecutor({
      kind,
      typeVersion: 1,
      pluginId: "demo",
      retryable: true,
      execute,
      target: target as never,
    })
    const tap: WorkflowNode = { ...node, type: kind, data: { label: "Tap", params: { x: 3 } } }
    const input = await buildInput({})
    return {
      ...input,
      node: tap,
      workflow: { ...input.workflow, nodes: [tap] },
      retryPolicy: { attempts: 1, backoff: "fixed", baseMs: 0 },
      origin: { attended: false, versionId: "v1", workspaceRoot: "/repo/tree" },
      ...over,
    }
  }
  const allow = () =>
    getDb().workflowTargetGrants.put({
      id: targetGrantId({ versionId: "v1", pluginId: "demo", targetId: phone.id }),
      workflowId: "wf",
      versionId: "v1",
      pluginId: "demo",
      targetId: phone.id,
      label: phone.label,
      askedAt: 1,
      allowedAt: 1,
    })

  beforeEach(() => {
    execute.mockReset().mockImplementation(async (ctx) => ({ output: { on: ctx.target } }))
    target.mockReset().mockResolvedValue(phone)
  })

  it("does not run where nobody allowed it, and says so in the log", async () => {
    await expect(runStep(await tapInput())).rejects.toMatchObject({
      code: "target-not-allowed-unattended",
    })
    expect(execute).not.toHaveBeenCalled()
    expect((await listRunEvents("run_1")).map((event) => event.type)).toContain("step_failed")
  })

  it("hands an allowed target to the step, with the run's directory", async () => {
    await allow()
    expect(await runStep(await tapInput())).toMatchObject({ output: { on: phone } })
    expect(target).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { x: 3 },
        origin: expect.objectContaining({ workspaceRoot: "/repo/tree" }),
      })
    )
  })

  it("asks what the target is once, however often the step is tried", async () => {
    await allow()
    execute.mockRejectedValueOnce(new Error("busy"))
    const input = await tapInput({ retryPolicy: { attempts: 2, backoff: "fixed", baseMs: 0 } })
    await runStep(input)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(target).toHaveBeenCalledTimes(1)
  })

  it("runs without asking when the step says it acts on nothing", async () => {
    target.mockResolvedValue(null)
    expect((await runStep(await tapInput())).output).toEqual({ on: undefined })
    expect(await getDb().workflowTargetGrants.count()).toBe(0)
  })

  it.each([
    ["fails to name one", () => target.mockRejectedValue(new Error("no device")), "no device"],
    ["names one badly", () => target.mockResolvedValue({ id: "x" }), "without a label"],
  ])("does not run when the plugin %s", async (_, arrange, message) => {
    arrange()
    await expect(runStep(await tapInput())).rejects.toThrow(message)
    expect(execute).not.toHaveBeenCalled()
  })

  it("does not wait forever for a plugin that never names one", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] })
    try {
      const input = await tapInput()
      target.mockImplementation(() => new Promise(() => {}))
      const step = expect(runStep(input)).rejects.toThrow(/timed out|timeout/i)
      while (!target.mock.calls.length) await new Promise((resolve) => setImmediate(resolve))
      for (let i = 0; i < 40; i++) {
        jest.advanceTimersByTime(1_000)
        await new Promise((resolve) => setImmediate(resolve))
      }
      await step
      expect(execute).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("asks nothing when the output is pinned", async () => {
    const input = await tapInput({ honorPinData: true })
    input.workflow = { ...input.workflow, pinData: { n1: { output: "pinned" } } as never }
    await runStep(input)
    expect(target).not.toHaveBeenCalled()
  })
})

describe("a plugin step that may have done its work", () => {
  const kind = "demo.action.charge" as WorkflowNode["type"]
  const execute = jest.fn(async (_ctx: StepExecutionContext) => ({ output: "charged" }))
  const findOutcome = jest.fn<Promise<unknown>, [StepExecutionContext]>()
  const done = { state: "done", result: { output: "found", decision: "paid" } }

  async function chargeInput(
    over: Partial<RunStepInput> & { retryable?: boolean; looksUp?: boolean } = {}
  ): Promise<RunStepInput> {
    const { retryable, looksUp = true, ...rest } = over
    registerNodeExecutor({
      kind,
      typeVersion: 1,
      pluginId: "demo",
      execute,
      ...(retryable === undefined ? {} : { retryable }),
      ...(looksUp ? { findOutcome: findOutcome as never } : {}),
    })
    const charge: WorkflowNode = { ...node, type: kind, data: { label: "Charge", params: {} } }
    const input = await buildInput({})
    return {
      ...input,
      node: charge,
      workflow: { ...input.workflow, nodes: [charge] },
      retryPolicy: { attempts: 3, backoff: "fixed", baseMs: 0 },
      ...rest,
    }
  }
  const eventTypes = async () =>
    (await listRunEvents("run_1")).map((event) => event.type).filter((type) => type !== "run_log")
  /** The process died while the step's only attempt ran. */
  async function cutOff() {
    await createRunLogger("run_1").stepStarted("n1", {}, { stepExecutionId: "cut", attempt: 1 })
    return IdempotencyCache.hydrate("run_1")
  }

  beforeEach(() => {
    execute.mockReset().mockResolvedValue({ output: "charged" })
    findOutcome.mockReset().mockResolvedValue({ state: "unknown" })
  })

  it.each([
    [undefined, 1],
    [false, 1],
    [true, 3],
  ])("with retryable %s is tried %i time(s)", async (retryable, times) => {
    execute.mockRejectedValue(new Error("connection lost"))
    const input = await chargeInput({ looksUp: false, retryable })
    await expect(runStep(input)).rejects.toThrow("connection lost")
    expect(execute).toHaveBeenCalledTimes(times)
  })

  it("is taken as done when the plugin finds its work after a lost answer", async () => {
    execute.mockRejectedValueOnce(new Error("connection lost"))
    findOutcome.mockResolvedValue(done)
    expect(await runStep(await chargeInput())).toMatchObject({ output: "found", decision: "paid" })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await eventTypes()).toEqual(["step_started", "step_completed"])
  })

  it("runs again only once the plugin says that nothing was done", async () => {
    execute.mockRejectedValueOnce(new Error("connection lost"))
    findOutcome.mockResolvedValue({ state: "not-done" })
    expect((await runStep(await chargeInput())).output).toBe("charged")
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["cannot tell", () => findOutcome.mockResolvedValue({ state: "unknown" })],
    ["fails to look", () => findOutcome.mockRejectedValue(new Error("offline"))],
    ["answers with nothing", () => findOutcome.mockResolvedValue({ state: "done" })],
  ])("is left for a person when the plugin %s", async (_, arrange) => {
    arrange()
    execute.mockRejectedValue(new Error("connection lost"))
    await expect(runStep(await chargeInput())).rejects.toMatchObject({
      code: "step_outcome_unknown",
      message: expect.stringContaining("connection lost"),
    })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("does not take the word of an attempt that is still running for its end", async () => {
    execute.mockImplementation(() => new Promise(() => {}))
    findOutcome.mockResolvedValue({ state: "not-done" })
    const input = await chargeInput()
    input.workflow = {
      ...input.workflow,
      settings: { ...input.workflow.settings, timeoutMs: 20 },
    }
    await expect(runStep(input)).rejects.toMatchObject({ code: "step_outcome_unknown" })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("is not looked up when the executor says that nothing was done", async () => {
    execute.mockRejectedValueOnce(Object.assign(new Error("busy"), { retryable: true }))
    expect((await runStep(await chargeInput())).output).toBe("charged")
    expect(findOutcome).not.toHaveBeenCalled()
  })

  it("is not looked up once the run is stopped", async () => {
    const stop = new AbortController()
    execute.mockImplementation(async () => {
      stop.abort()
      throw new Error("stopped")
    })
    await expect(runStep(await chargeInput({ signal: stop.signal }))).rejects.toThrow()
    expect(findOutcome).not.toHaveBeenCalled()
  })

  describe("when it was cut off", () => {
    it("is left for a person without a way to look", async () => {
      const cache = await cutOff()
      await expect(runStep(await chargeInput({ looksUp: false, cache }))).rejects.toMatchObject({
        code: "step_outcome_unknown",
      })
      expect(execute).not.toHaveBeenCalled()
    })

    it("completes the attempt that was cut off with what it had done", async () => {
      findOutcome.mockResolvedValue(done)
      const input = await chargeInput({ cache: await cutOff() })
      expect((await runStep(input)).output).toBe("found")
      expect(execute).not.toHaveBeenCalled()
      const events = (await listRunEvents("run_1")).filter((event) => event.type !== "run_log")
      expect(events.map((event) => event.type)).toEqual(["step_started", "step_completed"])
      expect(events.at(-1)?.payload).toMatchObject({ stepExecutionId: "cut", output: "found" })
    })

    it("runs when nothing was done", async () => {
      findOutcome.mockResolvedValue({ state: "not-done" })
      expect((await runStep(await chargeInput({ cache: await cutOff() }))).output).toBe("charged")
    })

    it("does not run when nobody can tell", async () => {
      const input = await chargeInput({ cache: await cutOff() })
      await expect(runStep(input)).rejects.toMatchObject({ code: "step_outcome_unknown" })
      expect(execute).not.toHaveBeenCalled()
    })

    it("is run again without a question when it may be", async () => {
      const input = await chargeInput({ cache: await cutOff(), retryable: true })
      expect((await runStep(input)).output).toBe("charged")
      expect(findOutcome).not.toHaveBeenCalled()
    })
  })

  it("takes over what the run it continues had done", async () => {
    findOutcome.mockResolvedValue(done)
    const lineage = { rootRunId: "run_0", operation: { scope: "run_0", continues: true as const } }
    expect((await runStep(await chargeInput({ lineage }))).output).toBe("found")
    expect(execute).not.toHaveBeenCalled()
    expect(await eventTypes()).toEqual(["step_started", "step_completed"])
  })

  it("runs where somebody had looked and the plugin still cannot tell", async () => {
    const lineage = { rootRunId: "run_0", operation: { scope: "run_0", continues: true as const } }
    expect((await runStep(await chargeInput({ lineage }))).output).toBe("charged")
  })
})
