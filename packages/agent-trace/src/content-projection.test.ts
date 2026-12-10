import {
  MAX_SPAN_DIAGNOSTIC_CHARS,
  REDACTED_SPAN_EVENT_NAME,
  isSafeSpanToken,
  projectSpanAttributes,
  projectSpanContent,
  projectSpanContentDetailed,
  type SpanContentPolicy,
} from "./content-projection"
import type { AgentTraceSpan } from "./types"

const noPii = (text: string) => !/@|sk-[a-z0-9]{8,}/i.test(text)

const off: SpanContentPolicy = { previews: false, maxPreviewChars: 4096, isSafeText: noPii }
const on: SpanContentPolicy = { previews: true, maxPreviewChars: 8, isSafeText: noPii }

function span(over: Partial<AgentTraceSpan> = {}): AgentTraceSpan {
  return {
    id: "s1",
    traceId: "t".repeat(32),
    spanId: "a".repeat(16),
    startTime: 1,
    operationName: "invoke_agent",
    providerName: "cognia.team",
    sessionId: "session-1",
    surface: "agent-team",
    ...over,
  }
}

describe("isSafeSpanToken", () => {
  it.each([
    ["claude-sonnet-4-5", true],
    ["openrouter/anthropic/claude", true],
    ["error_max_turns", true],
    ["a b", false],
    ["用户的秘密内容", false],
    ["/Users/me/secret.txt", false],
    ["./relative/file.ts", false],
    ["~/notes.md", false],
    ["C:/Windows/file", false],
    ["https://example.com/x", false],
    ["dir\\file", false],
    ["jane@example.com", false],
    ["x".repeat(129), false],
    ["", false],
  ])("%s → %s", (value, expected) => {
    expect(isSafeSpanToken(value, noPii)).toBe(expected)
  })
})

describe("projectSpanAttributes", () => {
  it("keeps codes, counts and flags and drops prose at any depth", () => {
    expect(
      projectSpanAttributes(
        {
          decisionId: "d-1",
          candidateCount: 3,
          judgeUsed: false,
          reasonCodes: ["cheap", "fast", "a long reason"],
          signals: { tokens: 12, note: "free text here" },
          "bad key": 1,
          // Containers past the depth cap are dropped, not walked.
          nested: { a: { b: { c: { d: "x" } } } },
          infinite: Number.POSITIVE_INFINITY,
          nothing: null,
        },
        noPii
      )
    ).toEqual({
      decisionId: "d-1",
      candidateCount: 3,
      judgeUsed: false,
      reasonCodes: ["cheap", "fast"],
      signals: { tokens: 12 },
      nothing: null,
    })
  })

  it("drops class instances and functions", () => {
    expect(projectSpanAttributes({ when: new Date(0), fn: () => 1 }, noPii)).toBeUndefined()
  })
})

describe("projectSpanContent", () => {
  it("strips previews with content off and projects every structured field", () => {
    const projected = projectSpanContent(
      span({
        inputPreview: "the prompt",
        outputPreview: "the reply",
        errorMessage: "provider said: write to jane@example.com",
        handoff: { fromAgent: "leader", toAgent: "worker", reason: "needs research" },
        events: [
          { name: "message_delta", at: 2, attributes: { delta: { text: "streamed words" } } },
          { name: "has spaces in name", at: 3 },
        ],
        metadata: { context: { note: "free text" }, protocol: "acp" },
      }),
      off
    )
    expect(projected.inputPreview).toBeUndefined()
    expect(projected.outputPreview).toBeUndefined()
    expect(projected.errorMessage).toBeUndefined()
    expect(projected.handoff).toEqual({
      fromAgent: "leader",
      toAgent: "worker",
      reason: "needs research",
    })
    expect(projected.events).toEqual([
      { name: "message_delta", at: 2 },
      { name: REDACTED_SPAN_EVENT_NAME, at: 3 },
    ])
    expect(projected.metadata).toEqual({ protocol: "acp" })
  })

  // Audit F07: the turn phase and permission wait events are codes and
  // durations, so the fail-closed projection keeps them whole with content off.
  it("keeps turn phase and permission wait events whole with content off", () => {
    const events = [
      { name: "turn.admitted", at: 10, attributes: { sinceSubmitMs: 4 } },
      { name: "turn.dispatched", at: 20, attributes: { sinceSubmitMs: 14 } },
      { name: "turn.first_text", at: 30, attributes: { sinceSubmitMs: 24 } },
      { name: "turn.first_visible", at: 40, attributes: { sinceSubmitMs: 34 } },
      { name: "permission.requested", at: 50 },
      { name: "permission.resolved", at: 60, attributes: { decision: "interrupted", waitMs: 10 } },
    ]
    expect(projectSpanContent(span({ events }), off).events).toEqual(events)
  })

  it("keeps PII-clean previews within the cap when content is on", () => {
    const detailed = projectSpanContentDetailed(
      span({ inputPreview: "hello world", outputPreview: "a@b.co is mine" }),
      on
    )
    expect(detailed.span.inputPreview).toBe("hello wo")
    expect(detailed.span.outputPreview).toBeUndefined()
    expect(detailed.inputPreviewWithheld).toBe(false)
    expect(detailed.outputPreviewWithheld).toBe(true)
  })

  it("caps a clean error message and reports a withheld one", () => {
    const long = "e".repeat(MAX_SPAN_DIAGNOSTIC_CHARS + 10)
    expect(projectSpanContent(span({ errorMessage: long }), off).errorMessage).toHaveLength(
      MAX_SPAN_DIAGNOSTIC_CHARS
    )
    expect(
      projectSpanContentDetailed(span({ errorMessage: "key sk-abcdefghijkl" }), off)
        .errorMessageWithheld
    ).toBe(true)
  })

  it("never shares mutable containers with the input span", () => {
    const input = span({
      usage: { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 0, cacheReadTokens: 0 },
      finishReasons: ["stop"],
      metadata: { a: 1 },
    })
    const projected = projectSpanContent(input, off)
    projected.usage!.inputTokens = 99
    projected.finishReasons!.push("x")
    projected.metadata!.a = 2
    expect(input.usage!.inputTokens).toBe(1)
    expect(input.finishReasons).toEqual(["stop"])
    expect(input.metadata).toEqual({ a: 1 })
  })

  it("strips local scoring metadata by default and retains it only when opted in", () => {
    const input = span({
      metadata: { toolUseId: "u1", argsGroup: 2, argsDigest: "0123456789abcdef", argsEmpty: true },
    })
    const exported = projectSpanContent(input, off)
    expect(exported.metadata).toEqual({ toolUseId: "u1" })
    const local = projectSpanContent(input, { ...off, keepLocalScoringMetadata: true })
    expect(local.metadata).toEqual({
      toolUseId: "u1",
      argsGroup: 2,
      argsDigest: "0123456789abcdef",
      argsEmpty: true,
    })
  })

  it("drops unsafe prose or paths from top-level errorType, models and finishReasons", () => {
    const input = span({
      errorType: "bad error with prose",
      requestModel: "/Users/alice/models/local.gguf",
      responseModel: "claude-sonnet-4-6",
      finishReasons: ["stop", "secret prose reason"],
    })
    const projected = projectSpanContent(input, off)
    expect(projected.errorType).toBeUndefined()
    expect(projected.requestModel).toBeUndefined()
    expect(projected.responseModel).toBe("claude-sonnet-4-6")
    expect(projected.finishReasons).toEqual(["stop"])
  })
})
