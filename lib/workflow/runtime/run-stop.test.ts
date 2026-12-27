import { RunBudgetError } from "@/lib/execution/run-ledger"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

import { endsRun, isBudgetStop, needsHuman, StepRecordError } from "./run-stop"

const node: WorkflowNode = {
  id: "n",
  type: "io.http",
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: "n", params: {} },
}

describe("endsRun", () => {
  it("covers a human decision, a spent budget and a completion the log refused", () => {
    expect(endsRun(Object.assign(new Error("ask"), { needsHuman: true }))).toBe(true)
    expect(endsRun(new RunBudgetError("budget_exhausted"))).toBe(true)
    expect(endsRun(new StepRecordError(node, new Error("quota")))).toBe(true)
  })

  it("leaves a step's own failure to its error handling", () => {
    expect(endsRun(new Error("boom"))).toBe(false)
    expect(endsRun("boom")).toBe(false)
    // The ledger stopped waiting because the run was already stopping.
    expect(endsRun(new RunBudgetError("cancelled"))).toBe(false)
  })

  it("tells the kinds apart", () => {
    const budget = new RunBudgetError("deadline_exceeded")
    expect(isBudgetStop(budget)).toBe(true)
    expect(needsHuman(budget)).toBe(false)
  })
})
