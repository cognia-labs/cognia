import { memoryCommandTargets } from "./command-targets"

it("names the stored rows a command would change", () => {
  expect(memoryCommandTargets({ kind: "pin", id: "a", pinned: true })).toEqual(["a"])
  expect(memoryCommandTargets({ kind: "delete", id: "a" })).toEqual(["a"])
  expect(
    memoryCommandTargets({ kind: "resolve-conflict", keepId: "a", dropId: "b", mode: "keep" })
  ).toEqual(["a", "b"])
})

it("tells a clear, which has no fixed rows, from a new memory, which has none", () => {
  expect(memoryCommandTargets({ kind: "clear", query: {} })).toBeNull()
  expect(memoryCommandTargets({ kind: "clear-history" })).toBeNull()
  expect(
    memoryCommandTargets({ kind: "create", text: "t", type: "semantic", importance: 5, tags: [] })
  ).toEqual([])
})
