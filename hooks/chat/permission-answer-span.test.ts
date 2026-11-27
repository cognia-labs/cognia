import {
  __resetAgentTraceEmitterForTesting,
  setAgentTraceWriter,
} from "@cognia/agent-trace/emitter"
import type { AgentTraceSpan } from "@cognia/agent-trace/types"
import {
  __resetToolSpansForTesting,
  handleSdkEventForToolSpans,
  noteToolPermissionRequested,
  noteToolPermissionResolved,
} from "@cognia/agent-trace/chat-tool-spans"
import { answerPermission, toolPermissionDecisionOf } from "./permission-answer-span"

// Audit F07: the span learned a permission answer only from the canonical
// record written after the reply's round trip, so a denied call's error
// result closing the span first lost it, and the backstop read as a refusal.

function toolFrame(type: "assistant" | "user") {
  handleSdkEventForToolSpans({
    sessionId: "s1",
    traceId: "trace-1",
    parentSpanId: "1111222233334444",
    event:
      type === "assistant"
        ? { type, message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash" }] } }
        : {
            type,
            message: {
              content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true }],
            },
          },
  })
}

function resolvedEvents(spans: AgentTraceSpan[]) {
  return (spans[0]?.events ?? []).filter((event) => event.name === "permission.resolved")
}

beforeEach(() => {
  __resetAgentTraceEmitterForTesting()
  __resetToolSpansForTesting()
})

afterAll(() => {
  __resetAgentTraceEmitterForTesting()
  __resetToolSpansForTesting()
})

describe("toolPermissionDecisionOf", () => {
  it.each([
    ["allow", undefined, "allow"],
    ["allow_always", "human", "allow"],
    ["deny", "human", "deny"],
    ["deny", "policy-deny", "deny"],
    ["deny", "system", "deny"],
    ["deny", "timeout", "timeout"],
    ["allow", "timeout", "allow"],
  ] as const)("%s by %s is %s", (decision, authority, expected) => {
    expect(toolPermissionDecisionOf(decision, authority)).toBe(expected)
  })
})

describe("answerPermission", () => {
  it("records the answer even when the denied call's result beats the round trip", async () => {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => spans.push(span))
    toolFrame("assistant")
    noteToolPermissionRequested({ sessionId: "s1", requestId: "req-1", toolUseId: "toolu_1" })

    await answerPermission({ sessionId: "s1", requestId: "req-1", decision: "deny" }, async () => {
      // The runtime acts on the denial and its error result closes the span
      // before the reply's round trip returns.
      toolFrame("user")
    })
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "deny" })

    expect(resolvedEvents(spans)).toHaveLength(1)
    expect(resolvedEvents(spans)[0].attributes).toMatchObject({ decision: "deny" })
  })

  it("records the backstop's answer as a timeout", async () => {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => spans.push(span))
    toolFrame("assistant")
    noteToolPermissionRequested({ sessionId: "s1", requestId: "req-1", toolUseId: "toolu_1" })

    await answerPermission(
      { sessionId: "s1", requestId: "req-1", decision: "deny", authority: "timeout" },
      async () => undefined
    )
    noteToolPermissionResolved({ sessionId: "s1", requestId: "req-1", decision: "deny" })
    toolFrame("user")

    expect(resolvedEvents(spans)[0].attributes).toMatchObject({ decision: "timeout" })
  })

  it("withdraws the answer and rethrows when the dispatch fails", async () => {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => spans.push(span))
    toolFrame("assistant")
    noteToolPermissionRequested({ sessionId: "s1", requestId: "req-1", toolUseId: "toolu_1" })

    await expect(
      answerPermission({ sessionId: "s1", requestId: "req-1", decision: "allow" }, async () => {
        throw new Error("sidecar gone")
      })
    ).rejects.toThrow("sidecar gone")
    toolFrame("user")

    expect(resolvedEvents(spans)).toEqual([])
  })

  it("returns what the dispatch returned, for an ask the bridge never saw too", async () => {
    await expect(
      answerPermission({ sessionId: "s1", requestId: "unknown", decision: "allow" }, () => true)
    ).resolves.toBe(true)
  })
})
