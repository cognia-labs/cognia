jest.mock("../runtime", () => ({ buildRetrievalRuntime: jest.fn() }))

import type { RetrievalRuntime } from "../runtime"
import { buildRetrievalRuntime } from "../runtime"
import { DEFAULT_RETRIEVAL_SETTINGS } from "@/types/retrieval/settings"
import { buildRetrievalIngestDeps, ingestDepsOf, ingestStoreOf } from "./deps"

const vectorStore = { id: "vector" } as never
const cleanupStore = { id: "cleanup" } as never
const embedding = { provider: "openai" as const, model: "m", apiKey: "sk" }

function runtime(patch: Partial<RetrievalRuntime> = {}): RetrievalRuntime {
  return {
    settings: { ...DEFAULT_RETRIEVAL_SETTINGS, storage: { vectorBackend: "qdrant" } },
    ...patch,
  }
}

describe("retrieval ingest deps", () => {
  it("is always defined: keyword-only without a vector leg", () => {
    expect(ingestDepsOf(runtime())).toEqual({ vectorBackend: "qdrant" })
  })

  it("carries the vector leg and the cleanup store when present", () => {
    const deps = ingestDepsOf(
      runtime({
        vector: { store: vectorStore, embedding, vectorBackend: "qdrant" },
        cleanupStore,
      })
    )
    expect(deps).toEqual({
      vectorBackend: "qdrant",
      vector: { store: vectorStore, embedding },
      cleanupStore,
    })
    // Writes and deletions go to the vector store when there is one…
    expect(ingestStoreOf(deps)).toBe(vectorStore)
  })

  it("retires vectors through the cleanup store while keyword-only", () => {
    expect(ingestStoreOf(ingestDepsOf(runtime({ cleanupStore })))).toBe(cleanupStore)
    expect(ingestStoreOf(ingestDepsOf(runtime()))).toBeUndefined()
  })

  it("builds from a runtime already built, or from the current settings", async () => {
    await expect(buildRetrievalIngestDeps(runtime())).resolves.toEqual({ vectorBackend: "qdrant" })
    expect(buildRetrievalRuntime).not.toHaveBeenCalled()
    jest.mocked(buildRetrievalRuntime).mockResolvedValueOnce(runtime({ cleanupStore }))
    await expect(buildRetrievalIngestDeps()).resolves.toEqual({
      vectorBackend: "qdrant",
      cleanupStore,
    })
  })
})
