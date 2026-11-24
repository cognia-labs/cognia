jest.mock("./lifecycle", () => ({ rebuildTwinIndex: jest.fn() }))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { rebuildTwinIndex } from "./lifecycle"
import { port, twinCorpusId, twinIdOfCorpus } from "./retrieval-domain"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.mocked(rebuildTwinIndex).mockReset()
})
afterAll(dbFixture.dispose)

const signal = () => new AbortController().signal

describe("twin corpus ids", () => {
  it("names the twin for a reindex corpus and for a per-source generation corpus", () => {
    expect(twinIdOfCorpus(twinCorpusId("twin_a"))).toBe("twin_a")
    expect(twinIdOfCorpus("twin:twin_a:source:src_1")).toBe("twin_a")
    expect(twinIdOfCorpus("twin:")).toBeUndefined()
    expect(twinIdOfCorpus("project:p:file:f")).toBeUndefined()
  })
})

describe("the twin retrieval domain", () => {
  it("lists one corpus per twin, archived ones included", async () => {
    await getDb().twins.bulkPut([
      { id: "twin_a", name: "A", createdAt: 1, updatedAt: 1 },
      { id: "twin_b", name: "B", createdAt: 1, updatedAt: 2, archived: true },
    ] as never)
    const corpora = (await port.listCorpora()).map((corpus) => corpus.corpusId).sort()
    expect(corpora).toEqual(["twin:twin_a", "twin:twin_b"])
  })

  it("queues the twin's re-ingest through its index rebuild", async () => {
    jest.mocked(rebuildTwinIndex).mockResolvedValue({
      ok: true,
      rebuilt: true,
      value: {
        jobId: "job_1",
        sourceIds: ["s1", "s2"],
        droppedCollections: [],
        cancelledJobIds: [],
        chunksRemoved: 4,
      },
    })
    await expect(port.rebuildCorpus("twin:twin_a", signal())).resolves.toEqual({
      status: "queued",
      sources: 2,
    })
    expect(rebuildTwinIndex).toHaveBeenCalledWith("twin_a")
  })

  it("reports a deleted twin as gone", async () => {
    jest.mocked(rebuildTwinIndex).mockResolvedValue({ ok: true, rebuilt: false })
    await expect(port.rebuildCorpus("twin:twin_gone", signal())).resolves.toEqual({
      status: "gone",
    })
  })

  it("fails the job when the rebuild fails, naming the stage", async () => {
    jest.mocked(rebuildTwinIndex).mockResolvedValue({
      ok: false,
      rebuilt: false,
      stage: "vector-store",
      error: "unreachable",
    })
    await expect(port.rebuildCorpus("twin:twin_a", signal())).rejects.toThrow(
      "vector-store: unreachable"
    )
  })
})
