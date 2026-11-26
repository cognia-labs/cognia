import { makeSpan } from "./fixtures"
import { isAgentTurnRoot, isErrorSpan, isSettledToolCall, isUnsettledSpan } from "./span-semantics"

describe("span-semantics", () => {
  it("treats an error code, an error message or an error status as a failure", () => {
    expect(isErrorSpan(makeSpan({ errorType: "x" }))).toBe(true)
    expect(isErrorSpan(makeSpan({ errorMessage: "boom" }))).toBe(true)
    // Audit A11: a status-only error was a failure on the KPI strip and not in
    // Explore or the DB summary.
    expect(isErrorSpan(makeSpan({ status: "error" }))).toBe(true)
    expect(isErrorSpan(makeSpan({ status: "ok" }))).toBe(false)
  })

  it("counts only settled execute_tool spans as tool calls", () => {
    expect(isSettledToolCall(makeSpan({ operationName: "execute_tool", status: "ok" }))).toBe(true)
    expect(isSettledToolCall(makeSpan({ operationName: "execute_tool", status: "error" }))).toBe(
      true
    )
    expect(isSettledToolCall(makeSpan({ operationName: "execute_tool", status: "pending" }))).toBe(
      false
    )
    expect(
      isSettledToolCall(makeSpan({ operationName: "execute_tool", status: "incomplete" }))
    ).toBe(false)
    expect(isSettledToolCall(makeSpan({ operationName: "chat" }))).toBe(false)
    expect(isUnsettledSpan(makeSpan({ status: "pending" }))).toBe(true)
  })

  it("recognises agent-turn roots and nothing else (audit F02)", () => {
    expect(isAgentTurnRoot(makeSpan({ operationName: "invoke_agent" }))).toBe(true)
    expect(
      isAgentTurnRoot(makeSpan({ operationName: "invoke_agent", metadata: { role: "squad-run" } }))
    ).toBe(true)
    expect(isAgentTurnRoot(makeSpan({ operationName: "invoke_agent", parentSpanId: "p" }))).toBe(
      false
    )
    for (const operationName of [
      "retrieval",
      "embeddings",
      "execute_tool",
      "invoke_workflow",
      "chat",
    ] as const) {
      expect(isAgentTurnRoot(makeSpan({ operationName }))).toBe(false)
    }
    for (const role of ["squad-review", "squad-recovery"]) {
      expect(isAgentTurnRoot(makeSpan({ operationName: "invoke_agent", metadata: { role } }))).toBe(
        false
      )
    }
  })
})
