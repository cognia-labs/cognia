import { isSelected } from "./atlas-view"

it("a selection is one kind of thing, not whatever shares its id", () => {
  const selection = { kind: "task", id: "x" } as const
  expect(isSelected(selection, "task", "x")).toBe(true)
  expect(isSelected(selection, "member", "x")).toBe(false)
  expect(isSelected(selection, "task", "y")).toBe(false)
  expect(isSelected(undefined, "task", "x")).toBe(false)
})
