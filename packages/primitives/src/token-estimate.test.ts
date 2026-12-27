import { estimateTokens } from "./token-estimate"

it("counts mixed CJK and non-CJK code points consistently across budgets", () => {
  expect(estimateTokens("")).toBe(0)
  expect(estimateTokens("abcd")).toBe(1)
  expect(estimateTokens("abcd😀")).toBe(2)
  expect(estimateTokens("A你BはC한😀")).toBe(4)
})
