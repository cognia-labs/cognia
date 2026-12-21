import { priorityAccent } from "./priority-accent"

describe("priorityAccent", () => {
  it("maps each task priority to its left-border accent class", () => {
    expect(priorityAccent("critical")).toBe("border-l-red-500")
    expect(priorityAccent("high")).toBe("border-l-amber-500")
    expect(priorityAccent("low")).toBe("border-l-blue-500")
    expect(priorityAccent("background")).toBe("border-l-slate-400")
    expect(priorityAccent("normal")).toBe("border-l-border")
    expect(priorityAccent(undefined)).toBe("border-l-border")
  })
})
