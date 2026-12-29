import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createMemory, getMemory, hardDeleteMemory, updateMemory } from "@/lib/db/memories"
import { noteMemoryVectorFailure } from "@/lib/memory/lifecycle/enqueue-reconcile"
import { memoryVectorDocId, publishMemoryVector, syncMemoryVector } from "./vector-publication"

jest.mock("@/lib/memory/lifecycle/enqueue-reconcile", () => ({
  noteMemoryVectorFailure: jest.fn(),
}))

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  jest.clearAllMocks()
  await fixture.restore()
})
afterAll(fixture.dispose)

/** A store whose embeddings finish when the test says so. */
function fakeStore() {
  const documents = new Map<string, string>()
  const pending: Array<() => void> = []
  return {
    documents,
    finish: (index: number) => pending[index]!(),
    sink: {
      upsert: jest.fn(
        (id: string, text: string) =>
          new Promise<void>((resolve) => {
            pending.push(() => {
              documents.set(id, text)
              resolve()
            })
          })
      ),
      delete: jest.fn(async (ids: string[]) => {
        for (const id of ids) documents.delete(id)
      }),
    },
  }
}

const remember = (text: string) =>
  createMemory({
    id: "m1",
    text,
    scope: "global",
    type: "semantic",
    importance: 5,
    provenance: "user",
  })

/** What a vector search could return for this memory, if anything. */
async function indexedText(documents: Map<string, string>) {
  const row = await getMemory("m1")
  return row?.vectorDocId && row.vectorTextHash ? documents.get(row.vectorDocId) : undefined
}

describe("publishMemoryVector", () => {
  it("points the memory at a document of its own wording and drops the previous one", async () => {
    const { sink, documents, finish } = fakeStore()
    const first = await remember("uses npm")
    const publishing = publishMemoryVector({ memory: first, sink })
    finish(0)
    await expect(publishing).resolves.toBe("published")
    expect(await indexedText(documents)).toBe("uses npm")

    await updateMemory("m1", { text: "uses pnpm" })
    const again = publishMemoryVector({ memory: { id: "m1", text: "uses pnpm" }, sink })
    finish(1)
    await again
    expect([...documents]).toEqual([[memoryVectorDocId("m1", "uses pnpm"), "uses pnpm"]])
    expect(await indexedText(documents)).toBe("uses pnpm")
  })

  it.each([
    ["the late one last", [1, 0]],
    ["the late one first", [0, 1]],
  ])("keeps the current wording's vector when two embeddings overlap, %s", async (_name, order) => {
    const { sink, documents, finish } = fakeStore()
    const old = await remember("uses npm")
    const late = publishMemoryVector({ memory: old, sink })
    await updateMemory("m1", { text: "uses pnpm" })
    const current = publishMemoryVector({ memory: { id: "m1", text: "uses pnpm" }, sink })

    finish(order[0]!)
    await (order[0] === 0 ? late : current)
    finish(order[1]!)
    await expect(late).resolves.toBe("superseded")
    await expect(current).resolves.toBe("published")
    expect(await indexedText(documents)).toBe("uses pnpm")
    expect(documents.size).toBe(1)
  })

  it("leaves no document behind for a memory deleted meanwhile", async () => {
    const { sink, documents, finish } = fakeStore()
    const row = await remember("uses npm")
    const publishing = publishMemoryVector({ memory: row, sink })
    await hardDeleteMemory("m1")
    finish(0)
    await expect(publishing).resolves.toBe("superseded")
    expect(documents.size).toBe(0)
  })

  it("does not ask another account's database about the row", async () => {
    const { sink, finish } = fakeStore()
    const row = await remember("uses npm")
    const write = jest.fn()
    const publishing = publishMemoryVector({ memory: row, sink, write, isActive: () => false })
    finish(0)
    await expect(publishing).resolves.toBe("superseded")
    expect(write).not.toHaveBeenCalled()
  })
})

describe("syncMemoryVector", () => {
  it("counts a failure for the reconcile instead of failing the write it follows", async () => {
    const row = await remember("uses npm")
    const sink = {
      upsert: async () => {
        throw new Error("embedder down")
      },
      delete: jest.fn(),
    }
    await expect(syncMemoryVector({ memory: row, sink })).resolves.toBeUndefined()
    expect(noteMemoryVectorFailure).toHaveBeenCalledTimes(1)
    expect((await getMemory("m1"))?.vectorDocId).toBeUndefined()
  })

  it("never embeds personal data and drops the vector it would have replaced", async () => {
    const { sink } = fakeStore()
    await syncMemoryVector({
      memory: { id: "m1", text: "mail bob@example.com", vectorDocId: "m1:old" },
      sink,
    })
    expect(sink.upsert).not.toHaveBeenCalled()
    expect(sink.delete).toHaveBeenCalledWith(["m1:old"])
  })

  it("does nothing without an embedder", async () => {
    await expect(
      syncMemoryVector({ memory: { id: "m1", text: "uses npm" }, sink: undefined })
    ).resolves.toBeUndefined()
    expect(noteMemoryVectorFailure).not.toHaveBeenCalled()
  })
})
