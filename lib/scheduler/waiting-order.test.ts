import { orderWaitingStarts, WAITING_LEVEL_MS, type WaitingStart } from "./waiting-order"

const NOW = 10 * WAITING_LEVEL_MS
const start = (id: string, waitedMs: number, priority?: WaitingStart["priority"]) => ({
  id,
  since: NOW - waitedMs,
  ...(priority ? { priority } : {}),
})
const order = (...starts: ReturnType<typeof start>[]) =>
  orderWaitingStarts(starts, NOW).map(({ id }) => id)

it("takes urgent work first, and work without a priority as normal", () => {
  expect(
    order(
      start("low", 4, "low"),
      start("plain", 3),
      start("critical", 1, "critical"),
      start("high", 2, "high")
    )
  ).toEqual(["critical", "high", "plain", "low"])
})

it("takes equal work in turn", () => {
  expect(order(start("second", 1), start("first", 2, "normal"))).toEqual(["first", "second"])
})

it("lifts what waits one level each half hour, so that nothing waits for ever", () => {
  const almost = WAITING_LEVEL_MS - 1
  expect(order(start("old", almost, "low"), start("new", 0))).toEqual(["new", "old"])
  // On one level the older one goes first.
  expect(order(start("new", 0), start("old", WAITING_LEVEL_MS, "low"))).toEqual(["old", "new"])
  expect(order(start("new", 0, "critical"), start("old", 3 * WAITING_LEVEL_MS, "low"))).toEqual([
    "old",
    "new",
  ])
})

it("leaves the list it was given alone", () => {
  const given = [start("b", 1), start("a", 2)]
  orderWaitingStarts(given, NOW)
  expect(given.map(({ id }) => id)).toEqual(["b", "a"])
})
