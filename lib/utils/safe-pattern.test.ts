import * as shared from "@cognia/redact"
import { compileSafePattern, safePatternTest, validateSafePattern } from "./safe-pattern"

it("uses the shared validator and cache", () => {
  expect(typeof validateSafePattern).toBe("function")
  expect(validateSafePattern).toBe(shared.validateSafePattern)
  expect(compileSafePattern).toBe(shared.compileSafePattern)
  expect(safePatternTest).toBe(shared.safePatternTest)
})
