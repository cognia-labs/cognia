import {
  alike,
  bySalience,
  computeImportance,
  isCommitment,
  ngrams,
  selectKnowledge,
} from "./prefilter"
import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"

function item(id: string, text: string, over: Partial<RadarDataItem> = {}): RadarDataItem {
  return { id, text, source: "memory", at: 1000, ...over }
}
const keep = (row: RadarDataItem) => row

describe("computeImportance", () => {
  it("uses memory importance and rewards length + captures", () => {
    expect(computeImportance(item("a", "x", { importance: 7 }))).toBe(7)
    expect(computeImportance(item("b", "y".repeat(300), { importance: 4 }))).toBe(5)
    expect(computeImportance(item("c", "z", { source: "capture" }))).toBe(4) // 3 + capture
  })
})

describe("alike", () => {
  // The plain definition, to check the early exits against.
  const jaccard = (a: Set<string>, b: Set<string>) => {
    const shared = [...a].filter((gram) => b.has(gram)).length
    return a.size + b.size === 0 ? 1 : shared / (a.size + b.size - shared)
  }

  it("agrees with intersection over union, whichever exit it takes", () => {
    const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]
    const texts = Array.from({ length: 64 }, (_, i) =>
      words.filter((_, bit) => (i >> bit) & 1).join(" ")
    )
    for (const a of texts) {
      for (const b of texts) {
        const [x, y] = [ngrams(a), ngrams(b)]
        for (const threshold of [0.3, 0.5, 0.8]) {
          expect([a, b, threshold, alike(x, y, threshold)]).toEqual([
            a,
            b,
            threshold,
            jaccard(x, y) >= threshold,
          ])
        }
      }
    }
  })
})

describe("bySalience", () => {
  it("puts the most important first, and the most recent among equals", () => {
    const rows = [
      item("old", "a", { importance: 5, at: 1 }),
      item("top", "b", { importance: 9, at: 1 }),
      item("new", "c", { importance: 5, at: 2 }),
    ]
    expect(rows.sort(bySalience).map((row) => row.id)).toEqual(["top", "new", "old"])
  })
})

describe("isCommitment", () => {
  it("separates what is owed from what was saved", () => {
    const sources = ["memory", "capture", "obligation", "external"] as const
    expect(sources.filter((source) => isCommitment(item("x", "x", { source })))).toEqual([
      "obligation",
      "external",
    ])
  })
})

describe("selectKnowledge", () => {
  it("keeps the better one of two near-duplicates", () => {
    const out = selectKnowledge(
      [
        item("low", "the quick brown fox jumps", { importance: 2 }),
        item("high", "the quick brown fox jumps!", { importance: 9 }),
        item("other", "databases scale"),
      ],
      10,
      keep
    )
    expect(out.map((row) => row.id)).toEqual(["high", "other"])
  })

  it("fills the budget with the best, and with what the gate lets through", () => {
    const rows = [
      item("a", "cats and kittens", { importance: 1 }),
      item("b", "database indexing", { importance: 9 }),
      item("c", "rocket propulsion", { importance: 5 }),
    ]
    expect(selectKnowledge(rows, 2, keep).map((row) => row.id)).toEqual(["b", "c"])
    expect(
      selectKnowledge(rows, 2, (row) => (row.id === "b" ? null : row)).map((row) => row.id)
    ).toEqual(["c", "a"])
    expect(selectKnowledge(rows, 0, keep)).toEqual([])
  })

  // B01: every candidate used to be compared with every kept one before the cut.
  it("looks at no more candidates than it takes to fill the budget", () => {
    const rows = Array.from({ length: 5_000 }, (_, i) =>
      item(`k${i}`, `note ${i} about subject ${(i * 7919) % 5_000} and ${i * 31}`)
    )
    const admit = jest.fn(keep)
    expect(selectKnowledge(rows, 40, admit)).toHaveLength(40)
    expect(admit.mock.calls.length).toBeLessThan(200)
  })

  it("compares what the model will read, not a capture's full text", () => {
    const head = "one long article about the same subject ".repeat(12)
    const out = selectKnowledge(
      [item("a", `${head} with its own ending A`), item("b", `${head} and quite another ending B`)],
      10,
      keep
    )
    expect(out).toHaveLength(1)
  })
})
