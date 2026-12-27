import type { AppSettings } from "@cognia/agent-config-types"

import { createRunApiRouteHost } from "./route-host"

const at = { distribution: "priority", enabled: true, createdAt: 1, updatedAt: 1 }
const SNAPSHOT = {
  modelMappings: [
    {
      ...at,
      id: "m1",
      alias: "fast",
      providers: [
        { providerId: "openai", modelId: "gpt-4o-mini" },
        { providerId: "ollama", modelId: "llama3" },
      ],
    },
  ],
  providerSettings: {
    openai: { providerId: "openai", enabled: true, defaultModel: "", apiKey: "fake" },
    ollama: {
      providerId: "ollama",
      enabled: true,
      defaultModel: "",
      baseURL: "http://127.0.0.1:11434",
    },
  },
} as unknown as AppSettings

const fast = { surface: "gateway", selection: { kind: "alias", alias: "fast" } } as const
const providersOf = async (settings: AppSettings, request = {}) =>
  (await createRunApiRouteHost(settings).planRoute({ ...fast, ...request })).orderedCandidates.map(
    ({ providerId }) => providerId
  )

describe("createRunApiRouteHost", () => {
  it("routes against the user's own providers and aliases", async () => {
    expect((await providersOf(SNAPSHOT)).sort()).toEqual(["ollama", "openai"])
    // No host-side surface: `routeRunRequest` books a Run API classification
    // on `gatewayRuns`, not on chat.
    expect(createRunApiRouteHost(SNAPSHOT).surface).toBeUndefined()
  })

  it("keeps a run inside the user's Auto policy, which the request does not name", async () => {
    const autoRouting = (policy: object) =>
      ({ ...SNAPSHOT, autoRouting: { enabled: true, ...policy } }) as AppSettings
    const localOnly = autoRouting({ dataPolicy: { locality: "local-only" } })
    expect(await providersOf(localOnly)).toEqual(["ollama"])
    expect(await providersOf(autoRouting({ excludedProviders: ["ollama"] }))).toEqual(["openai"])
    // The run has its own budget and lifts the soft cap; the rest still holds.
    expect(
      await providersOf(localOnly, { maxCostPerRequestUsd: Number.POSITIVE_INFINITY })
    ).toEqual(["ollama"])
  })

  it("answers the live check from the snapshot, because a headless brain loads no settings store", () => {
    expect(createRunApiRouteHost(SNAPSHOT).currentSettings()).toBe(SNAPSHOT)
  })
})
