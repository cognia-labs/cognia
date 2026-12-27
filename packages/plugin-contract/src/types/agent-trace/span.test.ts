import { AGENT_TRACE_SPAN_KIND, type AgentTraceSpanLogPayload } from "./span"
import type { AgentTraceSpan, SpanProviderName } from "@cognia/agent-trace/types"

describe("plugin trace contract", () => {
  it("names lifecycle hooks alongside the other built-in span providers", () => {
    type ContractProvider = AgentTraceSpanLogPayload["span"]["providerName"]
    const hook: Extract<ContractProvider, "cognia.hook"> = "cognia.hook"
    const provider: Extract<SpanProviderName, "cognia.hook"> = hook
    const span: AgentTraceSpan = {
      id: "0123456789abcdef",
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      startTime: 1,
      operationName: "execute_tool",
      providerName: provider,
      sessionId: "session-1",
      surface: "plugin-hook",
    }
    const entry: AgentTraceSpanLogPayload = { kind: AGENT_TRACE_SPAN_KIND, span }
    expect(entry.span.providerName).toBe("cognia.hook")
  })
})
