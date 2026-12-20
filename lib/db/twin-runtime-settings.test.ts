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

import { getTwinRuntimeSettings, saveTwinRuntimeSettings } from "./twin-runtime-settings"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { DEFAULT_TWIN_RUNTIME_SETTINGS } from "@cognia/plugin-contract/types/twin/index"

const dbFixture = createDbTestFixture()

type Table = {
  get(
    id: string
  ): Promise<{ payload: Record<string, unknown>; secretRefs?: Record<string, string> }>
  put(row: unknown): Promise<unknown>
}
const table = () => getDb().settings as unknown as Table

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  mockSecrets.clear()
  mockPersistent = true
})
afterAll(dbFixture.dispose)

describe("twin-runtime-settings", () => {
  it("returns defaults when no row exists", async () => {
    await expect(getTwinRuntimeSettings()).resolves.toEqual(DEFAULT_TWIN_RUNTIME_SETTINGS)
  })

  it("round-trips the worker switch and the distill LLM, keeping the key in the keyring", async () => {
    await saveTwinRuntimeSettings({
      ...DEFAULT_TWIN_RUNTIME_SETTINGS,
      workerEnabled: true,
      llm: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-anthropic" },
    })
    const loaded = await getTwinRuntimeSettings()
    expect(loaded.workerEnabled).toBe(true)
    expect(loaded.llm.apiKey).toBe("sk-anthropic")

    const persisted = await table().get("twin-runtime")
    expect((persisted.payload.llm as { apiKey: string }).apiKey).toBe("")
    expect(persisted.secretRefs).toEqual({ llm: "llm-api-key" })
  })

  it("reads only the fields the row still has from an older row", async () => {
    await table().put({
      id: "twin-runtime",
      payload: {
        workerEnabled: true,
        storage: { vectorBackend: "pinecone" },
        embedding: { provider: "openai", model: "text-embedding-3-small" },
        llm: { provider: "anthropic", model: "claude-sonnet-4-6" },
      },
    })
    const loaded = await getTwinRuntimeSettings()
    expect(loaded).toEqual({
      workerEnabled: true,
      llm: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "" },
      // Older rows never wrote extraNameHints — must backfill to [] not crash.
      extraNameHints: [],
    })
  })

  it("deletes the keys of retired slots on save", async () => {
    mockSecrets.set("embedding-api-key", "sk-embed")
    mockSecrets.set("vector-qdrant-api-key", "qd")
    await table().put({
      id: "twin-runtime",
      payload: DEFAULT_TWIN_RUNTIME_SETTINGS,
      secretRefs: { embedding: "embedding-api-key", qdrant: "vector-qdrant-api-key" },
    })

    await saveTwinRuntimeSettings(DEFAULT_TWIN_RUNTIME_SETTINGS)

    expect(mockSecrets.size).toBe(0)
    expect((await table().get("twin-runtime")).secretRefs).toBeUndefined()
  })

  it("preserves the LLM reference when the Web Vault is unavailable", async () => {
    mockPersistent = false
    await table().put({
      id: "twin-runtime",
      payload: DEFAULT_TWIN_RUNTIME_SETTINGS,
      secretRefs: { llm: "llm-api-key", embedding: "embedding-api-key" },
    })

    await saveTwinRuntimeSettings(DEFAULT_TWIN_RUNTIME_SETTINGS)

    // Nothing can be inspected or deleted while the vault is locked.
    expect((await table().get("twin-runtime")).secretRefs).toEqual({ llm: "llm-api-key" })
  })

  it("ignores an inline key left in the row", async () => {
    await table().put({
      id: "twin-runtime",
      payload: {
        ...DEFAULT_TWIN_RUNTIME_SETTINGS,
        llm: { ...DEFAULT_TWIN_RUNTIME_SETTINGS.llm, apiKey: "sk-inline" },
      },
    })
    await expect(getTwinRuntimeSettings()).resolves.toMatchObject({ llm: { apiKey: "" } })
  })

  it("round-trips extraNameHints incl. CJK names", async () => {
    await saveTwinRuntimeSettings({
      ...DEFAULT_TWIN_RUNTIME_SETTINGS,
      extraNameHints: ["Alice Zhang", "张伟"],
    })
    expect((await getTwinRuntimeSettings()).extraNameHints).toEqual(["Alice Zhang", "张伟"])
  })

  it("ignores rows whose id doesn't match the twin-runtime key", async () => {
    // The settings table also hosts the AppSettings singleton and the
    // retrieval row; the getter must not claim either.
    await table().put({ id: "singleton", payload: { workerEnabled: true } })
    await expect(getTwinRuntimeSettings()).resolves.toEqual(DEFAULT_TWIN_RUNTIME_SETTINGS)
  })
})
