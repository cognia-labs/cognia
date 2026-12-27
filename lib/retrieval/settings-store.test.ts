const mockSecrets = new Map<string, string>()
let mockPersistent = true
jest.mock("@/lib/credentials/keyring-store", () => ({
  createKeyringStore: () => ({
    save: jest.fn(async (key: string, value: string) => void mockSecrets.set(key, value)),
    load: jest.fn(async (key: string) => mockSecrets.get(key) ?? null),
    delete: jest.fn(async (key: string) => void mockSecrets.delete(key)),
    isPersistent: () => mockPersistent,
  }),
}))
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: jest.fn(),
}))
jest.mock("@cognia/vector/invoke", () => ({
  vectorCloudInvoke: { saveCredentials: jest.fn() },
}))
jest.mock("./reindex", () => ({
  enqueueRetrievalReindex: jest.fn(async () => ({ queued: 0 })),
}))

import { isTauri } from "@/lib/tauri"
import { vectorCloudInvoke } from "@cognia/vector/invoke"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useVectorStore } from "@/stores/vector/vector-store"
import { DEFAULT_RETRIEVAL_SETTINGS, type RetrievalSettings } from "@/types/retrieval/settings"
import { enqueueRetrievalReindex } from "./reindex"
import { clearRetrievalModels, getRetrievalSettings, saveRetrievalSettings } from "./settings-store"

const mockedIsTauri = isTauri as jest.MockedFunction<typeof isTauri>
const saveVectorCredentials = vectorCloudInvoke.saveCredentials as jest.MockedFunction<
  typeof vectorCloudInvoke.saveCredentials
>
const enqueueReindex = enqueueRetrievalReindex as jest.MockedFunction<
  typeof enqueueRetrievalReindex
>

type Table = {
  get(id: string): Promise<{
    payload: RetrievalSettings
    secretRefs?: Record<string, string>
    indexFingerprint?: string
  }>
  put(row: unknown): Promise<unknown>
}
const table = () => getDb().settings as unknown as Table

const OPENAI: RetrievalSettings["embedding"] = {
  provider: "openai",
  model: "text-embedding-3-small",
  apiKey: "sk-embed",
}

function settings(patch: Partial<RetrievalSettings> = {}): RetrievalSettings {
  return { ...DEFAULT_RETRIEVAL_SETTINGS, ...patch }
}

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  mockSecrets.clear()
  mockPersistent = true
  mockedIsTauri.mockReturnValue(false)
  saveVectorCredentials.mockReset().mockResolvedValue(undefined)
  enqueueReindex.mockClear()
  useVectorStore.getState().reset()
})
afterAll(dbFixture.dispose)

describe("retrieval settings row", () => {
  it("returns the keyword-only defaults when no row exists", async () => {
    await expect(getRetrievalSettings()).resolves.toEqual(DEFAULT_RETRIEVAL_SETTINGS)
  })

  it("defaults the vector backend to native on desktop", async () => {
    mockedIsTauri.mockReturnValue(true)
    expect((await getRetrievalSettings()).storage.vectorBackend).toBe("native")
  })

  it("keeps a persisted vector backend over the derived default", async () => {
    await saveRetrievalSettings(settings({ storage: { vectorBackend: "qdrant" } }))
    mockedIsTauri.mockReturnValue(true)
    expect((await getRetrievalSettings()).storage.vectorBackend).toBe("qdrant")
  })

  it("keeps every key in the keyring and only references in the row", async () => {
    await saveRetrievalSettings(
      settings({
        embedding: OPENAI,
        storage: { vectorBackend: "qdrant", qdrant: { url: "http://q", apiKey: "qd-key" } },
        reranker: { enabled: true, model: { providerOverride: "openai", model: "gpt-4o-mini" } },
      })
    )
    const row = await table().get("retrieval-runtime")
    expect(row.payload.embedding.apiKey).toBe("")
    expect(row.payload.storage.qdrant?.apiKey).toBeUndefined()
    expect(row.secretRefs).toEqual({
      embedding: "embedding-api-key",
      qdrant: "vector-qdrant-api-key",
    })

    const loaded = await getRetrievalSettings()
    expect(loaded.embedding.apiKey).toBe("sk-embed")
    expect(loaded.storage.qdrant).toEqual({ url: "http://q", apiKey: "qd-key" })
    expect(loaded.reranker).toEqual({
      enabled: true,
      model: { providerOverride: "openai", model: "gpt-4o-mini" },
    })
  })

  it("ignores an inline key left in the row", async () => {
    await table().put({
      id: "retrieval-runtime",
      payload: settings({ embedding: { ...OPENAI, apiKey: "sk-inline" } }),
    })
    expect((await getRetrievalSettings()).embedding.apiKey).toBe("")
  })

  it("clamps the shared budget into its bounds on read and save", async () => {
    await table().put({
      id: "retrieval-runtime",
      payload: { embedding: OPENAI, budget: { topK: 999, tokenBudget: 12.7 } },
    })
    expect((await getRetrievalSettings()).budget).toEqual({ topK: 50, tokenBudget: 200 })
    await saveRetrievalSettings(settings({ budget: { topK: 0, tokenBudget: Number.NaN } }))
    expect((await table().get("retrieval-runtime")).payload.budget).toEqual({
      topK: 1,
      tokenBudget: DEFAULT_RETRIEVAL_SETTINGS.budget.tokenBudget,
    })
  })

  it("fills a partial stored payload from the defaults", async () => {
    await table().put({ id: "retrieval-runtime", payload: { embedding: OPENAI } })
    const loaded = await getRetrievalSettings()
    expect(loaded.reranker).toEqual({ enabled: false })
    expect(loaded.queryExpansion).toEqual({ enabled: false, strategy: "hyde" })
    expect(loaded.budget).toEqual(DEFAULT_RETRIEVAL_SETTINGS.budget)
  })

  it("deletes a cleared key, but keeps its reference while the Web Vault is locked", async () => {
    await saveRetrievalSettings(settings({ embedding: OPENAI }))
    mockPersistent = false
    await saveRetrievalSettings(settings({ embedding: { ...OPENAI, apiKey: "" } }))
    expect((await table().get("retrieval-runtime")).secretRefs).toEqual({
      embedding: "embedding-api-key",
    })
    mockPersistent = true
    await saveRetrievalSettings(settings({ embedding: { ...OPENAI, apiKey: "" } }))
    expect((await table().get("retrieval-runtime")).secretRefs).toBeUndefined()
    expect(mockSecrets.has("embedding-api-key")).toBe(false)
  })
})

describe("clearing the models a provider edit took away", () => {
  it("drops only the lost ones, and leaves the keys and the index alone", async () => {
    await saveRetrievalSettings(
      settings({
        embedding: OPENAI,
        reranker: { enabled: true, model: { providerOverride: "gone", model: "m" } },
        queryExpansion: {
          ...DEFAULT_RETRIEVAL_SETTINGS.queryExpansion,
          model: { providerOverride: "kept", model: "m" },
        },
      })
    )
    const before = await table().get("retrieval-runtime")
    enqueueReindex.mockClear()

    await clearRetrievalModels(({ providerId }) => providerId === "gone")

    const after = await table().get("retrieval-runtime")
    expect(after.payload.reranker).toEqual({ enabled: true })
    expect(after).toMatchObject({
      secretRefs: before.secretRefs,
      indexFingerprint: before.indexFingerprint,
      payload: { queryExpansion: before.payload.queryExpansion },
    })
    expect(enqueueReindex).not.toHaveBeenCalled()
    expect((await getRetrievalSettings()).embedding.apiKey).toBe("sk-embed")
  })

  it("writes no row where there was none", async () => {
    await clearRetrievalModels(() => true)
    expect(await table().get("retrieval-runtime")).toBeUndefined()
  })
})

describe("rebuild on a profile change", () => {
  it("queues nothing while the corpora stay keyword-only", async () => {
    await expect(saveRetrievalSettings(settings())).resolves.toEqual({ reindexQueued: false })
    expect(enqueueReindex).not.toHaveBeenCalled()
  })

  it("queues a rebuild when an embedding becomes ready, and not again on an unchanged save", async () => {
    mockedIsTauri.mockReturnValue(true)
    const ready = settings({ embedding: OPENAI, storage: { vectorBackend: "native" } })
    await expect(saveRetrievalSettings(ready)).resolves.toEqual({ reindexQueued: true })
    expect(enqueueReindex).toHaveBeenCalledWith({
      profileFingerprint: "native:openai::text-embedding-3-small",
    })
    expect((await table().get("retrieval-runtime")).indexFingerprint).toBe(
      "native:openai::text-embedding-3-small"
    )

    enqueueReindex.mockClear()
    await expect(saveRetrievalSettings(ready)).resolves.toEqual({ reindexQueued: false })
    expect(enqueueReindex).not.toHaveBeenCalled()
  })

  it("queues a rebuild when the model or the backend changes, and back to keyword", async () => {
    await saveRetrievalSettings(
      settings({ embedding: OPENAI, storage: { vectorBackend: "native" } })
    )
    enqueueReindex.mockClear()
    await saveRetrievalSettings(
      settings({ embedding: { ...OPENAI, model: "text-embedding-3-large" } })
    )
    expect(enqueueReindex).toHaveBeenLastCalledWith({
      profileFingerprint: "qdrant:openai::text-embedding-3-large",
    })
    await saveRetrievalSettings(settings())
    expect(enqueueReindex).toHaveBeenLastCalledWith({ profileFingerprint: "keyword" })
  })
})

describe("desktop vector registration", () => {
  it("registers complete cloud credentials and points plugin ctx.vector at them", async () => {
    mockedIsTauri.mockReturnValue(true)
    await saveRetrievalSettings(
      settings({
        embedding: OPENAI,
        storage: { vectorBackend: "qdrant", qdrant: { url: "http://localhost:6334", apiKey: "q" } },
      })
    )
    expect(saveVectorCredentials).toHaveBeenCalledWith("retrieval-qdrant", {
      provider: "qdrant",
      url: "http://localhost:6334",
      api_key: "q",
      collection_name: undefined,
    })
    expect(useVectorStore.getState().settings).toMatchObject({
      provider: "qdrant",
      embeddingProvider: "openai",
      embeddingModel: "text-embedding-3-small",
      qdrantConfigId: "retrieval-qdrant",
    })
  })

  it("keeps reading free of registry writes", async () => {
    await saveRetrievalSettings(
      settings({ storage: { vectorBackend: "qdrant", qdrant: { url: "http://q" } } })
    )
    mockedIsTauri.mockReturnValue(true)
    saveVectorCredentials.mockClear()
    await getRetrievalSettings()
    expect(saveVectorCredentials).not.toHaveBeenCalled()
  })

  // The registry write is a second durable step, not a precondition: the row
  // lands first so the user can always save their way out.
  it("still persists the row when the registry write fails, and reports the failure", async () => {
    mockedIsTauri.mockReturnValue(true)
    saveVectorCredentials.mockRejectedValue(new Error("keyring locked"))
    await expect(
      saveRetrievalSettings(
        settings({
          storage: { vectorBackend: "weaviate", weaviate: { url: "https://w", apiKey: "s" } },
        })
      )
    ).rejects.toThrow("keyring locked")
    expect((await getRetrievalSettings()).storage.vectorBackend).toBe("weaviate")
    expect(useVectorStore.getState().settings.weaviateConfigId).toBeUndefined()
  })

  it("does not register anything on the web", async () => {
    await saveRetrievalSettings(
      settings({ storage: { vectorBackend: "qdrant", qdrant: { url: "http://q" } } })
    )
    expect(saveVectorCredentials).not.toHaveBeenCalled()
  })
})
