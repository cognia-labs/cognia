/**
 * Tests for scheduler/executors/plugin-executor: payload validation, handler
 * dispatch, cancellation, and what a handler's run leaves on its execution
 * (progress, log lines, metrics).
 */

jest.mock("@cognia/logging", () => {
  const stub = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: () => stub,
  }
  return {
    ...jest.requireActual("@cognia/logging"),
    loggers: {
      ...jest.requireActual("@cognia/logging").loggers,
      app: stub,
      scheduler: stub,
      store: stub,
      plugin: stub,
    },
  }
})

// The executor persists handler logs mid-run; the database is a spy here so
// the suite can see those writes without a real IndexedDB.
const updateExecution = jest.fn(async (_execution: unknown) => undefined)
const mockHomeActive = jest.fn(() => true)
jest.mock("../scheduler-db", () => ({
  schedulerDb: {
    pinned() {
      return this
    },
    isActive: () => mockHomeActive(),
    updateExecution: (execution: unknown) => updateExecution(execution),
  },
}))

import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import {
  executePluginTask,
  cancelPluginTaskExecution,
  getActivePluginTaskCount,
  isPluginTaskExecutionActive,
  MAX_HANDLER_LOGS,
} from "./plugin-executor"
import {
  PLUGIN_TASK_HANDLER_LOG_KIND,
  PLUGIN_TASK_METRICS_LOG_KIND,
} from "@cognia/plugin-contract/types/plugin/plugin-scheduler"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

function makeTask(payload: unknown): ScheduledTask {
  return {
    id: "task-1",
    name: "Plugin Task",
    type: "plugin",
    trigger: { type: "cron", cronExpression: "0 9 * * *" },
    payload,
    config: {
      timeout: 300_000,
      maxRetries: 0,
      retryDelay: 1000,
      runMissedOnStartup: false,
      maxMissedRuns: 1,
      allowConcurrent: false,
    },
    notification: { onStart: false, onComplete: false, onError: false, channels: ["toast"] },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as ScheduledTask
}

function makeExecution(): TaskExecution {
  return {
    id: "exec-1",
    taskId: "task-1",
    taskName: "Plugin Task",
    taskType: "plugin",
    status: "running",
    retryAttempt: 0,
    startedAt: new Date(),
    logs: [],
  } as unknown as TaskExecution
}

describe("executePluginTask", () => {
  it("rejects payloads without pluginId", async () => {
    const r = await executePluginTask(
      makeTask({ handler: "h" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/missing pluginId\/handler/)
  })

  it("rejects payloads without handler", async () => {
    const r = await executePluginTask(
      makeTask({ pluginId: "p" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/missing pluginId\/handler/)
  })

  it("rejects undefined payload", async () => {
    const r = await executePluginTask(
      makeTask(undefined),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/missing pluginId\/handler/)
  })

  it("returns a friendly error when no handler is registered", async () => {
    const r = await executePluginTask(
      makeTask({ pluginId: "p", handler: "h" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/p:h/)
    // Activated executor wording — the message tells the user a plugin
    // contributing this handler is disabled or not installed.
    expect(r.error).toMatch(/handler not registered/)
  })
})

// §B-2 activation: when a plugin registers a real handler, the executor
// dispatches to it and returns the handler's result, not the placeholder
// "not registered" failure.
describe("executePluginTask — activated handler dispatch", () => {
  // Use require() so we don't widen the top-level imports — these helpers
  // are only relevant to the activation tests.
  const reg =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/lib/plugin/scheduler/scheduler-plugin-executor") as typeof import("@/lib/plugin/scheduler/scheduler-plugin-executor")

  afterEach(() => {
    reg.clearPluginTaskHandlers()
  })

  it("does not invoke a replacement handler if the original account was closed during dispatch", async () => {
    const { detachPluginRuntimeWork, releasePluginRuntimeWork } =
      await import("@/lib/plugin/lifecycle/runtime-state")
    const handler = jest.fn(async () => ({ success: true }))
    const task = makeTask({ pluginId: "p", handler: "handoff" })
    detachPluginRuntimeWork("p", { isActive: mockHomeActive }, true)
    try {
      const running = executePluginTask(task, makeExecution(), new AbortController().signal)
      mockHomeActive.mockReturnValue(false)
      reg.registerPluginTaskHandler("p:handoff", handler)
      releasePluginRuntimeWork("p")
      await expect(running).resolves.toMatchObject({
        success: false,
        terminalReason: "user-cancelled",
      })
      expect(handler).not.toHaveBeenCalled()
    } finally {
      mockHomeActive.mockReturnValue(true)
      releasePluginRuntimeWork("p")
    }
  })

  it("records reportProgress on the execution instead of dropping it in a debug log", async () => {
    reg.registerPluginTaskHandler("p:progress", async (_args, ctx) => {
      ctx.reportProgress(0.5, "halfway")
      return { success: true }
    })

    const execution = makeExecution()
    const r = await executePluginTask(
      makeTask({ pluginId: "p", handler: "progress" }),
      execution,
      new AbortController().signal
    )

    expect(r.success).toBe(true)
    const progressLogs = execution.logs.filter(
      (row) => (row.data as { kind?: string } | undefined)?.kind === "progress"
    )
    expect(progressLogs).toHaveLength(1)
    expect(progressLogs[0].message).toBe("50% — halfway")
  })

  it("dispatches to the registered handler and forwards the result", async () => {
    const handler = jest.fn(async () => {
      await Promise.resolve()
      expect(pluginExecutionContext("p")?.executionRunId).toBe("")
      return { success: true, output: { hello: "world" } }
    })
    reg.registerPluginTaskHandler("p:h", handler)

    const r = await executePluginTask(
      makeTask({ pluginId: "p", handler: "h", args: { foo: 1 } }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(true)
    expect(r.output).toEqual({ hello: "world" })
    expect(pluginExecutionContext("p")).toBeUndefined()
    expect(handler).toHaveBeenCalledTimes(1)
    const call = handler.mock.calls[0] as unknown
    if (!Array.isArray(call) || call.length < 2) {
      throw new Error("handler was not called with the expected argv")
    }
    const args = call[0] as Record<string, unknown>
    const ctx = call[1] as {
      pluginId: string
      taskId: string
      executionId: string
      signal: AbortSignal
    }
    expect(args).toEqual({ foo: 1 })
    expect(ctx.pluginId).toBe("p")
    expect(ctx.taskId).toBe("task-1")
    expect(ctx.executionId).toBe("exec-1")
    expect(ctx.signal).toBeInstanceOf(AbortSignal)
  })

  it("records ctx.log lines on the execution, so getExecutions() returns them", async () => {
    // Before, these went only to the host logger and the run's own log never
    // contained a line the handler wrote.
    reg.registerPluginTaskHandler("p:logs", async (_args, ctx) => {
      ctx.log("info", "fetched", { rows: 3 })
      ctx.log("warn", "slow page")
      return { success: true }
    })
    const execution = makeExecution()
    await executePluginTask(
      makeTask({ pluginId: "p", handler: "logs" }),
      execution,
      new AbortController().signal
    )
    const lines = execution.logs.filter(
      (row) => (row.data as { kind?: string } | undefined)?.kind === PLUGIN_TASK_HANDLER_LOG_KIND
    )
    expect(lines.map((row) => [row.level, row.message, row.data])).toEqual([
      ["info", "fetched", { kind: PLUGIN_TASK_HANDLER_LOG_KIND, data: { rows: 3 } }],
      ["warn", "slow page", { kind: PLUGIN_TASK_HANDLER_LOG_KIND }],
    ])
    // Persisted while the run is still going, not only when it settles.
    expect(updateExecution).toHaveBeenCalledWith(execution)
  })

  it("caps the handler's lines without touching the scheduler's own", async () => {
    reg.registerPluginTaskHandler("p:chatty", async (_args, ctx) => {
      for (let index = 0; index < MAX_HANDLER_LOGS + 5; index += 1) {
        ctx.log("debug", `line ${index}`)
      }
      return { success: true }
    })
    const execution = makeExecution()
    execution.logs.push({
      id: "scheduler-line",
      timestamp: new Date(),
      level: "info",
      message: "Starting task execution",
    })
    await executePluginTask(
      makeTask({ pluginId: "p", handler: "chatty" }),
      execution,
      new AbortController().signal
    )
    const handlerLines = execution.logs.filter(
      (row) => (row.data as { kind?: string } | undefined)?.kind === PLUGIN_TASK_HANDLER_LOG_KIND
    )
    expect(handlerLines).toHaveLength(MAX_HANDLER_LOGS)
    // The oldest handler lines went first; the scheduler's own line stayed.
    expect(handlerLines[handlerLines.length - 1].message).toBe(`line ${MAX_HANDLER_LOGS + 4}`)
    expect(execution.logs.some((row) => row.id === "scheduler-line")).toBe(true)
  })

  it("replaces unserializable log data with a marker instead of failing the run", async () => {
    reg.registerPluginTaskHandler("p:cyclic", async (_args, ctx) => {
      const cyclic: Record<string, unknown> = {}
      cyclic.self = cyclic
      ctx.log("info", "cyclic", cyclic)
      return { success: true }
    })
    const execution = makeExecution()
    const r = await executePluginTask(
      makeTask({ pluginId: "p", handler: "cyclic" }),
      execution,
      new AbortController().signal
    )
    expect(r.success).toBe(true)
    expect(execution.logs[0].data).toEqual({
      kind: PLUGIN_TASK_HANDLER_LOG_KIND,
      data: { unserializable: true },
    })
  })

  it("keeps the handler's metrics with the run on a tagged log entry", async () => {
    reg.registerPluginTaskHandler("p:metrics", async () => ({
      success: true,
      output: { done: true },
      metrics: { itemsProcessed: 7 },
    }))
    const execution = makeExecution()
    const r = await executePluginTask(
      makeTask({ pluginId: "p", handler: "metrics" }),
      execution,
      new AbortController().signal
    )
    expect(r.output).toEqual({ done: true })
    expect(execution.logs).toContainEqual(
      expect.objectContaining({
        data: { kind: PLUGIN_TASK_METRICS_LOG_KIND, metrics: { itemsProcessed: 7 } },
      })
    )
  })

  it("hands an event fire's envelope and the trigger source to the handler", async () => {
    const handler = jest.fn(async () => ({ success: true }))
    reg.registerPluginTaskHandler("p:event", handler)
    const execution = { ...makeExecution(), triggerSource: "event" } as TaskExecution
    await executePluginTask(
      makeTask({
        pluginId: "p",
        handler: "event",
        args: { a: 1 },
        event: { type: "sync:done", source: "plugin:p", data: { n: 2 } },
      }),
      execution,
      new AbortController().signal
    )
    const [args, ctx] = handler.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { event?: unknown; triggerSource?: string },
    ]
    expect(args).toEqual({ a: 1 })
    expect(ctx.event).toEqual({ type: "sync:done", source: "plugin:p", data: { n: 2 } })
    expect(ctx.triggerSource).toBe("event")
  })

  it("gives a non-event run no event", async () => {
    const handler = jest.fn(async () => ({ success: true }))
    reg.registerPluginTaskHandler("p:plain", handler)
    await executePluginTask(
      makeTask({ pluginId: "p", handler: "plain" }),
      makeExecution(),
      new AbortController().signal
    )
    const ctx = (handler.mock.calls[0] as unknown as [unknown, { event?: unknown }])[1]
    expect(ctx.event).toBeUndefined()
  })

  it.each([
    ["says nothing", {}, {}],
    ["refuses another attempt", { retryable: false }, { retryable: false }],
    [
      "cannot tell whether the work was done",
      { terminalReason: "delivery-uncertain" },
      { terminalReason: "delivery-uncertain" },
    ],
    ["allows what is the default anyway", { retryable: true }, {}],
    ["uses a reason that is the host's to give", { terminalReason: "user-cancelled" }, {}],
  ])("reports a failure of a handler that %s", async (_name, said, expected) => {
    const failure = { success: false, error: "refused", ...said } as never
    reg.registerPluginTaskHandler("p:fails", async () => failure)
    await expect(
      executePluginTask(
        makeTask({ pluginId: "p", handler: "fails" }),
        makeExecution(),
        new AbortController().signal
      )
    ).resolves.toEqual({ success: false, output: undefined, error: "refused", ...expected })
  })

  it("reads neither from a handler that succeeded", async () => {
    reg.registerPluginTaskHandler("p:fine", async () => ({
      success: true,
      retryable: false,
      terminalReason: "delivery-uncertain",
    }))
    await expect(
      executePluginTask(
        makeTask({ pluginId: "p", handler: "fine" }),
        makeExecution(),
        new AbortController().signal
      )
    ).resolves.toEqual({ success: true, output: undefined, error: undefined })
  })

  it("captures handler exceptions as a clean failure result", async () => {
    reg.registerPluginTaskHandler("p:err", async () => {
      throw new Error("boom")
    })
    const r = await executePluginTask(
      makeTask({ pluginId: "p", handler: "err" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r.success).toBe(false)
    expect(r.error).toBe("boom")
  })

  it("removes the executionId from active map after the handler resolves", async () => {
    reg.registerPluginTaskHandler("p:h", async () => ({ success: true }))
    await executePluginTask(
      makeTask({ pluginId: "p", handler: "h" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(getActivePluginTaskCount()).toBe(0)
  })

  it("T108 accepts cancellation only for the same plugin and task on the original account", async () => {
    const hold = Promise.withResolvers<void>()
    const ready = Promise.withResolvers<AbortSignal>()
    reg.registerPluginTaskHandler("p:bound", async (_args, ctx) => {
      ready.resolve(ctx.signal)
      await hold.promise
      return { success: true }
    })
    const run = executePluginTask(
      makeTask({ pluginId: "p", handler: "bound" }),
      { ...makeExecution(), runRevision: "live" },
      new AbortController().signal
    )
    try {
      const signal = await ready.promise
      const owner = { pluginId: "p", taskId: "task-1", runRevision: "live" }
      expect(cancelPluginTaskExecution("exec-1", { ...owner, runRevision: "old" })).toBe(false)
      expect(cancelPluginTaskExecution("exec-1", { ...owner, runRevision: null })).toBe(false)
      expect(cancelPluginTaskExecution("exec-1", { ...owner, taskId: "other" })).toBe(false)
      expect(cancelPluginTaskExecution("exec-1", { ...owner, pluginId: "other" })).toBe(false)
      mockHomeActive.mockReturnValue(false)
      expect(cancelPluginTaskExecution("exec-1", owner)).toBe(false)
      expect(signal.aborted).toBe(false)
      mockHomeActive.mockReturnValue(true)
      expect(cancelPluginTaskExecution("exec-1", owner)).toBe(true)
      expect(signal.aborted).toBe(true)
    } finally {
      mockHomeActive.mockReturnValue(true)
      hold.resolve()
      await run
    }
  })

  it("T108 ignores progress and log writes once the handler loses its account", async () => {
    updateExecution.mockClear()
    const execution = makeExecution()
    reg.registerPluginTaskHandler("p:scope", async (_args, ctx) => {
      mockHomeActive.mockReturnValue(false)
      ctx.reportProgress(0.7, "late")
      ctx.log("info", "late")
      return { success: true }
    })
    try {
      await executePluginTask(
        makeTask({ pluginId: "p", handler: "scope" }),
        execution,
        new AbortController().signal
      )
      expect(updateExecution).not.toHaveBeenCalled()
      expect(execution.logs.some((entry) => entry.message.includes("late"))).toBe(false)
    } finally {
      mockHomeActive.mockReturnValue(true)
    }
  })

  it("cancelPluginTaskExecution aborts a running handler via its AbortSignal", async () => {
    let abortFired = false
    reg.registerPluginTaskHandler("p:slow", async (_args, ctx) => {
      // The handler ignores the signal in production code, but here we
      // attach a listener so we can prove cancellation reaches it.
      ctx.signal.addEventListener("abort", () => {
        abortFired = true
      })
      // Yield a microtask so the executor populates `activeExecutions`
      // before we call cancel.
      await Promise.resolve()
      return { success: true }
    })
    const taskPromise = executePluginTask(
      makeTask({ pluginId: "p", handler: "slow" }),
      makeExecution(),
      new AbortController().signal
    )
    // Wait for the executor to register the controller before we cancel.
    await Promise.resolve()
    expect(cancelPluginTaskExecution("exec-1")).toBe(true)
    await taskPromise
    expect(abortFired).toBe(true)
  })
})

describe("cancel/active helpers", () => {
  it("cancelPluginTaskExecution returns false for unknown executionId", () => {
    expect(cancelPluginTaskExecution("does-not-exist")).toBe(false)
  })

  it("isPluginTaskExecutionActive returns false for unknown executionId", () => {
    expect(isPluginTaskExecutionActive("does-not-exist")).toBe(false)
  })

  it("getActivePluginTaskCount starts at zero", () => {
    // No plugin runtime registers active controllers in cognia-next, so the
    // count must remain 0.
    expect(getActivePluginTaskCount()).toBe(0)
  })
})
