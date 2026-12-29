import { createVectorWorkBudget } from "./vector-work-budget"

describe("createVectorWorkBudget", () => {
  it("hands out at most `limit` slots and reuses released ones", () => {
    const budget = createVectorWorkBudget(2)
    const first = budget.tryAcquire()
    expect(first).not.toBeNull()
    expect(budget.tryAcquire()).not.toBeNull()
    expect(budget.tryAcquire()).toBeNull()

    first!()
    expect(budget.tryAcquire()).not.toBeNull()
  })

  it("frees a slot once however often its release is called", () => {
    const budget = createVectorWorkBudget(1)
    const release = budget.tryAcquire()!
    release()
    release()
    expect(budget.tryAcquire()).not.toBeNull()
    expect(budget.tryAcquire()).toBeNull()
  })
})
