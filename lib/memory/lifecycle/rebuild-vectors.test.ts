jest.mock("@/lib/db/memories", () => ({
  getMemory: jest.fn(),
  listMemories: jest.fn(),
  updateMemory: jest.fn(async () => undefined),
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

import { getMemory, listMemories, updateMemory } from "@/lib/db/memories"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import { ingestStoreOf } from "@/lib/retrieval/ingest/deps"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import { filterPersonalMemories, tryBuildMemoryVectorSink } from "../runtime/build-deps"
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
  jest.mocked(getMemory).mockImplementation(async (id) => rows.find((row) => row.id === id))
})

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
    ["v1", "prefers email"],
    ["m2", "uses vim"],
  ])
  expect(updateMemory).toHaveBeenCalledWith("m1", {
    vectorDocId: "v1",
    vectorTextHash: hashContent("prefers email"),
  })
  expect(updateMemory).toHaveBeenCalledWith("m2", {
    vectorDocId: "m2",
    vectorTextHash: hashContent("uses vim"),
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
  jest
    .mocked(getMemory)
    .mockImplementation(async (id) =>
      id === "m1"
        ? memory("m1", "prefers phone calls", { vectorDocId: "v1" })
        : memory(id, "uses vim", { status: "invalidated" })
    )
  await expect(rebuildMemoryVectors(signal())).resolves.toMatchObject({ sources: 1 })
  expect(sink.upsert).toHaveBeenCalledWith("v1", "prefers phone calls")
  expect(updateMemory).toHaveBeenCalledWith("m1", {
    vectorDocId: "v1",
    vectorTextHash: hashContent("prefers phone calls"),
  })
  expect(sink.delete).toHaveBeenCalledWith(["m2"])
})

it("stops when the reindex job is cancelled", async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(rebuildMemoryVectors(controller.signal)).rejects.toThrow()
  expect(sink.upsert).not.toHaveBeenCalled()
})
