jest.mock("@/lib/db/memories", () => ({
  getMemory: jest.fn(),
  listMemories: jest.fn(),
  recordMemoryVector: jest.fn(),
  updateMemory: jest.fn(async () => undefined),
}))
jest.mock("@/lib/memory/lifecycle/enqueue-reconcile", () => ({
  noteMemoryVectorFailure: jest.fn(),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(async () => ({ memory: {} })) }))
jest.mock("@/lib/retrieval/ingest/deps", () => ({
  buildRetrievalIngestDeps: jest.fn(async () => ({})),
  ingestStoreOf: jest.fn(),
}))
jest.mock("../runtime/build-deps", () => ({
  MEMORY_VECTOR_COLLECTION: "cognia_memory",
  filterPersonalMemories: jest.fn(),
  tryBuildMemoryVectorSink: jest.fn(),
}))

import { getMemory, listMemories, recordMemoryVector, updateMemory } from "@/lib/db/memories"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import { ingestStoreOf } from "@/lib/retrieval/ingest/deps"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import { filterPersonalMemories, tryBuildMemoryVectorSink } from "../runtime/build-deps"
import { memoryVectorDocId } from "../runtime/vector-publication"
import { rebuildMemoryVectors } from "./rebuild-vectors"

function memory(id: string, text: string, over: Partial<Memory> = {}): Memory {
  return { id, text, status: "active", vectorTextHash: "old", ...over } as Memory
}

const deleteCollection = jest.fn(async () => undefined)
const sink = { upsert: jest.fn(async () => undefined), delete: jest.fn(async () => undefined) }
const rows = [
  memory("m1", "prefers email", { vectorDocId: "v1" }),
  memory("m2", "uses vim"),
  memory("pii", "mail jane.doe@example.com"),
]

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(ingestStoreOf).mockReturnValue({ deleteCollection } as never)
  jest.mocked(listMemories).mockResolvedValue(rows)
  jest.mocked(filterPersonalMemories).mockImplementation(async (list) => [...list])
  jest.mocked(tryBuildMemoryVectorSink).mockResolvedValue(sink)
  useLiveRows(rows)
})

/** What the database holds now, which may differ from the rows that were listed. */
function useLiveRows(live: Memory[]): void {
  const find = (id: string) => live.find((row) => row.id === id)
  jest.mocked(getMemory).mockImplementation(async (id) => find(id))
  jest.mocked(recordMemoryVector).mockImplementation(async (id, text) => {
    const row = find(id)
    return { recorded: row?.status === "active" && row.text === text }
  })
}

const signal = () => new AbortController().signal

it("drops the old profile's collection and re-embeds every readable, PII-free memory", async () => {
  await expect(rebuildMemoryVectors(signal())).resolves.toEqual({
    status: "rebuilt",
    sources: 2,
    failed: 0,
  })
  expect(deleteCollection).toHaveBeenCalledWith("cognia_memory")
  expect(listMemories).toHaveBeenCalledWith({ status: "active" })
  expect(sink.upsert.mock.calls).toEqual([
    [memoryVectorDocId("m1", "prefers email"), "prefers email"],
    [memoryVectorDocId("m2", "uses vim"), "uses vim"],
  ])
  expect(recordMemoryVector).toHaveBeenCalledWith("m1", "prefers email", {
    vectorDocId: memoryVectorDocId("m1", "prefers email"),
    vectorTextHash: hashContent("prefers email"),
  })
})

it("leaves a memory it cannot embed now to the daily reconcile", async () => {
  jest.mocked(tryBuildMemoryVectorSink).mockResolvedValue(undefined)
  await expect(rebuildMemoryVectors(signal())).resolves.toEqual({
    status: "rebuilt",
    sources: 0,
    failed: 0,
  })
  // The vectors are dropped either way; without a hash the reconcile re-embeds.
  expect(deleteCollection).toHaveBeenCalled()
  expect(updateMemory).toHaveBeenCalledWith("m1", { vectorTextHash: undefined })
  expect(updateMemory).toHaveBeenCalledWith("m2", { vectorTextHash: undefined })
  expect(updateMemory).not.toHaveBeenCalledWith("pii", expect.anything())
})

it("counts a failed upsert and clears that memory's hash", async () => {
  sink.upsert.mockImplementationOnce(async () => {
    throw new Error("store offline")
  })
  await expect(rebuildMemoryVectors(signal())).resolves.toMatchObject({ sources: 1, failed: 1 })
  expect(updateMemory).toHaveBeenCalledWith("m1", { vectorTextHash: undefined })
})

it("keeps the vector in step with a memory edited or forgotten while it was embedded", async () => {
  const reworded = memory("m1", "prefers phone calls", { vectorDocId: "v1" })
  useLiveRows([reworded, memory("m2", "uses vim", { status: "invalidated" })])
  await expect(rebuildMemoryVectors(signal())).resolves.toMatchObject({ sources: 1 })
  expect(recordMemoryVector).toHaveBeenLastCalledWith("m2", "uses vim", expect.anything())
  await expect(jest.mocked(recordMemoryVector).mock.results[1]!.value).resolves.toEqual({
    recorded: true,
  })
  expect(sink.upsert).toHaveBeenCalledWith(
    memoryVectorDocId("m1", reworded.text),
    "prefers phone calls"
  )
  // Neither the old wording nor the forgotten memory keeps a document.
  expect(sink.delete).toHaveBeenCalledWith([memoryVectorDocId("m1", "prefers email")])
  expect(sink.delete).toHaveBeenCalledWith([memoryVectorDocId("m2", "uses vim")])
})

it("stops when the reindex job is cancelled", async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(rebuildMemoryVectors(controller.signal)).rejects.toThrow()
  expect(sink.upsert).not.toHaveBeenCalled()
})
