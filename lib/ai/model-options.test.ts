import {
  compactModelLabel,
  collectModelOptions,
  catalogModelIds,
  memberOrgModelNames,
  resolveModelDisplayName,
  resolveModelContextLength,
  resolveModelForBuiltInProvider,
  resolveModelMeta,
  resolveModelMaxOutputTokens,
  buildCoherentSessionModelPatch,
  resolveSyncedDefaultModelForProvider,
  resolveDerivedDefault,
  resolveModelLifecycle,
  resolveProviderAvailability,
  type ProviderAvailabilityContext,
  type ProviderSignIns,
} from "./model-options"
import { PROVIDERS } from "@cognia/provider-types/provider"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import type { UserProviderSettings, CustomProviderSettings } from "@cognia/provider-types/provider"
import {
  primeOpenRouterCatalogCache,
  __resetOpenRouterCatalogCacheForTesting,
} from "@cognia/provider-core/providers/openrouter-catalog-sync"
import {
  primeModelsDevCatalogCache,
  __resetModelsDevCatalogCacheForTesting,
} from "@cognia/provider-core/providers/models-dev-sync"

import {
  registerProviderDefinition,
  unregisterProvider,
} from "@cognia/provider-core/providers/provider-loader"
import { replaceHostProviderKeys } from "@/lib/host-secrets/provider-key-store"

afterEach(() => __resetOpenRouterCatalogCacheForTesting())
afterEach(() => __resetModelsDevCatalogCacheForTesting())

describe("catalogModelIds", () => {
  it("excludes retired choices while retaining their historical metadata", () => {
    expect(catalogModelIds("anthropic")).not.toContain("claude-sonnet-4-20250514")
    expect(catalogModelIds("google")).not.toContain("gemini-3.1-flash-lite-preview")
    expect(catalogModelIds("deepseek")).not.toContain("deepseek-chat")
    expect(resolveModelDisplayName("anthropic", "claude-sonnet-4-20250514")).toBe("Claude Sonnet 4")
  })

  it("reports provider-scoped lifecycle and replacement information", () => {
    expect(resolveModelLifecycle("deepseek", "deepseek-chat")).toMatchObject({
      lifecycle: "retired",
      replacementModelId: "deepseek-flash",
    })
    expect(resolveModelLifecycle("openrouter", "deepseek/deepseek-chat").lifecycle).toBe("active")
  })
  it("combines saved status with current OpenRouter lifecycle when resolving a pin", () => {
    const modelId = "account/retired-model"
    primeOpenRouterCatalogCache({
      id: "singleton",
      fetchedAt: 1,
      source: "remote",
      models: [{ id: modelId, status: "retired" }],
    })
    const saved = {
      openrouter: {
        providerId: "openrouter",
        discoveredModels: [{ id: modelId, status: "active" }],
      } as never,
    }
    expect(resolveModelLifecycle("openrouter", modelId, saved).lifecycle).toBe("retired")
  })
  it("returns an empty list for an unknown provider", () => {
    expect(catalogModelIds("not-a-provider")).toEqual([])
  })

  it("includes the provider's default model", () => {
    const ids = catalogModelIds("anthropic")
    expect(ids.length).toBeGreaterThan(0)
  })
})

describe("resolveSyncedDefaultModelForProvider", () => {
  it("keeps the current default model when the new provider can serve it", () => {
    const r = resolveSyncedDefaultModelForProvider(
      "deepseek",
      "deepseek-v4-pro",
      { deepseek: { providerId: "deepseek", enabledModels: ["deepseek-v4-pro"] } as never },
      undefined
    )
    expect(r).toEqual({ action: "keep" })
  })

  it("replaces a foreign default model with the provider's configured default", () => {
    const r = resolveSyncedDefaultModelForProvider(
      "deepseek",
      "gpt-4o",
      { deepseek: { providerId: "deepseek", defaultModel: "deepseek-v4-pro" } as never },
      undefined
    )
    // "gpt-4o" isn't servable by deepseek; the provider's own configured
    // default must ride along with the provider switch.
    expect(r).toEqual({ action: "set", model: "deepseek-v4-pro" })
  })

  it("passes over a default that is retired or was never installed", () => {
    expect(
      resolveSyncedDefaultModelForProvider(
        "deepseek",
        undefined,
        { deepseek: { providerId: "deepseek", defaultModel: "deepseek-chat" } as never },
        undefined
      )
    ).toEqual({ action: "set", model: PROVIDERS.deepseek.defaultModel })
    // The catalog names a sample model for a local engine. This one has another.
    expect(
      resolveSyncedDefaultModelForProvider(
        "ollama",
        undefined,
        { ollama: { providerId: "ollama", discoveredModels: [{ id: "gemma3:4b" }] } as never },
        undefined
      )
    ).toEqual({ action: "set", model: "gemma3:4b" })
  })

  it("falls back to the catalog default when nothing is configured", () => {
    const r = resolveSyncedDefaultModelForProvider("deepseek", "gpt-4o", undefined, undefined)
    expect(r).toEqual({ action: "set", model: PROVIDERS.deepseek.defaultModel })
  })

  it("uses the custom provider's own default model", () => {
    const r = resolveSyncedDefaultModelForProvider("gw", "claude-sonnet-4-5", undefined, [
      { id: "gw", name: "GW", defaultModel: "gw-model", customModels: ["gw-model"] } as never,
    ])
    expect(r).toEqual({ action: "set", model: "gw-model" })
  })

  it("keeps a custom provider's servable current model", () => {
    const r = resolveSyncedDefaultModelForProvider("gw", "gw-model", undefined, [
      { id: "gw", name: "GW", customModels: ["gw-model"] } as never,
    ])
    expect(r).toEqual({ action: "keep" })
  })

  it("clears a model when the provider has none to run", () => {
    const r = resolveSyncedDefaultModelForProvider("ghost", "gpt-4o", undefined, undefined)
    expect(r).toEqual({ action: "clear" })
  })
})

describe("collectModelOptions", () => {
  it("does not let stale active account discovery reactivate a newly retired catalog model", () => {
    primeModelsDevCatalogCache({
      id: "singleton",
      source: "remote",
      fetchedAt: 1,
      providers: {
        deepseek: {
          modelsDevId: "deepseek",
          name: "DeepSeek",
          models: [{ id: "recent-model", status: "retired" }],
        },
      },
    })
    const out = collectModelOptions(
      {
        deepseek: {
          providerId: "deepseek",
          discoveredModels: [{ id: "recent-model", status: "active" }],
        } as never,
      },
      undefined
    )
    expect(out.some((option) => option.modelId === "recent-model")).toBe(false)
  })
  it("always includes anthropic with its curated catalog when unconfigured", () => {
    const out = collectModelOptions(undefined, undefined)
    expect(out.some((o) => o.providerId === "anthropic")).toBe(true)
  })

  it("respects enabled:false and prefers configured models over catalog", () => {
    const out = collectModelOptions(
      {
        anthropic: { providerId: "anthropic", enabled: false } as never,
        deepseek: { providerId: "deepseek", enabledModels: ["deepseek-chat"] } as never,
      },
      undefined
    )
    expect(out.some((o) => o.providerId === "anthropic")).toBe(false)
    expect(out).toContainEqual(
      expect.objectContaining({ providerId: "deepseek", modelId: "deepseek-chat" })
    )
  })

  it("lists a provider the driven Host keys when this device has no key for it", () => {
    const keyed = new Set(["deepseek"])
    const listed = collectModelOptions(
      { deepseek: { providerId: "deepseek", enabled: false } as never },
      undefined,
      keyed
    )
    expect(listed.some((o) => o.providerId === "deepseek")).toBe(true)
    expect(
      collectModelOptions(undefined, undefined, keyed).some((o) => o.providerId === "deepseek")
    ).toBe(true)
    // Without the Host, a keyless disabled provider stays hidden.
    expect(
      collectModelOptions(
        { deepseek: { providerId: "deepseek", enabled: false } as never },
        undefined,
        new Set()
      ).some((o) => o.providerId === "deepseek")
    ).toBe(false)
  })

  it("appends enabled custom providers after the built-ins", () => {
    const out = collectModelOptions(undefined, [
      {
        id: "local",
        name: "Local",
        enabled: true,
        defaultModel: "llama3",
        models: ["llama3", "qwen3"],
      } as never,
      { id: "off", name: "Off", enabled: false, defaultModel: "x" } as never,
    ])
    expect(out).toContainEqual(expect.objectContaining({ providerId: "local", modelId: "qwen3" }))
    expect(out).toContainEqual(
      expect.objectContaining({ providerId: "local", providerName: "Local", modelId: "llama3" })
    )
    expect(out.some((o) => o.providerId === "off")).toBe(false)
  })

  it("lists every model of a provider with a default, and only the enabled ones of a limited one", () => {
    const ids = (deepseek: Partial<UserProviderSettings>) =>
      collectModelOptions(
        { deepseek: { providerId: "deepseek", enabled: true, ...deepseek } as never },
        undefined
      )
        .filter((option) => option.providerId === "deepseek")
        .map((option) => option.modelId)
    expect(ids({ defaultModel: "deepseek-flash" }).sort()).toEqual(
      catalogModelIds("deepseek").sort()
    )
    expect(ids({ defaultModel: "deepseek-flash", enabledModels: ["deepseek-v4-pro"] })).toEqual([
      "deepseek-v4-pro",
      "deepseek-flash",
    ])
    expect(ids({ defaultModel: "deepseek-flash", allModelsDisabled: true })).toEqual([])
  })

  it("keeps the list until an input or a catalog changes", () => {
    const settings = { openrouter: { providerId: "openrouter", enabled: true } as never }
    const before = collectModelOptions(settings, undefined)
    expect(collectModelOptions(settings, undefined)).toBe(before)
    primeOpenRouterCatalogCache({
      id: "singleton",
      fetchedAt: 1,
      source: "remote",
      models: [{ id: "vendor/new", name: "New" }],
    })
    const after = collectModelOptions(settings, undefined)
    expect(after).not.toBe(before)
    expect(after).toContainEqual(expect.objectContaining({ modelId: "vendor/new" }))
    expect(collectModelOptions({ ...settings }, undefined)).not.toBe(after)
  })

  it("merges discoveredModels into the allowed set", () => {
    const out = collectModelOptions(
      {
        deepseek: {
          providerId: "deepseek",
          discoveredModels: [{ id: "account-model" }],
        } as never,
      },
      undefined
    )
    expect(out).toContainEqual(expect.objectContaining({ modelId: "account-model" }))
  })

  it("does not turn stale discovery of retired IDs into fresh selectable choices", () => {
    const out = collectModelOptions(
      {
        deepseek: {
          providerId: "deepseek",
          discoveredModels: [{ id: "deepseek-chat" }, { id: "deepseek-flash" }],
        } as never,
      },
      undefined
    )
    expect(out.some((option) => option.modelId === "deepseek-chat")).toBe(false)
    expect(out.some((option) => option.modelId === "deepseek-flash")).toBe(true)
  })

  it("keeps an explicitly pinned retired model visible but disabled without rewriting settings", () => {
    const settings = {
      deepseek: { providerId: "deepseek", defaultModel: "deepseek-chat", enabled: true },
    } as unknown as Record<string, UserProviderSettings>
    const before = JSON.stringify(settings)
    const out = collectModelOptions(settings, undefined)
    expect(out).toContainEqual(
      expect.objectContaining({
        providerId: "deepseek",
        modelId: "deepseek-chat",
        lifecycle: "retired",
        disabled: true,
        replacementModelId: "deepseek-flash",
      })
    )
    expect(out).toContainEqual(
      expect.objectContaining({ modelId: "deepseek-flash", disabled: false })
    )
    expect(JSON.stringify(settings)).toBe(before)
  })

  it("folds the synced OpenRouter catalog into the openrouter model list", () => {
    primeOpenRouterCatalogCache({
      id: "singleton",
      fetchedAt: 1000,
      source: "remote",
      models: [
        {
          id: "anthropic/claude-sonnet-4.5",
          name: "Claude Sonnet 4.5",
          contextLength: 200000,
          supportsVision: true,
        },
      ],
    })
    const out = collectModelOptions(
      { openrouter: { providerId: "openrouter", enabled: true } as never },
      undefined
    )
    const row = out.find(
      (o) => o.providerId === "openrouter" && o.modelId === "anthropic/claude-sonnet-4.5"
    )
    expect(row).toBeDefined()
    // Catalog metadata enriches the row (name + context window).
    expect(row?.modelName).toBe("Claude Sonnet 4.5")
    expect(row?.contextLength).toBe(200000)
    expect(row?.supportsVision).toBe(true)
  })

  it("populates the human-readable provider name + model name for built-ins", () => {
    const out = collectModelOptions(undefined, undefined)
    const anthropic = out.find((o) => o.providerId === "anthropic")
    expect(anthropic?.providerName).toBe(PROVIDERS.anthropic.name)
    expect(anthropic?.providerName).not.toBe("anthropic") // no longer the raw id
    // The default model id resolves to its catalog display name.
    const defModel = PROVIDERS.anthropic.models.find(
      (m) => m.id === PROVIDERS.anthropic.defaultModel
    )
    if (defModel) {
      const opt = out.find((o) => o.modelId === defModel.id)
      expect(opt?.modelName).toBe(defModel.name)
    }
  })
})

describe("resolveModelDisplayName", () => {
  it("prefers custom-provider metadata names", () => {
    const customs: CustomProviderSettings[] = [
      {
        id: "cp",
        customModelMetadata: { m1: { id: "m1", name: "My Model" } },
      } as unknown as CustomProviderSettings,
    ]
    expect(resolveModelDisplayName("cp", "m1", undefined, customs)).toBe("My Model")
  })

  it("uses the built-in catalog name for a known model", () => {
    const m = PROVIDERS.anthropic.models[0]
    expect(resolveModelDisplayName("anthropic", m.id)).toBe(m.name)
  })

  it("uses a discovered model's name when present", () => {
    const settings: Record<string, UserProviderSettings> = {
      openai: { discoveredModels: [{ id: "x-1", name: "X One" }] } as never,
    }
    expect(resolveModelDisplayName("openai", "x-1", settings)).toBe("X One")
  })

  it("falls back to the alias table then the raw id", () => {
    // gpt-4o is in the alias table even for an unknown provider scope.
    expect(resolveModelDisplayName("mystery", "gpt-4o")).toBe("GPT-4o")
    expect(resolveModelDisplayName(undefined, "totally-unknown-xyz")).toBe("totally-unknown-xyz")
  })

  it("adr0253 d08 takes the org deployment's name first, for the provider that serves it", () => {
    const m = PROVIDERS.anthropic.models[0]
    const orgNames = { anthropic: { [m.id]: "Org Sonnet" } }
    expect(resolveModelDisplayName("anthropic", m.id, undefined, undefined, orgNames)).toBe(
      "Org Sonnet"
    )
    expect(resolveModelDisplayName("openrouter", m.id, undefined, undefined, orgNames)).not.toBe(
      "Org Sonnet"
    )
    // Explicitly none: the catalog's own name.
    expect(resolveModelDisplayName("anthropic", m.id, undefined, undefined, null)).toBe(m.name)
  })

  it("adr0253 d08 reads a member's partition's names by default, and nobody else's", () => {
    const m = PROVIDERS.anthropic.models[0]
    const personAgents = {
      allowedAgents: [],
      defaultAgent: null,
      execution: "none",
      models: { anthropic: [m.id] },
      modelNames: { anthropic: { [m.id]: "Org Sonnet" } },
      usage: null,
    } as never
    try {
      setRuntimeSnapshot({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host: { compatible: true, operations: [], personPartition: true, personAgents },
      })
      expect(memberOrgModelNames()).toEqual({ anthropic: { [m.id]: "Org Sonnet" } })
      expect(resolveModelDisplayName("anthropic", m.id)).toBe("Org Sonnet")
      setRuntimeSnapshot({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host: { compatible: true, operations: [], personAgents },
      })
      expect(memberOrgModelNames()).toBeNull()
      expect(resolveModelDisplayName("anthropic", m.id)).toBe(m.name)
    } finally {
      __resetRuntimeSnapshotForTesting()
    }
  })

  it("finds a built-in catalog name when no provider scopes the lookup", () => {
    const m = PROVIDERS.anthropic.models.find((model) => model.id === "claude-haiku-4-5-20251001")!
    expect(resolveModelDisplayName(undefined, m.id)).toBe(m.name)
    expect(resolveModelDisplayName(undefined, m.id)).not.toBe(m.id)
  })
})

describe("resolveModelContextLength", () => {
  it("reads an explicit custom-model context length", () => {
    const customs: CustomProviderSettings[] = [
      {
        id: "cp",
        customModelMetadata: { m1: { id: "m1", contextLength: 32_000 } },
      } as unknown as CustomProviderSettings,
    ]
    expect(resolveModelContextLength("m1", "cp", undefined, customs)).toBe(32_000)
  })

  it("reads a discovered model's context length", () => {
    const settings: Record<string, UserProviderSettings> = {
      openai: { discoveredModels: [{ id: "x-1", contextLength: 128_000 }] } as never,
    }
    expect(resolveModelContextLength("x-1", "openai", settings)).toBe(128_000)
  })

  it("reads a built-in catalog model's declared context length", () => {
    // The picker shows `builtin.contextLength`; the indicator must size the
    // window from the SAME source, not the curated regex table, or the two
    // read-outs disagree.
    const builtin = PROVIDERS.anthropic?.models?.find((m) => m.id === "claude-sonnet-4-6")
    expect(builtin?.contextLength).toBeDefined()
    expect(resolveModelContextLength("claude-sonnet-4-6", "anthropic")).toBe(builtin?.contextLength)
  })

  it("uses the catalog window even when the regex table would mis-size it", () => {
    // `gpt-5.4` is 1M in the catalog but has no pattern in usage.ts's table,
    // so the regex fallback would force it to the 200k default — the exact
    // model-picker / context-indicator mismatch this resolver closes.
    const builtin = PROVIDERS.openai?.models?.find((m) => m.id === "gpt-5.4")
    expect(builtin?.contextLength).toBe(1_000_000)
    expect(resolveModelContextLength("gpt-5.4", "openai")).toBe(1_000_000)
  })

  it("returns undefined for a model absent from every catalog so the pattern table wins", () => {
    expect(resolveModelContextLength("unlisted-model-xyz", "anthropic")).toBeUndefined()
  })

  it("prefers custom / discovered metadata over the built-in catalog", () => {
    const settings: Record<string, UserProviderSettings> = {
      anthropic: {
        discoveredModels: [{ id: "claude-sonnet-4-6", contextLength: 64_000 }],
      } as never,
    }
    expect(resolveModelContextLength("claude-sonnet-4-6", "anthropic", settings)).toBe(64_000)
  })

  it("returns undefined without a provider id or for non-positive lengths", () => {
    expect(resolveModelContextLength("m1", undefined)).toBeUndefined()
    const customs: CustomProviderSettings[] = [
      {
        id: "cp",
        customModelMetadata: { m1: { id: "m1", contextLength: 0 } },
      } as unknown as CustomProviderSettings,
    ]
    expect(resolveModelContextLength("m1", "cp", undefined, customs)).toBeUndefined()
  })
})

describe("resolveModelMeta", () => {
  it("uses primed baseline capabilities and limits without overriding account or custom metadata", () => {
    primeModelsDevCatalogCache({
      id: "singleton",
      source: "remote",
      fetchedAt: 1,
      providers: {
        "baseline-provider": {
          modelsDevId: "baseline-provider",
          name: "Baseline",
          models: [
            {
              id: "model",
              contextLength: 262144,
              supportsVision: true,
              supportsTemperature: false,
            },
          ],
        },
      },
    })
    expect(resolveModelMeta("baseline-provider", "model")).toMatchObject({
      contextLength: 262144,
      supportsVision: true,
      supportsTemperature: false,
    })
    registerProviderDefinition(
      {
        id: "baseline-provider",
        name: "Baseline",
        type: "cloud",
        protocol: "openai",
        apiKeyRequired: true,
        baseURLRequired: false,
        defaultModel: "model",
        defaultEnabled: false,
        category: "specialized",
        models: [
          {
            id: "model",
            name: "Model",
            contextLength: 524288,
            supportsTools: true,
            supportsVision: false,
            supportsAudio: false,
            supportsVideo: false,
            supportsStreaming: true,
          },
        ],
      },
      "plugin"
    )
    try {
      expect(resolveModelMeta("baseline-provider", "model")).toMatchObject({
        contextLength: 524288,
        supportsVision: false,
        supportsTemperature: false,
      })
    } finally {
      unregisterProvider("baseline-provider")
    }
    const settings: Record<string, UserProviderSettings> = {
      "baseline-provider": {
        providerId: "baseline-provider",
        enabled: true,
        defaultModel: "model",
        discoveredModels: [{ id: "model", contextLength: 131072, supportsVision: false }],
      },
    }
    expect(resolveModelMeta("baseline-provider", "model", settings)).toMatchObject({
      contextLength: 131072,
      supportsVision: false,
      supportsTemperature: false,
    })
    const custom = [
      {
        id: "baseline-provider",
        customModelMetadata: { model: { id: "model", contextLength: 32768 } },
      },
    ] as unknown as CustomProviderSettings[]
    expect(resolveModelMeta("baseline-provider", "model", settings, custom).contextLength).toBe(
      32768
    )
    expect(settings["baseline-provider"].discoveredModels?.[0].contextLength).toBe(131072)
  })

  it("carries all known execution limits and capabilities without inventing unknown values", () => {
    const settings = {
      "plugin:code": {
        providerId: "plugin:code",
        enabled: true,
        defaultModel: "model",
        discoveredModels: [
          {
            id: "model",
            contextLength: 262144,
            maxInputTokens: 200000,
            maxOutputTokens: 32000,
            supportsReasoning: true,
            supportsTools: false,
            supportsVision: false,
            knownFields: [
              "id",
              "contextLength",
              "maxInputTokens",
              "maxOutputTokens",
              "supportsReasoning",
              "supportsTools",
            ],
          },
        ],
      },
    } as Record<string, UserProviderSettings>
    const meta = resolveModelMeta("plugin:code", "model", settings)
    expect(meta).toMatchObject({
      contextLength: 262144,
      maxInputTokens: 200000,
      maxOutputTokens: 32000,
      supportsReasoning: true,
      supportsTools: false,
    })
    expect(meta.supportsVision).toBeUndefined()
    expect(resolveModelMaxOutputTokens("model", "plugin:code", settings)).toBe(32000)
    expect(resolveModelMaxOutputTokens("unknown", "plugin:code", settings)).toBeUndefined()
  })

  it("uses account limits over custom subscription fallback but preserves ordinary custom overrides", () => {
    const custom = {
      id: "custom",
      customModels: ["model"],
      customModelMetadata: {
        model: { id: "model", maxOutputTokens: 64000, supportsReasoning: true },
      },
      discoveredModels: [{ id: "model", maxOutputTokens: 8000, supportsReasoning: false }],
    } as unknown as CustomProviderSettings
    expect(resolveModelMaxOutputTokens("model", "custom", {}, [custom])).toBe(64000)
    const subscribed = { ...custom, subscription: {} }
    expect(resolveModelMaxOutputTokens("model", "custom", {}, [subscribed])).toBe(8000)
    expect(resolveModelMeta("custom", "model", {}, [subscribed]).supportsReasoning).toBe(false)
  })

  it("reads context window + capability flags from the built-in catalog", () => {
    const meta = resolveModelMeta("anthropic", PROVIDERS.anthropic.defaultModel)
    expect(meta.contextLength).toBeGreaterThan(0)
    expect(meta.supportsTools).toBe(true)
  })

  it("prefers custom-provider metadata over the catalog", () => {
    const customs: CustomProviderSettings[] = [
      {
        id: "cp",
        customModelMetadata: {
          m1: {
            id: "m1",
            contextLength: 50_000,
            capabilities: { vision: true, functionCalling: true },
          },
        },
      } as unknown as CustomProviderSettings,
    ]
    const meta = resolveModelMeta("cp", "m1", undefined, customs)
    expect(meta).toMatchObject({ contextLength: 50_000, supportsVision: true, supportsTools: true })
  })

  it("falls back to live-discovered metadata", () => {
    const settings: Record<string, UserProviderSettings> = {
      openai: {
        discoveredModels: [{ id: "x-1", contextLength: 64_000, supportsReasoning: true }],
      } as never,
    }
    const meta = resolveModelMeta("openai", "x-1", settings)
    expect(meta).toMatchObject({ contextLength: 64_000, supportsReasoning: true })
  })

  it("returns an empty object for an unknown provider/model", () => {
    expect(resolveModelMeta(undefined, "x")).toEqual({})
    expect(resolveModelMeta("anthropic", "totally-unknown")).toEqual({})
  })
})

it("includes registered plugin models and removes stale configured models on unload", () => {
  const id = "models:api"
  registerProviderDefinition(
    {
      id,
      name: "Example",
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
  const settings = {
    [id]: { providerId: id, enabled: true, defaultModel: "plugin-model" },
  } as never
  try {
    expect(
      collectModelOptions(settings, []).some(
        (option) => option.providerId === id && option.modelId === "plugin-model"
      )
    ).toBe(true)
  } finally {
    unregisterProvider(id)
  }
  expect(collectModelOptions(settings, []).some((option) => option.providerId === id)).toBe(false)
})

describe("compactModelLabel", () => {
  it("drops the Claude family word every Anthropic model shares", () => {
    expect(compactModelLabel("Claude Sonnet 4.6")).toBe("Sonnet 4.6")
    expect(compactModelLabel("Claude Haiku 4.5")).toBe("Haiku 4.5")
    expect(compactModelLabel("claude-sonnet-4-6")).toBe("sonnet-4-6")
  })

  it("drops a `Vendor: ` prefix", () => {
    expect(compactModelLabel("Anthropic: Claude Sonnet 4.5")).toBe("Sonnet 4.5")
    expect(compactModelLabel("OpenAI: GPT-5")).toBe("GPT-5")
  })

  it("keeps only the last segment of a raw routed id", () => {
    expect(compactModelLabel("anthropic/claude-opus-4")).toBe("opus-4")
    expect(compactModelLabel("meta-llama/llama-3.3-70b")).toBe("llama-3.3-70b")
  })

  it("leaves names whose first word is the model family whole", () => {
    expect(compactModelLabel("GPT-5")).toBe("GPT-5")
    expect(compactModelLabel("Gemini 2.5 Pro")).toBe("Gemini 2.5 Pro")
    expect(compactModelLabel("Auto")).toBe("Auto")
  })

  it("never empties a label", () => {
    expect(compactModelLabel("Claude")).toBe("Claude")
    expect(compactModelLabel("vendor/")).toBe("vendor/")
    expect(compactModelLabel("Vendor: ")).toBe("Vendor:")
  })
})

const NO_SIGN_INS: ProviderSignIns = { accounts: {}, complete: true, anthropicHost: false }

const builtIn = (providerId: string, over: Partial<UserProviderSettings> = {}) =>
  ({ providerId, enabled: true, defaultModel: "", ...over }) as UserProviderSettings

const customRow = (over: Partial<CustomProviderSettings> = {}) =>
  ({
    id: "mine",
    name: "Mine",
    enabled: true,
    apiProtocol: "openai",
    baseURL: "https://api.example.com/v1",
    defaultModel: "",
    customModels: ["m1"],
    ...over,
  }) as CustomProviderSettings

/** A device that was asked about everything and is signed in to nothing. */
const device = (over: ProviderAvailabilityContext = {}): ProviderAvailabilityContext => ({
  hostKeyed: new Set(),
  signIns: NO_SIGN_INS,
  ...over,
})

describe("resolveProviderAvailability", () => {
  it("asks for a key where a cloud provider has none", () => {
    expect(
      resolveProviderAvailability(
        "openai",
        device({ providerSettings: { openai: builtIn("openai") } })
      )
    ).toEqual({
      status: "needs_setup",
      source: "catalog",
      reason: "missing_credential",
      catalogFallback: true,
    })
  })

  it("is ready with a key, and says where the model list comes from", () => {
    const withKey = (over: Partial<UserProviderSettings>) =>
      resolveProviderAvailability(
        "openai",
        device({ providerSettings: { openai: builtIn("openai", { apiKey: "sk-test", ...over }) } })
      )
    expect(withKey({ discoveredModels: [{ id: "gpt-5", name: "GPT-5" }] })).toEqual({
      status: "ready",
      source: "account",
      catalogFallback: false,
    })
    expect(withKey({})).toEqual({ status: "ready", source: "catalog", catalogFallback: true })
  })

  it("is ready with a key the paired Host or this Host's sealed store holds", () => {
    const settings = { providerSettings: { openai: builtIn("openai") } }
    expect(
      resolveProviderAvailability("openai", device({ ...settings, hostKeyed: new Set(["openai"]) }))
    ).toMatchObject({ status: "ready", source: "host", reason: "host_keyed" })
    replaceHostProviderKeys([["openai", "sk-sealed"]])
    try {
      expect(resolveProviderAvailability("openai", device(settings)).status).toBe("ready")
      // The sealed key goes to the vendor's own endpoint and nowhere else.
      const elsewhere = { openai: builtIn("openai", { baseURL: "https://relay.example.com/v1" }) }
      expect(
        resolveProviderAvailability("openai", device({ providerSettings: elsewhere })).status
      ).toBe("needs_setup")
    } finally {
      replaceHostProviderKeys([])
    }
  })

  it("is ready without a key for a local engine", () => {
    expect(
      resolveProviderAvailability(
        "ollama",
        device({ providerSettings: { ollama: builtIn("ollama") } })
      )
    ).toMatchObject({ status: "ready", source: "local", reason: "local_provider" })
    expect(
      resolveProviderAvailability(
        "ollama",
        device({ providerSettings: { ollama: builtIn("ollama", { baseURL: "not a url" }) } })
      )
    ).toMatchObject({ status: "needs_setup", source: "local", reason: "invalid_base_url" })
  })

  describe("Anthropic", () => {
    const anthropic = (over: ProviderAvailabilityContext) =>
      resolveProviderAvailability("anthropic", device(over)).status

    it("runs on the host's key, an account or a CC Switch relay", () => {
      expect(anthropic({})).toBe("needs_setup")
      expect(anthropic({ ccSwitchKeyed: true })).toBe("ready")
      expect(anthropic({ signIns: { ...NO_SIGN_INS, anthropicHost: true } })).toBe("ready")
      expect(anthropic({ signIns: { ...NO_SIGN_INS, accounts: { anthropic: true } } })).toBe(
        "ready"
      )
    })

    it("has no answer while either question is open", () => {
      expect(anthropic({ signIns: undefined })).toBe("unknown")
      expect(anthropic({ signIns: { accounts: {}, anthropicHost: false } })).toBe("unknown")
      expect(anthropic({ signIns: { ...NO_SIGN_INS, anthropicHost: null } })).toBe("unknown")
      // One yes is enough, whatever the other question says.
      expect(anthropic({ signIns: { accounts: {}, anthropicHost: true } })).toBe("ready")
    })
  })

  it("does not wait for sign-ins of a provider that has none", () => {
    expect(resolveProviderAvailability("mistral", device({ signIns: undefined })).status).toBe(
      "needs_setup"
    )
  })

  describe("a custom provider", () => {
    const status = (row: CustomProviderSettings, over: ProviderAvailabilityContext = {}) =>
      resolveProviderAvailability("mine", device({ customProviders: [row], ...over }))

    it("needs an address of its own as well as a key", () => {
      expect(status(customRow({ apiKey: "sk", baseURL: "" }))).toMatchObject({
        status: "needs_setup",
        reason: "missing_base_url",
      })
      expect(status(customRow({ apiKey: "sk", baseURL: "nonsense" }))).toMatchObject({
        status: "needs_setup",
        reason: "invalid_base_url",
      })
      expect(status(customRow())).toMatchObject({
        status: "needs_setup",
        reason: "missing_credential",
      })
      expect(status(customRow({ apiKey: "sk" }))).toEqual({
        status: "ready",
        source: "account",
        catalogFallback: false,
      })
    })

    it("runs a subscription on its account or on a key", () => {
      const plan = customRow({ customName: "Mine", subscription: {} })
      const signIns = (accounts: Record<string, boolean>, complete = false) => ({
        signIns: { accounts, complete, anthropicHost: false },
      })
      expect(status(plan, signIns({})).status).toBe("unknown")
      expect(status(plan, signIns({}, true)).status).toBe("needs_setup")
      expect(status(plan, signIns({ mine: false })).status).toBe("needs_setup")
      expect(status(plan, signIns({ mine: true }))).toMatchObject({
        status: "ready",
        reason: "subscription_account",
      })
      expect(status({ ...plan, apiKey: "sk" }, signIns({}))).toMatchObject({ status: "ready" })
      expect(status({ ...plan, apiKey: "sk", baseURL: "" }, signIns({}))).toMatchObject({
        status: "needs_setup",
        reason: "missing_base_url",
      })
    })
  })
})

describe("resolveDerivedDefault", () => {
  const off = builtIn("anthropic", { enabled: false })
  const openai = builtIn("openai", { apiKey: "sk-openai" })

  it("knows that nothing can run", () => {
    expect(resolveDerivedDefault(device())).toMatchObject({
      soleEligibleDefault: null,
      unsetDefaultRuns: false,
      anyReady: false,
    })
  })

  it("names the only provider that can run, with a model it offers", () => {
    const { soleEligibleDefault, unsetDefaultRuns } = resolveDerivedDefault(
      device({ providerSettings: { openai } })
    )
    expect(unsetDefaultRuns).toBe(true)
    expect(soleEligibleDefault?.provider).toBe("openai")
    expect(catalogModelIds("openai")).toContain(soleEligibleDefault?.model)
  })

  it("names none of two that can run", () => {
    const ctx = device({
      providerSettings: { openai, anthropic: builtIn("anthropic", { apiKey: "sk-ant" }) },
    })
    expect(resolveDerivedDefault(ctx)).toMatchObject({
      soleEligibleDefault: null,
      unsetDefaultRuns: true,
    })
  })

  it("leaves the choice between two others to the user", () => {
    const mistral = builtIn("mistral", { apiKey: "k" })
    expect(resolveDerivedDefault(device({ providerSettings: { openai, mistral } }))).toMatchObject({
      soleEligibleDefault: null,
      unsetDefaultRuns: false,
      anyReady: true,
    })
  })

  it("lists the enabled providers that are known to lack a key", () => {
    const { needsSetup } = resolveDerivedDefault(
      device({ providerSettings: { openai, mistral: builtIn("mistral"), anthropic: off } })
    )
    expect([...needsSetup]).toEqual(["mistral"])
  })

  it("waits for every other answer before it says only", () => {
    const signIns: ProviderSignIns = { accounts: {}, anthropicHost: null }
    expect(resolveDerivedDefault(device({ providerSettings: { openai }, signIns }))).toMatchObject({
      soleEligibleDefault: null,
      unsetDefaultRuns: null,
    })
    expect(resolveDerivedDefault(device({ signIns })).unsetDefaultRuns).toBeNull()
    // An open question about a provider that is switched off does not matter.
    const { soleEligibleDefault } = resolveDerivedDefault(
      device({
        providerSettings: { mistral: builtIn("mistral", { apiKey: "k" }), anthropic: off },
        signIns,
      })
    )
    expect(soleEligibleDefault?.provider).toBe("mistral")
  })

  it("does not count a provider that offers nothing", () => {
    const { soleEligibleDefault } = resolveDerivedDefault(
      device({
        providerSettings: {
          openai,
          groq: builtIn("groq", { apiKey: "gsk", allModelsDisabled: true }),
        },
      })
    )
    expect(soleEligibleDefault?.provider).toBe("openai")
  })

  it("counts a provider the paired Host has the key for", () => {
    const { soleEligibleDefault } = resolveDerivedDefault(
      device({
        providerSettings: { groq: builtIn("groq", { enabled: false }) },
        hostKeyed: new Set(["groq"]),
      })
    )
    expect(soleEligibleDefault?.provider).toBe("groq")
  })
})

describe("resolveModelForBuiltInProvider", () => {
  it("never leaks Anthropic's default model onto another provider", () => {
    const settings = { openai: builtIn("openai", { apiKey: "sk-openai" }) }
    expect(catalogModelIds("openai")).toContain(
      resolveModelForBuiltInProvider("openai", undefined, settings, [])
    )
    expect(resolveModelForBuiltInProvider("openai", " gpt-4o ", settings, [])).toBe("gpt-4o")
    expect(resolveModelForBuiltInProvider("custom-empty", undefined, {}, [])).toBeUndefined()
    expect(resolveModelForBuiltInProvider(undefined, undefined, {}, [])).toBeUndefined()
  })
})

describe("resolveSyncedDefaultModelForProvider & buildCoherentSessionModelPatch", () => {
  it("clears stale defaultModel when switching to an unknown/empty provider", () => {
    expect(resolveSyncedDefaultModelForProvider("ghost", "gpt-4o", undefined, undefined)).toEqual({
      action: "clear",
    })
    expect(
      resolveSyncedDefaultModelForProvider(
        "deepseek",
        "deepseek-v4-pro",
        { deepseek: { providerId: "deepseek", enabledModels: ["deepseek-v4-pro"] } as never },
        undefined
      )
    ).toEqual({ action: "keep" })
  })

  describe("the provider a session patch names", () => {
    const settings = {
      defaultProvider: "openai",
      providerSettings: {
        openai: builtIn("openai"),
        groq: builtIn("groq", { enabledModels: ["shared", "groq-only"] }),
      },
      customProviders: [customRow({ customModels: ["shared"] })],
      modelMappings: [{ alias: "Fast", enabled: true }] as never,
    }
    const patch = (
      nextModel: string | undefined,
      session: { providerOverride?: string; accountId?: string } = {},
      extra: { nextProvider?: string; inheritedProvider?: string } = {}
    ) => buildCoherentSessionModelPatch({ nextModel, session, settings, ...extra })

    it("is the one the model was picked under", () => {
      expect(patch("shared", {}, { nextProvider: "mine" })).toEqual({
        model: "shared",
        providerOverride: "mine",
      })
    })

    it("stays where the conversation is when that provider offers the model", () => {
      expect(patch("shared", { providerOverride: "mine" }).providerOverride).toBe("mine")
      expect(patch("shared", {}, { inheritedProvider: "mine" }).providerOverride).toBe("mine")
      expect(patch("groq-only", { providerOverride: "mine" }).providerOverride).toBe("groq")
    })

    it("is none for Auto, an alias and no model at all", () => {
      const pinned = { providerOverride: "groq" }
      for (const model of ["auto", "fast", undefined]) {
        expect(patch(model, pinned)).toEqual({ model, providerOverride: undefined })
      }
      // Picked from a provider's own list, the same word is that provider's model.
      expect(patch("fast", pinned, { nextProvider: "groq" }).providerOverride).toBe("groq")
    })

    it("keeps the login only while the provider uses the same one", () => {
      const session = { providerOverride: "openai", accountId: "acct" }
      expect(patch("gpt-4o", session)).toEqual({ model: "gpt-4o", providerOverride: "openai" })
      expect(patch("groq-only", session)).toEqual({
        model: "groq-only",
        providerOverride: "groq",
        accountId: undefined,
      })
    })
  })

  it("keeps (model, providerOverride, accountId) coherent on bare model updates", () => {
    const patch = buildCoherentSessionModelPatch({
      nextModel: "unknown-ambiguous-model",
      session: { providerOverride: "openai", accountId: "acct-openai" },
      settings: {},
    })
    expect(patch).toEqual({
      model: "unknown-ambiguous-model",
      providerOverride: undefined,
      accountId: undefined,
    })

    const markerCleared = buildCoherentSessionModelPatch({
      nextModel: "custom-model",
      session: { providerOverride: "cognia:external-agent:codex" },
      settings: {},
    })
    expect(markerCleared).toEqual({
      model: "custom-model",
      providerOverride: undefined,
    })
  })

  it("hides discovered SystemOne decision-only models from chat pickers unless explicitly pinned", () => {
    const discoveredModels = [
      {
        id: "gemini-decision-2",
        supportsDecisions: true,
        supportedEndpoints: ["/api/v1/systemone"],
        supportsStreaming: false,
        supportsTools: false,
        supportsVision: true,
      },
      {
        id: "gemini-4-neon",
        supportsStreaming: true,
        supportsVision: true,
      },
    ]
    const options = collectModelOptions(
      {
        openai: {
          providerId: "openai",
          enabled: true,
          baseURL: "http://127.0.0.1:8788/v1",
          apiKey: "k",
          discoveredModels,
        } as never,
      },
      [
        {
          id: "aiden-8788",
          name: "Aiden 8788",
          enabled: true,
          protocol: "openai",
          baseURL: "http://127.0.0.1:8788/v1",
          apiKey: "k",
          models: ["gemini-decision-2", "gemini-4-neon"],
          discoveredModels,
        } as never,
      ]
    )
    const openaiIds = options.filter((m) => m.providerId === "openai").map((m) => m.modelId)
    const customIds = options.filter((m) => m.providerId === "aiden-8788").map((m) => m.modelId)
    expect(openaiIds).toContain("gemini-4-neon")
    expect(openaiIds).not.toContain("gemini-decision-2")
    expect(customIds).toContain("gemini-4-neon")
    expect(customIds).not.toContain("gemini-decision-2")
  })
})
