import { modelCallFromSidecarEvent, SIDECAR_SPAN_USAGE_ATTRIBUTE } from "./model-call-frame"
import type { AgentTraceSpanEvent } from "@cognia/agent-config-types"

const modelCall = (over: Partial<AgentTraceSpanEvent> = {}): AgentTraceSpanEvent => ({
  type: "agent_trace_span",
  sessionId: "s1",
  name: "gen_ai.chat",
  operationName: "chat",
  providerName: "anthropic",
  spanId: "c".repeat(16),
  startTime: 1_000,
  endTime: 3_500,
  durationMs: 2_500,
  attributes: {
    "gen_ai.request.model": "asked",
    "gen_ai.response.model": "answered",
    [SIDECAR_SPAN_USAGE_ATTRIBUTE]: {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 7,
      cacheCreationTokens: 0,
    },
    "cognia.accounting.scope": "component",
  },
  ...over,
})
const scoped = (attributes: Record<string, unknown>) =>
  modelCall({ attributes: { "cognia.accounting.scope": "component", ...attributes } })

describe("modelCallFromSidecarEvent", () => {
  it("reads one call of a turn", () => {
    expect(modelCallFromSidecarEvent(modelCall())).toEqual({
      id: `sidecar:${"c".repeat(16)}`,
      providerId: "anthropic",
      model: "answered",
      startedAt: 1_000,
      endedAt: 3_500,
      outcome: "ok",
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 7, cacheCreationTokens: 0 },
    })
  })

  it("leaves usage off when the provider reported none", () => {
    const silent = modelCallFromSidecarEvent(scoped({ "gen_ai.request.model": "asked" }))
    expect(silent).toMatchObject({ model: "asked" })
    expect(silent).not.toHaveProperty("usage")
  })

  it("says how the call ended", () => {
    expect(modelCallFromSidecarEvent(modelCall({ errorType: "overloaded" }))?.outcome).toBe("error")
    expect(
      modelCallFromSidecarEvent(scoped({ "cognia.span.outcome": "incomplete" }))?.outcome
    ).toBe("incomplete")
  })

  it("is nothing for the turn's own span or a tool's", () => {
    expect(modelCallFromSidecarEvent(modelCall({ attributes: {} }))).toBeNull()
    expect(modelCallFromSidecarEvent(modelCall({ operationName: "execute_tool" }))).toBeNull()
  })
})
