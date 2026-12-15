import { spacing } from "./spacing"

it("resolves spacing scale values and preserves literal lengths", () => {
  expect(spacing(0)).toBe("calc(var(--spacing) * 0)")
  expect(spacing("0.5")).toBe("calc(var(--spacing) * 0.5)")
  expect(spacing("px")).toBe("1px")
  expect(spacing("2rem")).toBe("2rem")
})
