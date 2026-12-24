import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

import { approvedBudgetExtension } from "./budget-extensions"

const interrupt = (over: Partial<ExecutionRunInterrupt>) =>
  ({
    id: "i1",
    reviewKind: "budget_extension",
    status: "approved",
    decision: { kind: "budget_extension", extraTokens: 5_000 },
    ...over,
  }) as ExecutionRunInterrupt

it("reads what an approved question added", () => {
  expect(approvedBudgetExtension(interrupt({}))).toEqual({
    interruptId: "i1",
    extraTokens: 5_000,
  })
})

it.each<[string, Partial<ExecutionRunInterrupt>]>([
  ["still open", { status: "pending", decision: undefined }],
  ["refused", { status: "denied" }],
  ["about something else", { reviewKind: "team_recovery" }],
  ["approved for nothing", { decision: { kind: "budget_extension", extraTokens: 0 } as never }],
  ["answered without an amount", { decision: undefined }],
])("a question %s adds nothing", (_name, over) => {
  expect(approvedBudgetExtension(interrupt(over))).toBeUndefined()
})
