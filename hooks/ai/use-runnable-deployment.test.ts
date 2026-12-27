/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"

import { useDeploymentProblem, useRunnableDeployment } from "./use-runnable-deployment"

let mockSettings: Record<string, unknown> | undefined
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector({ settings: mockSettings }),
}))

const keyed = (providerId: string, patch: Record<string, unknown> = {}) => ({
  providerId,
  enabled: true,
  apiKey: "key-under-test",
  ...patch,
})

/** Why an entry on this provider is passed over. */
function problemOf(
  providerId: string,
  settings: Record<string, unknown>,
  conditions?: { maxCostPer1M?: number }
) {
  mockSettings = settings
  const entry = { providerId, modelId: "gpt-4o", conditions }
  return renderHook(() => useDeploymentProblem()).result.current(entry)
}

function canRun(
  providerId: string,
  settings: Record<string, unknown>,
  conditions?: { maxCostPer1M?: number; maxLatencyMs?: number }
): boolean {
  mockSettings = settings
  return renderHook(() => useRunnableDeployment()).result.current({
    providerId,
    modelId: "gpt-4o",
    conditions,
  })
}

it("counts a provider that is on and set up", () => {
  expect(canRun("openai", { providerSettings: { openai: keyed("openai") } })).toBe(true)
})

it.each([
  ["is off", "openai", { openai: keyed("openai", { enabled: false }) }],
  ["no longer exists", "removed", {}],
  ["has the model turned off", "openai", { openai: keyed("openai", { enabledModels: ["o3"] }) }],
  // A ChatGPT plan answers only a request that names it.
  ["is a ChatGPT plan", "openai", { openai: keyed("openai", { apiProtocol: "chatgpt-siwc" }) }],
])("leaves out one whose provider %s", (_, providerId, providerSettings) => {
  expect(canRun(providerId, { providerSettings })).toBe(false)
})

it("follows the data policy, by address and not by name", () => {
  const settings = (baseURL: string) => ({
    providerSettings: { ollama: { providerId: "ollama", enabled: true, baseURL } },
    autoRouting: { dataPolicy: { locality: "local-only" } },
  })
  expect(canRun("ollama", settings("http://127.0.0.1:11434"))).toBe(true)
  expect(canRun("ollama", settings("https://gpu.example.com"))).toBe(false)
})

it("leaves out a model that costs more than its entry allows", () => {
  const settings = { providerSettings: { openai: keyed("openai") } }
  expect(canRun("openai", settings, { maxCostPer1M: 0.01 })).toBe(false)
  expect(canRun("openai", settings, { maxCostPer1M: 1000 })).toBe(true)
  // Whether it is slow is known only when the request is routed.
  expect(canRun("openai", settings, { maxLatencyMs: 1 })).toBe(true)
})

describe("why an entry is passed over", () => {
  const refused = { usageCount: 1, errorCount: 1, lastUsed: 1, refusedAt: 1 }

  it.each([
    [null, { openai: keyed("openai") }],
    ["disabled", { openai: keyed("openai", { enabled: false }) }],
    ["needsSetup", { openai: { providerId: "openai", enabled: true } }],
    ["needsSetup", {}],
    ["refused", { openai: keyed("openai", { apiKeyUsageStats: { "key-under-test": refused } }) }],
    ["namedOnly", { openai: keyed("openai", { apiProtocol: "chatgpt-siwc" }) }],
    ["modelOff", { openai: keyed("openai", { enabledModels: ["o3"] }) }],
  ])("%s", (problem, providerSettings) => {
    expect(problemOf("openai", { providerSettings })).toBe(problem)
  })

  it("names what is missing, kept out or too expensive", () => {
    const providerSettings = { openai: keyed("openai") }
    expect(problemOf("host-gateway", { providerSettings })).toBe("missing")
    const autoRouting = { excludedProviders: ["openai"] }
    expect(problemOf("openai", { providerSettings, autoRouting })).toBe("keptOut")
    expect(problemOf("openai", { providerSettings }, { maxCostPer1M: 0.01 })).toBe("overPrice")
  })

  it("follows a refused sign-in as it happens", () => {
    mockSettings = { providerSettings: { openai: keyed("openai") } }
    const { result, rerender } = renderHook(() => useDeploymentProblem())
    const before = result.current
    useRefusedSignInStore.getState().refuse("codex", "sign-in")
    rerender()
    expect(result.current).not.toBe(before)
    useRefusedSignInStore.getState().forget()
  })
})
