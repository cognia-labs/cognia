jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: jest.fn(),
}))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: jest.fn((resolution: unknown) => ({ __model: resolution })),
}))

import type { AppSettings } from "@cognia/agent-config-types"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { createFeatureProviderModel } from "@/lib/ai/provider-consumption"
import {
  RETRIEVAL_RERANK_FEATURE,
  buildRetrievalExpansionModel,
  buildRetrievalRerankClient,
} from "./models"

const appSettings = {
  defaultProvider: "openai",
  providerSettings: {
    openai: {
      providerId: "openai",
      enabled: true,
      apiKey: "sk-relay",
      baseURL: "https://relay.example/v1",
      defaultModel: "gpt-4o",
    },
  },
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
    expect(createFeatureProviderModel).not.toHaveBeenCalled()
  })

  it.each([
    ["the picked model", "gpt-4o-mini", "gpt-4o-mini"],
    ["the provider's default when none is picked", undefined, "gpt-4o"],
  ])("runs %s with the key and address of the picked provider", (_label, picked, model) => {
    const built = buildRetrievalExpansionModel(
      { providerOverride: "openai", model: picked },
      appSettings
    )
    expect(built?.providerId).toBe("openai")
    expect(createFeatureProviderModel).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "openai",
        model,
        apiKey: "sk-relay",
        baseURL: "https://relay.example/v1",
      }),
      expect.anything()
    )
  })

  it("never falls to another provider when the picked one cannot run", () => {
    expect(
      buildRetrievalExpansionModel({ providerOverride: "deepseek" }, appSettings)
    ).toBeUndefined()
  })
})
