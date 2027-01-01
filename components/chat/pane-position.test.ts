import { paneTouchesEdge } from "./pane-position"

it.each([
  ["only", true, true],
  ["first", true, false],
  ["last", false, true],
] as const)("the %s pane touches left: %s, right: %s", (position, left, right) => {
  expect(paneTouchesEdge(position, "left")).toBe(left)
  expect(paneTouchesEdge(position, "right")).toBe(right)
})
