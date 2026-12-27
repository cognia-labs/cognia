import type { AppSettings } from "@cognia/agent-config-types"

import {
  resetRemoteHostKeysForTests,
  setRemoteHostKeyedProviders,
} from "@/lib/host-secrets/remote-host-keys"
import { resolveProviderAttemptOptions } from "@/lib/ai/providers/provider-attempt-options"
import { SubscriptionAccountResolutionError } from "@/lib/ai/agent/execution/account-environment"
import { useSettingsStore } from "@/stores/settings/settings-store"

import {
  configuredAddress,
  mayReceiveCredential,
  resolveDiagnosticConnection,
  sameOrigin,
  type ProviderDiagnosticConnectionDependencies,
} from "./connection"
import type { ProviderDiagnosticError } from "./error"

const mockCodexCredential = jest.fn()
jest.mock("@/lib/subscription/codex/chat-bridge", () => ({
  resolveCodexVaultCredential: (...args: unknown[]) => mockCodexCredential(...args),
}))

const settingsWith = (parts: Record<string, unknown>) => parts as unknown as AppSettings

const openai = (row: Record<string, unknown>) =>
  settingsWith({
    providerSettings: {
      openai: { providerId: "openai", enabled: true, defaultModel: "gpt-5.4", ...row },
    },
  })

/** Claude Code's environment, without asking the Host for it. */
const environment = (
  env: Record<string, string>
): Pick<ProviderDiagnosticConnectionDependencies, "resolveAccountEnv"> => ({
  resolveAccountEnv: async () => env,
})

async function codeOf(run: Promise<unknown>): Promise<string> {
  return run.then(
    () => "resolved",
    (error: ProviderDiagnosticError) => error.code
  )
}

beforeEach(() => {
  mockCodexCredential.mockReset().mockResolvedValue(null)
})
afterEach(() => resetRemoteHostKeysForTests())

describe("the connection of a chat", () => {
  it("is the key, address and headers the chat sends with", async () => {
    const settings = openai({
      apiKey: "sk-own",
      baseURL: "https://relay.example/v1",
      customHeaders: { "X-Team": "blue" },
      apiFlavor: "chat",
    })
    const chat = await resolveProviderAttemptOptions("openai", settings, null)

    const connection = await resolveDiagnosticConnection("openai", "chat", settings)

    expect(connection.credentials).toEqual(chat.providerCredentials)
    expect(connection.credentials).toEqual(
      expect.objectContaining({
        apiKey: "sk-own",
        baseURL: "https://relay.example/v1",
        headers: { "X-Team": "blue" },
      })
    )
    expect(connection.endpoint).toBe("https://relay.example/v1")
    expect(connection.defaultModel).toBe(chat.defaultModel)
  })

  it("uses the pool key that is next, and does not use up its turn", async () => {
    const settings = openai({
      apiKey: "sk-first",
      apiKeys: ["sk-first", "sk-second"],
      apiKeyRotationEnabled: true,
      apiKeyRotationStrategy: "round-robin",
      currentKeyIndex: 0,
    })
    const write = jest.spyOn(useSettingsStore.getState(), "setProviderConfig")

    const once = await resolveDiagnosticConnection("openai", "chat", settings)
    const again = await resolveDiagnosticConnection("openai", "chat", settings)

    expect(again.credentials.apiKey).toBe(once.credentials.apiKey)
    expect(write).not.toHaveBeenCalled()
    write.mockResolvedValue(undefined)
    const chat = await resolveProviderAttemptOptions("openai", settings, null)
    expect(once.credentials.apiKey).toBe(chat.providerCredentials?.apiKey)
    write.mockRestore()
  })

  it("signs in with the account a chat signs in with, and names the account", async () => {
    mockCodexCredential.mockImplementation(async (_provider: string, accountId: string | null) => ({
      apiKey: `token-of-${accountId ?? "active"}`,
      baseURL: "https://chatgpt.example/backend-api/codex",
    }))
    const settings = settingsWith({
      providerSettings: { codex: { providerId: "codex", enabled: true, apiKey: "sk-saved" } },
      defaultAccountIds: { codex: "acct-1" },
    })

    const connection = await resolveDiagnosticConnection("codex", "chat", settings)
    expect(connection.credentials.apiKey).toBe("token-of-acct-1")
    expect(connection.credentialFingerprint).toBe("credential:codex:account:acct-1")

    const active = await resolveDiagnosticConnection(
      "codex",
      "chat",
      // A cleared key field is stored blank, and is no key.
      settingsWith({
        providerSettings: { codex: { providerId: "codex", enabled: true, apiKey: "" } },
      }),
      { getActiveAccount: async () => ({ activeAccountId: "acct-2" }) }
    )
    expect(active.credentialFingerprint).toBe("credential:codex:account:acct-2")
  })

  it("follows Claude Code to a CC Switch relay, at the relay's address", async () => {
    const settings = settingsWith({
      providerSettings: {
        anthropic: { providerId: "anthropic", enabled: true, apiKey: "sk-ant-own" },
      },
    })
    const connection = await resolveDiagnosticConnection(
      "anthropic",
      "chat",
      settings,
      environment({
        ANTHROPIC_API_KEY: "sk-relay",
        ANTHROPIC_BASE_URL: "https://relay.example/anthropic",
      })
    )
    expect(connection.credentials.apiKey).toBe("sk-relay")
    expect(connection.endpoint).toBe("https://relay.example/anthropic")
  })

  it.each([
    ["the relay's address", "https://relay.example/anthropic", { "x-corp": "fake" }],
    ["another address", "https://corp.example/anthropic", undefined],
  ])("sends the relay the headers of a row at %s only", async (_name, baseURL, headers) => {
    const relay = { apiKey: "sk-relay", apiBaseUrl: "https://relay.example/anthropic" }
    const connection = await resolveDiagnosticConnection(
      "anthropic",
      "chat",
      settingsWith({
        ...relay,
        activeProviderId: "ccswitch:claude:relay",
        providerSettings: {
          anthropic: {
            providerId: "anthropic",
            enabled: true,
            defaultModel: "",
            apiKey: "sk-own",
            baseURL,
            customHeaders: { "x-corp": "fake" },
          },
        },
      }),
      environment({ ANTHROPIC_API_KEY: relay.apiKey, ANTHROPIC_BASE_URL: relay.apiBaseUrl })
    )
    expect(connection.credentials.headers).toEqual(headers)
  })

  it("says that a Claude account cannot be tested instead of testing the saved key", async () => {
    const settings = settingsWith({
      providerSettings: {
        anthropic: { providerId: "anthropic", enabled: true, apiKey: "sk-ant-own" },
      },
    })
    const account = environment({ CLAUDE_CODE_OAUTH_TOKEN: "oauth" })
    await expect(
      codeOf(resolveDiagnosticConnection("anthropic", "chat", settings, account))
    ).resolves.toBe("claude-account")

    const saved = await resolveDiagnosticConnection("anthropic", "saved", settings, account)
    expect(saved.credentials.apiKey).toBe("sk-ant-own")
  })

  it("reports a provider nobody is signed in to", async () => {
    await expect(
      codeOf(
        resolveDiagnosticConnection("anthropic", "chat", settingsWith({ providerSettings: {} }), {
          resolveAccountEnv: async () => {
            throw new SubscriptionAccountResolutionError("anthropic", "", "No active account")
          },
        })
      )
    ).resolves.toBe("not-configured")
    await expect(codeOf(resolveDiagnosticConnection("openai", "chat", openai({})))).resolves.toBe(
      "not-configured"
    )
  })

  it("does not call without a key when the paired Host holds it", async () => {
    setRemoteHostKeyedProviders("host-1", ["openai"])
    await expect(codeOf(resolveDiagnosticConnection("openai", "chat", openai({})))).resolves.toBe(
      "host-key"
    )
  })

  it("reaches a local engine where a chat reaches it, with nothing to sign in with", async () => {
    const connection = await resolveDiagnosticConnection(
      "ollama",
      "chat",
      settingsWith({
        providerSettings: {
          ollama: { providerId: "ollama", enabled: true, baseURL: "http://127.0.0.1:11434" },
        },
      })
    )
    expect(connection.endpoint).toBe("http://127.0.0.1:11434/v1")
    expect(connection.holdsSecret).toBe(false)
    expect(connection.credentialFingerprint).toBe("credential:ollama:none")
  })
})

describe("a key chosen by hand", () => {
  const pool = (apiKeys: string[]) => openai({ apiKey: "sk-saved", apiKeys })

  it("is the only key used, also for a custom provider", async () => {
    const chosen = await resolveDiagnosticConnection("openai", "pool:1", pool(["sk-a", "sk-b"]))
    expect(chosen.credentials.apiKey).toBe("sk-b")

    const custom = await resolveDiagnosticConnection(
      "my-relay",
      "pool:0",
      settingsWith({
        customProviders: [
          {
            id: "my-relay",
            name: "Relay",
            baseURL: "https://relay.example/v1",
            apiKey: "sk-main",
            apiKeys: ["sk-pool"],
            customModels: ["m"],
            defaultModel: "m",
          },
        ],
      })
    )
    expect(custom.credentials.apiKey).toBe("sk-pool")
    expect(custom.endpoint).toBe("https://relay.example/v1")
  })

  it("is named by the key and not by its place", async () => {
    const fingerprint = async (credentialId: string, keys: string[]) =>
      (await resolveDiagnosticConnection("openai", credentialId, pool(keys))).credentialFingerprint

    const before = await fingerprint("pool:0", ["sk-a", "sk-b"])
    expect(await fingerprint("pool:0", ["sk-replaced", "sk-b"])).not.toBe(before)
    expect(await fingerprint("pool:1", ["sk-b", "sk-a"])).toBe(before)
    expect(before).not.toContain("sk-a")
  })

  it("is refused when it is missing or blank", async () => {
    await expect(
      codeOf(resolveDiagnosticConnection("openai", "pool:4", pool(["sk-a"])))
    ).resolves.toBe("key-missing")
    await expect(
      codeOf(resolveDiagnosticConnection("openai", "saved", openai({ apiKey: "  " })))
    ).resolves.toBe("key-missing")
  })

  it("is refused when the provider signs in with its account anyway", async () => {
    await expect(
      codeOf(
        resolveDiagnosticConnection("openai", "saved", openai({ apiKey: "sk-saved" }), {
          resolveAttempt: async () => ({
            providerCredentials: { apiKey: "account-token", baseURL: "https://plan.example/v1" },
          }),
        })
      )
    ).resolves.toBe("key-not-used")
  })
})

describe("where a key may go", () => {
  it.each([
    ["https://api.openai.com/v1", "https://api.openai.com/other", true],
    ["https://api.openai.com/v1", "http://api.openai.com/v1", false],
    ["https://api.openai.com/v1", "https://api.openai.com:8443/v1", false],
    ["https://api.openai.com/v1", "https://api.openai.com.evil.example/v1", false],
    ["https://api.openai.com/v1", "not a url", false],
    [undefined, undefined, false],
  ])("%s and %s: %s", (left, right, expected) => {
    expect(sameOrigin(left, right)).toBe(expected)
  })

  it("is the address of the row, or the provider's own when the row has none", () => {
    const own = configuredAddress("openai", undefined)!
    expect(sameOrigin(own, "https://api.openai.com")).toBe(true)

    const official = openai({ apiKey: "sk-own" })
    expect(mayReceiveCredential("openai", official, "https://relay.example/v1")).toBe(false)
    expect(mayReceiveCredential("openai", official, "https://api.openai.com/v1")).toBe(true)

    const relayed = openai({ apiKey: "sk-relay", baseURL: "https://relay.example/v1" })
    expect(mayReceiveCredential("openai", relayed, "https://relay.example/v2")).toBe(true)
    expect(mayReceiveCredential("openai", relayed, "https://api.openai.com/v1")).toBe(false)
  })

  it("covers a key in a header or a pool, and an account", () => {
    const elsewhere = "https://elsewhere.example/v1"
    expect(
      mayReceiveCredential("openai", openai({ customHeaders: { Authorization: "x" } }), elsewhere)
    ).toBe(false)
    expect(mayReceiveCredential("openai", openai({ apiKeys: ["sk-a"] }), elsewhere)).toBe(false)
    expect(mayReceiveCredential("codex", settingsWith({ providerSettings: {} }), elsewhere)).toBe(
      false
    )
    expect(mayReceiveCredential("openai", openai({ apiKey: "" }), elsewhere)).toBe(true)
  })
})
