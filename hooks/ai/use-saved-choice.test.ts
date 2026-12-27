/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import { useSettingsStore } from "@/stores/settings"
import { useSavedChoice } from "./use-saved-choice"

const gateway = (over: Record<string, unknown> = {}) => ({
  id: "gw",
  name: "Gateway",
  baseURL: "https://gw.example/v1",
  apiKey: "k",
  enabled: true,
  models: ["alpha"],
  ...over,
})

const settings = (over: Record<string, unknown> = {}) =>
  useSettingsStore.setState({
    settings: {
      providerSettings: { anthropic: { providerId: "anthropic", enabled: false } },
      customProviders: [gateway()],
      modelMappings: [
        {
          id: "m",
          alias: "work",
          enabled: true,
          providers: [{ providerId: "gw", modelId: "alpha" }],
        },
      ],
      autoRouting: { enabled: false },
      ...over,
    } as never,
  })

const choice = (provider: string | undefined, model: string | undefined, offersRouting = true) =>
  renderHook(() => useSavedChoice({ provider, model, offersRouting })).result.current

beforeEach(() => settings())
afterAll(() => useSettingsStore.setState({ settings: null }))

describe("useSavedChoice", () => {
  it("knows an alias, and says when no provider here offers the name", () => {
    expect(choice(undefined, "work")).toEqual({ autoOn: false, routed: true, problem: undefined })
    expect(choice(undefined, "gone")).toMatchObject({
      routed: false,
      problem: { key: "nothingOffersIt" },
    })
    // A model without a provider runs on one that offers it.
    expect(choice(undefined, "alpha").problem).toBeUndefined()
  })

  it("says when the provider does not offer the model, naming the provider", () => {
    expect(choice("gw", "alpha").problem).toBeUndefined()
    expect(choice("gw", "beta").problem).toEqual({ key: "modelNotListed", provider: "Gateway" })
  })

  it("tells a provider that is off or unknown here from a model it lacks", () => {
    expect(choice("anthropic", "claude-opus-5").problem).toEqual({
      key: "providerUnavailable",
      provider: "Anthropic",
    })
    expect(choice("custom-elsewhere", undefined).problem).toEqual({
      key: "providerUnavailable",
      provider: "custom-elsewhere",
    })
  })

  it("says when nothing can run an alias", () => {
    settings({ autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } } })
    expect(choice(undefined, "work").problem?.key).toBe("aliasCannotRun")
    settings({ customProviders: [gateway({ enabled: false })] })
    expect(choice(undefined, "work").problem?.key).toBe("aliasCannotRun")
  })

  it("does not judge before the settings have loaded", () => {
    useSettingsStore.setState({ settings: null })
    expect(choice(undefined, "work").problem).toBeUndefined()
  })

  it("says that Auto is off only while it is", () => {
    expect(choice(undefined, "auto").problem).toEqual({ key: "autoIsOff" })
    settings({ autoRouting: { enabled: true } })
    expect(choice(undefined, "auto")).toEqual({ autoOn: true, routed: true, problem: undefined })
  })
})
