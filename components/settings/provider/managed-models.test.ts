import {
  primeModelsDevCatalogCache,
  __resetModelsDevCatalogCacheForTesting,
} from "@cognia/provider-core/providers/models-dev-sync"
import {
  primeOpenRouterCatalogCache,
  __resetOpenRouterCatalogCacheForTesting,
} from "@cognia/provider-core/providers/openrouter-catalog-sync"
import type { ModelsDevCatalogRow } from "@cognia/provider-core/providers/models-dev-catalog-db"
import { listProviderModels } from "@cognia/provider-routing/provider-model-catalog"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"

import {
  knownCapabilities,
  listEmbeddingModels,
  listManagedModels,
  modelCapability,
  modelListSource,
} from "./managed-models"

const row = (fields: Partial<UserProviderSettings> = {}): UserProviderSettings => ({
  providerId: "openai",
  enabled: true,
  defaultModel: "",
  discoveredModels: [{ id: "mine-1", name: "Mine One" }, { id: "mine-2" }],
  ...fields,
})
const custom = (fields: Partial<CustomProviderSettings> = {}) =>
  ({
    id: "gw",
    providerId: "gw",
    isCustom: true,
    name: "Gateway",
    customName: "Gateway",
    enabled: true,
    defaultModel: "typed-1",
    customModels: ["typed-1", "typed-2"],
    models: ["typed-1", "typed-2"],
    apiProtocol: "openai",
    baseURL: "https://gw.example/v1",
    ...fields,
  }) as CustomProviderSettings
const ids = (models: ReturnType<typeof listManagedModels>, origin: string) =>
  models.filter((model) => model.origin === origin).map((model) => model.id)

afterEach(() => {
  __resetModelsDevCatalogCacheForTesting()
  __resetOpenRouterCatalogCacheForTesting()
})

describe("listEmbeddingModels", () => {
  const embedding = (providerId: string, settings?: Parameters<typeof listEmbeddingModels>[1]) =>
    listEmbeddingModels(providerId, settings)
      .filter(({ known }) => known)
      .map(({ id }) => id)

  it("starts with the provider's usual one, also when a list was fetched, which has none", () => {
    expect(embedding("openai", row())).toEqual(["text-embedding-3-small"])
    expect(embedding("cohere")).toEqual(["embed-english-v3.0", "embed-v4.0"])
  })

  it("adds the ones a saved list, a typed id and the public catalog name", () => {
    primeModelsDevCatalogCache({
      id: "singleton",
      fetchedAt: 1,
      source: "remote",
      providers: {
        openai: {
          modelsDevId: "openai",
          name: "OpenAI",
          models: [
            { id: "text-embedding-3-large", supportsEmbedding: true },
            { id: "text-embedding-old", supportsEmbedding: true, status: "retired" },
            { id: "gpt-public" },
          ],
        },
      },
    } as unknown as ModelsDevCatalogRow)
    const settings = row({
      customModels: ["bge-m3", "bge-reranker-v2"],
      discoveredModels: [{ id: "chat" }, { id: "vectors", supportsEmbedding: true }],
      enabledModels: ["chat"],
    })
    expect(embedding("openai", settings).sort()).toEqual([
      "bge-m3",
      "text-embedding-3-large",
      "text-embedding-3-small",
      "vectors",
    ])
  })

  it("puts a listed model nobody knows anything about last, marked as unknown", () => {
    const gateway = custom({ defaultModel: "", customModels: ["my-vectors", "bge-m3"], models: [] })
    expect(listEmbeddingModels("gw", gateway).map(({ id, known }) => [id, known])).toEqual([
      ["bge-m3", true],
      ["my-vectors", false],
    ])
  })

  it("has none for a provider whose models are all known to be something else", () => {
    expect(listEmbeddingModels("anthropic", undefined)).toEqual([])
  })

  it("names the installed copy of Ollama's usual model, once", () => {
    const installed = (...tags: string[]) =>
      embedding(
        "ollama",
        row({ providerId: "ollama", discoveredModels: tags.map((id) => ({ id })) })
      )
    expect(installed("nomic-embed-text:latest")).toEqual(["nomic-embed-text:latest"])
    expect(installed("mxbai-embed-large:latest")).toEqual(["mxbai-embed-large:latest"])
  })
})

describe("listManagedModels", () => {
  it("lists everything the provider offers, whatever is switched off", () => {
    for (const fields of [{}, { enabledModels: ["mine-1"] }, { allModelsDisabled: true }]) {
      expect(ids(listManagedModels("openai", row(fields)), "listed")).toEqual(["mine-1", "mine-2"])
    }
  })

  it("answers like the pickers do for a provider nothing is switched off in", () => {
    const current = custom({ discoveredModels: [{ id: "live" }] })
    expect(ids(listManagedModels("gw", current), "listed")).toEqual(
      listProviderModels("gw", { customProviders: [current] }).map((model) => model.modelId)
    )
  })

  it.each([{ enabledModels: ["mine-1", "gone"] }, { defaultModel: "gone" }])(
    "keeps a model that is on but no longer listed, and says so: %j",
    (fields) => {
      const models = listManagedModels("openai", row(fields))
      expect(ids(models, "listed")).toEqual(["mine-1", "mine-2"])
      expect(models.find((model) => model.id === "gone")).toMatchObject({
        origin: "unlisted",
        name: "gone",
        usable: true,
      })
    }
  )

  it("keeps a model that answers no chat while settings name it, marked as unusable", () => {
    const discoveredModels = [{ id: "chat" }, { id: "embed", supportsEmbedding: true }]
    expect(ids(listManagedModels("openai", row({ discoveredModels })), "listed")).toEqual(["chat"])
    expect(
      listManagedModels("openai", row({ discoveredModels, defaultModel: "embed" })).find(
        (model) => model.id === "embed"
      )
    ).toMatchObject({ usable: false, origin: "listed" })
  })

  it("marks a model the user added to a built-in provider until the provider lists it", () => {
    const added = (fields: Partial<UserProviderSettings>) =>
      listManagedModels("openai", row(fields))
        .filter((model) => model.added)
        .map((model) => [model.id, model.origin, model.usable])
    expect(added({ customModels: ["mine-3"] })).toEqual([["mine-3", "listed", true]])
    expect(added({ customModels: ["mine-3"], enabledModels: ["mine-1"] })).toHaveLength(1)
    expect(added({ customModels: ["mine-3"], discoveredModels: [{ id: "mine-3" }] })).toEqual([])
    expect(added({})).toEqual([])
    // A custom provider's own form lists what was typed there.
    expect(listManagedModels("gw", custom()).some((model) => model.added)).toBe(false)
  })

  it("sets models only the public catalog knows apart, without the unusable ones", () => {
    primeModelsDevCatalogCache({
      id: "singleton",
      fetchedAt: 1,
      source: "remote",
      providers: {
        openai: {
          modelsDevId: "openai",
          name: "OpenAI",
          models: [
            { id: "mine-1", family: "mine", releaseDate: "2026-01-02" },
            { id: "public-1", name: "Public One" },
            { id: "public-embed", supportsEmbedding: true },
            { id: "public-old", status: "retired" },
            { id: "public-beta", status: "beta" },
          ],
        },
      },
    } as unknown as ModelsDevCatalogRow)
    const models = listManagedModels("openai", row())
    expect(ids(models, "public")).toEqual(["public-1", "public-beta"])
    expect(models.find((model) => model.id === "public-beta")?.status).toBe("beta")
    const mine = models.find((model) => model.id === "mine-1")
    expect(mine).toMatchObject({
      origin: "listed",
      catalog: { family: "mine", releaseDate: "2026-01-02" },
    })
    expect(mine).not.toHaveProperty("status")
  })

  it("leaves what nobody declared unknown", () => {
    const [model] = listManagedModels("openai", row())
    expect(model.metadata.supportsTools).toBeUndefined()
    expect(model.metadata.pricing).toBeUndefined()
  })
})

describe("modelCapability", () => {
  it("tells yes, no and unknown apart", () => {
    const [model] = listManagedModels(
      "openai",
      row({ discoveredModels: [{ id: "m", supportsVision: true, supportsTools: false }] })
    )
    expect(modelCapability(model, "vision")).toBe(true)
    expect(modelCapability(model, "tools")).toBe(false)
    expect(modelCapability(model, "reasoning")).toBeUndefined()
    expect(modelCapability(model, "attachment")).toBeUndefined()
    expect(knownCapabilities(model)).toEqual(["vision"])
  })
})

describe("modelListSource", () => {
  it("says who was asked", () => {
    expect(modelListSource("openai", row({ discoveredModelsLastFetched: 7 }))).toEqual({
      kind: "provider",
      checkedAt: 7,
    })
    expect(modelListSource("openai", row({ discoveredModels: undefined }))).toEqual({
      kind: "catalog",
    })
    expect(modelListSource("openai", undefined)).toEqual({ kind: "catalog" })
    expect(modelListSource("gw", custom())).toEqual({ kind: "typed" })
    expect(modelListSource("openrouter", undefined)).toEqual({ kind: "catalog" })
    primeOpenRouterCatalogCache({
      id: "singleton",
      models: [{ id: "a/one" }],
      fetchedAt: 9,
      source: "remote",
    })
    expect(modelListSource("openrouter", undefined)).toEqual({
      kind: "provider-public",
      checkedAt: 9,
    })
  })
})
