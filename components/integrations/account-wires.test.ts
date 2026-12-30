import { routeWires, SOCKET_Y, type Box, type LaneBoxes, type LaneState } from "./account-wires"

const box = (x: number, y: number, width: number, height: number): Box => ({ x, y, width, height })
const account = box(0, 100, 60, 60)
const lane = (id: string, y: number, state: LaneState = "ok", uses = 1): LaneBoxes => ({
  id,
  state,
  token: box(200, y, 180, 62),
  uses: Array.from({ length: uses }, (_, index) => ({
    id: `use-${index}`,
    box: box(440, y + index * 50, 160, 46),
  })),
})

/** Where each piece of a path starts and ends. */
function ends(d: string): number[][] {
  return d
    .split("M")
    .slice(1)
    .map((piece) => {
      const numbers = piece.match(/-?\d+(\.\d+)?/g)!.map(Number)
      return [numbers[0], numbers[1], ...numbers.slice(-2)]
    })
}

it("runs a cable from the account to each token and from there to each consumer", () => {
  const wires = routeWires(account, [lane("mine", 0, "ok", 2), lane("org", 200)], false)
  expect(wires.map(({ key }) => key)).toEqual([
    "in mine",
    "out mine use-0",
    "out mine use-1",
    "in org",
    "out org use-0",
  ])
  expect(ends(wires[0].d)).toEqual([[70, 130, 196, SOCKET_Y]])
  expect(ends(wires[2].d)).toEqual([[384, SOCKET_Y, 437, 73]])
})

it("cuts the cable of a refused token in the middle and leaves its consumers without power", () => {
  const [cut, out] = routeWires(account, [lane("org", 200, "refused")], false)
  expect(cut.look).toBe("cut")
  const [first, second] = ends(cut.d)
  expect([first[0], first[1], second[2], second[3]]).toEqual([70, 130, 196, 200 + SOCKET_Y])
  expect(cut.cutAt).toEqual({ x: 133, y: 180.5 })
  const gap = Math.hypot(second[0] - first[2], second[1] - first[3])
  expect(gap).toBeGreaterThan(25)
  expect(gap).toBeLessThan(35)
  expect(out.look).toBe("idle")
})

it("never cuts away a cable that is shorter than the gap", () => {
  const level = {
    ...lane("org", 130 - SOCKET_Y, "refused"),
    token: box(90, 130 - SOCKET_Y, 90, 62),
  }
  const [first, second] = ends(routeWires(account, [level], false)[0].d)
  expect(first[2]).toBeGreaterThan(first[0])
  expect(second[2]).toBeGreaterThan(second[0])
})

it("runs the cables down side by side on a narrow board", () => {
  const narrow = (id: string, y: number, state?: LaneState): LaneBoxes => ({
    id,
    state: state ?? "ok",
    token: box(60, y, 260, 62),
    uses: [{ id: "use", box: box(94, y + 70, 220, 46) }],
  })
  const wires = routeWires(account, [narrow("mine", 200), narrow("org", 340, "refused")], true)
  const [mine, org] = wires.filter(({ part }) => part === "in")
  expect(ends(mine.d)).toEqual([[34, 168, 200 + SOCKET_Y, 56]])
  expect(org.d.startsWith("M26 168V")).toBe(true)
  expect(org.cutAt).toEqual({ x: 26, y: (168 + 340 + SOCKET_Y) / 2 })
  // What a token feeds hangs below it.
  expect(wires[1].d.startsWith("M78 268V")).toBe(true)
})

it.each([
  ["waiting", "waiting"],
  ["checking", "waiting"],
  ["off", "idle"],
  ["ok", "live"],
] as const)("draws a token that is %s as %s", (state, look) => {
  expect(routeWires(account, [lane("mine", 0, state)], false).map((wire) => wire.look)).toEqual([
    look,
    look,
  ])
})
