import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"
import type { ProviderSignIns } from "@/lib/ai/model-options"
import { useSettingsStore } from "@/stores/settings"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"

jest.mock("@/lib/subscription/core/provider-registry", () => ({
  ...jest.requireActual("@/lib/subscription/core/provider-registry"),
  // Plans come from provider plugins.
  getSubscriptionProvider: (id: string) =>
    id.startsWith("plan-")
      ? { id, billingMode: "subscription" }
      : id === "codex"
        ? { id, authMode: "codex-oauth" }
        : id === "anthropic"
          ? { id, authMode: "anthropic-oauth" }
          : undefined,
}))
let mockSignIns: ProviderSignIns = { accounts: {}, anthropicHost: null }
let mockSeesSignIns = true
jest.mock("@/lib/ai/provider-availability", () => ({
  ...jest.requireActual("@/lib/ai/provider-availability"),
  getProviderSignIns: () => mockSignIns,
  seesSignIns: () => mockSeesSignIns,
}))
let mockSealedKey: string | undefined
jest.mock("@/lib/host-secrets/provider-key-store", () => ({
  ...jest.requireActual("@/lib/host-secrets/provider-key-store"),
  hostProviderKey: (id: string) => (id === "groq" ? mockSealedKey : undefined),
}))
const mockDispatch = jest.fn()
jest.mock("@/lib/diagnostics/bus", () => ({
  dispatchHostDiagnostic: (diagnostic: { code: string; meta?: { providerId?: string } }) =>
    mockDispatch(diagnostic.code, diagnostic.meta?.providerId),
}))

import {
  announceRefusedCredential,
  credentialOfSend,
  credentialState,
  isPlanPaid,
  recordCredentialVerdict,
  savedGatewayKey,
} from "./provider-credential"

const row = (providerId: string, patch: object = {}) => ({
  providerId,
  enabled: true,
  defaultModel: "m",
  apiKey: "sk",
  ...patch,
})
const settings = (patch: Partial<AppSettings> = {}) => patch as AppSettings
const keyed = (id: string, patch?: object) =>
  settings({ providerSettings: { [id]: row(id, patch) } as AppSettings["providerSettings"] })
const RELAY = { activeProviderId: "ccswitch:claude:x", apiKey: "relay-key" }

beforeEach(() => {
  mockSignIns = { accounts: { anthropic: true, codex: true }, anthropicHost: true }
  mockSeesSignIns = true
  mockSealedKey = undefined
  mockDispatch.mockClear()
  useRefusedSignInStore.getState().forget()
})

describe("isPlanPaid", () => {
  const named = { session: { id: "s", providerOverride: "codex", accountId: "a" } as ChatSession }

  it("counts a declared plan and a ChatGPT sign-in, never a key", () => {
    expect(isPlanPaid(settings(), "plan-a")).toBe(true)
    expect(isPlanPaid(settings(), "codex")).toBe(true)
    expect(isPlanPaid(settings(), "openai")).toBe(false)
  })

  it("counts a Claude sign-in only where Claude Code runs the turn", () => {
    expect(isPlanPaid(settings(), "anthropic")).toBe(true)
    // Claude Code takes its sign-in before a saved key.
    expect(isPlanPaid(keyed("anthropic"), "anthropic")).toBe(true)
    const character = { providerId: "anthropic", accountIdOverride: "a" } as Character
    expect(isPlanPaid(settings(), "anthropic", { character, engine: "ai-sdk" })).toBe(false)
  })

  it("puts a CC Switch relay before the active Claude account, and a chosen one before both", () => {
    expect(isPlanPaid(settings(RELAY), "anthropic")).toBe(false)
    const session = { id: "s", providerOverride: "anthropic", accountId: "a" } as ChatSession
    expect(isPlanPaid(settings(RELAY), "anthropic", { session })).toBe(true)
  })

  it("puts a saved key before every account but the one that the turn names", () => {
    expect(isPlanPaid(keyed("codex"), "codex")).toBe(false)
    expect(isPlanPaid({ ...keyed("codex"), defaultAccountIds: { codex: "a" } }, "codex")).toBe(
      false
    )
    expect(isPlanPaid(keyed("codex"), "codex", named)).toBe(true)
  })

  it("needs an account, active or named, once the device has answered", () => {
    mockSignIns = { accounts: { codex: false, anthropic: false }, anthropicHost: false }
    expect(isPlanPaid(settings(), "codex")).toBe(false)
    expect(isPlanPaid(settings(), "anthropic")).toBe(false)
    expect(isPlanPaid(settings(), "codex", named)).toBe(true)
    expect(isPlanPaid(settings({ defaultAccountIds: { codex: "a" } }), "codex")).toBe(true)
    mockSignIns = { accounts: {}, complete: true, anthropicHost: false }
    expect(isPlanPaid(settings(), "codex")).toBe(false)
  })

  it("takes an unanswered account for a plan unless a key is saved", () => {
    mockSignIns = { accounts: {}, anthropicHost: null }
    expect(isPlanPaid(settings(), "codex")).toBe(true)
    expect(isPlanPaid(settings(), "anthropic")).toBe(true)
    expect(isPlanPaid(keyed("anthropic"), "anthropic")).toBe(false)
  })
})

describe("credentialOfSend", () => {
  const execution = (runtimeAdapter: string, kind = "direct") =>
    ({ runtimeAdapter, route: { kind } }) as never

  it("names the key the engine sends", () => {
    const env = { ANTHROPIC_API_KEY: "env-key" }
    const providerCredentials = { apiKey: "row-key" }
    expect(credentialOfSend({ env, providerCredentials, execution: execution("ai-sdk") })).toEqual({
      key: "row-key",
    })
    expect(
      credentialOfSend({ env, providerCredentials, execution: execution("claude-agent-sdk") })
    ).toEqual({ key: "env-key" })
  })

  it("names no key for an account, and nothing for a gateway turn", () => {
    expect(
      credentialOfSend({
        env: { CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" },
        execution: execution("claude-agent-sdk"),
      })
    ).toEqual({})
    expect(credentialOfSend({ providerCredentials: { apiKey: "token", account: true } })).toEqual(
      {}
    )
    expect(
      credentialOfSend({
        env: { ANTHROPIC_API_KEY: "t" },
        execution: execution("ai-sdk", "gateway"),
      })
    ).toBeUndefined()
  })
})

describe("a refused credential", () => {
  /** The store as far as a verdict needs it: the patch runs on the row that is stored. */
  function store(initial: AppSettings) {
    const write = (list: "providerSettings" | "customProviders") =>
      jest.fn(async (id: string, patch: (stored: object) => object | null) => {
        const { settings: current } = useSettingsStore.getState()
        if (list === "customProviders") {
          const customProviders = current!.customProviders!.map((one) =>
            one.id === id ? { ...one, ...patch(one) } : one
          )
          useSettingsStore.setState({ settings: { ...current!, customProviders } })
        } else {
          const stored = current!.providerSettings![id]!
          const providerSettings = {
            ...current!.providerSettings,
            [id]: { ...stored, ...patch(stored) },
          }
          useSettingsStore.setState({ settings: { ...current!, providerSettings } })
        }
      })
    const setProviderConfig = write("providerSettings")
    const updateCustomProvider = write("customProviders")
    useSettingsStore.setState({
      settings: initial,
      setProviderConfig,
      updateCustomProvider,
    } as never)
    const refused = (id: string) =>
      credentialState(useSettingsStore.getState().settings!, id, { engine: "ai-sdk" }).refused
    return { setProviderConfig, updateCustomProvider, refused }
  }

  it("is kept with a saved key, told once, and gone when the key works or changes", async () => {
    const { setProviderConfig, refused } = store(keyed("openai"))
    await recordCredentialVerdict("openai", { key: "sk" }, { refused: true, error: "invalid key" })
    await recordCredentialVerdict("openai", { key: "sk" }, { refused: true })
    expect(refused("openai")).toBe(true)
    expect(setProviderConfig).toHaveBeenCalledTimes(1)
    expect(mockDispatch.mock.calls).toEqual([["credentialRefused", "openai"]])

    const { settings: marked } = useSettingsStore.getState()
    useSettingsStore.setState({
      settings: {
        ...marked!,
        providerSettings: { openai: { ...marked!.providerSettings!.openai!, apiKey: "sk-new" } },
      },
    })
    expect(refused("openai")).toBe(false)
    useSettingsStore.setState({ settings: marked! })
    await recordCredentialVerdict("openai", { key: "sk" }, { refused: false })
    expect(refused("openai")).toBe(false)

    // Refused anew is news again.
    await recordCredentialVerdict("openai", { key: "sk" }, { refused: true })
    expect(mockDispatch).toHaveBeenCalledTimes(2)
  })

  it("leaves the other keys of a pool in use", async () => {
    const { refused } = store(
      keyed("openai", { apiKey: "", apiKeys: ["a", "b"], apiKeyRotationEnabled: true })
    )
    await recordCredentialVerdict("openai", { key: "a" }, { refused: true })
    expect(refused("openai")).toBe(false)
    await recordCredentialVerdict("openai", { key: "b" }, { refused: true })
    expect(refused("openai")).toBe(true)
  })

  it("is kept on a custom provider's own row", async () => {
    const { updateCustomProvider, refused } = store(
      settings({
        customProviders: [row("mine", { id: "mine" })] as unknown as AppSettings["customProviders"],
      })
    )
    await recordCredentialVerdict("mine", { key: "sk" }, { refused: true })
    expect(updateCustomProvider).toHaveBeenCalledTimes(1)
    expect(refused("mine")).toBe(true)
  })

  it("does not touch a saved key when an account was refused, and the other way round", async () => {
    const { setProviderConfig } = store(keyed("codex"))
    await recordCredentialVerdict("codex", {}, { refused: true })
    const session = { id: "s", providerOverride: "codex", accountId: "a" } as ChatSession
    const current = useSettingsStore.getState().settings!
    expect(setProviderConfig).not.toHaveBeenCalled()
    expect(credentialState(current, "codex").refused).toBe(false)
    expect(credentialState(current, "codex", { session })).toEqual({ plan: true, refused: true })
    await recordCredentialVerdict("codex", {}, { refused: false })
    expect(credentialState(current, "codex", { session }).refused).toBe(false)
  })

  it("knows a relay's and a sealed key by themselves, so another one starts clean", async () => {
    store(settings(RELAY))
    await recordCredentialVerdict("anthropic", { key: "relay-key" }, { refused: true })
    expect(credentialState(settings(RELAY), "anthropic").refused).toBe(true)
    expect(credentialState(settings({ ...RELAY, apiKey: "next" }), "anthropic").refused).toBe(false)

    mockSealedKey = "sealed"
    await recordCredentialVerdict("groq", { key: "sealed" }, { refused: true })
    expect(credentialState(settings(), "groq").refused).toBe(true)
    mockSealedKey = "sealed-2"
    expect(credentialState(settings(), "groq").refused).toBe(false)
  })

  it("ends for a sign-in when the provider's address changes", async () => {
    const plugin = (baseURL: string) =>
      settings({
        customProviders: [
          row("mine", { id: "mine", apiKey: "", baseURL }),
        ] as unknown as AppSettings["customProviders"],
      })
    store(plugin("https://a.example"))
    await recordCredentialVerdict("mine", {}, { refused: true })
    expect(credentialState(plugin("https://a.example"), "mine").refused).toBe(true)
    expect(credentialState(plugin("https://b.example"), "mine").refused).toBe(false)
  })

  it("stays with a sign-in when only the provider's default model changes", async () => {
    const withModel = (defaultModel: string) =>
      settings({
        customProviders: [
          row("mine", { id: "mine", apiKey: "", baseURL: "https://a.example", defaultModel }),
        ] as unknown as AppSettings["customProviders"],
      })
    store(withModel("one"))
    await recordCredentialVerdict("mine", {}, { refused: true })
    expect(credentialState(withModel("two"), "mine").refused).toBe(true)
  })

  it("does not blame the key or the account that took over while a request was out", async () => {
    store(keyed("openai", { apiKey: "sk-new" }))
    await recordCredentialVerdict("openai", { key: "sk-old" }, { refused: true })
    store(settings({ providerSettings: {} }))
    await recordCredentialVerdict("anthropic", { key: "sk-removed" }, { refused: true })
    expect(credentialState(settings(), "anthropic")).toEqual({ plan: true, refused: false })
    expect(mockDispatch).not.toHaveBeenCalled()
  })

  it("is asked again after a while where nobody says that the Host signed in anew", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000)
    store(settings())
    await recordCredentialVerdict("codex", {}, { refused: true })
    now.mockReturnValue(1_000 + 60 * 60_000)
    expect(credentialState(settings(), "codex").refused).toBe(true)
    mockSeesSignIns = false
    expect(credentialState(settings(), "codex").refused).toBe(false)

    // Refused again: left alone again, and no news.
    await recordCredentialVerdict("codex", {}, { refused: true })
    expect(credentialState(settings(), "codex").refused).toBe(true)
    expect(mockDispatch).toHaveBeenCalledTimes(1)
    now.mockRestore()
  })

  it("is mentioned once more after a restart, when it is passed over", () => {
    announceRefusedCredential("after-restart")
    announceRefusedCredential("after-restart")
    expect(mockDispatch.mock.calls).toEqual([["credentialRefused", "after-restart"]])
  })
})

describe("savedGatewayKey", () => {
  const used = (over: object = {}) => ({ providerId: "openai", keyFingerprint: "…abcd", ...over })
  const saved = (extra: object = {}) => keyed("openai", { apiKey: "sk-abcd", ...extra })

  it("answers with the saved key only when the request carried it", () => {
    expect(savedGatewayKey(saved(), used())).toBe("sk-abcd")
    expect(savedGatewayKey(saved(), used({ keyFingerprint: "…wxyz" }))).toBeUndefined()
    expect(savedGatewayKey(saved(), used({ keyFingerprint: null }))).toBeUndefined()
    // The last characters of a short key are the key, so the gateway names none.
    expect(savedGatewayKey(saved({ apiKey: "sk" }), used({ keyFingerprint: "…" }))).toBe("sk")
  })

  it("leaves accounts and pooled keys to the gateway", () => {
    expect(savedGatewayKey(saved(), used({ subscriptionAccountId: "work" }))).toBeUndefined()
    const pool = saved({ apiKeys: ["sk-abcd"], apiKeyRotationEnabled: true })
    expect(savedGatewayKey(pool, used())).toBeUndefined()
    expect(savedGatewayKey(settings(), used({ providerId: "codex" }))).toBeUndefined()
    expect(savedGatewayKey(null, used())).toBeUndefined()
  })
})
