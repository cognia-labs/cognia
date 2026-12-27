import {
  registerProviderDefinition,
  unregisterProvider,
} from "@cognia/provider-core/providers/provider-loader"
import {
  __resetOpenRouterCatalogCacheForTesting,
  primeOpenRouterCatalogCache,
} from "@cognia/provider-core/providers/openrouter-catalog-sync"
import {
  getAllProviders,
  type CustomProviderSettings,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"
import {
  catalogModelIds,
  customProviderModelIds,
  findProviderModel,
  findProviderOffering,
  isAutoCandidate,
  isModelTurnedOff,
  isModelSetRestricted,
  listEnabledProviderIds,
  listProviderModelGroups,
  listProviderModels,
  offeredModelIds,
  resolveModelLifecycleInfo,
  resolveModelMetadata,
  type ProviderModelSources,
} from "./provider-model-catalog"

const row = (providerId: string, over: Partial<UserProviderSettings> = {}) =>
  ({ providerId, enabled: true, defaultModel: "", ...over }) as UserProviderSettings

const custom = (over: Partial<CustomProviderSettings> = {}) =>
  ({
    id: "mine",
    name: "Mine",
    enabled: true,
    defaultModel: "",
    ...over,
  }) as CustomProviderSettings

const only = (settings: UserProviderSettings): ProviderModelSources => ({
  providerSettings: { [settings.providerId]: settings },
})

const idsOf = (providerId: string, sources: ProviderModelSources) =>
  listProviderModels(providerId, sources).map((model) => model.modelId)

afterEach(() => __resetOpenRouterCatalogCacheForTesting())

describe("which models a provider offers", () => {
  it("offers the curated catalog, whatever the default is", () => {
    const curated = catalogModelIds("openai")
    expect(curated.length).toBeGreaterThan(5)
    expect(offeredModelIds("openai", undefined)).toEqual(curated)
    // Setting a default chooses among the models. It does not limit them.
    const withDefault = offeredModelIds("openai", row("openai", { defaultModel: "gpt-4o" }))
    expect([...withDefault].sort()).toEqual([...curated].sort())
    expect(withDefault[0]).toBe("gpt-4o")
  })

  it("offers exactly the enabled models and the default", () => {
    const settings = row("openai", {
      defaultModel: "gpt-4o",
      enabledModels: ["gpt-4o-mini", "typed-by-hand"],
      discoveredModels: [{ id: "o3" }],
    })
    expect(offeredModelIds("openai", settings)).toEqual(["gpt-4o-mini", "typed-by-hand", "gpt-4o"])
    expect(isModelSetRestricted(settings)).toBe(true)
  })

  it("reads an empty list as every model and the switch as none", () => {
    expect(offeredModelIds("openai", row("openai", { enabledModels: [] })).length).toBeGreaterThan(
      5
    )
    expect(isModelSetRestricted(row("openai", { enabledModels: [] }))).toBe(false)
    const none = row("openai", { defaultModel: "gpt-4o", allModelsDisabled: true })
    expect(offeredModelIds("openai", none)).toEqual([])
    expect(isModelSetRestricted(none)).toBe(true)
  })

  it("prefers the live list to the curated catalog", () => {
    const settings = row("openai", {
      defaultModel: "gpt-4o",
      discoveredModels: [{ id: "gpt-4o" }, { id: "account-only" }],
    })
    expect(offeredModelIds("openai", settings)).toEqual(["gpt-4o", "account-only"])
  })

  it("offers what was installed in a local engine and not its sample names", () => {
    expect(offeredModelIds("ollama", undefined)).toEqual(catalogModelIds("ollama"))
    expect(offeredModelIds("ollama", row("ollama", { defaultModel: "qwen3:8b" }))).toEqual([
      "qwen3:8b",
    ])
    expect(
      offeredModelIds("ollama", row("ollama", { discoveredModels: [{ id: "gemma3:4b" }] }))
    ).toEqual(["gemma3:4b"])
  })

  it("offers a model the user added to a built-in provider beside everything it lists", () => {
    const added = row("openai", { customModels: ["my-deployment"] })
    expect(new Set(offeredModelIds("openai", added))).toEqual(
      new Set([...catalogModelIds("openai"), "my-deployment"])
    )
    expect(isModelSetRestricted(added)).toBe(false)
    expect(findProviderModel("openai", "my-deployment", only(added))).toMatchObject({
      pinned: true,
      selectable: true,
    })
    expect(findProviderOffering("my-deployment", [], only(added))).toBe("openai")
    expect(isAutoCandidate({ providerId: "openai", modelId: "my-deployment" }, only(added))).toBe(
      true
    )
    const chosen = row("openai", { customModels: ["my-deployment"], enabledModels: ["gpt-4o"] })
    expect(offeredModelIds("openai", chosen)).toEqual(["gpt-4o"])
  })

  it("offers a custom provider's typed and discovered models once each", () => {
    const provider = custom({
      defaultModel: "a",
      customModels: ["a", "b"],
      models: ["b", "c"],
      discoveredModels: [{ id: "c" }, { id: "d" }],
    })
    expect(customProviderModelIds(provider)).toEqual(["a", "b", "c"])
    expect(idsOf("mine", { customProviders: [provider] })).toEqual(["a", "b", "c", "d"])
  })

  it("limits a custom provider the same way, typed models included", () => {
    const provider = custom({ customModels: ["a", "b"], enabledModels: ["b"] })
    expect(idsOf("mine", { customProviders: [provider] })).toEqual(["b"])
  })

  it("offers a custom provider's models when it has no default", () => {
    expect(idsOf("mine", { customProviders: [custom({ customModels: ["a", "b"] })] })).toEqual([
      "a",
      "b",
    ])
  })

  it("offers nothing for a provider nobody defined", () => {
    expect(listProviderModels("nobody", {})).toEqual([])
    expect(catalogModelIds("nobody")).toEqual([])
  })
})

describe("what stays visible after its lifecycle ended", () => {
  it("drops a retired model unless the user named it", () => {
    expect(catalogModelIds("deepseek")).not.toContain("deepseek-chat")
    const sources = only(row("deepseek", { defaultModel: "deepseek-chat" }))
    const named = findProviderModel("deepseek", "deepseek-chat", sources)!
    expect(named).toMatchObject({ pinned: true, selectable: false })
    expect(findProviderModel("deepseek", "deepseek-chat", only(row("deepseek")))).toBeUndefined()
  })

  it("does not let saved discovery revive a retired OpenRouter offering", () => {
    primeOpenRouterCatalogCache({
      id: "singleton",
      fetchedAt: 1,
      source: "remote",
      models: [{ id: "account/retired-model", status: "retired" }],
    })
    const sources = only(
      row("openrouter", { discoveredModels: [{ id: "account/retired-model", status: "active" }] })
    )
    expect(idsOf("openrouter", sources)).not.toContain("account/retired-model")
    expect(
      resolveModelLifecycleInfo("openrouter", "account/retired-model", sources).lifecycle
    ).toBe("retired")
  })

  it("drops a model that answers no chat request unless the user named it", () => {
    const live: UserProviderSettings["discoveredModels"] = [
      { id: "chat" },
      { id: "embed", supportsEmbedding: true },
      { id: "decide", supportedEndpoints: ["/v1/decisions"] },
    ]
    expect(idsOf("openai", only(row("openai", { discoveredModels: live })))).toEqual(["chat"])
    const sources = only(
      row("openai", { discoveredModels: live, enabledModels: ["chat", "embed"] })
    )
    expect(idsOf("openai", sources)).toEqual(["chat", "embed"])
    expect(isAutoCandidate({ providerId: "openai", modelId: "embed" }, sources)).toBe(false)
  })
})

describe("what is known about a model", () => {
  it("layers discovery over the catalog", () => {
    const sources = only(
      row("openai", {
        discoveredModels: [{ id: "gpt-4o", contextLength: 64_000, supportsVision: false }],
      })
    )
    const metadata = resolveModelMetadata("openai", "gpt-4o", sources)
    expect(metadata.contextLength).toBe(64_000)
    expect(metadata.supportsVision).toBe(false)
    expect(metadata.supportsTools).toBe(true)
  })

  it("lets the user's own values beat discovery, except on a subscription", () => {
    const provider = custom({
      discoveredModels: [{ id: "m", contextLength: 64_000 }],
      customModelMetadata: { m: { id: "m", contextLength: 200_000, maxOutputTokens: 8_000 } },
    })
    const read = (settings: CustomProviderSettings) =>
      resolveModelMetadata("mine", "m", { customProviders: [settings] })
    expect(read(provider).contextLength).toBe(200_000)
    // There the declaration is the plan's default and discovery is this account.
    expect(read({ ...provider, subscription: {} })).toEqual({
      contextLength: 64_000,
      maxOutputTokens: 8_000,
    })
  })

  it("leaves out what nothing declares, so it reads as unknown", () => {
    const sources: ProviderModelSources = {
      customProviders: [custom({ customModels: ["m"], discoveredModels: [{ id: "m" }] })],
    }
    expect(resolveModelMetadata("mine", "m", sources)).toEqual({})
  })

  it("drops a synthesized flag and a zero window from discovery", () => {
    const sources: ProviderModelSources = {
      customProviders: [
        custom({
          discoveredModels: [
            {
              id: "m",
              contextLength: 0,
              maxOutputTokens: 4_000,
              supportsVision: false,
              supportsTools: true,
              knownFields: ["id", "contextLength", "maxOutputTokens", "supportsTools"],
            },
          ],
        }),
      ],
    }
    expect(resolveModelMetadata("mine", "m", sources)).toEqual({
      maxOutputTokens: 4_000,
      supportsTools: true,
    })
  })

  it("reads the capability block a custom model form writes", () => {
    const sources: ProviderModelSources = {
      customProviders: [
        custom({
          customModels: ["m"],
          customModelMetadata: {
            m: { capabilities: { functionCalling: true, vision: false, streaming: true } },
          } as unknown as CustomProviderSettings["customModelMetadata"],
        }),
      ],
    }
    expect(resolveModelMetadata("mine", "m", sources)).toMatchObject({
      supportsTools: true,
      supportsVision: false,
      supportsStreaming: true,
    })
  })

  it("describes a model the provider does not offer", () => {
    const sources = only(row("openai", { enabledModels: ["gpt-4o-mini"] }))
    expect(findProviderModel("openai", "gpt-4o", sources)).toBeUndefined()
    expect(resolveModelMetadata("openai", "gpt-4o", sources).contextLength).toBeGreaterThan(0)
  })
})

describe("how long an answer is kept", () => {
  it("is one list per settings row", () => {
    const settings = row("openai", { defaultModel: "gpt-4o" })
    const first = listProviderModels("openai", only(settings))
    // Another settings object around the same row, as after an unrelated edit.
    expect(listProviderModels("openai", only(settings))).toBe(first)
    expect(resolveModelMetadata("openai", "gpt-4o", only(settings))).toBe(
      resolveModelMetadata("openai", "gpt-4o", only(settings))
    )
    expect(listProviderModels("openai", {})).toBe(listProviderModels("openai", {}))
  })

  it("follows a replaced row", () => {
    const settings = row("openai", { enabledModels: ["gpt-4o"] })
    expect(idsOf("openai", only(settings))).toEqual(["gpt-4o"])
    expect(idsOf("openai", only({ ...settings, enabledModels: ["gpt-4o-mini"] }))).toEqual([
      "gpt-4o-mini",
    ])
  })

  it("follows a catalog that moves under the same row", () => {
    const settings = row("openrouter")
    const before = listProviderModels("openrouter", only(settings))
    primeOpenRouterCatalogCache({
      id: "singleton",
      fetchedAt: 2,
      source: "remote",
      models: [{ id: "vendor/new", contextLength: 9_000 }],
    })
    expect(listProviderModels("openrouter", only(settings))).not.toBe(before)
    expect(idsOf("openrouter", only(settings))).toEqual(["vendor/new"])
    expect(resolveModelMetadata("openrouter", "vendor/new", only(settings)).contextLength).toBe(
      9_000
    )
  })
})

describe("isAutoCandidate", () => {
  const candidate = (modelId: string, over: Partial<UserProviderSettings>) =>
    isAutoCandidate({ providerId: "openai", modelId }, only(row("openai", over)))

  it("respects the models kept out of Auto", () => {
    const kept = { autoExcludedModels: ["gpt-4o"] }
    expect(candidate("gpt-4o", kept)).toBe(false)
    expect(candidate("gpt-4o-mini", kept)).toBe(true)
  })

  it("refuses a model the user turned off, and not one the provider only does not list", () => {
    const chosen = { enabledModels: ["gpt-4o"], defaultModel: "gpt-4o" }
    expect(candidate("gpt-4o", chosen)).toBe(true)
    expect(candidate("gpt-4o-mini", chosen)).toBe(false)
    expect(candidate("gpt-4o", { allModelsDisabled: true, enabledModels: [] })).toBe(false)
    expect(candidate("nobody-lists-this", {})).toBe(true)
    expect(isModelTurnedOff("openai", "nobody-lists-this", only(row("openai")))).toBe(false)
  })
})

describe("listEnabledProviderIds", () => {
  it("counts Anthropic without a row and drops what is off or gone", () => {
    expect(listEnabledProviderIds({})).toEqual(["anthropic"])
    expect(
      listEnabledProviderIds({
        providerSettings: {
          anthropic: row("anthropic", { enabled: false }),
          openai: row("openai"),
          groq: row("groq", { enabled: false }),
          "gone:api": row("gone:api"),
        },
        customProviders: [custom(), custom({ id: "off", enabled: false })],
      })
    ).toEqual(["openai", "mine"])
  })

  it("reads an undefined row as no row", () => {
    expect(listEnabledProviderIds({ providerSettings: { anthropic: undefined } })).toEqual([
      "anthropic",
    ])
  })

  it("counts a plugin's row while the plugin is loaded", () => {
    const id = "catalog-test:api"
    const sources = only(row(id))
    registerProviderDefinition(
      {
        id,
        name: "Plugin provider",
        type: "cloud",
        protocol: "openai",
        apiKeyRequired: true,
        baseURLRequired: false,
        defaultModel: "plugin-model",
        defaultEnabled: false,
        category: "specialized",
        models: [],
      },
      "plugin"
    )
    try {
      const group = listProviderModelGroups(sources).find((item) => item.providerId === id)!
      expect(group.providerName).toBe("Plugin provider")
      expect(group.models.map((model) => model.modelId)).toEqual(["plugin-model"])
    } finally {
      unregisterProvider(id)
    }
    expect(listEnabledProviderIds(sources)).toEqual(["anthropic"])
  })
})

describe("findProviderOffering", () => {
  const sources: ProviderModelSources = {
    providerSettings: {
      openai: row("openai"),
      groq: row("groq", { enabledModels: ["shared", "groq-only"] }),
      deepseek: row("deepseek", { enabled: false }),
    },
    customProviders: [custom({ customModels: ["shared"] })],
  }

  it("asks the preferred providers first, in their order", () => {
    expect(findProviderOffering("shared", ["mine"], sources)).toBe("mine")
    expect(findProviderOffering("shared", ["mine", "groq"], sources)).toBe("mine")
    expect(findProviderOffering("shared", [undefined, null, "groq"], sources)).toBe("groq")
  })

  it("falls back to the first provider that offers it", () => {
    expect(findProviderOffering("groq-only", ["mine"], sources)).toBe("groq")
    expect(findProviderOffering("shared", ["openai"], sources)).toBe("groq")
  })

  it("never answers with a provider that is switched off", () => {
    const modelId = getAllProviders().deepseek.defaultModel
    expect(findProviderOffering(modelId, ["deepseek"], sources)).toBeUndefined()
  })

  it("names a provider that lacks its key only when no other one offers the model", () => {
    const lacking = new Set(["groq"])
    expect(findProviderOffering("shared", ["groq"], sources, lacking)).toBe("mine")
    expect(findProviderOffering("groq-only", ["mine"], sources, lacking)).toBe("groq")
  })

  it("says nothing about an id nobody lists", () => {
    expect(findProviderOffering("fast", ["openai"], sources)).toBeUndefined()
  })
})
