import { mapBounded } from "./map-bounded"

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("mapBounded", () => {
  it("preserves input order", async () => {
    const items = Array.from({ length: 20 }, (_, i) => i)
    const out = await mapBounded(items, 4, async (item) => {
      // Lanes finish out of order on purpose — results must land by index,
      // not by completion order.
      await new Promise((resolve) => setTimeout(resolve, (items.length - item) % 3))
      return item * 2
    })
    expect(out).toEqual(items.map((i) => i * 2))
  })

  it("never exceeds the in-flight limit", async () => {
    const items = Array.from({ length: 12 }, (_, i) => i)
    let inFlight = 0
    let max = 0
    await mapBounded(items, 3, async () => {
      inFlight += 1
      max = Math.max(max, inFlight)
      await tick()
      inFlight -= 1
    })
    expect(max).toBe(3)
  })

  it("runs serially when the limit is 1 (and treats 0 as 1)", async () => {
    const items = [1, 2, 3, 4]
    let inFlight = 0
    let max = 0
    await mapBounded(items, 0, async () => {
      inFlight += 1
      max = Math.max(max, inFlight)
      await tick()
      inFlight -= 1
    })
    expect(max).toBe(1)
  })

  it("resolves an empty list", async () => {
    await expect(mapBounded([], 8, async () => 1)).resolves.toEqual([])
  })

  it("propagates item failures and stops sibling workers from starting remaining items", async () => {
    const started: number[] = []
    await expect(
      mapBounded([0, 1, 2, 3, 4, 5, 6, 7], 2, async (item) => {
        started.push(item)
        if (item === 0) throw new Error("boom")
        await tick()
        return item
      })
    ).rejects.toThrow("boom")
    await tick()
    // Only the initial 2 concurrent lanes should have started; items 2..7 must not drain.
    expect(started.length).toBeLessThanOrEqual(2)
  })
})
