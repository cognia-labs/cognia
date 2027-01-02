import { RunBudgetError } from "@/lib/execution/run-ledger"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

import {
  endsRun,
  graverFailure,
  isBudgetStop,
  isRepeatableFailure,
  needsHuman,
  recordRepeatable,
  RunStoppedError,
  StepOutcomeUnknownError,
  StepRecordError,
} from "./run-stop"

const node: WorkflowNode = {
  id: "n",
  type: "io.http",
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: "n", params: {} },
}

describe("endsRun", () => {
  it("covers a human decision, a spent budget, and work that only a person can settle", () => {
    expect(endsRun(Object.assign(new Error("ask"), { needsHuman: true }))).toBe(true)
    expect(endsRun(new RunBudgetError("budget_exhausted"))).toBe(true)
    expect(endsRun(new StepRecordError(node, new Error("quota")))).toBe(true)
    expect(endsRun(new StepOutcomeUnknownError("never stopped"))).toBe(true)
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

describe("isRepeatableFailure", () => {
  it("goes by what the step said, and does not take being stopped for a failure", () => {
    expect(isRepeatableFailure(new Error("temporary"))).toBe(true)
    expect(isRepeatableFailure(new RunStoppedError())).toBe(true)
    const cutOff = new RunStoppedError()
    recordRepeatable(cutOff, false)
    expect(isRepeatableFailure(cutOff)).toBe(false)
  })
})

describe("graverFailure", () => {
  const unknown = new StepOutcomeUnknownError("never stopped")
  const budget = new RunBudgetError("budget_exhausted")
  const fatal = Object.assign(new Error("maybe done"), { retryable: false })
  const human = Object.assign(new Error("ask"), { needsHuman: true })
  const temporary = new Error("temporary")
  const stopped = new RunStoppedError()
  const gravest = [unknown, budget, fatal, human, temporary, stopped]

  it("gives the same answer whichever of two failures came first", () => {
    gravest.forEach((graver, i) =>
      gravest.slice(i + 1).forEach((other) => {
        expect(graverFailure(graver, other)).toBe(graver)
        expect(graverFailure(other, graver)).toBe(graver)
      })
    )
  })

  it("keeps the first of two that weigh the same", () => {
    const later = new Error("also temporary")
    expect(graverFailure(temporary, later)).toBe(temporary)
    expect(graverFailure(undefined, later)).toBe(later)
  })

  it("never lets a failure that a loop settles hide what belongs to the run", () => {
    expect(graverFailure(fatal, human, true)).toBe(human)
    expect(graverFailure(human, fatal, true)).toBe(human)
  })
})
