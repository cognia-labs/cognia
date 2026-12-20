import { resolveStandaloneProvider } from "./chat/resolve-standalone-provider"
import { listConfiguredVideoProviders } from "./media/video-jobs/defaults"
import { resolveFeatureProvider } from "./provider-resolution"

jest.mock("@ai-sdk/openai", () => {
  throw new Error("Configuration checks must not initialize a provider SDK")
})
jest.mock("@ai-sdk/replicate", () => {
  throw new Error("Listing video providers must not load media SDKs")
})

it("reserves Host-side key lookup for explicitly selected, enabled built-ins", () => {
  const args = {
    featureId: "conversation-title",
    selectionMode: "explicit-provider",
    providerId: "anthropic",
    routeProfile: "general-text",
    fallbackMode: "none",
  } as const
  const snapshot = {
    defaultProvider: "anthropic",
    providers: { anthropic: { enabled: true } },
    customProviders: [],
  }
  expect(resolveFeatureProvider(args, snapshot)).toMatchObject({ code: "missing_credential" })
  const paired = { ...args, viaPairedHost: true }
  expect(resolveFeatureProvider(paired, snapshot)).toMatchObject({
    kind: "resolved",
    providerId: "anthropic",
    apiKey: undefined,
  })
  expect(resolveFeatureProvider({ ...paired, selectionMode: "any" }, snapshot)).toMatchObject({
    code: "missing_credential",
  })
  expect(
    resolveFeatureProvider(paired, {
      ...snapshot,
      customProviders: [{ id: "anthropic", name: "Custom", enabled: true }],
    })
  ).toMatchObject({ code: "missing_credential" })
})

it("resolves usable chat and video settings without loading model factories", () => {
  expect(
    resolveStandaloneProvider({
      defaultProvider: "openai",
      providerSettings: {
        openai: {
          providerId: "openai",
          enabled: true,
          apiKey: "test",
          defaultModel: "gpt-4o-mini",
        },
      },
      customProviders: [],
    })
  ).toMatchObject({ kind: "resolved", providerId: "openai" })
  expect(
    listConfiguredVideoProviders(
      {
        defaultProvider: undefined,
        providers: { replicate: { enabled: true, apiKey: "test" } },
        customProviders: [],
      },
      true
    )
  ).toEqual(expect.arrayContaining([expect.objectContaining({ providerId: "replicate" })]))
})

it.each([
  ["openai", "https://api.openai.com/v1"],
  ["mistral", "https://api.mistral.ai/v1"],
])("pins a native SDK destination only for %s transcription", (providerId, baseURL) => {
  const req = {
    featureId: "transcription.create",
    routeProfile: "capability-bound",
    selectionMode: "explicit-provider",
    fallbackMode: "none",
    providerId,
  } as const
  const entry = { enabled: true, apiKey: "test" }
  const snapshot = {
    defaultProvider: providerId,
    providers: { [providerId]: entry },
    customProviders: [],
  }
  expect(resolveFeatureProvider(req, snapshot)).toMatchObject({
    kind: "resolved",
    protocol: providerId,
    baseURL,
  })
  expect(
    resolveFeatureProvider({ ...req, featureId: "conversation-title" }, snapshot)
  ).toMatchObject({ kind: "resolved", protocol: "openai", baseURL: undefined })
  const customBase = "https://gateway.example.org/v1"
  expect(
    resolveFeatureProvider(req, {
      ...snapshot,
      providers: { [providerId]: { ...entry, baseURL: customBase } },
    })
  ).toMatchObject({ baseURL: customBase })
  expect(
    resolveFeatureProvider(req, {
      ...snapshot,
      customProviders: [
        { id: providerId, name: "Custom", enabled: true, protocol: "openai", baseURL: customBase },
      ],
    })
  ).toMatchObject({ protocol: "openai", baseURL: customBase })
})
