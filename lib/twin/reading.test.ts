import type { TwinChunk } from "@cognia/plugin-contract/types/twin/index"
import { createReadingBudget } from "@/lib/retrieval/reading/budget"
import { createTwinFragmentReader } from "./reading"

function chunk(
  id: string,
  charStart: number,
  text: string,
  over: Partial<TwinChunk> = {}
): TwinChunk {
  return {
    id,
    twinId: "twin-1",
    sourceId: "src-1",
    vectorDocId: `vd-${id}`,
    content: `ORIGINAL ${text}`,
    contentRedacted: text,
    charStart,
    charEnd: charStart + text.length,
    generationId: "gen-1",
    ...over,
  } as TwinChunk
}

const chunks = [
  chunk("a", 0, "first"),
  chunk("b", 10, "second"),
  chunk("c", 20, "third"),
  chunk("d", 30, "fourth"),
]

function reader(maxChars = 1_000, total = 1_000) {
  const budget = createReadingBudget({
    maxCalls: 5,
    maxReadChars: maxChars,
    totalReadChars: total,
    maxOutlineNodes: 10,
  })
  return {
    budget,
    reader: createTwinFragmentReader({ twinId: "twin-1" }, budget, {
      chunkByHit: async (hit) => chunks.find((c) => c.vectorDocId === hit),
      chunksOfSource: async () => [...chunks].reverse(),
    }),
  }
}

describe("createTwinFragmentReader", () => {
  it("returns a hit's redacted fragment and its neighbours, in text order", async () => {
    const result = (await reader().reader.read({ source: "src-1", hit: "vd-b" })) as {
      redacted: boolean
      fragments: Array<{ hit: boolean; text: string }>
    }
    expect(result.redacted).toBe(true)
    expect(result.fragments).toEqual([
      { hit: false, text: "first", truncated: false },
      { hit: true, text: "second", truncated: false },
      { hit: false, text: "third", truncated: false },
    ])
    expect(JSON.stringify(result)).not.toContain("ORIGINAL")
  })

  it("keeps the hit first when the budget is tight", async () => {
    const result = (await reader(6).reader.read({ source: "src-1", hit: "vd-b" })) as {
      fragments: Array<{ hit: boolean; text: string }>
    }
    expect(result.fragments).toEqual([{ hit: true, text: "second", truncated: false }])
  })

  it("refuses anything but a hit of this twin's source", async () => {
    const { reader: r } = reader()
    await expect(r.read({ source: "src-1" })).rejects.toThrow("hit_required")
    await expect(r.read({ source: "other", hit: "vd-b" })).rejects.toThrow("chunk_unavailable")
    await expect(r.read({ source: "src-1", hit: "vd-zz" })).rejects.toThrow("chunk_unavailable")
    await expect(r.read({ source: "src-1", hit: "vd-b", generationId: "old" })).rejects.toThrow(
      "revision_unavailable"
    )
  })

  it("has no outline, source list or location to read", async () => {
    const { reader: r } = reader()
    await expect(r.listSources({})).rejects.toThrow("not_readable")
    await expect(r.readOutline({ source: "src-1" })).rejects.toThrow("not_readable")
    await expect(r.locate({ source: "src-1", hit: "vd-b" })).rejects.toThrow("not_readable")
  })

  it("draws on the run's budget", async () => {
    const { reader: r, budget } = reader()
    await r.read({ source: "src-1", hit: "vd-a" })
    expect(budget.report()).toMatchObject({ calls: 1, readChars: "first".length + "second".length })
  })
})

it("does not fetch a cancelled fragment", async () => {
  await expect(
    reader().reader.read({ source: "src-1", hit: "vd-b", signal: AbortSignal.abort() })
  ).rejects.toMatchObject({ name: "AbortError" })
})
