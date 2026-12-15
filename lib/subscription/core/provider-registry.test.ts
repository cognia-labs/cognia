import { getProviderDefinition } from "@cognia/provider-core/providers/provider-loader"
import { getAllProviders } from "@cognia/provider-types/provider"
import {
  getSubscriptionProvider,
  listSubscriptionProviders,
  registerPluginSubscriptionProvider,
  saveCustomSubscriptionProvider,
  subscribeSubscriptionProviders,
  unregisterSubscriptionProvidersByPlugin,
  validateSubscriptionProvider,
} from "./provider-registry"
const upsert = jest.fn()
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: { getState: () => ({ upsertCustomProvider: upsert }) },
}))
const definition = {
  id: "api",
  name: "Example",
  baseUrl: "https://example.com/v1",
  protocol: "anthropic" as const,
  models: ["test-model"],
}
test("registration owns a copy of billing, brand and usage metadata", () => {
  const input = {
    ...definition,
    billingMode: "subscription" as const,
    brandId: "kimi",
    relatedProviderIds: ["moonshot"],
    usage: {
      request: { path: "/quota" },
      extract: {
        kind: "window" as const,
        windows: [{ id: "plan", labelKey: "subscription.limits.meter.plan", usedPctPath: "used" }],
      },
    },
  }
  const id = registerPluginSubscriptionProvider(input, "example")
  input.usage.request.path = "/changed"
  input.relatedProviderIds.push("unrelated")
  expect(getSubscriptionProvider(id)).toMatchObject({
    billingMode: "subscription",
    brandId: "kimi",
    relatedProviderIds: ["moonshot"],
    usage: { request: { path: "/quota" } },
  })
})
test("custom account setup rejects plugin-only metadata rather than dropping billing protection", async () => {
  await expect(
    saveCustomSubscriptionProvider({ ...definition, billingMode: "subscription" })
  ).rejects.toThrow()
  expect(upsert).not.toHaveBeenCalled()
})
afterEach(() => {
  unregisterSubscriptionProvidersByPlugin("example")
  jest.clearAllMocks()
})
test("one declaration adds a provider to account and model registries and unload removes its definition", () => {
  const changed = jest.fn()
  const unsubscribe = subscribeSubscriptionProviders(changed)
  const id = registerPluginSubscriptionProvider(definition, "example")
  expect(id).toBe("example:api")
  expect(getSubscriptionProvider(id)).toMatchObject({
    authMode: "api-key",
    source: "plugin",
    protocol: "anthropic",
  })
  expect(getProviderDefinition(id)).toMatchObject({
    defaultBaseURL: definition.baseUrl,
    defaultModel: "test-model",
  })
  expect(unregisterSubscriptionProvidersByPlugin("example")).toBe(1)
  expect(getSubscriptionProvider(id)).toBeUndefined()
  expect(getProviderDefinition(id)).toBeUndefined()
  expect(changed).toHaveBeenCalledTimes(2)
  unsubscribe()
})
test("panel-created provider persists metadata without an API key", async () => {
  const saved = await saveCustomSubscriptionProvider(definition)
  expect(saved.id).toMatch(/^custom-/)
  const stored = upsert.mock.calls[0][0]
  expect(stored).toMatchObject({
    subscription: {},
    apiProtocol: "anthropic",
    customModels: ["test-model"],
  })
  expect(stored).not.toHaveProperty("apiKey")
  expect(listSubscriptionProviders([stored])).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: saved.id, source: "custom" })])
  )
})
test.each([
  { id: "../escape" },
  { baseUrl: "javascript:alert(1)" },
  { baseUrl: "https://user:password@example.com" },
  { protocol: "arbitrary-code" },
  { models: [] },
  { apiKey: "must-not-be-in-manifest" },
])("rejects invalid declarations %s", (patch) => {
  expect(() =>
    validateSubscriptionProvider({ ...definition, ...patch } as typeof definition)
  ).toThrow()
})
test("legacy plan aliases resolve through the same registration", () => {
  expect(getSubscriptionProvider("opencode-go")?.id).toBe("opencode")
  expect(listSubscriptionProviders().map((provider) => provider.id)).toEqual([
    "anthropic",
    "codex",
    "opencode",
    "commandcode",
  ])
})

test("rich model metadata and explicit wire flavor survive registration and catalogue projection", () => {
  const model = {
    id: "reasoner",
    name: "Reasoner",
    contextLength: 262144,
    maxOutputTokens: 8192,
    supportsTools: false,
    supportsVision: true,
    supportsReasoning: true,
    pricing: { promptPer1M: 0, completionPer1M: 2, currency: "USD" as const },
  }
  const id = registerPluginSubscriptionProvider(
    {
      ...definition,
      protocol: "openai",
      apiFlavor: "responses",
      models: [model, "legacy-id"],
      modelApi: { list: true, retrieve: true },
    },
    "example"
  )
  expect(getSubscriptionProvider(id)).toMatchObject({
    models: ["reasoner", "legacy-id"],
    modelMetadata: [model, { id: "legacy-id" }],
    apiFlavor: "responses",
    modelApi: { list: true, retrieve: true },
  })
  expect(getAllProviders()[id]).toMatchObject({
    apiFlavor: "responses",
    models: [expect.objectContaining(model), expect.objectContaining({ id: "legacy-id" })],
  })
  model.contextLength = 1
  expect(getSubscriptionProvider(id)?.modelMetadata?.[0].contextLength).toBe(262144)
})

test("custom model metadata, discovery support and Responses flavor round-trip without credentials", async () => {
  const model = { id: "reasoner", name: "Reasoner", contextLength: 8192, supportsReasoning: true }
  const saved = await saveCustomSubscriptionProvider({
    ...definition,
    protocol: "openai",
    apiFlavor: "responses",
    models: [model],
    modelApi: { list: true },
  })
  const stored = upsert.mock.calls[0][0]
  expect(stored.customModels).toEqual(["reasoner"])
  expect(stored).not.toHaveProperty("apiKey")
  expect(
    listSubscriptionProviders([stored]).find((provider) => provider.id === saved.id)
  ).toMatchObject({
    apiFlavor: "responses",
    modelMetadata: [model],
    modelApi: { list: true },
  })
})

test.each([
  { models: ["same", { id: "same" }] },
  { models: [{ id: "bad", contextLength: -1 }] },
  { models: [{ id: "bad", maxOutputTokens: 1.5 }] },
  { models: [{ id: "bad", supportsVision: "true" }] },
  { models: [{ id: "bad", pricing: { promptPer1M: -1 } }] },
  { models: [{ id: "bad", pricing: { secret: "key" } }] },
  { models: [{ id: "bad", headers: { Authorization: "secret" } }] },
  { models: [null] },
  { modelApi: { list: true, url: "https://other.example/models" } },
  { modelApi: { list: "true" } },
  { apiFlavor: "responses" },
])("rejects invalid model and endpoint metadata %s", (patch) => {
  expect(() => validateSubscriptionProvider({ ...definition, ...patch } as never)).toThrow()
})

test("persisted metadata cannot override host identity or smuggle unsupported fields", () => {
  const custom = {
    id: "custom-example",
    customName: "Example",
    baseURL: definition.baseUrl,
    apiProtocol: definition.protocol,
    customModels: definition.models,
  }
  for (const subscription of [
    { source: "plugin" },
    { id: "codex" },
    { authMode: "codex-oauth" },
    { apiKey: "secret" },
    { callback: () => undefined },
    [],
    { docsUrl: { nested: true } },
    { description: 123 },
  ]) {
    expect(
      listSubscriptionProviders([{ ...custom, subscription }] as never).some(
        (provider) => provider.id === custom.id
      )
    ).toBe(false)
  }
  expect(
    listSubscriptionProviders([
      { ...custom, subscription: { description: "Allowed description" } },
    ] as never)
  ).toContainEqual(
    expect.objectContaining({
      id: custom.id,
      source: "custom",
      authMode: "api-key",
      description: "Allowed description",
    })
  )
})

test("custom settings cannot shadow builtins, plan aliases, plugin namespaces, or earlier custom ids", () => {
  const pluginId = registerPluginSubscriptionProvider(definition, "example")
  const custom = (id: string, name = id) => ({
    id,
    customName: name,
    baseURL: definition.baseUrl,
    apiProtocol: definition.protocol,
    customModels: definition.models,
    subscription: {},
  })
  const providers = listSubscriptionProviders([
    custom("openai"),
    custom("codex"),
    custom("opencode-go"),
    custom(pluginId),
    custom("disabled-plugin:api"),
    custom("custom-example", "First"),
    custom("custom-example", "Duplicate"),
  ] as never)
  expect(providers.filter((provider) => provider.source === "custom")).toEqual([
    expect.objectContaining({ id: "custom-example", name: "First" }),
  ])
  expect(providers.filter((provider) => provider.id === pluginId)).toEqual([
    expect.objectContaining({ source: "plugin" }),
  ])
  expect(getSubscriptionProvider("opencode-go", [custom("opencode-go")] as never)?.id).toBe(
    "opencode"
  )
})

test("registers plugin icon and brandColor into the host runtime brand registry and cleans up on unregister", async () => {
  const { getRuntimeBrand, hasRuntimeBrand } = await import("@/lib/icons/runtime-brand-registry")

  const explicitId = registerPluginSubscriptionProvider(
    {
      id: "byteplus",
      name: "BytePlus Plan",
      icon: "assets/byteplus.svg",
      iconDark: "assets/byteplus-dark.svg",
      brandColor: "#2563eb",
      baseUrl: "https://ark.ap-southeast.bytepluses.com/api/coding/v3",
      protocol: "openai",
      models: ["ark-code-latest"],
    },
    "visual-plugin",
    { installRoot: "/plugins/visual-plugin", manifestIcon: "assets/default.png" }
  )

  const inheritedId = registerPluginSubscriptionProvider(
    {
      id: "default-icon",
      name: "Inherited Icon Plan",
      baseUrl: "https://api.example.com/v1",
      protocol: "openai",
      models: ["model-a"],
    },
    "visual-plugin",
    { installRoot: "/plugins/visual-plugin", manifestIcon: "assets/default.png" }
  )

  expect(hasRuntimeBrand(explicitId)).toBe(true)
  expect(getRuntimeBrand(explicitId)).toMatchObject({
    pluginId: "visual-plugin",
    brandColor: "#2563eb",
    icon: expect.objectContaining({
      kind: "image",
      transport: "file",
      pluginId: "visual-plugin",
      pluginRoot: "/plugins/visual-plugin",
      entry: "assets/byteplus.svg",
    }),
    iconDark: expect.objectContaining({
      kind: "image",
      transport: "file",
      entry: "assets/byteplus-dark.svg",
    }),
  })
  expect(getRuntimeBrand(inheritedId)?.icon).toMatchObject({
    kind: "image",
    transport: "file",
    entry: "assets/default.png",
  })

  unregisterSubscriptionProvidersByPlugin("visual-plugin")
  expect(hasRuntimeBrand(explicitId)).toBe(false)
  expect(hasRuntimeBrand(inheritedId)).toBe(false)
})

test("expands multi-variant family definitions while preserving exact per-variant provider ids and group brand", async () => {
  const { getRuntimeBrand } = await import("@/lib/icons/runtime-brand-registry")
  const firstId = registerPluginSubscriptionProvider(
    {
      id: "kimi-family",
      name: "Kimi Code",
      description: "Kimi shared description",
      icon: "assets/kimi.png",
      billingMode: "subscription",
      relatedProviderIds: ["moonshot"],
      models: ["kimi-for-coding"],
      variants: [
        {
          id: "kimi-code",
          name: "China · OpenAI",
          region: "cn",
          protocol: "openai",
          apiFlavor: "chat",
          baseUrl: "https://api.kimi.com/coding/v1",
        },
        {
          id: "kimi-code-anthropic-intl",
          name: "International · Anthropic",
          region: "intl",
          protocol: "anthropic",
          baseUrl: "https://api.kimi.ai/coding/",
          icon: "assets/kimi-intl.svg",
        },
      ],
    },
    "cognia-kimi-subscription",
    { installRoot: "/plugins/kimi" }
  )

  expect(firstId).toBe("cognia-kimi-subscription:kimi-code")
  const cn = getSubscriptionProvider("cognia-kimi-subscription:kimi-code")
  const intl = getSubscriptionProvider("cognia-kimi-subscription:kimi-code-anthropic-intl")
  expect(cn).toMatchObject({
    id: "cognia-kimi-subscription:kimi-code",
    groupId: "cognia-kimi-subscription:kimi-family",
    groupName: "Kimi Code",
    region: "cn",
    models: ["kimi-for-coding"],
  })
  expect(intl).toMatchObject({
    id: "cognia-kimi-subscription:kimi-code-anthropic-intl",
    groupId: "cognia-kimi-subscription:kimi-family",
    region: "intl",
    protocol: "anthropic",
  })
  expect(getRuntimeBrand("cognia-kimi-subscription:kimi-family")?.icon).toMatchObject({
    entry: "assets/kimi.png",
  })
  expect(getRuntimeBrand("cognia-kimi-subscription:kimi-code-anthropic-intl")?.icon).toMatchObject({
    entry: "assets/kimi-intl.svg",
  })

  unregisterSubscriptionProvidersByPlugin("cognia-kimi-subscription")
  expect(getSubscriptionProvider("cognia-kimi-subscription:kimi-code")).toBeUndefined()
  expect(getRuntimeBrand("cognia-kimi-subscription:kimi-family")).toBeUndefined()
})
