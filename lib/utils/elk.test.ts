import { loadElk } from "./elk"

describe("loadElk", () => {
  it("lays a small graph out left to right, and is one instance", async () => {
    const elk = await loadElk()
    expect(elk).not.toBeNull()
    const result = await elk!.layout({
      id: "root",
      layoutOptions: { "elk.algorithm": "layered", "elk.direction": "RIGHT" },
      children: [
        { id: "a", width: 10, height: 10 },
        { id: "b", width: 10, height: 10 },
      ],
      edges: [{ id: "a-b", sources: ["a"], targets: ["b"] }],
    })
    const [a, b] = result.children!
    expect(a.x!).toBeLessThan(b.x!)
    expect(await loadElk()).toBe(elk)
  })
})
