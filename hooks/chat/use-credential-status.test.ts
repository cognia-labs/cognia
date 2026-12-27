/**
 * @jest-environment jsdom
 */

// The host round-trips are controllable so each case drives the answers.
jest.mock("@/lib/ai/providers/sidecar-credentials", () => ({
  hasApiKey: jest.fn(),
  hasOauthBearer: jest.fn(),
}))
jest.mock("@/lib/subscription/core/transport", () => ({
  getActiveAccount: jest.fn(),
  getAccountDetail: jest.fn(),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(),
}))
jest.mock("@cognia/logging", () => {
  const actual = jest.requireActual<typeof import("@cognia/logging")>("@cognia/logging")
  return { ...actual, loggers: { ...actual.loggers, chat: { warn: jest.fn() } } }
})

// Standalone (BYOK) branch — controllable from each test.
const mockStandalone = { value: false }
jest.mock("@/lib/runtime/standalone-mode", () => ({
  isStandaloneChatMode: () => mockStandalone.value,
}))
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: jest
    .requireActual<typeof import("zustand")>("zustand")
    .create(() => ({ unlockedAccountId: "local_acct_a" as string | null })),
}))
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: jest
    .requireActual<typeof import("zustand")>("zustand")
    .create(() => ({ settings: null })),
}))

import { renderHook, waitFor, act } from "@testing-library/react"

import type { AppSettings } from "@cognia/agent-config-types"
import { useCredentialStatus, type CredentialTarget } from "./use-credential-status"
import { __resetProviderSignInsForTesting } from "@/lib/ai/provider-availability"
import { hasApiKey, hasOauthBearer } from "@/lib/ai/providers/sidecar-credentials"
import { isTauri } from "@/lib/platform/detect"
import { getActiveAccount, getAccountDetail } from "@/lib/subscription/core/transport"
import {
  notifySubscriptionChanged,
  __resetSubscriptionEventsForTesting,
} from "@/lib/subscription/core/subscription-events"
import { useAccountStore } from "@/stores/account/account-store"
import { useSettingsStore } from "@/stores/settings/settings-store"

const mHasApiKey = jest.mocked(hasApiKey)
const mHasOauthBearer = jest.mocked(hasOauthBearer)
const mGetActive = jest.mocked(getActiveAccount)
const mGetDetail = jest.mocked(getAccountDetail)

const withSettings = (settings: Record<string, unknown>) =>
  useSettingsStore.setState({ settings: settings as unknown as AppSettings })
const signedInTo = (...ids: string[]) =>
  mGetActive.mockImplementation(
    async (id) => ({ activeAccountId: ids.includes(id) ? `${id}-active` : null, env: [] }) as never
  )
const accountsExist = (plan?: string) =>
  mGetDetail.mockImplementation(async (provider, id) => ({ id, provider, plan }) as never)
/** Everything the hook, or the shared answers behind it, asked the host. */
const questionsAsked = () =>
  [mHasApiKey, mHasOauthBearer, mGetActive, mGetDetail].reduce(
    (total, question) => total + question.mock.calls.length,
    0
  )
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const mounted = (target?: CredentialTarget) => renderHook(() => useCredentialStatus(target))

beforeEach(() => {
  jest.resetAllMocks()
  __resetProviderSignInsForTesting()
  withSettings({ updatedAt: 1 })
  useAccountStore.setState({ unlockedAccountId: "local_acct_a" })
  mockStandalone.value = false
  jest.mocked(isTauri).mockReturnValue(true)
  mHasApiKey.mockResolvedValue(false)
  mHasOauthBearer.mockResolvedValue(false)
  mGetDetail.mockResolvedValue(null)
  signedInTo()
})

afterEach(() => {
  __resetProviderSignInsForTesting()
  __resetSubscriptionEventsForTesting()
})

describe("whether Claude Code can sign in", () => {
  it("is unknown outside Tauri, without asking", async () => {
    jest.mocked(isTauri).mockReturnValue(false)
    const { result } = mounted()
    await settle()
    expect(result.current).toEqual({ keyOk: null, plan: null })
    expect(questionsAsked()).toBe(0)
  })

  it.each([
    ["no with neither a key nor a login", false, false, false],
    ["yes with a key", true, false, true],
    ["yes with a login", false, true, true],
  ])("is %s", async (_case, key, bearer, expected) => {
    mHasApiKey.mockResolvedValue(key)
    mHasOauthBearer.mockResolvedValue(bearer)
    const { result } = mounted()
    expect(result.current.keyOk).toBeNull()
    await waitFor(() => expect(result.current.keyOk).toBe(expected))
  })

  it("stays unknown when the host does not answer", async () => {
    mHasApiKey.mockRejectedValue(new Error("ipc down"))
    mHasOauthBearer.mockRejectedValue("string failure")
    const { result } = mounted()
    await settle()
    expect(mHasApiKey).toHaveBeenCalled()
    expect(result.current.keyOk).toBeNull()
  })

  it("follows a login that arrives after the start", async () => {
    const { result } = mounted()
    await waitFor(() => expect(result.current.keyOk).toBe(false))
    mHasOauthBearer.mockResolvedValue(true)
    act(() => notifySubscriptionChanged())
    await waitFor(() => expect(result.current.keyOk).toBe(true))
  })

  it("ignores an older answer that arrives after a newer one", async () => {
    let finishOld!: (value: boolean) => void
    mHasApiKey.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishOld = resolve
        })
    )
    const { result } = mounted()
    await waitFor(() => expect(mHasApiKey).toHaveBeenCalledTimes(1))
    mHasApiKey.mockResolvedValue(true)
    act(() => notifySubscriptionChanged())
    await waitFor(() => expect(result.current.keyOk).toBe(true))
    await act(async () => finishOld(false))
    expect(result.current.keyOk).toBe(true)
  })

  it.each([
    ["a key", { enabled: true, apiKey: "k" }, true],
    ["no key", { enabled: true }, false],
    ["a key of a provider that is switched off", { enabled: false, apiKey: "k" }, false],
  ])("comes from the settings on a phone of its own (%s)", (_case, deepseek, expected) => {
    mockStandalone.value = true
    withSettings({ providerSettings: { deepseek } })
    const { result } = mounted()
    expect(result.current).toEqual({ keyOk: expected, plan: null })
    expect(questionsAsked()).toBe(0)
  })
})

describe("what it costs", () => {
  it("asks the host once for any number of badges", async () => {
    const badges = Array.from({ length: 5 }, () => mounted())
    for (const { result } of badges) await waitFor(() => expect(result.current.keyOk).toBe(false))
    expect(mHasApiKey).toHaveBeenCalledTimes(1)
    expect(mHasOauthBearer).toHaveBeenCalledTimes(1)
  })

  it.each<[string, CredentialTarget | undefined]>([
    ["no target", undefined],
    ["the active account", { providerId: "anthropic" }],
    ["a named account", { providerId: "anthropic", providerAccountId: "acc_1" }],
  ])(
    "asks nothing after a settings write that has nothing to do with it (%s)",
    async (_c, target) => {
      signedInTo("anthropic")
      accountsExist("max")
      mounted(target)
      await settle()
      const before = questionsAsked()
      expect(before).toBeGreaterThan(0)
      for (let updatedAt = 2; updatedAt < 6; updatedAt += 1) {
        act(() => withSettings({ updatedAt, theme: "dark" }))
      }
      await settle()
      expect(questionsAsked()).toBe(before)
    }
  )
})

describe("the credential of a selected provider", () => {
  it("follows a key the moment it is saved, without asking the host", async () => {
    const { result } = mounted({ providerId: "deepseek" })
    expect(result.current.keyOk).toBe(false)
    act(() =>
      withSettings({ updatedAt: 2, providerSettings: { deepseek: { apiKey: "k", enabled: true } } })
    )
    expect(result.current.keyOk).toBe(true)
    await settle()
    expect(questionsAsked()).toBe(0)
  })

  it("uses the selected provider's key instead of Anthropic state", async () => {
    withSettings({ providerSettings: { deepseek: { apiKey: "test-key", enabled: true } } })
    const { result, rerender } = renderHook(
      ({ providerId }) => useCredentialStatus({ providerId }),
      { initialProps: { providerId: "deepseek" } }
    )
    expect(result.current.keyOk).toBe(true)
    rerender({ providerId: "openai" })
    expect(result.current.keyOk).toBe(false)
    await settle()
    expect(questionsAsked()).toBe(0)
  })

  // The badge, the picker and routing read one answer.
  it.each([
    ["a local address", { baseURL: "http://127.0.0.1:8080/v1" }, true],
    [
      "a key in a header",
      { baseURL: "https://relay.example/v1", customHeaders: { Authorization: "Bearer k" } },
      true,
    ],
    ["a public address and no key", { baseURL: "https://relay.example/v1" }, false],
  ])("counts a provider of the user's own with %s as the pickers do", (_case, over, expected) => {
    withSettings({
      customProviders: [
        { id: "mine", name: "Mine", isCustom: true, enabled: true, protocol: "openai", ...over },
      ],
    })
    const { result } = mounted({ providerId: "mine" })
    expect(result.current.keyOk).toBe(expected)
  })

  it("does not count an AWS login of the host on a phone of its own", () => {
    withSettings({
      providerSettings: {
        bedrock: {
          providerId: "bedrock",
          enabled: true,
          apiProtocol: "bedrock",
          bedrock: { authMode: "default-chain", region: "us-east-1" },
        },
      },
    })
    expect(mounted({ providerId: "bedrock" }).result.current.keyOk).toBe(true)
    mockStandalone.value = true
    expect(mounted({ providerId: "bedrock" }).result.current.keyOk).toBe(false)
  })

  it("ignores a stale account pin when the provider has no subscription accounts", () => {
    withSettings({ providerSettings: { deepseek: { apiKey: "manual-key", enabled: true } } })
    const { result } = mounted({
      providerId: "deepseek",
      providerAccountId: "old-anthropic-account",
    })
    expect(result.current.keyOk).toBe(true)
    expect(mGetDetail).not.toHaveBeenCalled()
  })

  it("is the active account when there is no key", async () => {
    signedInTo("codex")
    const { result } = mounted({ providerId: "codex" })
    await waitFor(() => expect(result.current.keyOk).toBe(true))
    signedInTo()
    act(() => notifySubscriptionChanged())
    await waitFor(() => expect(result.current.keyOk).toBe(false))
  })

  it("is what Claude Code can sign in with when Anthropic has no account", async () => {
    mHasApiKey.mockResolvedValue(true)
    const { result } = mounted({ providerId: "anthropic" })
    await waitFor(() => expect(result.current.keyOk).toBe(true))
    expect(result.current.plan).toBeNull()
  })

  it("uses a CCSwitch relay before a default Anthropic account", async () => {
    withSettings({
      activeProviderId: "ccswitch:claude:relay",
      apiKey: "relay-key",
      defaultAccountIds: { anthropic: "old-account" },
    })
    const { result } = mounted({ providerId: "anthropic" })
    expect(result.current.keyOk).toBe(true)
    await settle()
    expect(mGetDetail).not.toHaveBeenCalled()
  })

  it("is dropped at once when credentials become Agent-owned", async () => {
    mHasApiKey.mockResolvedValue(true)
    const { result, rerender } = renderHook(
      ({ providerId }: { providerId?: string | null }) => useCredentialStatus({ providerId }),
      { initialProps: {} as { providerId?: string | null } }
    )
    await waitFor(() => expect(result.current.keyOk).toBe(true))
    rerender({ providerId: null })
    expect(result.current.keyOk).toBeNull()
  })

  it("is unknown for Agent-owned credentials, without asking", async () => {
    const { result } = mounted({ providerId: null })
    await settle()
    expect(result.current.keyOk).toBeNull()
    expect(questionsAsked()).toBe(0)
  })
})

describe("a named account", () => {
  it("is checked with secret-free detail, and carries its plan", async () => {
    accountsExist("pro")
    const { result } = mounted({ providerId: "anthropic", providerAccountId: "selected-account" })
    expect(result.current.keyOk).toBeNull()
    await waitFor(() => expect(result.current).toEqual({ keyOk: true, plan: "pro" }))
    expect(mGetDetail).toHaveBeenCalledWith("anthropic", "selected-account")
  })

  it("is not replaced by a provider key when it is gone", async () => {
    withSettings({
      providerSettings: { anthropic: { apiKey: "other-account-key", enabled: true } },
    })
    const { result } = mounted({ providerId: "anthropic", providerAccountId: "missing-account" })
    await waitFor(() => expect(result.current.keyOk).toBe(false))
    expect(mGetDetail).toHaveBeenCalledWith("anthropic", "missing-account")
    expect(mHasApiKey).not.toHaveBeenCalled()
  })

  it("is unknown when the vault does not answer", async () => {
    mGetDetail.mockRejectedValue("vault locked")
    const { result } = mounted({ providerId: "codex", providerAccountId: "acc_1" })
    await waitFor(() => expect(mGetDetail).toHaveBeenCalled())
    await settle()
    expect(result.current).toEqual({ keyOk: null, plan: null })
  })

  it("is asked for again after a sign-in change and in another local profile", async () => {
    accountsExist()
    const { result } = mounted({ providerId: "codex", providerAccountId: "acc_1" })
    await waitFor(() => expect(result.current.keyOk).toBe(true))
    mGetDetail.mockResolvedValue(null)
    act(() => notifySubscriptionChanged())
    await waitFor(() => expect(result.current.keyOk).toBe(false))
    accountsExist()
    act(() => useAccountStore.setState({ unlockedAccountId: "local_acct_b" }))
    await waitFor(() => expect(result.current.keyOk).toBe(true))
  })
})

describe("the plan of the active Anthropic account", () => {
  beforeEach(() => signedInTo("anthropic"))

  it("follows the account", async () => {
    accountsExist("max")
    const { result } = mounted({ providerId: "anthropic" })
    await waitFor(() => expect(result.current).toEqual({ keyOk: true, plan: "max" }))
    accountsExist("team")
    act(() => notifySubscriptionChanged())
    await waitFor(() => expect(result.current.plan).toBe("team"))
  })

  it.each([
    ["the account has none", () => accountsExist()],
    ["the read fails", () => mGetDetail.mockRejectedValue(new Error("no local account"))],
  ])("is empty when %s, and the login still counts", async (_case, arrange) => {
    arrange()
    const { result } = mounted({ providerId: "anthropic" })
    await waitFor(() => expect(mGetDetail).toHaveBeenCalled())
    await settle()
    expect(result.current).toEqual({ keyOk: true, plan: null })
  })
})

describe("a gateway", () => {
  it("prefers a manual key over an unpinned default OAuth account", async () => {
    withSettings({
      defaultAccountIds: { anthropic: "oauth-account" },
      providerSettings: { anthropic: { apiKey: "manual-key", enabled: true } },
    })
    const { result } = mounted({ providerId: "anthropic", gateway: true })
    expect(result.current.keyOk).toBe(true)
    await settle()
    expect(mGetDetail).not.toHaveBeenCalled()
  })

  it("cannot use the desktop's Anthropic login", async () => {
    mHasOauthBearer.mockResolvedValue(true)
    signedInTo("anthropic")
    const { result } = mounted({ providerId: "anthropic", gateway: true })
    await settle()
    expect(result.current.keyOk).toBe(false)
  })
})
