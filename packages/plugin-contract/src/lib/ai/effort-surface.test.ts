import { resolveEffortSurface } from "./effort-surface"

it("offers native reasoning levels without borrowing a gateway model's capabilities", () => {
  const sessionModel = "deepseek-reasoner"
  const native = resolveEffortSurface({ sessionModel, sessionProvider: "deepseek" })
  expect(native.offered.length).toBeGreaterThan(0)
  const gateway = resolveEffortSurface({ sessionModel, sessionProvider: "nano-gpt" })
  expect(gateway.offered).toEqual([])
})
