import { createReadingBudget } from "./budget"

const settings = { maxCalls: 2, maxReadChars: 50, totalReadChars: 80, maxOutlineNodes: 9 }

describe("createReadingBudget", () => {
  it("counts calls up to the limit, then refuses", () => {
    const budget = createReadingBudget(settings)
    budget.consumeCall()
    budget.consumeCall()
    expect(() => budget.consumeCall()).toThrow("call_budget_exhausted")
    expect(budget.report()).toEqual({ calls: 2, maxCalls: 2, readChars: 0, totalReadChars: 80 })
  })

  it("debits characters against the run's total", () => {
    const budget = createReadingBudget(settings)
    budget.debitChars(30)
    budget.debitChars(-5)
    expect(budget.remainingChars()).toBe(50)
    budget.debitChars(70)
    expect(budget.remainingChars()).toBe(0)
    expect(budget.maxReadChars).toBe(50)
    expect(budget.maxOutlineNodes).toBe(9)
  })

  it("is shared: two readers drawing on one budget see each other's use", () => {
    const budget = createReadingBudget(settings)
    const first = budget
    const second = budget
    first.consumeCall()
    second.consumeCall()
    expect(() => first.consumeCall()).toThrow("call_budget_exhausted")
  })
})
