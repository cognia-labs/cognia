import type { AppSettings } from "@cognia/agent-config-types"

const getTodaysCostByProvider = jest.fn()
jest.mock("@/lib/db/provider-cost-daily", () => ({
  ...jest.requireActual("@/lib/db/provider-cost-daily"),
  getTodaysCostByProvider: (...args: unknown[]) => getTodaysCostByProvider(...args),
}))
let budgetSink:
  ((committed: { providerId: string; day: string; providerTotalUsd: number }) => void) | null = null
jest.mock("@/lib/usage/usage-ledger", () => ({
  ...jest.requireActual("@/lib/usage/usage-ledger"),
  setBudgetMirrorSink: (sink: typeof budgetSink) => {
    budgetSink = sink
    return () => {
      budgetSink = null
    }
  },
}))
let signInListener: (() => void) | null = null
const ensureProviderSignIns = jest.fn(async (_customs?: unknown) => ({}))
jest.mock("@/lib/ai/provider-availability", () => ({
  ensureProviderSignIns: (customs: unknown) => ensureProviderSignIns(customs),
  subscribeProviderSignIns: (listener: () => void) => {
    signInListener = listener
    return () => {
      signInListener = null
    }
  },
  getProviderSignIns: () => ({ accounts: {}, anthropicHost: null }),
}))

import {
  getProviderRoutingRuntimeAdapters,
  resetProviderRoutingRuntimeAdaptersForTesting,
} from "@cognia/provider-routing/runtime-adapters"
import { localDayString } from "@/lib/db/provider-cost-daily"
import { useSettingsStore } from "@/stores/settings"
import { useProviderCostMirrorStore } from "@/stores/settings/provider-cost-mirror-store"
import { hydrateProviderCostMirror, installRoutingRuntime } from "./install-runtime"

const refreshTierMappings = jest.fn(async () => {})
const openai = { providerId: "openai", enabled: true, defaultModel: "" }

function settingsWith(patch: Partial<AppSettings>): AppSettings {
  return { providerSettings: { openai }, ...patch } as AppSettings
}

let uninstall: (() => void) | null = null

beforeEach(() => {
  jest.clearAllMocks()
  getTodaysCostByProvider.mockResolvedValue({})
  useProviderCostMirrorStore.getState().reset()
  useSettingsStore.setState({
    settings: settingsWith({}),
    loaded: true,
    loadFailed: false,
    refreshTierMappings,
  })
})
afterEach(() => {
  uninstall?.()
  uninstall = null
  resetProviderRoutingRuntimeAdaptersForTesting()
})
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("installRoutingRuntime", () => {
  it("gives the engine live adapters", () => {
    uninstall = installRoutingRuntime()
    useProviderCostMirrorStore.getState().reconcileProvider("openai", localDayString(), 2)
    expect(getProviderRoutingRuntimeAdapters().getTodaySpend("openai")).toBe(2)
  })

  it("seeds today's spend and follows every commit until it is removed (N-routing-05)", async () => {
    getTodaysCostByProvider.mockResolvedValue({ openai: 1.25 })
    uninstall = installRoutingRuntime()
    await flush()
    const spend = () => useProviderCostMirrorStore.getState().getTodaySpend("openai")
    expect(spend()).toBe(1.25)
    budgetSink?.({ providerId: "openai", day: localDayString(), providerTotalUsd: 9.5 })
    expect(spend()).toBe(9.5)

    uninstall()
    uninstall = null
    expect(budgetSink).toBeNull()
    expect(signInListener).toBeNull()
  })

  it("survives a database that cannot be read", async () => {
    getTodaysCostByProvider.mockRejectedValue(new Error("idb down"))
    uninstall = installRoutingRuntime()
    await flush()
    expect(useProviderCostMirrorStore.getState().getTodaySpend("openai")).toBe(0)
  })
})

describe("hydrateProviderCostMirror", () => {
  it("reads again when a row was committed during the read", async () => {
    const day = localDayString()
    getTodaysCostByProvider
      .mockImplementationOnce(async () => {
        useProviderCostMirrorStore.getState().reconcileProvider("openai", day, 3)
        return { openai: 1, groq: 1 }
      })
      .mockResolvedValueOnce({ openai: 3, groq: 1 })
    await hydrateProviderCostMirror()
    const { getTodaySpend } = useProviderCostMirrorStore.getState()
    expect([getTodaySpend("openai"), getTodaySpend("groq")]).toEqual([3, 1])
  })
})

describe("tier aliases follow the user's providers", () => {
  it("refreshes on start and asks for the sign-ins it does not know", () => {
    uninstall = installRoutingRuntime()
    expect(refreshTierMappings).toHaveBeenCalledTimes(1)
    expect(ensureProviderSignIns).toHaveBeenCalledTimes(1)
  })

  it("waits for settings that are still loading", () => {
    useSettingsStore.setState({ settings: null, loaded: false })
    uninstall = installRoutingRuntime()
    expect(refreshTierMappings).not.toHaveBeenCalled()
    useSettingsStore.setState({ settings: settingsWith({}), loaded: true })
    expect(refreshTierMappings).toHaveBeenCalledTimes(1)
  })

  it("refreshes when a provider or a sign-in changes, and only then", () => {
    uninstall = installRoutingRuntime()
    refreshTierMappings.mockClear()
    const { settings } = useSettingsStore.getState()
    useSettingsStore.setState({ settings: { ...settings!, theme: "dark" } })
    expect(refreshTierMappings).not.toHaveBeenCalled()

    useSettingsStore.setState({
      settings: settingsWith({ providerSettings: { openai: { ...openai, apiKey: "k" } } }),
    })
    expect(refreshTierMappings).toHaveBeenCalledTimes(1)

    signInListener?.()
    expect(refreshTierMappings).toHaveBeenCalledTimes(2)
  })

  it("does not rewrite aliases from the defaults of a failed load", () => {
    useSettingsStore.setState({ loadFailed: true })
    uninstall = installRoutingRuntime()
    signInListener?.()
    expect(refreshTierMappings).not.toHaveBeenCalled()
  })
})
