import { loadElk } from "@/lib/utils/elk"
import { directionFor, graphKey, layoutTasks, stepLayout, TASK_CARD } from "./graph-layout"

jest.mock("@/lib/utils/elk", () => ({
  loadElk: jest.fn(jest.requireActual<typeof import("@/lib/utils/elk")>("@/lib/utils/elk").loadElk),
}))

const tasks = [
  { id: "a", dependencies: [] },
  { id: "b", dependencies: ["a"] },
  { id: "c", dependencies: ["a", "gone"] },
  { id: "d", dependencies: ["b", "c"] },
]

const overlaps = (positions: Map<string, { x: number; y: number }>) => {
  const points = [...positions.values()]
  return points.some((p, i) =>
    points
      .slice(i + 1)
      .some((q) => Math.abs(p.x - q.x) < TASK_CARD.width && Math.abs(p.y - q.y) < TASK_CARD.height)
  )
}

it("orders the work both ways without overlaps, the same way every time", async () => {
  const first = await layoutTasks(tasks)
  const { RIGHT, DOWN } = first
  expect(RIGHT.get("a")!.x).toBeLessThan(RIGHT.get("b")!.x)
  expect(RIGHT.get("c")!.x).toBeLessThan(RIGHT.get("d")!.x)
  expect(DOWN.get("a")!.y).toBeLessThan(DOWN.get("b")!.y)
  expect(DOWN.get("c")!.y).toBeLessThan(DOWN.get("d")!.y)
  expect(overlaps(RIGHT)).toBe(false)
  expect(overlaps(DOWN)).toBe(false)
  expect(await layoutTasks(tasks)).toEqual(first)
})

it("falls back to steps when the layout engine is missing or refuses", async () => {
  const steps = { RIGHT: stepLayout(tasks, "RIGHT"), DOWN: stepLayout(tasks, "DOWN") }
  jest.mocked(loadElk).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
  await expect(layoutTasks(tasks)).resolves.toEqual(steps)
  const refusing = { layout: () => Promise.reject(new Error("no")) }
  jest.mocked(loadElk).mockResolvedValueOnce(refusing).mockResolvedValueOnce(refusing)
  await expect(layoutTasks(tasks)).resolves.toEqual(steps)
  expect(overlaps(steps.RIGHT)).toBe(false)
  expect(overlaps(steps.DOWN)).toBe(false)
  await expect(layoutTasks([])).resolves.toEqual({ RIGHT: new Map(), DOWN: new Map() })
})

it("shows the way that draws the cards larger, and left to right when both fit", () => {
  const chain = ["a", "b", "c", "d", "e"].map((id, index, ids) => ({
    id,
    dependencies: index ? [ids[index - 1]] : [],
  }))
  const ways = { RIGHT: stepLayout(chain, "RIGHT"), DOWN: stepLayout(chain, "DOWN") }
  expect(directionFor(ways, { width: 700, height: 520 })).toBe("DOWN")
  expect(directionFor(ways, { width: 2000, height: 1000 })).toBe("RIGHT")
  expect(directionFor({ RIGHT: new Map(), DOWN: new Map() }, { width: 0, height: 0 })).toBe("RIGHT")
})

it("keys a layout on the structure alone", () => {
  expect(graphKey(tasks)).toBe("a<;b<a;c<a,gone;d<b,c")
})
