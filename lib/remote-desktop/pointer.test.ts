import {
  placesFocus,
  pressAction,
  pressedButton,
  repeatsClick,
  surfacePoint,
  wheelAction,
} from "./pointer"

const rect = { left: 10, top: 20, width: 100, height: 50 }

test("maps the three desktop buttons and no other", () => {
  expect([0, 1, 2, 3, 4, -1].map(pressedButton)).toEqual([
    "left",
    "middle",
    "right",
    null,
    null,
    null,
  ])
})

test("maps a pointer inside the picture and refuses one outside it", () => {
  expect(surfacePoint(rect, 10, 20, 1000, 500)).toEqual({ x: 0, y: 0 })
  expect(surfacePoint(rect, 60, 45, 1000, 500)).toEqual({ x: 500, y: 250 })
  // The far edge is still the last pixel.
  expect(surfacePoint(rect, 110, 70, 1000, 500)).toEqual({ x: 999, y: 499 })
  for (const [x, y] of [
    [9, 40],
    [111, 40],
    [60, 19],
    [60, 71],
  ])
    expect(surfacePoint(rect, x!, y!, 1000, 500)).toBeNull()
  expect(surfacePoint({ ...rect, width: 0 }, 10, 20, 1000, 500)).toBeNull()
})

test.each(["left", "middle", "right"] as const)("a %s press keeps its button", (button) => {
  const from = { x: 10, y: 10 }
  expect(pressAction(from, { x: 12, y: 12 }, button, 2)).toEqual({
    kind: "click",
    button,
    count: 2,
  })
  expect(pressAction(from, { x: 40, y: 10 }, button)).toEqual({
    kind: "drag",
    to: { x: 40, y: 10 },
    opts: { button },
  })
})

test("wheel deltas become pixels whatever unit the browser reports", () => {
  expect(wheelAction({ deltaMode: 0, deltaX: 1.4, deltaY: -3 }, 600)).toEqual({
    kind: "scroll",
    opts: { dx: 1, dy: -3 },
  })
  expect(wheelAction({ deltaMode: 1, deltaX: 0, deltaY: 2 }, 600)).toMatchObject({
    opts: { dy: 32 },
  })
  expect(wheelAction({ deltaMode: 2, deltaX: 0, deltaY: 1 }, 600)).toMatchObject({
    opts: { dy: 600 },
  })
})

test("only clicks and drags move the focus", () => {
  expect(placesFocus({ kind: "click" })).toBe(true)
  expect(placesFocus({ kind: "drag", to: { x: 1, y: 1 } })).toBe(true)
  expect(placesFocus({ kind: "typeText", text: "a" })).toBe(false)
  expect(placesFocus({ kind: "scroll" })).toBe(false)
})

test("the second press of a double click repeats the first, another place does not", () => {
  const press = (x: number, button: "left" | "right" = "left") => ({
    action: { kind: "click" as const, button },
    point: { x, y: 1 },
  })
  expect(repeatsClick(press(1), press(4))).toBe(true)
  expect(repeatsClick(press(1), press(9))).toBe(false)
  expect(repeatsClick(press(1), press(1, "right"))).toBe(false)
  expect(repeatsClick(press(1), undefined)).toBe(false)
  expect(repeatsClick(press(1), { action: { kind: "pressKey", chord: "a" } })).toBe(false)
})
