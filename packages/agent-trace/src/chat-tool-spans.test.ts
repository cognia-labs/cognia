import type { AgentTraceSpan } from "./types"
import {
  __resetAgentTraceEmitterForTesting,
  __setAgentTraceNowForTesting,
  endSpan,
  isAgentTraceSpanActive,
  recordEvent,
  setAgentTraceWriter,
  startSpan,
} from "./emitter"
import {
  __pendingToolSpanCountForTesting,
  __resetToolSpansForTesting,
  clearToolSpansForSession,
  __permissionAskCountForTesting,
  handleSdkEventForToolSpans,
  noteToolPermissionAnswered,
  noteToolPermissionRequested,
  noteToolPermissionResolved,
  withdrawToolPermissionAnswer,
  setToolSpanEventPublisher,
  reapStaleToolSpans,
  toolSpanIdFor,
  TOOL_SPAN_SYSTEM_EVENTS,
} from "./chat-tool-spans"

const mockEmit = jest.fn()

function captureWriter(): AgentTraceSpan[] {
  const spans: AgentTraceSpan[] = []
  setAgentTraceWriter((s) => spans.push(s))
  return spans
}

beforeEach(() => {
  __resetAgentTraceEmitterForTesting()
  __resetToolSpansForTesting()
  setToolSpanEventPublisher(mockEmit)
  mockEmit.mockClear()
})

afterEach(() => {
  __setAgentTraceNowForTesting(null)
})

describe("handleSdkEventForToolSpans — bus events", () => {
  it("emits TOOL_CALL_STARTED (ids + tool name + provider, no input) on span open", () => {
    captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_a", name: "mcp__lark__send", input: { x: 1 } }],
        },
      },
    })
    expect(mockEmit).toHaveBeenCalledWith(TOOL_SPAN_SYSTEM_EVENTS.TOOL_CALL_STARTED, {
      sessionId: "s1",
      toolUseId: "toolu_a",
      toolName: "mcp__lark__send",
      provider: "cognia.plugin",
    })
    const startPayloads = mockEmit.mock.calls
      .filter((c) => c[0] === TOOL_SPAN_SYSTEM_EVENTS.TOOL_CALL_STARTED)
      .map((c) => c[1])
    // PII red-line: the tool input must never ride on the bus payload.
    for (const p of startPayloads) expect(p).not.toHaveProperty("input")
  })

  it("emits TOOL_CALL_COMPLETED (ids + isError, no result) on span close", () => {
    captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_a", name: "Read" }] },
      },
    })
    mockEmit.mockClear()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "toolu_a", is_error: true, content: "boom" },
          ],
        },
      },
    })
    expect(mockEmit).toHaveBeenCalledWith(TOOL_SPAN_SYSTEM_EVENTS.TOOL_CALL_COMPLETED, {
      sessionId: "s1",
      toolUseId: "toolu_a",
      isError: true,
    })
    const donePayloads = mockEmit.mock.calls
      .filter((c) => c[0] === TOOL_SPAN_SYSTEM_EVENTS.TOOL_CALL_COMPLETED)
      .map((c) => c[1])
    for (const p of donePayloads) {
      expect(p).not.toHaveProperty("content")
      expect(p).not.toHaveProperty("resultPreview")
    }
  })
})

describe("handleSdkEventForToolSpans — tool_use", () => {
  it("opens an execute_tool span per tool_use block on an assistant event", () => {
    const spans = captureWriter()
    const mutated = handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "ok" },
            { type: "tool_use", id: "toolu_a", name: "Read", input: { path: "/x" } },
            { type: "tool_use", id: "toolu_b", name: "mcp__lark__send" },
          ],
        },
      },
    })
    expect(mutated).toBe(2)
    expect(__pendingToolSpanCountForTesting("s1")).toBe(2)
    // No span emitted yet (only opened); flush by ending each one.
    expect(spans).toHaveLength(0)
  })

  it("uses anthropic provider for native tools and cognia.plugin for mcp__ tools", () => {
    const spans = captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_native", name: "Read" },
            { type: "tool_use", id: "toolu_plugin", name: "mcp__lark__send" },
          ],
        },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "toolu_native", content: "ok" },
            { type: "tool_result", tool_use_id: "toolu_plugin", content: "ok" },
          ],
        },
      },
    })
    expect(spans.map((s) => s.providerName).sort()).toEqual(["anthropic", "cognia.plugin"])
    expect(spans.find((s) => s.toolName === "Read")?.providerName).toBe("anthropic")
    expect(spans.find((s) => s.toolName === "mcp__lark__send")?.providerName).toBe("cognia.plugin")
  })

  it("ignores duplicate tool_use blocks (same tool_use_id reuses the existing spanId)", () => {
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_a", name: "Read" }],
        },
      },
    })
    const mutated = handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_a", name: "Read" }],
        },
      },
    })
    expect(mutated).toBe(0)
    expect(__pendingToolSpanCountForTesting("s1")).toBe(1)
  })

  it("opens one span per execution when a snapshot replays a finished tool_use", () => {
    // The standalone mapper re-sends every completed call in each later
    // assistant snapshot; the replay must not become a second execution.
    const spans = captureWriter()
    const toolUse = {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "toolu_a", name: "Read" }] },
    }
    const toolResult = {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "ok" }] },
    }
    const send = (event: Parameters<typeof handleSdkEventForToolSpans>[0]["event"]) =>
      handleSdkEventForToolSpans({
        sessionId: "s1",
        traceId: "trace-1",
        parentSpanId: "1111222233334444",
        event,
      })
    send(toolUse)
    send(toolResult)
    expect(send(toolUse)).toBe(0)
    send(toolResult)
    expect(spans.filter((span) => span.toolName === "Read")).toHaveLength(1)
    expect(__pendingToolSpanCountForTesting("s1")).toBe(0)
  })

  it("forgets a pending tool call once the emitter reaped its abandoned trace", () => {
    let now = 1_000
    __setAgentTraceNowForTesting(() => now)
    const send = (traceId: string, id: string) =>
      handleSdkEventForToolSpans({
        sessionId: "s1",
        traceId,
        parentSpanId: "1111222233334444",
        event: {
          type: "assistant",
          message: { content: [{ type: "tool_use", id, name: "Read" }] },
        },
      })
    send("trace-stale", "toolu_stale")
    now += 31 * 60_000
    send("trace-fresh", "toolu_fresh")
    expect(__pendingToolSpanCountForTesting("s1")).toBe(1)
  })
})

describe("reapStaleToolSpans", () => {
  afterEach(() => __setAgentTraceNowForTesting(null))

  it("keeps a long-running tool whose turn is still making progress", () => {
    // A tool older than the reaper window used to be forgotten here on the
    // next tool_use, so its late result had nothing to close.
    const spans = captureWriter()
    let now = 10_000
    __setAgentTraceNowForTesting(() => now)
    const root = startSpan({
      operationName: "invoke_agent",
      providerName: "anthropic",
      sessionId: "s1",
      surface: "chat",
    })
    const send = (event: Parameters<typeof handleSdkEventForToolSpans>[0]["event"]) =>
      handleSdkEventForToolSpans({
        sessionId: "s1",
        traceId: root.traceId,
        parentSpanId: root.spanId,
        event,
      })
    send({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "toolu_long", name: "Bash" }] },
    })
    for (let minute = 0; minute < 45; minute += 10) {
      now += 10 * 60_000
      recordEvent(root.spanId, { name: "progress", at: now })
    }
    send({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "toolu_next", name: "Read" }] },
    })
    expect(reapStaleToolSpans()).toBe(0)
    send({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "toolu_long", content: "done" }] },
    })
    const long = spans.find((span) => span.toolName === "Bash")
    expect(long?.status).toBe("ok")
    expect(long?.durationMs).toBe(50 * 60_000)
  })
})

describe("handleSdkEventForToolSpans — tool_result", () => {
  it("closes the span and records outputPreview when content is text", () => {
    const spans = captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_a", name: "Read" }] },
      },
    })
    const mutated = handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "file contents" }],
        },
      },
    })
    expect(mutated).toBe(1)
    expect(spans).toHaveLength(1)
    expect(spans[0].operationName).toBe("execute_tool")
    expect(spans[0].toolName).toBe("Read")
    expect(spans[0].parentSpanId).toBe("1111222233334444")
    expect(spans[0].traceId).toBe("trace-1")
    expect(spans[0].errorType).toBeUndefined()
    expect(spans[0].outputPreview).toBe("file contents")
    expect(__pendingToolSpanCountForTesting("s1")).toBe(0)
  })

  it("records errorType + errorMessage when is_error is true", () => {
    const spans = captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_a", name: "Bash" }] },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_a",
              content: "permission denied",
              is_error: true,
            },
          ],
        },
      },
    })
    expect(spans[0].errorType).toBe("tool_error")
    expect(spans[0].errorMessage).toBe("permission denied")
    expect(spans[0].outputPreview).toBeUndefined()
  })

  it("joins multi-block text array content", () => {
    const spans = captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_a", name: "Read" }] },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_a",
              content: [
                { type: "text", text: "line 1" },
                { type: "text", text: "line 2" },
                "line 3",
                { type: "image", source: { data: "..." } },
              ],
            },
          ],
        },
      },
    })
    expect(spans[0].outputPreview).toBe("line 1\nline 2\nline 3")
  })

  it("returns 0 mutations for tool_result with unknown tool_use_id", () => {
    const mutated = handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event: {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "toolu_missing" }],
        },
      },
    })
    expect(mutated).toBe(0)
  })

  it("scopes tool spans by sessionId — concurrent sessions don't cross-pollute", () => {
    const spans = captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t1",
      parentSpanId: "1111111111111111",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_same", name: "Read" }] },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s2",
      traceId: "t2",
      parentSpanId: "2222222222222222",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_same", name: "Edit" }] },
      },
    })
    expect(__pendingToolSpanCountForTesting("s1")).toBe(1)
    expect(__pendingToolSpanCountForTesting("s2")).toBe(1)
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t1",
      parentSpanId: "1111111111111111",
      event: {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_same" }] },
      },
    })
    expect(spans).toHaveLength(1)
    expect(spans[0].toolName).toBe("Read")
    expect(spans[0].traceId).toBe("t1")
    expect(__pendingToolSpanCountForTesting("s2")).toBe(1)
  })
})

describe("handleSdkEventForToolSpans — guards", () => {
  it("no-ops on events without content arrays", () => {
    const spans = captureWriter()
    expect(
      handleSdkEventForToolSpans({
        sessionId: "s1",
        traceId: "t",
        parentSpanId: "p",
        event: { type: "assistant", message: { content: "plain text" } },
      })
    ).toBe(0)
    expect(
      handleSdkEventForToolSpans({
        sessionId: "s1",
        traceId: "t",
        parentSpanId: "p",
        event: { type: "result" },
      })
    ).toBe(0)
    expect(spans).toHaveLength(0)
  })

  it("no-ops when args are missing", () => {
    expect(
      handleSdkEventForToolSpans({
        sessionId: "",
        traceId: "t",
        parentSpanId: "p",
        event: { type: "assistant", message: { content: [] } },
      })
    ).toBe(0)
    expect(
      handleSdkEventForToolSpans({
        sessionId: "s1",
        traceId: "t",
        parentSpanId: "",
        event: { type: "assistant", message: { content: [] } },
      })
    ).toBe(0)
  })
})

describe("clearToolSpansForSession", () => {
  it("drops all in-flight tool spans for the session", () => {
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "p",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_a", name: "Read" }] },
      },
    })
    expect(__pendingToolSpanCountForTesting("s1")).toBe(1)
    clearToolSpansForSession("s1")
    expect(__pendingToolSpanCountForTesting("s1")).toBe(0)
  })

  it("settles each unanswered tool span with how the turn ended, not later as pending", () => {
    // Clearing only the map left the span live in the emitter until the
    // 30-minute reaper marked it incomplete — long after its turn had ended.
    const spans = captureWriter()
    const root = startSpan({
      operationName: "invoke_agent",
      providerName: "anthropic",
      sessionId: "s1",
      surface: "chat",
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: root.traceId,
      parentSpanId: root.spanId,
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_a", name: "Read" }] },
      },
    })
    const toolSpanId = toolSpanIdFor("s1", "toolu_a")!
    clearToolSpansForSession("s1", "interrupted")
    endSpan(root.spanId, { finishReasons: ["interrupted"] })
    expect(isAgentTraceSpanActive(toolSpanId, root.traceId)).toBe(false)
    const tool = spans.find((span) => span.spanId === toolSpanId)
    expect(tool?.status).toBe("incomplete")
    expect(tool?.finishReasons).toEqual(["interrupted"])
    expect(typeof tool?.endTime).toBe("number")
  })

  it("closes an unanswered call as turn_ended by default", () => {
    const spans = captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "p",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_a", name: "Read" }] },
      },
    })
    clearToolSpansForSession("s1")
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ status: "incomplete", finishReasons: ["turn_ended"] })
  })

  it("is a no-op when nothing is pending", () => {
    expect(() => clearToolSpansForSession("nope")).not.toThrow()
  })

  it("forgets remembered parent span ids so a later turn cannot reuse them", () => {
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_task", name: "Task" }] },
      },
    })
    expect(toolSpanIdFor("s1", "toolu_task")).toBeDefined()
    clearToolSpansForSession("s1")
    expect(toolSpanIdFor("s1", "toolu_task")).toBeUndefined()
  })
})

describe("handleSdkEventForToolSpans — subagent nesting", () => {
  it("parents a subagent's tool calls under the Task span, not the turn root", () => {
    const spans = captureWriter()
    // The parent turn calls `Task`, which spawns a subagent.
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_task", name: "Task" }] },
      },
    })
    const taskSpanId = toolSpanIdFor("s1", "toolu_task")
    expect(taskSpanId).toBeDefined()

    // The subagent's own tool call arrives tagged with the Task call's id.
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "assistant",
        parent_tool_use_id: "toolu_task",
        message: { content: [{ type: "tool_use", id: "toolu_read", name: "Read" }] },
      },
    })
    // Close both so the writer sees them.
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "user",
        parent_tool_use_id: "toolu_task",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_read" }] },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_task" }] },
      },
    })

    const read = spans.find((s) => s.toolName === "Read")
    const task = spans.find((s) => s.toolName === "Task")
    expect(task?.parentSpanId).toBe("root-span")
    // Three levels: root → Task → Read. Before this, Read was a sibling of Task.
    expect(read?.parentSpanId).toBe(taskSpanId)
  })

  it("falls back to the turn root when the parent tool call was never seen", () => {
    const spans = captureWriter()
    // A resumed session whose opening `Task` frame is not in this stream.
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "assistant",
        parent_tool_use_id: "toolu_unknown",
        message: { content: [{ type: "tool_use", id: "toolu_read", name: "Read" }] },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_read" }] },
      },
    })
    // Orphaning it off the trace would lose the span entirely in the waterfall.
    expect(spans.find((s) => s.toolName === "Read")?.parentSpanId).toBe("root-span")
  })

  it("still parents under a Task span that already closed", () => {
    const spans = captureWriter()
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_task", name: "Task" }] },
      },
    })
    const taskSpanId = toolSpanIdFor("s1", "toolu_task")
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_task" }] },
      },
    })
    // A late frame from the subagent — parenting is by id, not by liveness.
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "assistant",
        parent_tool_use_id: "toolu_task",
        message: { content: [{ type: "tool_use", id: "toolu_late", name: "Grep" }] },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "t",
      parentSpanId: "root-span",
      event: {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_late" }] },
      },
    })
    expect(spans.find((s) => s.toolName === "Grep")?.parentSpanId).toBe(taskSpanId)
  })
})

// CM-12: a run_code program's nested calls are child spans of the run_code
// call, built from the trace frame's safe facts only.
describe("handleSdkEventForToolSpans — run_code nested calls", () => {
  const ROOT = "1111222233334444"
  const send = (event: Parameters<typeof handleSdkEventForToolSpans>[0]["event"]) =>
    handleSdkEventForToolSpans({ sessionId: "s1", traceId: "trace-1", parentSpanId: ROOT, event })
  const nested = (call: Record<string, unknown>) =>
    send({ type: "system", subtype: "code_run_call", parent_tool_use_id: "toolu_run", call })

  it("opens a nested call under the run_code span and closes it when it ends", () => {
    const spans = captureWriter()
    send({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "toolu_run", name: "run_code" }] },
    })
    const runSpan = toolSpanIdFor("s1", "toolu_run")
    expect(nested({ id: "toolu_run/1", tool: "grep", state: "running" })).toBe(1)
    expect(__pendingToolSpanCountForTesting("s1")).toBe(2)
    expect(nested({ id: "toolu_run/1", tool: "grep", state: "succeeded" })).toBe(1)
    const child = spans.find((span) => span.toolName === "grep")!
    expect(child.parentSpanId).toBe(runSpan)
    expect(child.errorType).toBeUndefined()
    expect(child.outputPreview).toBeUndefined()
  })

  it("records a failed call with its kind and nothing else", () => {
    const spans = captureWriter()
    send({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "toolu_run", name: "run_code" }] },
    })
    nested({ id: "toolu_run/1", tool: "read", state: "running" })
    nested({ id: "toolu_run/1", tool: "read", state: "failed", failure: "not-found" })
    const child = spans.find((span) => span.toolName === "read")!
    expect(child.errorType).toBe("tool_error")
    expect(child.errorMessage).toBe("not-found")
  })

  it("opens and closes a call refused before it ran", () => {
    const spans = captureWriter()
    expect(
      nested({ id: "toolu_run/1", tool: "read", state: "failed", failure: "invalid-args" })
    ).toBe(2)
    expect(__pendingToolSpanCountForTesting("s1")).toBe(0)
    // Its parent is unknown here, so it hangs off the turn root.
    expect(spans[0]!.parentSpanId).toBe(ROOT)
  })

  it("ignores a malformed nested call", () => {
    captureWriter()
    expect(nested({ tool: "read", state: "running" })).toBe(0)
    expect(nested({ id: "x/1", tool: "read", state: "maybe" })).toBe(0)
  })
})

// Audit F07: a tool span's duration folded the person's think time into the
// tool's own run time — a slow Bash call and a slow click looked alike. The
// permission wait is now marked on the span.
describe("tool permission wait", () => {
  const ROOT = "1111222233334444"

  function openTool(toolUseId = "toolu_p", sessionId = "s1") {
    handleSdkEventForToolSpans({
      sessionId,
      traceId: "trace-1",
      parentSpanId: ROOT,
      event: {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: toolUseId, name: "Bash", input: {} }] },
      },
    })
  }

  function closeTool(toolUseId = "toolu_p", sessionId = "s1", isError = false) {
    handleSdkEventForToolSpans({
      sessionId,
      traceId: "trace-1",
      parentSpanId: ROOT,
      event: {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: toolUseId, content: "ok", is_error: isError },
          ],
        },
      },
    })
  }

  it("marks when the call asked and how it was answered, with the wait", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionResolved({
      sessionId: "s1",
      requestId: "req-1",
      decision: "allow",
      at: 4_250,
    })
    closeTool()

    expect(spans).toHaveLength(1)
    expect(spans[0].events).toEqual([
      { name: "permission.requested", at: 1_000 },
      { name: "permission.resolved", at: 4_250, attributes: { decision: "allow", waitMs: 3_250 } },
    ])
  })

  it("holds an ask that arrives before its tool span opens", () => {
    const spans = captureWriter()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "deny", at: 1_400 })
    openTool()
    closeTool("toolu_p", "s1", true)

    expect(spans[0].events).toEqual([
      { name: "permission.requested", at: 1_000 },
      { name: "permission.resolved", at: 1_400, attributes: { decision: "deny", waitMs: 400 } },
    ])
  })

  it("records each event once — a replayed request or a second answer adds nothing", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_200,
    })
    noteToolPermissionResolved({
      sessionId: "s1",
      requestId: "req-1",
      decision: "allow",
      at: 2_000,
    })
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "deny", at: 2_100 })
    // A snapshot that replays the finished tool_use cannot re-open or re-write it.
    openTool()
    closeTool()

    expect(spans[0].events?.map((event) => event.name)).toEqual([
      "permission.requested",
      "permission.resolved",
    ])
    expect(spans[0].events?.[1].attributes).toEqual({ decision: "allow", waitMs: 1_000 })
  })

  it("records an interrupted wait and never a negative one", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 5_000,
    })
    noteToolPermissionResolved({
      sessionId: "s1",
      requestId: "req-1",
      decision: "interrupted",
      at: 4_000,
    })
    clearToolSpansForSession("s1", "interrupted")

    expect(spans[0].events).toEqual([
      { name: "permission.requested", at: 5_000 },
      {
        name: "permission.resolved",
        at: 5_000,
        attributes: { decision: "interrupted", waitMs: 0 },
      },
    ])
  })

  it("ignores an answer to an ask it never saw, and keeps sessions and calls apart", () => {
    const spans = captureWriter()
    openTool("toolu_a", "s1")
    openTool("toolu_b", "s2")
    noteToolPermissionResolved({ sessionId: "s1", requestId: "unknown", decision: "allow", at: 10 })
    noteToolPermissionRequested({
      sessionId: "s2",
      requestId: "req-b",
      toolUseId: "toolu_b",
      at: 100,
    })
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-b", decision: "allow", at: 200 })
    closeTool("toolu_a", "s1")
    closeTool("toolu_b", "s2")

    const byTool = new Map(spans.map((span) => [span.metadata?.toolUseId, span.events]))
    expect(byTool.get("toolu_a")).toBeUndefined()
    expect(byTool.get("toolu_b")).toEqual([{ name: "permission.requested", at: 100 }])
  })

  it("forgets a session's asks when its turn ends", () => {
    const spans = captureWriter()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    clearToolSpansForSession("s1")
    openTool()
    closeTool()

    expect(spans[0].events).toBeUndefined()
  })

  // The canonical record follows the answer's round trip; a denied call's
  // error result can close the span first. The answer noted when it was
  // given is written then.
  it("keeps a denial whose error result closes the span before the round trip returns", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionAnswered({ sessionId: "s1", requestId: "req-1", decision: "deny", at: 1_800 })
    closeTool("toolu_p", "s1", true)
    // The canonical record lands after the span is gone and adds nothing.
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "deny", at: 1_950 })

    expect(spans).toHaveLength(1)
    expect(spans[0].events).toEqual([
      { name: "permission.requested", at: 1_000 },
      { name: "permission.resolved", at: 1_800, attributes: { decision: "deny", waitMs: 800 } },
    ])
  })

  it("stamps the answer's own instant when the runtime confirms it, once", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionAnswered({
      sessionId: "s1",
      requestId: "req-1",
      decision: "allow",
      at: 1_200,
    })
    noteToolPermissionResolved({
      sessionId: "s1",
      requestId: "req-1",
      decision: "allow",
      at: 1_450,
    })
    noteToolPermissionResolved({
      sessionId: "s1",
      requestId: "req-1",
      decision: "allow",
      at: 1_500,
    })
    closeTool()

    expect(spans[0].events?.filter((event) => event.name === "permission.resolved")).toEqual([
      { name: "permission.resolved", at: 1_200, attributes: { decision: "allow", waitMs: 200 } },
    ])
  })

  it("tells the unanswered-ask backstop's timeout apart from a refusal", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionAnswered({
      sessionId: "s1",
      requestId: "req-1",
      decision: "timeout",
      at: 61_000,
    })
    // The runtime only knows it was denied.
    noteToolPermissionResolved({
      sessionId: "s1",
      requestId: "req-1",
      decision: "deny",
      at: 61_100,
    })
    closeTool("toolu_p", "s1", true)

    expect(spans[0].events?.[1]).toEqual({
      name: "permission.resolved",
      at: 61_000,
      attributes: { decision: "timeout", waitMs: 60_000 },
    })
  })

  it("records what the runtime took when it disagrees with the noted answer", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionAnswered({
      sessionId: "s1",
      requestId: "req-1",
      decision: "allow",
      at: 1_100,
    })
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "deny", at: 1_300 })
    closeTool("toolu_p", "s1", true)

    expect(spans[0].events?.[1].attributes).toEqual({ decision: "deny", waitMs: 300 })
  })

  it("drops an answer whose dispatch failed, but never a later one", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    const failed = noteToolPermissionAnswered({
      sessionId: "s1",
      requestId: "req-1",
      decision: "allow",
      at: 1_100,
    })
    expect(failed).not.toBeNull()
    const retried = noteToolPermissionAnswered({
      sessionId: "s1",
      requestId: "req-1",
      decision: "deny",
      at: 1_400,
    })
    // The first dispatch's failure lands after the retry was noted.
    withdrawToolPermissionAnswer({ sessionId: "s1", requestId: "req-1" }, failed!)
    closeTool("toolu_p", "s1", true)
    expect(spans[0].events?.[1].attributes).toEqual({ decision: "deny", waitMs: 400 })

    // A failed dispatch with nothing after it leaves the ask open.
    openTool("toolu_q")
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-2",
      toolUseId: "toolu_q",
      at: 2_000,
    })
    const lone = noteToolPermissionAnswered({
      sessionId: "s1",
      requestId: "req-2",
      decision: "allow",
    })
    withdrawToolPermissionAnswer({ sessionId: "s1", requestId: "req-2" }, lone!)
    closeTool("toolu_q")
    expect(spans[1].events?.map((event) => event.name)).toEqual(["permission.requested"])
    expect(retried).not.toBeNull()
  })

  it("closes an ask still open at turn end as interrupted, and a later waiter death is a no-op", () => {
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(9_000)
    try {
      const spans = captureWriter()
      openTool()
      noteToolPermissionRequested({
        sessionId: "s1",
        requestId: "req-1",
        toolUseId: "toolu_p",
        at: 1_000,
      })
      clearToolSpansForSession("s1", "interrupted")
      // The sidecar's `permission_interrupted` lands after the turn ended.
      noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "interrupted" })
      noteToolPermissionAnswered({ sessionId: "s1", requestId: "req-1", decision: "deny" })

      expect(spans[0].events).toEqual([
        { name: "permission.requested", at: 1_000 },
        {
          name: "permission.resolved",
          at: 9_000,
          attributes: { decision: "interrupted", waitMs: 8_000 },
        },
      ])
      expect(__permissionAskCountForTesting("s1")).toBe(0)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("keeps an answer given just before the turn ended", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1_000,
    })
    noteToolPermissionAnswered({ sessionId: "s1", requestId: "req-1", decision: "deny", at: 1_500 })
    clearToolSpansForSession("s1", "turn_failed")

    expect(spans[0].events?.[1].attributes).toEqual({ decision: "deny", waitMs: 500 })
  })

  it("writes only ids, instants and codes — the span event carries no tool input", () => {
    const spans = captureWriter()
    openTool()
    noteToolPermissionRequested({
      sessionId: "s1",
      requestId: "req-1",
      toolUseId: "toolu_p",
      at: 1,
    })
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "allow", at: 2 })
    closeTool()
    for (const event of spans[0].events ?? []) {
      expect(Object.keys(event.attributes ?? {}).sort()).toEqual(
        event.name === "permission.resolved" ? ["decision", "waitMs"] : []
      )
    }
  })

  it("assigns preimage-free per-session argsGroup numbers and handles AI-SDK input-streaming backfill (audit A13)", () => {
    const spans = captureWriter()
    // Simulate AI-SDK / standalone streaming order: tool-input-start emits placeholder `{}`
    // with `state: "input-streaming"`, followed by real input on a later assistant snapshot.
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      parentSpanId: "1111111111111111",
      event: {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "u1", name: "Read", input: {}, state: "input-streaming" },
            { type: "tool_use", id: "u3", name: "Read", input: {}, state: "input-streaming" },
          ],
        },
      },
    })
    handleSdkEventForToolSpans({
      sessionId: "s1",
      traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      parentSpanId: "1111111111111111",
      event: {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "u1",
              name: "Read",
              input: { path: "/a.ts", line: 1 },
              state: "input-available",
            },
            { type: "tool_use", id: "u2", name: "Read", input: { line: 1, path: "/a.ts" } },
            {
              type: "tool_use",
              id: "u3",
              name: "Read",
              input: { path: "/b.ts", line: 1 },
              state: "input-available",
            },
            { type: "tool_use", id: "u4", name: "GetTime", input: {} },
            { type: "tool_use", id: "u5", name: "UnknownArgs" },
          ],
        },
      },
    })
    clearToolSpansForSession("s1", "turn_ended")
    expect(spans).toHaveLength(5)
    const byId = new Map(spans.map((s) => [s.metadata?.toolUseId, s]))
    expect(byId.get("u1")?.metadata?.argsGroup).toBe(1)
    expect(byId.get("u1")?.metadata?.argsEmpty).toBeUndefined()
    expect(byId.get("u2")?.metadata?.argsGroup).toBe(1) // canonical key order matches u1
    expect(byId.get("u3")?.metadata?.argsGroup).toBe(2) // distinct path gets distinct group
    expect(byId.get("u3")?.metadata?.argsEmpty).toBeUndefined()
    expect(JSON.stringify(byId.get("u1"))).not.toContain("/a.ts")
    expect(byId.get("u1")?.metadata?.argsDigest).toBeUndefined()
    expect(byId.get("u4")?.metadata?.argsEmpty).toBe(true)
    expect(byId.get("u4")?.metadata?.argsGroup).toBeUndefined()
    expect(byId.get("u5")?.metadata?.argsEmpty).toBeUndefined()
    expect(byId.get("u5")?.metadata?.argsGroup).toBeUndefined()
  })
})
