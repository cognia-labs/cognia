jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: { getState: jest.fn(() => ({ settings: { customProviders: [] } })) },
}))
// ADR-0028 — env-resolver unit tests. The transport layer is mocked so the
// tests run without a real Tauri host.

import {
  anthropicProviderKeyEnv,
  claudeCodeEndpointEnv,
  hasClaudeCodeKey,
  subscriptionAccountProviderFor,
  resolveAccountEnv,
  resolveAccountEnvForExternalRuntime,
  resolveAccountId,
  resolveProxyEnv,
} from "./account-environment"
import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"

jest.mock("@/lib/tauri", () => ({
  transport: {
    call: jest.fn(),
  },
}))

let standaloneRuntime = false
jest.mock("@/lib/runtime/standalone-mode", () => ({
  isStandaloneChatMode: () => standaloneRuntime,
}))

let hostProfile = "desktop"
jest.mock("@/lib/platform/capabilities", () => ({
  detectHostProfile: () => hostProfile,
}))

let unlockedAccountId: string | null = "local_acct_a"
/**
 * Makes the store read itself fail. `resolveAccountEnv` calls `getState()`
 * outside every try block, so this is the one fault that escapes it without
 * being wrapped — which is exactly what the external-runtime wrapper must NOT
 * swallow.
 */
let accountStoreThrows = false

jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: {
    getState: () => {
      if (accountStoreThrows) throw new TypeError("account store is not initialised")
      return { unlockedAccountId }
    },
  },
}))

import { transport } from "@/lib/tauri"
import { useSettingsStore } from "@/stores/settings/settings-store"

const mockCall = transport.call as jest.MockedFunction<typeof transport.call>

beforeEach(() => {
  jest
    .mocked(useSettingsStore.getState)
    .mockReturnValue({ settings: { customProviders: [] } } as never)
  mockCall.mockReset()
  unlockedAccountId = "local_acct_a"
  standaloneRuntime = false
  hostProfile = "desktop"
  accountStoreThrows = false
})

// Minimal-shape factories — only the fields the resolver reads. The full
// ChatSession / Character / AppSettings interfaces carry many other fields
// our resolver does not touch, so casting via `Partial<…> as …` keeps the
// fixtures terse without losing type safety on the field paths under test.
function chatSession(over: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "s",
    title: "test",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as ChatSession
}

function character(over: Partial<Character> = {}): Character {
  return {
    id: "c",
    name: "test",
    avatarColor: "oklch(0 0 0)",
    systemPrompt: "",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as Character
}

function settings(over: Partial<AppSettings> = {}): AppSettings {
  return {
    id: "singleton",
    alwaysAllowTools: [],
    builtinTools: {
      fileExtras: true,
      git: true,
      process: false,
      environment: true,
      shellAdvanced: false,
    },
    ...over,
  } as AppSettings
}

describe("resolveAccountId — precedence chain", () => {
  it("does not revive default subscription routing after selecting a CCSwitch API key", () => {
    const selected = settings({
      activeProviderId: "ccswitch:claude:native",
      apiKey: "key",
      defaultAccountIds: { anthropic: "old-account" },
    })
    expect(resolveAccountId("anthropic", null, null, selected)).toBeNull()
    expect(
      resolveAccountId("anthropic", chatSession({ accountId: "explicit" }), null, selected)
    ).toBe("explicit")
  })
  it("returns null when no layer sets it", () => {
    expect(resolveAccountId("anthropic", chatSession(), character(), settings())).toBeNull()
  })

  it("returns session.accountId when set", () => {
    expect(
      resolveAccountId(
        "anthropic",
        chatSession({ accountId: "s-acct" }),
        character({ accountIdOverride: "c-acct" }),
        settings({ defaultAccountIds: { anthropic: "app-acct" } })
      )
    ).toBe("s-acct")
  })

  it("falls through to character.accountIdOverride when session is unset", () => {
    expect(
      resolveAccountId(
        "anthropic",
        chatSession(),
        character({ accountIdOverride: "c-acct" }),
        settings({ defaultAccountIds: { anthropic: "app-acct" } })
      )
    ).toBe("c-acct")
  })

  it("uses the default account scoped to the current provider", () => {
    expect(
      resolveAccountId(
        "codex",
        chatSession(),
        character(),
        settings({ defaultAccountIds: { anthropic: "claude-acct", codex: "codex-acct" } })
      )
    ).toBe("codex-acct")
  })

  it("tolerates null/undefined inputs", () => {
    expect(resolveAccountId("anthropic", null, null, null)).toBeNull()
    expect(resolveAccountId("anthropic", undefined, undefined, undefined)).toBeNull()
  })

  it("ignores an explicit session or character accountId from a different subscription family", () => {
    const appSettings = settings({
      defaultAccountIds: { anthropic: "claude-default", codex: "codex-default" },
    })
    expect(
      resolveAccountId(
        "codex",
        chatSession({ providerOverride: "anthropic", accountId: "claude-pinned" }),
        character({ providerId: "anthropic", accountIdOverride: "claude-char" }),
        appSettings
      )
    ).toBe("codex-default")
  })
})

describe("resolveAccountEnv", () => {
  it("keeps an explicit account authoritative over a CCSwitch relay", async () => {
    jest.mocked(useSettingsStore.getState).mockReturnValue({
      settings: { activeProviderId: "ccswitch:claude:native", apiKey: "native-key" },
    } as never)
    mockCall.mockResolvedValueOnce([{ key: "CLAUDE_CODE_OAUTH_TOKEN", value: "selected" }])
    await expect(resolveAccountEnv("anthropic", "explicit")).resolves.toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "selected",
    })
    expect(mockCall).toHaveBeenCalledWith(
      "claude_env_for_account",
      expect.objectContaining({ accountId: "explicit" })
    )
  })
  it("uses the explicitly switched CCSwitch API key without requesting an OAuth account", async () => {
    jest.mocked(useSettingsStore.getState).mockReturnValue({
      settings: {
        activeProviderId: "ccswitch:claude:native",
        apiKey: "native-key",
        apiBaseUrl: "http://127.0.0.1:18994/a",
      },
    } as never)
    await expect(resolveAccountEnv("anthropic", null)).resolves.toMatchObject({
      ANTHROPIC_API_KEY: "native-key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:18994/a",
    })
    expect(mockCall).not.toHaveBeenCalled()
  })
  it("does not call a host-only command in browser standalone mode", async () => {
    standaloneRuntime = true

    await expect(resolveAccountEnv("anthropic", "abc")).resolves.toEqual({})
    expect(mockCall).not.toHaveBeenCalled()
  })

  it.each(["cloud-companion", "mobile-companion"])(
    "leaves a %s turn to the paired host's own account instead of calling client-local commands",
    async (profile) => {
      hostProfile = profile

      await expect(resolveAccountEnv("anthropic", null)).resolves.toEqual({})
      await expect(resolveAccountEnv("anthropic", "selected-account")).resolves.toEqual({})
      expect(mockCall).not.toHaveBeenCalled()
    }
  )

  it("still resolves the account on a desktop that drives a remote host", async () => {
    mockCall.mockResolvedValueOnce([{ key: "CLAUDE_CONFIG_DIR", value: "/synthetic/selected" }])

    await expect(resolveAccountEnv("anthropic", "selected-account")).resolves.toEqual({
      CLAUDE_CONFIG_DIR: "/synthetic/selected",
    })
    expect(mockCall).toHaveBeenCalledWith("claude_env_for_account", {
      provider: "anthropic",
      localAccountId: "local_acct_a",
      accountId: "selected-account",
    })
  })

  it("resolves an isolated env for the active account instead of reusing its cached projection", async () => {
    mockCall.mockResolvedValueOnce({
      activeAccountId: "active-account",
      env: [["CLAUDE_CODE_OAUTH_TOKEN", "stale-active-token"]],
    })
    mockCall.mockResolvedValueOnce([
      { key: "CLAUDE_CODE_OAUTH_TOKEN", value: "active-token" },
      { key: "CLAUDE_CONFIG_DIR", value: "/synthetic/local_acct_a/active-account" },
    ])

    await expect(resolveAccountEnv("anthropic", null)).resolves.toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "active-token",
      CLAUDE_CONFIG_DIR: "/synthetic/local_acct_a/active-account",
    })
    expect(mockCall).toHaveBeenCalledWith("subscription_get_active", {
      provider: "anthropic",
      localAccountId: "local_acct_a",
    })
    expect(mockCall).toHaveBeenCalledWith("claude_env_for_account", {
      provider: "anthropic",
      localAccountId: "local_acct_a",
      accountId: "active-account",
    })
  })

  it("stops before resolving the env if the local account changes during active lookup", async () => {
    mockCall.mockImplementationOnce(async () => {
      unlockedAccountId = "local_acct_b"
      return { activeAccountId: "active-account", env: [] }
    })
    await expect(resolveAccountEnv("anthropic", null)).rejects.toMatchObject({
      name: "SubscriptionAccountResolutionError",
      message: expect.stringContaining("local account changed"),
    })
    expect(mockCall).toHaveBeenCalledTimes(1)
  })

  it.each([null, "selected-account"])(
    "discards resolved credentials if the local account locks during env lookup (%s)",
    async (accountId) => {
      if (!accountId) {
        mockCall.mockResolvedValueOnce({ activeAccountId: "active-account", env: [] })
      }
      mockCall.mockImplementationOnce(async () => {
        unlockedAccountId = null
        return [{ key: "CLAUDE_CODE_OAUTH_TOKEN", value: "old-scope-token" }]
      })
      await expect(resolveAccountEnv("anthropic", accountId)).rejects.toMatchObject({
        name: "SubscriptionAccountResolutionError",
        accountId: accountId ?? "active-account",
        message: expect.stringContaining("local account changed"),
      })
    }
  )

  it("uses the Anthropic key saved with the provider when no account is active", async () => {
    jest.mocked(useSettingsStore.getState).mockReturnValue({
      settings: {
        customProviders: [],
        providerSettings: {
          anthropic: {
            providerId: "anthropic",
            enabled: true,
            apiKey: " sk-ant-key ",
            baseURL: "https://proxy.example/v1",
          },
        },
      },
    } as never)
    mockCall.mockResolvedValueOnce({ activeAccountId: undefined, env: [] })

    await expect(resolveAccountEnv("anthropic", null)).resolves.toEqual({
      ANTHROPIC_API_KEY: "sk-ant-key",
      ANTHROPIC_BASE_URL: "https://proxy.example",
    })
  })

  it("prefers an active account over the saved key", async () => {
    jest.mocked(useSettingsStore.getState).mockReturnValue({
      settings: {
        customProviders: [],
        providerSettings: { anthropic: { providerId: "anthropic", apiKey: "sk-ant-key" } },
      },
    } as never)
    mockCall
      .mockResolvedValueOnce({ activeAccountId: "active-account", env: [] })
      .mockResolvedValueOnce([{ key: "CLAUDE_CODE_OAUTH_TOKEN", value: "oauth" }])

    await expect(resolveAccountEnv("anthropic", null)).resolves.toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    })
  })

  it("fails actionably when the provider has no active account", async () => {
    mockCall.mockResolvedValueOnce({ activeAccountId: undefined, env: [] })

    await expect(resolveAccountEnv("anthropic", null)).rejects.toMatchObject({
      name: "SubscriptionAccountResolutionError",
      providerId: "anthropic",
      accountId: "",
    })
  })

  it("ignores account routing for non-subscription providers", async () => {
    await expect(resolveAccountEnv("openai", null)).resolves.toEqual({})
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("forwards provider + accountId via transport.call and returns the merged record", async () => {
    mockCall.mockResolvedValueOnce([
      { key: "CLAUDE_CODE_OAUTH_TOKEN", value: "oat-01" },
      { key: "CLAUDE_CONFIG_DIR", value: "/tmp/configs/abc" },
      { key: "ANTHROPIC_BASE_URL", value: "https://example.com" },
    ])
    const env = await resolveAccountEnv("anthropic", "abc")
    expect(mockCall).toHaveBeenCalledWith("claude_env_for_account", {
      provider: "anthropic",
      localAccountId: "local_acct_a",
      accountId: "abc",
    })
    expect(env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "oat-01",
      CLAUDE_CONFIG_DIR: "/tmp/configs/abc",
      ANTHROPIC_BASE_URL: "https://example.com",
    })
  })

  it("rejects an explicit account when no local account is unlocked", async () => {
    unlockedAccountId = null

    await expect(resolveAccountEnv("anthropic", "abc")).rejects.toMatchObject({
      name: "SubscriptionAccountResolutionError",
      accountId: "abc",
    })

    expect(mockCall).not.toHaveBeenCalled()
  })

  it("rejects an unknown explicit account instead of falling through", async () => {
    mockCall.mockResolvedValueOnce(null)
    await expect(resolveAccountEnv("anthropic", "ghost")).rejects.toMatchObject({
      name: "SubscriptionAccountResolutionError",
      providerId: "anthropic",
      accountId: "ghost",
    })
  })

  it("wraps vault failures instead of silently using a different credential", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    mockCall.mockRejectedValueOnce(new Error("vault load failed"))
    await expect(resolveAccountEnv("anthropic", "abc")).rejects.toMatchObject({
      name: "SubscriptionAccountResolutionError",
      cause: expect.any(Error),
    })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe("resolveAccountEnvForExternalRuntime", () => {
  it("returns the env when an account does resolve", async () => {
    // Not a skip. A turn whose tool surface collapses to `none` falls back to
    // the built-in lane after this point, and handing that fallback an empty
    // env when a good account existed would break a working send.
    mockCall.mockResolvedValueOnce([{ key: "CLAUDE_CODE_OAUTH_TOKEN", value: "oat-01" }])

    await expect(resolveAccountEnvForExternalRuntime("anthropic", "abc")).resolves.toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "oat-01",
    })
  })

  it("resolves empty instead of throwing when no account can be resolved", async () => {
    // The regression this exists for: an external agent brings its own
    // credentials, but `resolveSendOptions` resolves the account BEFORE the
    // send path picks a lane. A browser with no active Anthropic account could
    // not send one turn to a configured agent, and the error it showed named a
    // provider the turn was never going to use.
    mockCall.mockResolvedValueOnce({ activeAccountId: undefined, env: [] })

    await expect(resolveAccountEnvForExternalRuntime("anthropic", null)).resolves.toEqual({})
  })

  it("still resolves empty when the vault itself fails", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    mockCall.mockRejectedValueOnce(new Error("vault load failed"))

    // Wrapped as a SubscriptionAccountResolutionError by `resolveAccountEnv`,
    // so this arm is swallowed too — the agent authenticates itself either way.
    await expect(resolveAccountEnvForExternalRuntime("anthropic", "abc")).resolves.toEqual({})
    warn.mockRestore()
  })

  it("still throws for a failure that is not about account resolution", async () => {
    // Only the resolution error is downgraded. A transport fault would not
    // reach here — `resolveAccountEnv` wraps everything inside its try blocks —
    // but the store read that precedes them is not wrapped, and a broken store
    // is a programming error. Reporting it as "no credentials" would send the
    // turn on without them and blame the user's account setup.
    accountStoreThrows = true

    await expect(resolveAccountEnvForExternalRuntime("anthropic", "abc")).rejects.toThrow(TypeError)
  })
})

describe("resolveProxyEnv", () => {
  it("never lets renderer session data override the host proxy environment", async () => {
    await expect(resolveProxyEnv("session-x")).resolves.toEqual({})
    await expect(resolveProxyEnv(undefined)).resolves.toEqual({})
    expect(mockCall).not.toHaveBeenCalled()
  })
})

it("maps configured custom and plugin providers to distinct account families", () => {
  const customProviders = [
    {
      id: "custom-demo",
      customName: "Demo",
      baseURL: "https://example.com/v1",
      apiProtocol: "openai",
      customModels: ["model"],
      subscription: {},
    },
  ] as AppSettings["customProviders"]
  expect(subscriptionAccountProviderFor("custom-demo", customProviders)).toBe("custom-demo")
  expect(subscriptionAccountProviderFor("other-demo", customProviders)).toBeNull()
  expect(
    resolveAccountId(
      "custom-demo",
      null,
      null,
      settings({ customProviders, defaultAccountIds: { "custom-demo": "custom-account" } })
    )
  ).toBe("custom-account")
})

describe("anthropicProviderKeyEnv", () => {
  it("turns the saved key, endpoint and headers into Claude Code's env", () => {
    expect(
      anthropicProviderKeyEnv({
        providerSettings: {
          anthropic: {
            providerId: "anthropic",
            apiKey: "sk-ant-key",
            customHeaders: { "anthropic-beta": "context-1m-2025-08-07", "x-team": "a" },
          },
        },
      } as never)
    ).toEqual({
      ANTHROPIC_API_KEY: "sk-ant-key",
      ANTHROPIC_CUSTOM_HEADERS: "anthropic-beta: context-1m-2025-08-07\nx-team: a",
    })
  })

  it("rotates a pool the way a direct call does", () => {
    const env = (row: object) =>
      anthropicProviderKeyEnv({
        providerSettings: { anthropic: { providerId: "anthropic", ...row } },
      } as never)?.ANTHROPIC_API_KEY
    const pool = { apiKey: "FAKE-1", apiKeys: ["FAKE-1", "FAKE-2"], apiKeyRotationEnabled: true }
    expect(env({ ...pool, currentKeyIndex: 0 })).toBe("FAKE-2")
    expect(env({ ...pool, currentKeyIndex: 1 })).toBe("FAKE-1")
    // A pool alone is a key too, with rotation off as well.
    expect(env({ apiKeys: ["FAKE-1", "FAKE-2"] })).toBe("FAKE-1")
  })

  it("has nothing for a provider that is off or keyless", () => {
    expect(anthropicProviderKeyEnv(null)).toBeNull()
    expect(
      anthropicProviderKeyEnv({
        providerSettings: { anthropic: { providerId: "anthropic", apiKey: "   " } },
      } as never)
    ).toBeNull()
    expect(
      anthropicProviderKeyEnv({
        providerSettings: {
          anthropic: { providerId: "anthropic", apiKey: "sk-ant-key", enabled: false },
        },
      } as never)
    ).toBeNull()
  })
})

describe("claudeCodeEndpointEnv", () => {
  it("calls an Anthropic-protocol endpoint directly with its key and root", () => {
    expect(
      claudeCodeEndpointEnv({
        protocol: "anthropic",
        apiKey: "sk-relay",
        baseURL: "https://api.deepseek.com/anthropic",
        headers: { "x-relay": "1" },
      })
    ).toEqual({
      ANTHROPIC_API_KEY: "sk-relay",
      ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
      ANTHROPIC_CUSTOM_HEADERS: "x-relay: 1",
    })
  })

  it("leaves every other provider to the gateway", () => {
    expect(
      claudeCodeEndpointEnv({ protocol: "openai", apiKey: "sk", baseURL: "https://x.test/v1" })
    ).toBeNull()
    expect(claudeCodeEndpointEnv({ protocol: "anthropic", baseURL: "https://x.test" })).toBeNull()
    expect(claudeCodeEndpointEnv({ protocol: "anthropic", apiKey: "sk" })).toBeNull()
    expect(claudeCodeEndpointEnv(undefined)).toBeNull()
  })
})

describe("hasClaudeCodeKey", () => {
  it("counts the provider's saved key and an active CC Switch relay", () => {
    expect(
      hasClaudeCodeKey({
        providerSettings: { anthropic: { providerId: "anthropic", apiKey: "sk-ant-key" } },
      } as never)
    ).toBe(true)
    expect(
      hasClaudeCodeKey({
        activeProviderId: "ccswitch:claude:relay",
        apiKey: "sk-relay",
      } as never)
    ).toBe(true)
  })

  it("does not count a key Claude Code never receives", () => {
    // The top-level slot is a CC Switch relay's, and none is active.
    expect(hasClaudeCodeKey({ apiKey: "sk-legacy" } as never)).toBe(false)
    expect(hasClaudeCodeKey(null)).toBe(false)
  })

  it("reads the hydrated settings store when the caller passes no settings", () => {
    jest.mocked(useSettingsStore.getState).mockReturnValue({
      settings: { activeProviderId: "ccswitch:claude:relay", apiKey: "sk-relay" },
    } as never)
    expect(hasClaudeCodeKey()).toBe(true)
    jest
      .mocked(useSettingsStore.getState)
      .mockReturnValue({ settings: { customProviders: [] } } as never)
    expect(hasClaudeCodeKey()).toBe(false)
  })
})

describe("resolveAccountId external-agent marker resilience", () => {
  it("ignores cognia:external-agent markers on providerOverride/defaultProvider so pinned accountId is preserved", () => {
    const accountId = resolveAccountId(
      "anthropic",
      {
        id: "s-marked",
        title: "Marked",
        createdAt: 1,
        updatedAt: 1,
        accountId: "acct-claude-pro",
        providerOverride: "cognia:external-agent:codex",
      },
      null,
      { defaultProvider: "cognia:external-agent:pi-local" } as never
    )
    expect(accountId).toBe("acct-claude-pro")
  })
})
