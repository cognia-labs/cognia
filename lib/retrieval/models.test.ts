jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: jest.fn(),
}))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createProviderSettingsSnapshot: jest.fn((input: unknown) => ({ snapshot: input })),
  resolveFeatureProvider: jest.fn(),
  createFeatureProviderModel: jest.fn((resolution: unknown) => ({ __model: resolution })),
}))

import type { AppSettings } from "@cognia/agent-config-types"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { createFeatureProviderModel, resolveFeatureProvider } from "@/lib/ai/provider-consumption"
import {
  RETRIEVAL_EXPANSION_FEATURE,
  RETRIEVAL_RERANK_FEATURE,
  buildRetrievalExpansionModel,
  buildRetrievalRerankClient,
} from "./models"

const appSettings = {
  defaultProvider: "openai",
  providerSettings: { openai: { apiKey: "sk" } },
  customProviders: [],
} as unknown as AppSettings

beforeEach(() => jest.clearAllMocks())

describe("buildRetrievalRerankClient", () => {
  it("is undefined until a provider is picked", () => {
    expect(buildRetrievalRerankClient(undefined, appSettings)).toBeUndefined()
    expect(buildRetrievalRerankClient({ providerOverride: " " }, appSettings)).toBeUndefined()
    expect(buildUtilityLlmClient).not.toHaveBeenCalled()
  })

  it("runs the picked model through the ledgered utility rail", () => {
    const client = { complete: jest.fn() }
    jest.mocked(buildUtilityLlmClient).mockReturnValue(client as never)
    expect(
      buildRetrievalRerankClient({ providerOverride: "openai", model: "gpt-4o-mini" }, appSettings)
    ).toEqual({ client, providerId: "openai" })
    expect(buildUtilityLlmClient).toHaveBeenCalledWith({
      session: null,
      appSettings,
      override: { providerOverride: "openai", model: "gpt-4o-mini" },
      featureId: RETRIEVAL_RERANK_FEATURE,
    })
  })

  it("is undefined when the provider cannot be resolved", () => {
    jest.mocked(buildUtilityLlmClient).mockReturnValue(undefined as never)
    expect(buildRetrievalRerankClient({ providerOverride: "gone" }, appSettings)).toBeUndefined()
  })
})

describe("buildRetrievalExpansionModel", () => {
  it("is undefined without a pick or without app settings", () => {
    expect(buildRetrievalExpansionModel(undefined, appSettings)).toBeUndefined()
    expect(buildRetrievalExpansionModel({ providerOverride: "openai" }, null)).toBeUndefined()
    expect(resolveFeatureProvider).not.toHaveBeenCalled()
  })

  it("resolves the picked provider explicitly, without fallback", () => {
    jest.mocked(resolveFeatureProvider).mockReturnValue({
      kind: "resolved",
      providerId: "openai",
      model: "gpt-4o",
    } as never)
    const built = buildRetrievalExpansionModel(
      { providerOverride: "openai", model: "gpt-4o-mini" },
      appSettings
    )
    expect(built?.providerId).toBe("openai")
    expect(resolveFeatureProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        featureId: RETRIEVAL_EXPANSION_FEATURE,
        selectionMode: "explicit-provider",
        providerId: "openai",
        fallbackMode: "none",
      }),
      expect.anything()
    )
    // The picked model wins over the provider's default.
    expect(createFeatureProviderModel).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-4o-mini" })
    )
  })

  it("falls back to the provider's default model when none is picked", () => {
    jest.mocked(resolveFeatureProvider).mockReturnValue({
      kind: "resolved",
      providerId: "openai",
      model: "gpt-4o",
    } as never)
    buildRetrievalExpansionModel({ providerOverride: "openai" }, appSettings)
    expect(createFeatureProviderModel).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-4o" })
    )
  })

  it("is undefined when the provider does not resolve", () => {
    jest.mocked(resolveFeatureProvider).mockReturnValue({ kind: "unavailable" } as never)
    expect(
      buildRetrievalExpansionModel({ providerOverride: "openai" }, appSettings)
    ).toBeUndefined()
  })
})
