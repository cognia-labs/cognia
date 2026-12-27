import {
  registerProviderDefinition,
  unregisterProvider,
} from "@cognia/provider-core/providers/provider-loader"
import type { ProviderProtocol } from "@cognia/provider-core/providers/provider-loader"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  type ProviderSettingsSnapshotInput,
} from "./provider-resolution"

function resolve(providerId: string, settings: Partial<ProviderSettingsSnapshotInput>) {
  return resolveFeatureProvider(
    {
      featureId: "chat-send",
      routeProfile: "general-text",
      selectionMode: "explicit-provider",
      providerId,
      fallbackMode: "none",
    },
    createProviderSettingsSnapshot({
      defaultProvider: undefined,
      providerSettings: undefined,
      customProviders: undefined,
      ...settings,
    })
  )
}

describe("a custom provider's key stays with its own address", () => {
  const relay = { id: "relay", protocol: "openai", apiKey: "relay-key", defaultModel: "m1" }

  it.each([undefined, "", "   "])("is not runnable with base URL %p", (baseURL) => {
    expect(resolve("relay", { customProviders: [{ ...relay, baseURL }] })).toMatchObject({
      kind: "unresolved",
      nextAction: "configure_base_url",
      code: "missing_base_url",
    })
  })

  it("is not runnable without an address even under a built-in provider's id", () => {
    expect(resolve("deepseek", { customProviders: [{ ...relay, id: "deepseek" }] })).toMatchObject({
      kind: "unresolved",
      code: "missing_base_url",
    })
  })

  it("never borrows the address of a same-id settings entry", () => {
    expect(
      resolve("relay", {
        customProviders: [relay],
        providerSettings: { relay: { enabled: true, baseURL: "https://old.test/v1" } },
      })
    ).toMatchObject({ kind: "unresolved", code: "missing_base_url" })
  })

  it("takes a key from the settings entry only when that names no other address", () => {
    const custom = { ...relay, apiKey: undefined, baseURL: "https://relay.test/v1" }
    expect(
      resolve("relay", {
        customProviders: [custom],
        providerSettings: { relay: { apiKey: "old", baseURL: "https://old.test/v1" } },
      })
    ).toMatchObject({ kind: "resolved", apiKey: undefined, baseURL: "https://relay.test/v1" })
    // The CLI keeps a token there and writes the same address, or none.
    for (const baseURL of [undefined, "https://relay.test/v1"]) {
      expect(
        resolve("relay", {
          customProviders: [custom],
          providerSettings: { relay: { apiKey: "token", ...(baseURL ? { baseURL } : {}) } },
        })
      ).toMatchObject({ kind: "resolved", apiKey: "token", baseURL: "https://relay.test/v1" })
    }
  })

  it("does not send the key of an id nobody defines to a vendor", () => {
    expect(
      resolve("gone:llm", { providerSettings: { "gone:llm": { enabled: true, apiKey: "k" } } })
    ).toMatchObject({ kind: "unresolved", code: "missing_base_url" })
  })
})

describe("a provider registered by a plugin", () => {
  const id = "acme:llm"
  const register = (over: Record<string, unknown> = {}) =>
    registerProviderDefinition(
      {
        id,
        name: "Acme",
        type: "cloud",
        // `ctx.ai.registerProvider` stores the plugin's own adapter id here.
        protocol: id as ProviderProtocol,
        apiKeyRequired: false,
        baseURLRequired: false,
        defaultModel: "acme-1",
        defaultEnabled: true,
        category: "specialized",
        models: [],
        ...over,
      },
      "plugin"
    )
  afterEach(() => unregisterProvider(id))

  it("runs on its own protocol without a key", () => {
    register()
    expect(
      resolve(id, { providerSettings: { [id]: { enabled: true, defaultModel: "" } } })
    ).toMatchObject({ kind: "resolved", protocol: id, apiKey: undefined, baseURL: undefined })
  })

  it("keeps its own protocol when the user typed a key", () => {
    register()
    expect(
      resolve(id, { providerSettings: { [id]: { enabled: true, apiKey: "typed" } } })
    ).toMatchObject({ kind: "resolved", protocol: id, apiKey: "typed" })
  })

  it("needs an address when it speaks a vendor protocol", () => {
    register({ protocol: "openai" })
    const settings = { providerSettings: { [id]: { enabled: true, apiKey: "typed" } } }
    expect(resolve(id, settings)).toMatchObject({ kind: "unresolved", code: "missing_base_url" })
    register({ protocol: "openai", defaultBaseURL: "https://acme.test/v1" })
    expect(resolve(id, settings)).toMatchObject({
      kind: "resolved",
      protocol: "openai",
      baseURL: "https://acme.test/v1",
    })
  })

  it("stops running once the plugin is unloaded", () => {
    register()
    unregisterProvider(id)
    expect(resolve(id, { providerSettings: { [id]: { enabled: true } } })).toMatchObject({
      kind: "unresolved",
    })
  })
})
