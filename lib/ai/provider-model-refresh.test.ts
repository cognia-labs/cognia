import type { AppSettings } from "@cognia/agent-config-types"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"

const mockProxyFetch = jest.fn()
jest.mock("@cognia/provider-core/providers/runtime-adapters", () => ({
  ...jest.requireActual("@cognia/provider-core/providers/runtime-adapters"),
  proxyFetch: (...args: unknown[]) => mockProxyFetch(...args),
}))
const mockSyncModelsDev = jest.fn(async () => undefined)
jest.mock("@/lib/ai/providers/models-dev-sync", () => ({
  ...jest.requireActual("@/lib/ai/providers/models-dev-sync"),
  syncModelsDevCatalog: () => mockSyncModelsDev(),
}))
const mockSyncOpenRouter = jest.fn()
jest.mock("@/lib/ai/providers/openrouter-catalog-sync", () => ({
  ...jest.requireActual("@/lib/ai/providers/openrouter-catalog-sync"),
  syncOpenRouterCatalog: (...args: unknown[]) => mockSyncOpenRouter(...args),
}))
const mockAccount = jest.fn()
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  resolveSubscriptionProviderCredential: (...args: unknown[]) => mockAccount(...args),
}))
const mockDiscoverMagpie = jest.fn()
jest.mock("@cognia/provider-core/providers/magpie", () => ({
  discoverMagpieModels: (...args: unknown[]) => mockDiscoverMagpie(...args),
}))
const mockDefinition = jest.fn()
jest.mock("@/lib/subscription/core/provider-registry", () => ({
  ...jest.requireActual("@/lib/subscription/core/provider-registry"),
  getSubscriptionProvider: (id: string) => mockDefinition(id),
}))
const mockDiscoverSubscription = jest.fn()
jest.mock("@/lib/subscription/core/model-discovery", () => {
  class SubscriptionModelDiscoveryError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  }
  return {
    SubscriptionModelDiscoveryError,
    discoverSubscriptionModels: (...args: unknown[]) => mockDiscoverSubscription(...args),
  }
})

let mockSettings: AppSettings
type RowPatch = (row: unknown) => object | null
const mockStore = {
  get settings() {
    return mockSettings
  },
  providerEditsSettled: jest.fn(async () => undefined),
  setProviderConfig: jest.fn(async (id: string, patch: RowPatch) => {
    const row = mockSettings.providerSettings?.[id]
    const fields = patch(row)
    if (!fields) return
    mockSettings = {
      ...mockSettings,
      providerSettings: {
        ...mockSettings.providerSettings,
        [id]: { ...row, ...fields } as UserProviderSettings,
      },
    }
  }),
  updateCustomProvider: jest.fn(async (id: string, patch: RowPatch) => {
    mockSettings = {
      ...mockSettings,
      customProviders: mockSettings.customProviders?.map((row) =>
        row.id === id ? { ...row, ...patch(row) } : row
      ),
    }
  }),
}
jest.mock("@/stores/settings", () => ({ useSettingsStore: { getState: () => mockStore } }))

import { SubscriptionModelDiscoveryError } from "@/lib/subscription/core/model-discovery"

import { refreshProviderModels } from "./provider-model-refresh"

const row = (id: string, fields: Partial<UserProviderSettings> = {}): UserProviderSettings => ({
  providerId: id,
  enabled: true,
  defaultModel: "",
  apiKey: "fake-key",
  ...fields,
})
function seed(...rows: UserProviderSettings[]) {
  mockSettings = {
    providerSettings: Object.fromEntries(rows.map((entry) => [entry.providerId, entry])),
    customProviders: [],
  } as unknown as AppSettings
}
const answer = (body: unknown, init: ResponseInit = { status: 200 }) =>
  new Response(JSON.stringify(body), init)
const refresh = (id: string, signal = new AbortController().signal) =>
  refreshProviderModels(id, signal)
const saved = (id: string) => mockSettings.providerSettings?.[id]

beforeEach(() => {
  jest.clearAllMocks()
  mockDefinition.mockReturnValue(undefined)
  mockAccount.mockResolvedValue(null)
})

describe("refreshProviderModels", () => {
  it("asks the provider with the user's key and stores what this key can use", async () => {
    seed(row("openai", { discoveredModels: [{ id: "gpt-5.4" }] }))
    mockProxyFetch.mockResolvedValue(
      answer({ data: [{ id: "gpt-5.4" }, { id: "ft:private" }, { id: "whisper-1" }] })
    )
    await expect(refresh("openai")).resolves.toEqual({ kind: "listed", added: 1 })
    const [url, init] = mockProxyFetch.mock.calls[0]
    expect(url).toBe("https://api.openai.com/v1/models")
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fake-key")
    // A speech model answers no chat request.
    expect(saved("openai")?.discoveredModels?.map((model) => model.id)).toEqual([
      "gpt-5.4",
      "ft:private",
    ])
    expect(saved("openai")?.discoveredModelsLastFetched).toEqual(expect.any(Number))
    expect(mockSyncModelsDev).not.toHaveBeenCalled()
  })

  it("asks at the address the row names, also before the provider is switched on", async () => {
    seed(row("groq", { baseURL: "https://relay.example/v1", enabled: false }))
    mockProxyFetch.mockResolvedValue(answer({ data: [{ id: "m" }] }))
    await refresh("groq")
    expect(mockProxyFetch.mock.calls[0][0]).toBe("https://relay.example/v1/models")
    expect(saved("groq")?.enabled).toBe(false)
  })

  it("writes a custom provider's list into its own row", async () => {
    seed()
    mockSettings.customProviders = [
      {
        ...row("gw", { baseURL: "https://gw.example/v1" }),
        id: "gw",
        isCustom: true,
        customModels: ["typed"],
        apiProtocol: "openai",
      } as CustomProviderSettings,
    ]
    mockProxyFetch.mockResolvedValue(answer({ data: [{ id: "typed" }, { id: "found" }] }))
    await expect(refresh("gw")).resolves.toEqual({ kind: "listed", added: 1 })
    expect(mockSettings.customProviders[0]).toMatchObject({
      customModels: ["typed"],
      discoveredModels: [{ id: "typed" }, { id: "found" }],
    })
  })

  it("throws the provider's refusal and keeps the old list", async () => {
    seed(row("openai", { discoveredModels: [{ id: "old" }] }))
    mockProxyFetch.mockResolvedValue(answer({}, { status: 401, statusText: "Unauthorized" }))
    await expect(refresh("openai")).rejects.toThrow("401 Unauthorized")
    expect(saved("openai")?.discoveredModels).toEqual([{ id: "old" }])
  })

  it("updates the public catalog and says why when the provider cannot be asked", async () => {
    seed(row("openai", { apiKey: "" }), row("deepseek-anthropic"))
    await expect(refresh("openai")).resolves.toEqual({
      kind: "not-asked",
      reason: "no-sign-in",
      catalogUpdated: true,
    })
    // An Anthropic-wire relay forwards messages and lists nothing.
    await expect(refresh("deepseek-anthropic")).resolves.toMatchObject({ reason: "no-list" })
    expect(mockSyncModelsDev).toHaveBeenCalledTimes(2)
    expect(mockProxyFetch).not.toHaveBeenCalled()
    expect(saved("openai")?.discoveredModelsLastFetched).toBeUndefined()
  })

  it("drops an answer for a key or address that changed meanwhile, but not for a new default", async () => {
    seed(row("openai"))
    mockProxyFetch.mockImplementation(async () => {
      seed(row("openai", { apiKey: "another-key" }))
      return answer({ data: [{ id: "theirs" }] })
    })
    await expect(refresh("openai")).resolves.toEqual({ kind: "superseded" })
    expect(saved("openai")?.discoveredModels).toBeUndefined()

    seed(row("openai"))
    mockProxyFetch.mockImplementation(async () => {
      seed(row("openai", { defaultModel: "gpt-5.4" }))
      return answer({ data: [{ id: "mine" }] })
    })
    await expect(refresh("openai")).resolves.toMatchObject({ kind: "listed" })
  })

  it("writes nothing once the page has moved on", async () => {
    seed(row("openai"))
    const controller = new AbortController()
    mockProxyFetch.mockImplementation(async () => {
      controller.abort()
      return answer({ data: [{ id: "late" }] })
    })
    await expect(refresh("openai", controller.signal)).rejects.toThrow()
    expect(saved("openai")?.discoveredModels).toBeUndefined()
  })

  it("asks as the signed-in account when the row holds no key", async () => {
    seed(row("opencode", { apiKey: "" }))
    mockAccount.mockResolvedValue({ apiKey: "vault-key", baseURL: "https://opencode.test/v1" })
    mockProxyFetch.mockImplementation(async () => answer({ data: [{ id: "zen" }] }))
    await expect(refresh("opencode")).resolves.toMatchObject({ kind: "listed" })
    expect(mockProxyFetch.mock.calls[0][0]).toBe("https://opencode.test/v1/models")

    // Another account signed in while the request ran.
    mockAccount
      .mockResolvedValueOnce({ apiKey: "vault-key", baseURL: "https://opencode.test/v1" })
      .mockResolvedValue({ apiKey: "other-vault-key", baseURL: "https://opencode.test/v1" })
    await expect(refresh("opencode")).resolves.toEqual({ kind: "superseded" })
  })

  it("sends no key for OpenRouter's public list", async () => {
    seed(row("openrouter", { baseURL: "https://my-relay.example/v1" }))
    mockSyncOpenRouter.mockResolvedValue({ models: [{ id: "a/one" }] })
    await expect(refresh("openrouter")).resolves.toEqual({ kind: "listed", added: 1 })
    expect(mockSyncOpenRouter).toHaveBeenCalledWith()
  })
})

describe("Magpie", () => {
  const magpie = (fields: Partial<UserProviderSettings>) =>
    seed(row("magpie", { apiKey: undefined, defaultModel: "native/coder", ...fields }))

  it("asks its running gateway, and keeps the default while the gateway has it", async () => {
    magpie({ baseURL: "http://127.0.0.1:18995/v1", apiKeys: ["fake-pooled"] })
    mockDiscoverMagpie.mockResolvedValue({ models: [{ id: "native/coder" }, { id: "group/work" }] })
    await refresh("magpie")
    expect(mockDiscoverMagpie).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: "http://127.0.0.1:18995/v1", apiKey: "fake-pooled" })
    )
    expect(saved("magpie")).toMatchObject({
      defaultModel: "native/coder",
      discoveredModels: [{ id: "native/coder" }, { id: "group/work" }],
    })
  })

  it("moves a default the gateway lost, but not to nothing", async () => {
    magpie({})
    mockDiscoverMagpie.mockResolvedValue({ models: [] })
    await refresh("magpie")
    expect(saved("magpie")?.defaultModel).toBe("native/coder")
    mockDiscoverMagpie.mockResolvedValue({ models: [{ id: "group/work" }] })
    await refresh("magpie")
    expect(saved("magpie")?.defaultModel).toBe("group/work")
  })

  it("stores nothing when the address changed during the refresh", async () => {
    magpie({ baseURL: "http://old" })
    mockDiscoverMagpie.mockImplementation(async () => {
      magpie({ baseURL: "http://new" })
      return { models: [{ id: "native/old" }] }
    })
    await expect(refresh("magpie")).resolves.toEqual({ kind: "superseded" })
    expect(saved("magpie")?.discoveredModels).toBeUndefined()
  })
})

describe("a subscription plugin", () => {
  const definition = { id: "plugin:kimi", source: "plugin", modelApi: { list: true } }
  beforeEach(() => {
    mockDefinition.mockReturnValue(definition)
    seed(row("plugin:kimi", { apiKey: undefined }))
  })

  it("is asked through its own model API", async () => {
    const models = [{ id: "kimi", contextLength: 256_000 }]
    mockDiscoverSubscription.mockResolvedValue({ models, source: "remote-discovered" })
    await expect(refresh("plugin:kimi")).resolves.toEqual({ kind: "listed", added: 1 })
    expect(mockDiscoverSubscription).toHaveBeenCalledWith({
      definition,
      signal: expect.any(AbortSignal),
    })
    expect(saved("plugin:kimi")?.discoveredModels).toEqual(models)
    expect(mockSyncModelsDev).not.toHaveBeenCalled()
  })

  it("is not called refreshed when only its own declaration answered", async () => {
    mockDiscoverSubscription.mockResolvedValue({ models: [{ id: "k" }], source: "catalog-static" })
    await expect(refresh("plugin:kimi")).resolves.toEqual({
      kind: "not-asked",
      reason: "no-list",
      catalogUpdated: false,
    })
    mockDiscoverSubscription.mockRejectedValue(
      new SubscriptionModelDiscoveryError("credentialsRequired")
    )
    await expect(refresh("plugin:kimi")).resolves.toMatchObject({ reason: "no-sign-in" })
    expect(saved("plugin:kimi")?.discoveredModels).toBeUndefined()
  })
})
