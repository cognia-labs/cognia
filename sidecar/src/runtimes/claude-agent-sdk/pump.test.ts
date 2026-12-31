import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { test } from "node:test"
import { captureClaudeRuntime } from "../../../test-support/claude-runtime.ts"
import { startAnthropicPump } from "./pump.ts"
import { createToolSessionContext } from "../../tools/session.ts"
import { openConversationOutput } from "../../tools/state/conversation-output.ts"
import {
  createTerminalReplTools,
  __setNodePtyForTesting,
} from "../../tools/builtin/terminal-repl/index.ts"
import type { PtyExit } from "../../tools/builtin/terminal-repl/index.ts"

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

test("a steer accepted during context capture finishes before session_ended", async () => {
  let finish!: () => void
  const snapshot = new Promise<void>((resolve) => {
    finish = resolve
  })
  let capturing = false
  const { session, events } = captureClaudeRuntime({}, ({ prompt }) => ({
    async *[Symbol.asyncIterator]() {
      for await (const input of prompt) {
        yield {
          type: "result",
          subtype: "success",
          terminal_reason: "completed",
          user_message_uuids: [input.uuid],
        }
      }
    },
    async getContextUsage() {
      capturing = true
      await snapshot
      return {
        maxTokens: 1000,
        rawMaxTokens: 1000,
        apiUsage: null,
        totalTokens: 50,
        percentage: 5,
        categories: [],
        gridRows: [],
        model: "test",
        memoryFiles: [],
        mcpTools: [],
        agents: [],
        isAutoCompactEnabled: true,
      }
    },
    interrupt() {},
  }))
  await flush()
  assert.equal(capturing, true)
  assert.equal(session.pushUserMessage("steer", "now"), true)
  finish()
  await flush()
  const frames = events.filter(
    (frame) =>
      frame.type === "session_ended" || (frame.event as { type?: string })?.type === "result"
  )
  assert.deepEqual(
    frames.map((frame) => frame.type),
    ["event", "event", "session_ended"]
  )
  const intermediate = frames[0]!.event as Record<string, unknown>
  assert.equal(intermediate.__cogniaIntermediateSteerResult, true)
  assert.equal(intermediate.context_usage, undefined)
  assert.ok((frames[1]!.event as Record<string, unknown>).context_usage)
})

for (const [count, folded] of [
  [1, false],
  [4, false],
  [1, true],
] as const) {
  test(`steer settles each consumed UUID once (count=${count}, folded into tool loop=${folded})`, async () => {
    const ids: string[] = []
    const { session, events } = captureClaudeRuntime({}, ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        for await (const input of prompt) {
          ids.push(String(input.uuid))
          if (ids.length === 1) {
            if (folded)
              yield { type: "assistant", message: { content: [{ type: "tool_use", id: "t" }] } }
            else
              yield {
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                terminal_reason: "aborted_streaming",
                user_message_uuids: [input.uuid],
                queued_turn_count: 0,
              }
          }
          if (ids.length === count + 1) {
            yield {
              type: "result",
              subtype: "success",
              terminal_reason: "completed",
              user_message_uuids: ids.slice(folded ? 0 : 1),
              queued_turn_count: 0,
            }
            break
          }
        }
      },
      interrupt() {},
    }))
    for (let i = 0; i < count; i++) session.pushUserMessage("steer-" + i, "now")
    await flush()
    const ended = events.filter((frame) => frame.type === "session_ended")
    assert.equal(ended.length, 1)
    assert.equal(ended[0]!.error, undefined)
    assert.equal(ended[0]!.interrupted, undefined)
    assert.equal(new Set(ids).size, count + 1)
    assert.equal(
      events.filter(
        (frame) => (frame.event as Record<string, unknown>)?.__cogniaIntermediateSteerResult
      ).length,
      folded ? 0 : 1
    )
  })
}

test("a protected query keeps the original interrupt or budget cause on rejection", async () => {
  for (const exhausted of [false, true]) {
    const { session, events } = captureClaudeRuntime(
      {
        claudeAgentSdk: { version: 1, unattendedRetry: { maxWaitMs: 60000 } },
        ...(exhausted ? { runBudget: { tokens: 1 } } : {}),
      },
      () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "assistant", message: { id: "m", usage: { input_tokens: 10 } } }
          await new Promise(() => {})
        },
        interrupt() {},
      })
    )
    await flush()
    if (!exhausted) await session.q.interrupt()
    await flush()
    const ended = events.filter((frame) => frame.type === "session_ended")
    assert.equal(ended.length, 1)
    if (exhausted) assert.match(String(ended[0]!.error), /budget is used up/)
    else {
      assert.equal(ended[0]!.interrupted, true)
      assert.equal(ended[0]!.error, undefined)
    }
  }
})

for (const withStart of [true, false]) {
  test(`a final usage delta charges the original input once (message_start=${withStart})`, async () => {
    let interrupts = 0
    const message = { id: "m", usage: { input_tokens: 10, output_tokens: 1 } }
    const { events, options } = captureClaudeRuntime(
      { runBudget: { tokens: 20 }, includePartialMessages: false },
      () => ({
        async *[Symbol.asyncIterator]() {
          if (withStart) yield { type: "stream_event", event: { type: "message_start", message } }
          yield { type: "assistant", message }
          assert.equal(interrupts, 0)
          yield {
            type: "stream_event",
            event: { type: "message_delta", usage: { output_tokens: 10 } },
          }
          assert.equal(interrupts, 1)
          yield { type: "assistant", message }
          yield {
            type: "result",
            subtype: "error_during_execution",
            terminal_reason: "aborted_tools",
          }
        },
        interrupt() {
          interrupts++
        },
      })
    )
    await flush()
    assert.equal(interrupts, 1)
    assert.equal(options.includePartialMessages, true)
    assert.equal(
      events.some((frame) => (frame.event as Record<string, unknown>)?.type === "stream_event"),
      false
    )
    assert.match(
      String(events.find((frame) => frame.type === "session_ended")?.error),
      /budget is used up/
    )
  })
}

test("the main assistant owns the served model even with interleaved subagents", async () => {
  const { events } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      for (const model of ["A", "B", "C"])
        yield {
          type: "assistant",
          parent_tool_use_id: model === "A" ? null : "tool-" + model,
          message: { id: model, model },
        }
      yield { type: "result", subtype: "success" }
    },
    interrupt() {},
  }))
  await flush()
  const ended = events.find((frame) => frame.type === "session_ended")
  assert.deepEqual((ended?.result as Record<string, unknown>)?.served_by, {
    model_id: "A",
    provider_id: "anthropic",
  })
})

test("requested structured output has the same verdict in raw and terminal frames", async () => {
  for (const requested of [true, false])
    for (const returned of [false, true]) {
      const { events } = captureClaudeRuntime(
        requested
          ? {
              claudeAgentSdk: {
                version: 1,
                outputFormat: { type: "json_schema", schema: { type: "object" } },
              },
            }
          : {},
        () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: "result",
              subtype: "success",
              result: "prose",
              ...(returned ? { structured_output: {} } : {}),
            }
          },
          interrupt() {},
        })
      )
      await flush()
      const ended = events.find((frame) => frame.type === "session_ended")
      assert.equal(ended?.code, requested && !returned ? "structured_output_missing" : undefined)
      assert.equal(!!ended?.error, requested && !returned)
      const raw = events.find((frame) => frame.type === "event")?.event
      assert.deepEqual(ended?.result, raw)
      assert.equal(
        (raw as Record<string, unknown>).__cogniaExpectStructuredOutput === true,
        requested
      )
    }
})

test(
  "native background Bash/Task jobs and tool disposal outlive the result frame",
  { skip: process.platform === "win32" },
  async (t) => {
    const events: Record<string, unknown>[] = []
    let finishTasks!: () => void
    let disposeTools!: () => void
    const tasks = new Promise<void>((resolve) => {
      finishTasks = resolve
    })
    const tools = new Promise<void>((resolve) => {
      disposeTools = resolve
    })
    let onExit: ((exit: PtyExit) => void) | undefined
    let exited = false
    t.mock.method(process, "kill", (pid: number) => {
      assert.equal(pid, -2147483647)
      if (exited) throw Object.assign(new Error("group empty"), { code: "ESRCH" })
      return true
    })
    __setNodePtyForTesting({
      spawn() {
        return {
          // A known, absent Unix group becomes provably empty after onExit.
          pid: 2147483647,
          write() {},
          onData() {},
          onExit(listener) {
            onExit = listener
          },
          kill() {
            void tools.then(() => {
              exited = true
              onExit?.({ exitCode: 0 })
            })
          },
        }
      },
    })
    t.after(() => {
      finishTasks()
      disposeTools()
      __setNodePtyForTesting(undefined)
    })
    const repl = createTerminalReplTools({ sessionId: "background-sdk" })[0]!
    const spawned = await repl.handler({
      agentId: "background-sdk",
      shell: "/bin/sh",
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    })
    assert.equal(spawned.isError, undefined)
    let closed = false
    // Tool resources are owned by an executor, not by the conversation id.
    const toolSession = createToolSessionContext({
      sessionId: "conversation-sdk",
      executorId: "background-sdk",
      sendOptions: {},
    })
    startAnthropicPump({
      sessionId: "conversation-sdk",
      sendOptions: {},
      emit: (event: Record<string, unknown>) => {
        events.push(event)
      },
      log() {},
      toolSession,
      pluginToolNameAliases: new Map(),
      mcpAutoReconnect: { onEvent() {} },
      mcpStderrSink: { end() {} },
      state: { pendingPromptIds: new Set(["first"]) },
      waitForProcessExit: async () => {},
      session: { closeInput() {}, drainPending() {} },
      q: {
        async *[Symbol.asyncIterator]() {
          yield {
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [{ task_id: "bash" }, { task_id: "Task" }],
          }
          yield { type: "result", subtype: "success" }
          await tasks
          yield { type: "system", subtype: "background_tasks_changed", tasks: [] }
        },
        interrupt() {},
        close() {
          closed = true
        },
      },
    } as unknown as Parameters<typeof startAnthropicPump>[0])
    await flush()
    assert.equal(
      events.some((event) => event.type === "session_ended"),
      true
    )
    assert.equal(
      events.some((event) => event.type === "session_disposed"),
      false
    )
    finishTasks()
    await flush()
    assert.equal(closed, true)
    assert.equal(
      events.some((event) => event.type === "session_disposed"),
      false
    )
    disposeTools()
    await flush()
    assert.equal(events.filter((event) => event.type === "session_disposed").length, 1)
  }
)

test("iterator end with live native SDK tasks never proves disposal", async () => {
  const { events } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "Task" }] }
      yield { type: "result", subtype: "success" }
    },
    interrupt() {},
    close() {},
  }))
  await flush()
  assert.equal(
    events.some((event) => event.type === "session_disposed"),
    false
  )
})

test("a steered query waits for both results and emits one terminal frame", async () => {
  const { session, events } = captureClaudeRuntime({}, ({ prompt }) => ({
    async *[Symbol.asyncIterator]() {
      for await (const message of prompt)
        yield { type: "result", subtype: "success", session_id: message.session_id }
    },
    interrupt() {},
    close() {},
  }))
  session.pushUserMessage("steer", "now")
  await flush()
  assert.equal(events.filter((event) => event.type === "sdk_session_id").length, 1)
  assert.equal(events.filter((event) => event.type === "event").length, 2)
  assert.equal(events.filter((event) => event.type === "session_ended").length, 1)
  assert.equal(session._ended, true)
  assert.equal(session.pushUserMessage("closed"), false)
})

test("provider failure results retain HTTP status through the terminal boundary", async () => {
  const { events, session } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      yield {
        type: "result",
        subtype: "success",
        terminal_reason: "api_error",
        api_error_status: 404,
        result: "missing model",
      }
    },
    interrupt() {},
    close() {},
  }))
  await flush()
  const terminal = events.find((event) => event.type === "session_ended")!
  assert.equal(terminal.httpStatus, 404)
  assert.match(String(terminal.error), /HTTP 404.*missing model/)
  assert.equal(session._ended, true)
})

test("iterator errors settle the session once and retain the error message", async () => {
  const { events, session } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      throw new Error("transport broke")
    },
    interrupt() {},
    close() {},
  }))
  await flush()
  assert.deepEqual(
    events.filter((event) => event.type === "session_ended"),
    [{ type: "session_ended", sessionId: "test-session", error: "transport broke" }]
  )
  assert.equal(session._ended, true)
  session.closeInput()
})

test("a query that ends without a result is not a clean end", async () => {
  // The CLI went away mid-turn: calling that a clean end reported unfinished
  // work as done to every consumer.
  const { events } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "assistant", message: { id: "m", content: [{ type: "text", text: "Part" }] } }
    },
    interrupt() {},
    close() {},
  }))
  await flush()
  const ended = events.filter((event) => event.type === "session_ended")
  assert.equal(ended.length, 1)
  assert.equal(ended[0]!.code, "runtime_ended_without_result")
  assert.match(String(ended[0]!.error), /without reporting a result/)
})

test("a stopped turn ends interrupted, whether or not the SDK answered first", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { events, session } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "assistant", message: { id: "m", content: [{ type: "text", text: "Part" }] } }
      await gate
      yield { type: "result", subtype: "success", terminal_reason: "aborted_streaming" }
    },
    interrupt() {},
    close() {},
  }))
  await flush()
  // The host's interrupt handler drains the session after `q.interrupt()`.
  session.drainPending("interrupted")
  release()
  await flush()
  const [ended] = events.filter((event) => event.type === "session_ended")
  assert.equal(ended!.interrupted, true)
  assert.equal(ended!.error, undefined)
})

test("a spent run budget ends the turn with the budget error, not as a Stop", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let interrupts = 0
  const { events } = captureClaudeRuntime({ runBudget: { tokens: 1 } }, () => ({
    async *[Symbol.asyncIterator]() {
      yield {
        type: "assistant",
        message: { id: "m", usage: { input_tokens: 2 }, content: [{ type: "text", text: "P" }] },
      }
      await gate
      yield { type: "result", subtype: "success", terminal_reason: "aborted_streaming" }
    },
    interrupt() {
      interrupts += 1
      release()
    },
    close() {},
  }))
  await flush()
  await flush()
  assert.equal(interrupts, 1)
  const [ended] = events.filter((event) => event.type === "session_ended")
  assert.match(String(ended!.error), /budget is used up/)
  assert.equal(ended!.interrupted, undefined)
})

test("a turn the SDK finished stays finished after a late stop", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { events, session } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      await gate
      yield { type: "result", subtype: "success", terminal_reason: "completed" }
    },
    interrupt() {},
    close() {},
  }))
  await flush()
  session.drainPending("interrupted")
  release()
  await flush()
  const [ended] = events.filter((event) => event.type === "session_ended")
  assert.equal(ended!.interrupted, undefined)
  assert.equal(ended!.error, undefined)
})

test("G3: a live native background task refuses personal admission", async () => {
  let finish!: () => void
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  const { session } = captureClaudeRuntime({}, () => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "Task" }] }
      await done
      yield { type: "system", subtype: "background_tasks_changed", tasks: [] }
    },
    interrupt() {},
    close() {},
  }))
  try {
    await flush()
    await assert.rejects(
      (session as typeof session & { fencePersonalEgress(): Promise<void> }).fencePersonalEgress(),
      /isolation unconfirmed/
    )
  } finally {
    finish()
    session.closeInput()
    await flush()
  }
})

test("H3: native fence refuses an unconfirmed descendant proof after direct PIDs end", async (t) => {
  const toolSession = createToolSessionContext({ sessionId: "proof", sendOptions: {} })
  t.mock.method(toolSession, "disposeProcesses", async () => {})
  t.mock.method(toolSession, "hasRunningProcesses", async () => false)
  t.mock.method(toolSession, "hasLiveProcesses", async () => true)
  let finish!: () => void
  const running = new Promise<void>((resolve) => {
    finish = resolve
  })
  const session = {
    closeInput() {},
    drainPending() {},
    fencePersonalEgress: undefined as undefined | (() => Promise<void>),
  }
  startAnthropicPump({
    sessionId: "proof",
    sendOptions: {},
    emit() {},
    log() {},
    toolSession,
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {},
    session,
    q: {
      async *[Symbol.asyncIterator]() {
        await running
      },
      interrupt() {},
      close() {
        finish()
      },
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  try {
    await assert.rejects(session.fencePersonalEgress!(), /isolation unconfirmed/)
  } finally {
    finish()
    await flush()
  }
})

test("an unconfirmed stop proof still settles the leader and releases its wake hold", async (t) => {
  // Windows shape: proof can never be confirmed, so session_disposed never
  // arrives. The leader-settled turn_settled must still report the executor idle.
  const events: Record<string, unknown>[] = []
  const toolSession = createToolSessionContext({
    sessionId: "windows-chat",
    executorId: "windows-executor",
    sendOptions: {},
  })
  t.mock.method(toolSession, "disposeProcesses", async () => {})
  t.mock.method(toolSession, "hasRunningProcesses", async () => false)
  t.mock.method(toolSession, "hasLiveProcesses", async () => true)
  startAnthropicPump({
    sessionId: "windows-chat",
    sendOptions: {},
    emit: (event: Record<string, unknown>) => {
      events.push(event)
    },
    log() {},
    toolSession,
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {},
    session: { closeInput() {}, drainPending() {} },
    q: {
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success" }
      },
      interrupt() {},
      close() {},
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  await flush()
  await flush()
  const executorId = events.find((event) => event.type === "executor_started")?.executorId
  assert.equal(typeof executorId, "string")
  assert.deepEqual(
    events.filter((event) => event.type === "turn_settled"),
    [
      {
        type: "turn_settled",
        sessionId: "windows-chat",
        executorId,
        backgroundProcessesRunning: false,
      },
    ]
  )
  assert.equal(
    events.some((event) => event.type === "session_disposed"),
    false
  )
})

test("a CLI whose exit is unknown keeps the executor's wake hold", async (t) => {
  const events: Record<string, unknown>[] = []
  const toolSession = createToolSessionContext({ sessionId: "stuck", sendOptions: {} })
  t.mock.method(toolSession, "disposeProcesses", async () => {})
  t.mock.method(toolSession, "hasRunningProcesses", async () => false)
  startAnthropicPump({
    sessionId: "stuck",
    sendOptions: {},
    emit: (event: Record<string, unknown>) => {
      events.push(event)
    },
    log() {},
    toolSession,
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {
      throw new Error("exit unobserved")
    },
    session: { closeInput() {}, drainPending() {} },
    q: {
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success" }
      },
      interrupt() {},
      close() {},
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  await flush()
  await flush()
  const settled = events.filter((event) => event.type === "turn_settled")
  assert.equal(settled.length, 1)
  assert.equal(settled[0]!.backgroundProcessesRunning, true)
  assert.equal(
    events.some((event) => event.type === "session_disposed"),
    false
  )
})

test("a CLI leader that exited settles the turn even when its group proof fails", async (t) => {
  // Windows shape with a real tracker contract: proof rejects, leaders closed.
  const events: Record<string, unknown>[] = []
  const toolSession = createToolSessionContext({ sessionId: "unproven", sendOptions: {} })
  t.mock.method(toolSession, "disposeProcesses", async () => {})
  t.mock.method(toolSession, "hasRunningProcesses", async () => false)
  startAnthropicPump({
    sessionId: "unproven",
    sendOptions: {},
    emit: (event: Record<string, unknown>) => {
      events.push(event)
    },
    log() {},
    toolSession,
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {
      throw new Error("Claude CLI process group stop unconfirmed")
    },
    waitForLeaderExit: async () => {},
    session: { closeInput() {}, drainPending() {} },
    q: {
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success" }
      },
      interrupt() {},
      close() {},
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  await flush()
  await flush()
  const settled = events.filter((event) => event.type === "turn_settled")
  assert.equal(settled.length, 1)
  assert.equal(settled[0]!.backgroundProcessesRunning, false)
  assert.equal(
    events.some((event) => event.type === "session_disposed"),
    false
  )
})

test("emits per-model-call agent_trace_span frames through startAnthropicPump including pre-stream errors", async (t) => {
  const events: Record<string, unknown>[] = []
  const toolSession = createToolSessionContext({ sessionId: "step-pump", sendOptions: {} })
  t.mock.method(toolSession, "disposeProcesses", async () => {})
  t.mock.method(toolSession, "hasRunningProcesses", async () => false)
  const parent = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01"
  startAnthropicPump({
    sessionId: "step-pump",
    sendOptions: { traceparent: parent, model: "claude-sonnet-4-6", provider: "anthropic" },
    emit: (event: Record<string, unknown>) => {
      events.push(event)
    },
    log() {},
    toolSession,
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {},
    waitForLeaderExit: async () => {},
    session: { closeInput() {}, drainPending() {} },
    q: {
      async *[Symbol.asyncIterator]() {
        yield {
          type: "assistant",
          message: {
            id: "msg_pump_1",
            model: "claude-sonnet-4-6-20260501",
            stop_reason: "end_turn",
            usage: { input_tokens: 20, output_tokens: 10 },
          },
        }
        yield { type: "result", subtype: "success", is_error: false }
      },
      interrupt() {},
      close() {},
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  await flush()
  await flush()
  const spans = events.filter((event) => event.type === "agent_trace_span")
  assert.equal(spans.length, 1)
  assert.equal(spans[0]!.operationName, "chat")
  assert.equal(spans[0]!.traceparent, parent)
  const attrs = spans[0]!.attributes as Record<string, unknown>
  assert.equal(attrs["gen_ai.request.model"], "claude-sonnet-4-6")
  assert.equal(attrs["gen_ai.response.model"], "claude-sonnet-4-6-20260501")
  assert.equal(attrs["cognia.accounting.scope"], "component")
  assert.equal(attrs["cognia.span.local"], undefined)
})

test("pump attaches served_by on result from upstream assistant model", async () => {
  const events: Array<Record<string, unknown>> = []
  const q = (async function* () {
    yield {
      type: "assistant",
      message: { id: "msg-1", model: "claude-haiku-4-5-20251001", content: [] },
    }
    yield {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 12,
      session_id: "sdk-1",
    }
  })()
  startAnthropicPump({
    sessionId: "s-fallback",
    sendOptions: { provider: "anthropic", model: "claude-sonnet-4-6" } as never,
    emit: (frame) => events.push(frame as Record<string, unknown>),
    log: () => {},
    q: q as never,
    mcpAutoReconnect: { onEvent: () => {} } as never,
    pluginToolNameAliases: new Map(),
    session: { closeInput: () => {}, drainPending: () => {} } as never,
    state: { pendingPromptIds: new Set(["first"]), stopCause: null } as never,
    mcpStderrSink: { flush: () => {}, end: () => {} } as never,
    toolSession: createToolSessionContext({ sessionId: "s-fallback", sendOptions: {} }),
    waitForProcessExit: async () => {},
    waitForLeaderExit: async () => {},
  })
  await flush()
  await flush()
  const resultEnvelope = events.find(
    (e) => e.type === "event" && (e.event as { type?: string })?.type === "result"
  )
  assert.deepEqual((resultEnvelope?.event as { served_by?: unknown })?.served_by, {
    provider_id: "anthropic",
    model_id: "claude-haiku-4-5-20251001",
  })
})

test("an in-memory conversation's private files are removed after the CLI exits and before the turn settles", async (t) => {
  const order: string[] = []
  const events: Record<string, unknown>[] = []
  const toolSession = createToolSessionContext({ sessionId: "incognito", sendOptions: {} })
  t.mock.method(toolSession, "disposeProcesses", async () => {})
  t.mock.method(toolSession, "hasRunningProcesses", async () => false)
  t.mock.method(toolSession, "hasLiveProcesses", async () => false)
  startAnthropicPump({
    sessionId: "incognito",
    sendOptions: {},
    emit: (event: Record<string, unknown>) => {
      events.push(event)
      if (event.type === "turn_settled") order.push("turn_settled")
    },
    log() {},
    toolSession,
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {
      await flush()
      order.push("cli_exited")
    },
    releaseRuntimeFiles: async () => {
      order.push("released")
    },
    session: { closeInput() {}, drainPending() {} },
    q: {
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success" }
      },
      interrupt() {},
      close() {},
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  for (let i = 0; i < 5; i++) await flush()
  assert.deepEqual(order, ["cli_exited", "released", "turn_settled"])
})

test("a turn leaves its long command output to the conversation's next turn", async () => {
  type Handler = { handler: (args: unknown) => Promise<{ content: { text: string }[] }> }
  const turn = async (name: string, args: Record<string, unknown>) => {
    let text = ""
    const { events } = captureClaudeRuntime(
      { toolSurface: undefined, builtinTools: { coreFiles: true, coreFilesOnAnthropic: true } },
      ({ options }) => ({
        async *[Symbol.asyncIterator]() {
          const server = options.mcpServers?.["cognia-tools"] as unknown as {
            instance: { _registeredTools: Record<string, Handler> }
          }
          const result = await server.instance._registeredTools[name]!.handler(args)
          text = result.content[0]!.text
          yield { type: "result", subtype: "success", terminal_reason: "completed" }
        },
        interrupt() {},
        close() {},
      })
    )
    while (!events.some((event) => event.type === "session_disposed")) await flush()
    return text
  }
  const long = `${JSON.stringify(process.execPath)} -e "for (let i = 1; i < 9000; i++) console.log('line ' + i)"`
  const file = (await turn("bash", { command: long })).match(/full output: (.+?\.log)/)?.[1]
  assert.ok(file, "the output was too long for the answer")
  assert.match(await turn("read", { file_path: file, offset: 4500, limit: 1 }), /line 4500/)
  assert.equal(existsSync(file), true)

  await openConversationOutput("test-session").dispose()
  assert.equal(existsSync(file), false)
})

test("a failed private-file removal is logged and the turn still settles", async (t) => {
  const logs: string[] = []
  const events: Record<string, unknown>[] = []
  const toolSession = createToolSessionContext({ sessionId: "incognito-fail", sendOptions: {} })
  t.mock.method(toolSession, "disposeProcesses", async () => {})
  t.mock.method(toolSession, "hasRunningProcesses", async () => false)
  t.mock.method(toolSession, "hasLiveProcesses", async () => false)
  startAnthropicPump({
    sessionId: "incognito-fail",
    sendOptions: {},
    emit: (event: Record<string, unknown>) => {
      events.push(event)
    },
    log: (_level: string, message: string) => {
      logs.push(message)
    },
    toolSession,
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {},
    releaseRuntimeFiles: async () => {
      throw new Error("EBUSY")
    },
    session: { closeInput() {}, drainPending() {} },
    q: {
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success" }
      },
      interrupt() {},
      close() {},
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  for (let i = 0; i < 5; i++) await flush()
  assert.ok(logs.some((message) => /runtime files not removed: Error: EBUSY/.test(message)))
  assert.equal(events.filter((event) => event.type === "turn_settled").length, 1)
})

test("pump stamps last main-loop step context_tokens/context_window and summary snapshot on result", async () => {
  const events: Record<string, unknown>[] = []
  let capturedDetail: unknown
  startAnthropicPump({
    sessionId: "s-context-step",
    sendOptions: { provider: "anthropic", model: "claude-sonnet-4-6" },
    emit: (event: Record<string, unknown>) => {
      events.push(event)
    },
    log() {},
    toolSession: {
      disposeResolvers() {},
      disposeProcesses: async () => {},
      releaseOutput() {},
      hasLiveProcesses: async () => false,
      hasRunningProcesses: async () => false,
    },
    pluginToolNameAliases: new Map(),
    mcpAutoReconnect: { onEvent() {} },
    mcpStderrSink: { end() {} },
    state: { pendingPromptIds: new Set(["first"]) },
    waitForProcessExit: async () => {},
    waitForLeaderExit: async () => {},
    session: { closeInput() {}, drainPending() {} },
    q: {
      async *[Symbol.asyncIterator]() {
        // Step 1 (main loop): 40K prompt + 200 output
        yield {
          type: "stream_event",
          event: {
            type: "message_start",
            message: {
              id: "msg_step_1",
              usage: { input_tokens: 1_000, cache_read_input_tokens: 39_000 },
            },
          },
        }
        yield {
          type: "stream_event",
          event: { type: "message_delta", usage: { output_tokens: 200 } },
        }
        // Interleaved subagent call must NOT overwrite main-loop occupancy.
        yield {
          type: "assistant",
          parent_tool_use_id: "toolu_sub",
          message: {
            id: "msg_sub_1",
            usage: { input_tokens: 99_000, output_tokens: 5_000 },
          },
        }
        // Step 2 (final main-loop step): 50K prompt + 400 output
        yield {
          type: "assistant",
          message: {
            id: "msg_step_2",
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 2_000,
              cache_read_input_tokens: 45_000,
              cache_creation_input_tokens: 3_000,
              output_tokens: 400,
            },
          },
        }
        // Cumulative turn result (sum of step 1 + step 2 = 90K input + 600 output)
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "sdk-ctx-1",
          total_cost_usd: 0.12,
          usage: {
            input_tokens: 3_000,
            cache_read_input_tokens: 84_000,
            cache_creation_input_tokens: 3_000,
            output_tokens: 600,
          },
          modelUsage: {
            "claude-sonnet-4-6": {
              inputTokens: 3_000,
              outputTokens: 600,
              cacheReadInputTokens: 84_000,
              cacheCreationInputTokens: 3_000,
              contextWindow: 1_000_000,
              costUSD: 0.12,
            },
          },
        }
      },
      async getContextUsage(opts?: { detail?: string }) {
        capturedDetail = opts?.detail
        return {
          totalTokens: 50_400,
          maxTokens: 1_000_000,
          percentage: 5.04,
          categories: [{ id: "messages", name: "Messages", tokens: 50_400, kind: "used" }],
          isAutoCompactEnabled: true,
        }
      },
      interrupt() {},
      close() {},
    },
  } as unknown as Parameters<typeof startAnthropicPump>[0])
  for (let i = 0; i < 8; i++) await flush()
  const resultFrame = events.find(
    (e) => e.type === "event" && (e.event as { type?: string } | undefined)?.type === "result"
  )
  assert.ok(resultFrame, "result frame emitted")
  const result = resultFrame.event as Record<string, unknown>
  const usage = result.usage as Record<string, unknown>
  // Billing fields stay intact while window occupancy reflects ONLY final main step.
  assert.equal(usage.cache_read_input_tokens, 84_000)
  assert.equal(usage.context_input_tokens, 50_000)
  assert.equal(usage.context_tokens, 50_400)
  assert.equal(usage.context_window, 1_000_000)
  assert.equal(capturedDetail, "summary")
  assert.equal((result.context_usage as { totalTokens?: number })?.totalTokens, 50_400)
})
