/** @jest-environment jsdom */
import type { AppSettings } from "@cognia/agent-config-types"

const mockGetState = jest.fn<{ settings: AppSettings | null }, []>()
jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => mockGetState() },
}))

import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "@cognia/provider-routing/runtime-adapters"
import { cheapModelHintFromSettings } from "./cheap-model-hint"
import { buildRoutingRuntimeAdapters } from "./runtime-deps"

beforeAll(() => setProviderRoutingRuntimeAdapters(buildRoutingRuntimeAdapters()))
afterAll(resetProviderRoutingRuntimeAdaptersForTesting)

const hintWith = (over: object) => {
  mockGetState.mockReturnValue({
    settings: {
      providerSettings: { groq: { enabled: true, apiKey: "sk", enabledModels: ["llama"] } },
      modelMappings: [
        {
          id: "m1",
          alias: "fast",
          providers: [{ providerId: "groq", modelId: "llama" }],
          distribution: "priority",
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      ...over,
    } as unknown as AppSettings,
  })
  return cheapModelHintFromSettings()
}

describe("cheapModelHintFromSettings", () => {
  it("names the fast alias while one of its models can run", () => {
    expect(hintWith({})).toBe("fast")
  })

  // The planner refuses a turn on an alias none of whose models can run.
  it.each([
    ["there is no such alias", { modelMappings: [] }],
    [
      "its provider has no key",
      { providerSettings: { groq: { enabled: true, enabledModels: ["llama"] } } },
    ],
    [
      "the data policy excludes its provider",
      { autoRouting: { dataPolicy: { excludedProviderIds: ["groq"] } } },
    ],
  ])("leaves the run on its model when %s", (_case, over) => {
    expect(hintWith(over)).toBeUndefined()
  })

  it("names nothing before settings have loaded", () => {
    mockGetState.mockReturnValue({ settings: null })
    expect(cheapModelHintFromSettings()).toBeUndefined()
  })
})
