import { canonicalJson, digestOf } from "./digest"

it("ignores key order and undefined fields", () => {
  expect(canonicalJson({ b: 1, a: [2, { d: undefined, c: "x" }] })).toBe(
    '{"a":[2,{"c":"x"}],"b":1}'
  )
  expect(digestOf({ a: 1, b: 2 })).toBe(digestOf({ b: 2, a: 1 }))
})

it("changes whenever what a person reads changes", () => {
  const plan = { revision: 1, summary: "Retry uploads", steps: ["a", "b"] }
  expect(digestOf(plan)).toMatch(/^[0-9a-f]{16}$/)
  expect(digestOf(plan)).not.toBe(digestOf({ ...plan, steps: ["a", "c"] }))
  expect(digestOf(plan)).not.toBe(digestOf({ ...plan, revision: 2 }))
})
