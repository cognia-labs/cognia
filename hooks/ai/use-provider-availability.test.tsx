/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import { __resetProviderSignInsForTesting } from "@/lib/ai/provider-availability"
import { hasApiKey, hasOauthBearer } from "@/lib/ai/providers/sidecar-credentials"
import {
  resetRemoteHostKeysForTests,
  setRemoteHostKeyedProviders,
} from "@/lib/host-secrets/remote-host-keys"
import { isTauri } from "@/lib/platform/detect"
import { notifySubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { getActiveAccount } from "@/lib/subscription/core/transport"
import { useSettingsStore } from "@/stores/settings"
import {
  __resetOpenRouterCatalogCacheForTesting,
  primeOpenRouterCatalogCache,
} from "@cognia/provider-core/providers/openrouter-catalog-sync"
import {
  useDerivedDefault,
  useProviderAvailabilityContext,
  useProviderCatalogRevision,
} from "./use-provider-availability"

jest.mock("@/lib/ai/providers/sidecar-credentials", () => ({
  hasApiKey: jest.fn(),
  hasOauthBearer: jest.fn(),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(() => true),
}))
jest.mock("@/lib/subscription/core/transport", () => ({ getActiveAccount: jest.fn() }))

const account = jest.mocked(getActiveAccount)
const signedInTo = (...ids: string[]) =>
  account.mockImplementation(
    async (id) => ({ activeAccountId: ids.includes(id) ? `${id}-1` : null }) as never
  )
const settings = (value: object) => useSettingsStore.setState({ settings: value } as never)
const openai = { providerId: "openai", enabled: true, defaultModel: "gpt-4o", apiKey: "sk" }

beforeEach(() => {
  __resetProviderSignInsForTesting()
  __resetOpenRouterCatalogCacheForTesting()
  resetRemoteHostKeysForTests()
  jest.mocked(isTauri).mockReturnValue(true)
  jest.mocked(hasApiKey).mockReset().mockResolvedValue(false)
  jest.mocked(hasOauthBearer).mockReset().mockResolvedValue(false)
  account.mockClear()
  signedInTo()
  settings({ providerSettings: { openai } })
})

describe("useDerivedDefault", () => {
  it("names the only provider once every other one has answered", async () => {
    const { result } = renderHook(() => useDerivedDefault(true))
    expect(result.current).toMatchObject({ soleEligibleDefault: null, unsetDefaultRuns: null })
    await waitFor(() =>
      expect(result.current.soleEligibleDefault).toEqual({ provider: "openai", model: "gpt-4o" })
    )
  })

  it("follows a sign-in and a change of settings", async () => {
    const { result } = renderHook(() => useDerivedDefault(true))
    await waitFor(() => expect(result.current.soleEligibleDefault).not.toBeNull())
    signedInTo("anthropic")
    act(() => notifySubscriptionChanged())
    await waitFor(() => expect(result.current.soleEligibleDefault).toBeNull())

    act(() => settings({ providerSettings: { openai: { ...openai, enabled: false } } }))
    expect(result.current.soleEligibleDefault?.provider).toBe("anthropic")
  })

  it("follows a model catalog that arrives later", async () => {
    settings({
      providerSettings: {
        anthropic: { providerId: "anthropic", enabled: false },
        openrouter: { providerId: "openrouter", enabled: true, defaultModel: "", apiKey: "k" },
      },
    })
    const { result } = renderHook(() => useDerivedDefault(true))
    await act(async () => {})
    act(() =>
      primeOpenRouterCatalogCache({
        id: "singleton",
        fetchedAt: 1,
        source: "remote",
        models: [{ id: "vendor/new" }],
      })
    )
    expect(result.current.soleEligibleDefault).toEqual({
      provider: "openrouter",
      model: "vendor/new",
    })
  })

  it("asks the host only where a reader needs the answer", async () => {
    const passive = renderHook(() => useDerivedDefault(false))
    await act(async () => {})
    expect(account).not.toHaveBeenCalled()
    renderHook(() => useDerivedDefault(true))
    // The reader that did not ask hears it too.
    await waitFor(() => expect(passive.result.current.soleEligibleDefault).not.toBeNull())
  })
})

describe("useProviderAvailabilityContext", () => {
  it("stays the same object until something it holds changes", async () => {
    const { result } = renderHook(() => useProviderAvailabilityContext(false))
    const before = result.current
    act(() => useSettingsStore.setState((state) => ({ settings: { ...state.settings } }) as never))
    expect(result.current).toBe(before)
    act(() => setRemoteHostKeyedProviders("host", ["groq"]))
    expect(result.current).not.toBe(before)
    expect([...result.current.hostKeyed!]).toEqual(["groq"])
  })
})

describe("useProviderCatalogRevision", () => {
  it("moves when a catalog does", () => {
    const { result } = renderHook(() => useProviderCatalogRevision())
    const before = result.current
    act(() =>
      primeOpenRouterCatalogCache({
        id: "singleton",
        fetchedAt: 1,
        source: "remote",
        models: [],
      })
    )
    expect(result.current).not.toBe(before)
  })
})
