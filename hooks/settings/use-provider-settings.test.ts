/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ApiTestResult } from "@cognia/provider-core/providers/api-test"
import type { UserProviderSettings } from "@cognia/provider-types"

interface SettingsLike {
  settings: {
    providerSettings: Record<string, Partial<UserProviderSettings>>
    customProviders: Array<{
      id: string
      baseURL: string
      apiKey?: string
      apiProtocol?: "openai" | "anthropic"
      defaultModel?: string
      customHeaders?: Record<string, string>
      customName?: string
      customModels?: string[]
      subscription?: Record<string, string>
    }>
    defaultProvider: string
  } | null
  providerUIPreferences: {
    selectedProviderId?: string
    categoryFilter?: string
    statusFilter?: "all" | "connected" | "error" | "not-configured"
  }
  setProviderUIPreferences: jest.Mock
  setProviderConfig: jest.Mock
  setDefaultProvider: jest.Mock
  updateCustomProvider: jest.Mock
  removeCustomProvider: jest.Mock
}

const settingsState: SettingsLike = {
  settings: {
    providerSettings: {
      openai: { apiKey: "k1", baseURL: "https://api.openai.com" },
    },
    customProviders: [{ id: "cp1", baseURL: "https://x", apiKey: "ck", apiProtocol: "openai" }],
    defaultProvider: "openai",
  },
  providerUIPreferences: {
    selectedProviderId: "openai",
    categoryFilter: "local",
    statusFilter: "connected",
  },
  setProviderUIPreferences: jest.fn().mockResolvedValue(undefined),
  setProviderConfig: jest.fn().mockResolvedValue(undefined),
  setDefaultProvider: jest.fn().mockResolvedValue(undefined),
  updateCustomProvider: jest.fn().mockResolvedValue(undefined),
  removeCustomProvider: jest.fn().mockResolvedValue(undefined),
}

const providerEditsSettled = jest.fn(async () => {})

/** Like the store: a patch that is a function gets the row as it is, and null writes nothing. */
function onRow(write: jest.Mock, rowOf: (id: string) => unknown) {
  return async (id: string, patch: unknown) => {
    const fields = typeof patch === "function" ? patch(rowOf(id)) : patch
    if (fields !== null) await write(id, fields)
  }
}

const mockStore = () => ({
  ...settingsState,
  providerEditsSettled,
  setProviderConfig: setProviderConfigOnRow,
  updateCustomProvider: updateCustomProviderOnRow,
})
const setProviderConfigOnRow = onRow(
  settingsState.setProviderConfig,
  (id) => settingsState.settings?.providerSettings[id]
)
const updateCustomProviderOnRow = onRow(settingsState.updateCustomProvider, (id) =>
  settingsState.settings?.customProviders.find((provider) => provider.id === id)
)

jest.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign(
    <T>(selector: (s: ReturnType<typeof mockStore>) => T): T => selector(mockStore()),
    { getState: () => mockStore() }
  ),
}))

const testProviderConnection = jest.fn<Promise<ApiTestResult>, [string, string, string?]>()
const testCustomProviderConnectionByProtocol = jest.fn<
  Promise<ApiTestResult>,
  [string, string, string, string?, Record<string, string>?, string?]
>()

jest.mock("@cognia/provider-core/providers/api-test", () => ({
  testProviderConnection: (...args: unknown[]) =>
    testProviderConnection(...(args as [string, string, string?])),
  testCustomProviderConnectionByProtocol: (...args: unknown[]) =>
    testCustomProviderConnectionByProtocol(
      ...(args as [string, string, string, string?, Record<string, string>?, string?])
    ),
}))

const testAndDiscoverBedrock = jest.fn()
jest.mock("@/lib/ai/providers/bedrock-connection", () => ({
  testAndDiscoverBedrock: (...args: unknown[]) => testAndDiscoverBedrock(...args),
}))

const discoverLocalProviderModels = jest.fn()
jest.mock("@cognia/provider-core/providers/model-discovery", () => ({
  discoverLocalProviderModels: (...args: unknown[]) =>
    discoverLocalProviderModels(...(args as [string, string?])),
}))

const subscriptionCredential = jest.fn()
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  resolveSubscriptionProviderCredential: (...args: unknown[]) => subscriptionCredential(...args),
}))
const verdict = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/ai/routing/provider-credential", () => ({
  recordCredentialVerdict: (...args: unknown[]) => verdict(...args),
}))
jest.mock("@/lib/share/hash", () => ({
  sha256Hex: async (value: string) =>
    jest
      .requireActual<typeof import("node:crypto")>("node:crypto")
      .createHash("sha256")
      .update(value)
      .digest("hex"),
}))
import { notifySubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { getBuiltInProviderReadiness } from "@cognia/provider-core/providers/readiness"

const mockHostRoute = jest.fn(() => false)
const hostProbe = jest
  .fn()
  .mockResolvedValue({ success: true, outcome: "verified", authoritative: true })
jest.mock("@/lib/ai/host-llm-client", () => ({ shouldUseHostLlmClient: () => mockHostRoute() }))
jest.mock("@/lib/ai/providers/host-connection", () => ({
  testHostProviderConnection: (...args: unknown[]) => hostProbe(...args),
}))

import { buildProviderVerificationFingerprint } from "@cognia/provider-core/providers/completeness"
import { useProviderSettings } from "./use-provider-settings"

beforeEach(() => {
  jest.clearAllMocks()
  mockHostRoute.mockReturnValue(false)
  subscriptionCredential.mockReset()
  discoverLocalProviderModels.mockReset()
  // Reset store fixture between tests
  settingsState.settings = {
    providerSettings: {
      openai: { apiKey: "k1", baseURL: "https://api.openai.com" },
    },
    customProviders: [{ id: "cp1", baseURL: "https://x", apiKey: "ck", apiProtocol: "openai" }],
    defaultProvider: "openai",
  }
})

describe("useProviderSettings — derived data", () => {
  it("exposes settings + UI prefs from the store", () => {
    const { result } = renderHook(() => useProviderSettings())
    expect(result.current.providerSettings.openai).toEqual({
      apiKey: "k1",
      baseURL: "https://api.openai.com",
    })
    expect(result.current.customProviders.cp1).toBeDefined()
    expect(result.current.defaultProvider).toBe("openai")
    expect(result.current.uiPreferences).toEqual({
      selectedProviderId: "openai",
      categoryFilter: "local",
      statusFilter: "connected",
    })
    expect(result.current.visibleCustomProviderIds).toEqual(["cp1"])
  })

  it("falls back to empty defaults when settings is null", () => {
    settingsState.settings = null
    const { result } = renderHook(() => useProviderSettings())
    expect(result.current.providerSettings).toEqual({})
    expect(result.current.customProviders).toEqual({})
    expect(result.current.defaultProvider).toBe("")
    expect(result.current.visibleCustomProviderIds).toEqual([])
  })

  it("returns filteredProviders sorted alphabetically by name", () => {
    const { result } = renderHook(() => useProviderSettings())
    const names = result.current.filteredProviders.map(([, p]) => p.name)
    const sorted = [...names].sort((a, b) => a.localeCompare(b))
    expect(names).toEqual(sorted)
  })

  it("restores selectedProviderId from persisted UI preferences", () => {
    const { result } = renderHook(() => useProviderSettings())
    expect(result.current.selectedProviderId).toBe("openai")
  })

  it("setSelectedProviderId persists the selection", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.setSelectedProviderId("anthropic")
    })
    expect(settingsState.setProviderUIPreferences).toHaveBeenCalledWith({
      selectedProviderId: "anthropic",
    })
  })
})

describe("useProviderSettings — mutations delegate to store", () => {
  it("updateProviderSettings calls setProviderConfig", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.updateProviderSettings("openai", { apiKey: "new" })
    })
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith("openai", { apiKey: "new" })
  })

  it("updateCustomProvider merges in the store, not from its own render", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.updateCustomProvider("cp1", { apiKey: "new" })
    })
    expect(settingsState.updateCustomProvider).toHaveBeenCalledWith("cp1", { apiKey: "new" })
  })

  it("removeCustomProvider delegates", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.removeCustomProvider("cp1")
    })
    expect(settingsState.removeCustomProvider).toHaveBeenCalledWith("cp1")
  })

  it("setDefaultProvider delegates", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.setDefaultProvider("anthropic")
    })
    expect(settingsState.setDefaultProvider).toHaveBeenCalledWith("anthropic")
  })
})

describe("useProviderSettings — testProvider", () => {
  it("uses native Bedrock testing and persists account-aware discovered models", async () => {
    settingsState.settings!.providerSettings.bedrock = {
      providerId: "bedrock",
      enabled: true,
      defaultModel: "us.amazon.nova-lite-v1:0",
      bedrock: { authMode: "default-chain", region: "us-east-1" },
    }
    testAndDiscoverBedrock.mockResolvedValue({
      test: { success: true, outcome: "verified", message: "ok" },
      models: [{ id: "us.amazon.nova-lite-v1:0", name: "US Nova Lite" }],
    })
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      expect((await result.current.testProvider("bedrock"))?.success).toBe(true)
    })
    expect(testProviderConnection).not.toHaveBeenCalled()
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "bedrock",
      expect.objectContaining({
        discoveredModels: [{ id: "us.amazon.nova-lite-v1:0", name: "US Nova Lite" }],
        discoveredModelsLastFetched: expect.any(Number),
      })
    )
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "bedrock",
      expect.objectContaining({
        verificationStatus: "verified",
        lastVerifiedAt: expect.any(Number),
        healthStatus: "healthy",
      })
    )
  })

  it("returns null for unknown provider id without calling api-test", async () => {
    const { result } = renderHook(() => useProviderSettings())
    let ret: ApiTestResult | null = { success: true } as ApiTestResult
    await act(async () => {
      ret = await result.current.testProvider("missing")
    })
    expect(ret).toBeNull()
    expect(testProviderConnection).not.toHaveBeenCalled()
  })

  it("tests with the row's protocol override and default model", async () => {
    settingsState.settings!.providerSettings.openai = {
      ...settingsState.settings!.providerSettings.openai,
      apiProtocol: "anthropic",
      defaultModel: "relay-model",
    }
    testProviderConnection.mockResolvedValue({ success: true, message: "ok" } as ApiTestResult)
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.testProvider("openai")
    })
    expect(testProviderConnection).toHaveBeenCalledWith(
      "openai",
      expect.anything(),
      expect.anything(),
      undefined,
      { protocol: "anthropic", model: "relay-model" }
    )
  })

  // A format check (or a CORS-limited browser probe) proves nothing about the
  // connection, so it must not persist "verified".
  it("does not persist verified for a limited, non-authoritative pass", async () => {
    testProviderConnection.mockResolvedValue({
      success: true,
      message: "format ok",
      outcome: "limited",
      authoritative: false,
    } as ApiTestResult)
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.testProvider("openai")
    })
    expect(settingsState.setProviderConfig).not.toHaveBeenCalledWith(
      "openai",
      expect.objectContaining({ verificationStatus: "verified" })
    )
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "openai",
      expect.objectContaining({ verificationStatus: "unverified", healthStatus: "unknown" })
    )
  })

  it("stores success result, persists verification status, and clears testing flag", async () => {
    testProviderConnection.mockResolvedValue({
      success: true,
      message: "ok",
      outcome: "verified",
    } as ApiTestResult)
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      const r = await result.current.testProvider("openai")
      expect(r?.success).toBe(true)
    })
    expect(result.current.testResults.openai?.success).toBe(true)
    expect(result.current.testingProviders.openai).toBe(false)
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "openai",
      expect.objectContaining({
        verificationStatus: "verified",
        lastVerifiedAt: expect.any(Number),
        verificationMessage: "ok",
        healthStatus: "healthy",
      })
    )
  })

  it("persists discovered models for local providers after a successful test", async () => {
    settingsState.settings!.providerSettings.ollama = {
      providerId: "ollama",
      enabled: true,
      defaultModel: "llama3.2",
      baseURL: "http://localhost:11434",
    }
    testProviderConnection.mockResolvedValue({
      success: true,
      message: "ok",
      outcome: "verified",
    } as ApiTestResult)
    discoverLocalProviderModels.mockResolvedValue([
      { id: "llama3.2", name: "llama3.2" },
      { id: "qwen2.5", name: "qwen2.5" },
    ])

    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      const r = await result.current.testProvider("ollama")
      expect(r?.success).toBe(true)
    })

    // Discovery authenticates exactly like the probe that preceded it.
    expect(discoverLocalProviderModels).toHaveBeenCalledWith("ollama", "http://localhost:11434", {
      apiKey: undefined,
      customHeaders: undefined,
    })
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "ollama",
      expect.objectContaining({
        discoveredModels: [
          { id: "llama3.2", name: "llama3.2" },
          { id: "qwen2.5", name: "qwen2.5" },
        ],
        discoveredModelsLastFetched: expect.any(Number),
      })
    )
  })

  it("captures thrown errors as a failed ApiTestResult and persists verification status", async () => {
    testProviderConnection.mockRejectedValue(new Error("boom"))
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      const r = await result.current.testProvider("openai")
      expect(r?.success).toBe(false)
      expect(r?.message).toBe("boom")
    })
    expect(result.current.testResults.openai?.message).toBe("boom")
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "openai",
      expect.objectContaining({
        verificationStatus: "unverified",
        lastVerifiedAt: expect.any(Number),
        verificationMessage: "boom",
        healthStatus: "error",
      })
    )
  })

  it("stringifies non-Error throws", async () => {
    testProviderConnection.mockRejectedValue("opaque")
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      const r = await result.current.testProvider("openai")
      expect(r?.message).toBe("opaque")
    })
  })
})

describe("useProviderSettings — testCustomProvider", () => {
  it("returns null for unknown id", async () => {
    const { result } = renderHook(() => useProviderSettings())
    let ret: ApiTestResult | null = { success: true } as ApiTestResult
    await act(async () => {
      ret = await result.current.testCustomProvider("missing")
    })
    expect(ret).toBeNull()
    expect(testCustomProviderConnectionByProtocol).not.toHaveBeenCalled()
  })

  it("records success outcome, message, and persists verification status", async () => {
    testCustomProviderConnectionByProtocol.mockResolvedValue({
      success: true,
      message: "yay",
      outcome: "verified",
    } as ApiTestResult)
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.testCustomProvider("cp1")
    })
    expect(result.current.customTestResults.cp1).toBe("success")
    expect(result.current.customTestMessages.cp1).toBe("yay")
    expect(result.current.testingCustomProviders.cp1).toBe(false)
    expect(settingsState.updateCustomProvider).toHaveBeenCalledWith(
      "cp1",
      expect.objectContaining({
        verificationStatus: "verified",
        lastVerifiedAt: expect.any(Number),
        verificationMessage: "yay",
        healthStatus: "healthy",
      })
    )
  })

  it("records error outcome and persists verification status when ok=false", async () => {
    testCustomProviderConnectionByProtocol.mockResolvedValue({
      success: false,
      message: "nope",
      outcome: "failed",
    } as ApiTestResult)
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.testCustomProvider("cp1")
    })
    expect(result.current.customTestResults.cp1).toBe("error")
    expect(result.current.customTestMessages.cp1).toBe("nope")
    expect(settingsState.updateCustomProvider).toHaveBeenCalledWith(
      "cp1",
      expect.objectContaining({
        verificationStatus: "unverified",
        lastVerifiedAt: expect.any(Number),
        verificationMessage: "nope",
        healthStatus: "error",
      })
    )
  })

  it("captures thrown errors", async () => {
    testCustomProviderConnectionByProtocol.mockRejectedValue(new Error("crash"))
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      const r = await result.current.testCustomProvider("cp1")
      expect(r?.success).toBe(false)
      expect(r?.message).toBe("crash")
    })
    expect(result.current.customTestResults.cp1).toBe("error")
    expect(result.current.customTestMessages.cp1).toBe("crash")
  })

  it("stringifies non-Error throws", async () => {
    testCustomProviderConnectionByProtocol.mockRejectedValue("opaque-x")
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      const r = await result.current.testCustomProvider("cp1")
      expect(r?.message).toBe("opaque-x")
    })
    expect(result.current.customTestMessages.cp1).toBe("opaque-x")
  })

  it("defaults missing apiKey + apiProtocol when calling helper", async () => {
    settingsState.settings = {
      providerSettings: {},
      customProviders: [{ id: "bare", baseURL: "https://b" }],
      defaultProvider: "",
    }
    testCustomProviderConnectionByProtocol.mockResolvedValue({
      success: true,
      message: "ok",
      outcome: "verified",
    } as ApiTestResult)
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.testCustomProvider("bare")
    })
    expect(testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
      "https://b",
      "",
      "openai",
      undefined,
      undefined,
      "bare"
    )
  })

  it("forwards the custom provider's default model and static headers to the probe", async () => {
    settingsState.settings = {
      providerSettings: {},
      customProviders: [
        {
          id: "gw",
          baseURL: "https://gw.example/v1",
          apiKey: "k",
          apiProtocol: "openai",
          defaultModel: "gpt-x",
          customHeaders: { "x-tenant": "acme" },
        },
      ],
      defaultProvider: "",
    }
    testCustomProviderConnectionByProtocol.mockResolvedValue({
      success: true,
      message: "ok",
      outcome: "verified",
    } as ApiTestResult)
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.testCustomProvider("gw")
    })
    expect(testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
      "https://gw.example/v1",
      "k",
      "openai",
      "gpt-x",
      { "x-tenant": "acme" },
      "gw"
    )
  })
})

describe("what a test says about the credential it used", () => {
  beforeEach(() => verdict.mockClear())

  const test = async (result: ApiTestResult) => {
    testProviderConnection.mockResolvedValueOnce(result)
    const { result: hook } = renderHook(() => useProviderSettings())
    await act(() => hook.current.testProvider("openai"))
    return verdict.mock.calls
  }

  it("takes back a refusal when the key works", async () => {
    expect(await test({ success: true, message: "ok", authoritative: true })).toEqual([
      ["openai", { key: "k1" }, { refused: false }],
    ])
  })

  it("keeps a refusal the provider gave", async () => {
    const message = "API error: 401 — invalid api key"
    expect(await test({ success: false, message, authoritative: true })).toEqual([
      ["openai", { key: "k1" }, { refused: true, error: message }],
    ])
  })

  it.each([
    [{ success: false, message: "API error: 503" }],
    [{ success: true, message: "format only", authoritative: false, outcome: "limited" as const }],
  ])("learns nothing from %j", async (result) => {
    expect(await test(result)).toEqual([])
  })
})

describe("subscription credentials across readiness and connection testing", () => {
  beforeEach(() => {
    settingsState.settings!.providerSettings = { codex: { enabled: false, apiKey: "" } }
    subscriptionCredential.mockResolvedValue({
      apiKey: "vault-secret",
      baseURL: "https://relay.test",
      headers: { "X-Tenant": "team" },
    })
    testProviderConnection.mockResolvedValue({ success: true, message: "Connected" })
  })

  it("enables and tests a vault-only provider without persisting or exposing its secret in settings", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await waitFor(() =>
      expect(result.current.readinessProviderSettings?.codex.apiKey).toMatch(/^subscription:/)
    )
    const readiness = getBuiltInProviderReadiness(
      "codex",
      result.current.readinessProviderSettings?.codex
    )
    expect(readiness.eligibility.enable.allowed).toBe(true)
    expect(readiness.eligibility.testConnection.allowed).toBe(true)
    expect(result.current.readinessProviderSettings?.codex.enabled).toBe(false)
    expect(result.current.providerSettings.codex.apiKey).toBe("")
    await act(async () => {
      await result.current.testProvider("codex")
    })
    expect(testProviderConnection).toHaveBeenCalledWith(
      "codex",
      "vault-secret",
      "https://relay.test",
      { "X-Tenant": "team" },
      expect.objectContaining({})
    )
    expect(JSON.stringify(settingsState.setProviderConfig.mock.calls)).not.toContain("vault-secret")
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ verificationStatus: "verified" })
    )
  })

  it("revokes readiness and stale results promptly after the subscription account is removed", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await waitFor(() =>
      expect(result.current.readinessProviderSettings?.codex.apiKey).toMatch(/^subscription:/)
    )
    await act(async () => {
      await result.current.testProvider("codex")
    })
    subscriptionCredential.mockResolvedValue(null)
    await act(async () => {
      notifySubscriptionChanged()
    })
    await waitFor(() => expect(result.current.readinessProviderSettings?.codex.apiKey).toBe(""))
    expect(result.current.testResults.codex).toBeUndefined()
  })

  it("resolves current credentials again on Test rather than using the previous readiness projection", async () => {
    const { result } = renderHook(() => useProviderSettings())
    await waitFor(() =>
      expect(result.current.readinessProviderSettings?.codex.apiKey).toMatch(/^subscription:/)
    )
    subscriptionCredential.mockResolvedValue({
      apiKey: "rotated-secret",
      baseURL: "https://new.test",
    })
    await act(async () => {
      await result.current.testProvider("codex")
    })
    expect(testProviderConnection).toHaveBeenCalledWith(
      "codex",
      "rotated-secret",
      "https://new.test",
      undefined,
      expect.objectContaining({})
    )
    expect(JSON.stringify(settingsState.setProviderConfig.mock.calls)).not.toContain(
      "rotated-secret"
    )
  })
})

it("discards a connection result when the provider account changes during the request", async () => {
  settingsState.settings!.providerSettings = { codex: { enabled: true, apiKey: "" } }
  subscriptionCredential.mockResolvedValue({ apiKey: "old-token", baseURL: "https://old.test" })
  let finish!: (value: ApiTestResult) => void
  testProviderConnection.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const { result } = renderHook(() => useProviderSettings())
  await waitFor(() =>
    expect(result.current.readinessProviderSettings?.codex.apiKey).toMatch(/^subscription:/)
  )
  let pending!: Promise<ApiTestResult | null>
  await act(async () => {
    pending = result.current.testProvider("codex")
  })
  await waitFor(() => expect(finish).toBeDefined())
  await act(async () => {
    notifySubscriptionChanged()
    finish({ success: true, message: "old account succeeded" })
    await pending
  })
  expect(settingsState.setProviderConfig).not.toHaveBeenCalled()
  expect(result.current.testResults.codex).toBeUndefined()
})

it("offers readiness and connection tests before a subscription provider has any stored API settings", async () => {
  settingsState.settings!.providerSettings = {}
  subscriptionCredential.mockImplementation(async (id: string) =>
    id === "codex" ? { apiKey: "vault-only", baseURL: "https://account.test" } : null
  )
  testProviderConnection.mockResolvedValue({ success: true, message: "Connected" })
  const { result } = renderHook(() => useProviderSettings())
  await waitFor(() => expect(result.current.readinessProviderSettings?.codex.enabled).toBe(false))
  await act(async () => {
    await result.current.testProvider("codex")
  })
  expect(testProviderConnection).toHaveBeenCalledWith(
    "codex",
    "vault-only",
    "https://account.test",
    undefined,
    expect.objectContaining({})
  )
})

it("does not report subscription readiness when vault access fails", async () => {
  settingsState.settings!.providerSettings = { codex: { enabled: false, apiKey: "" } }
  subscriptionCredential.mockRejectedValue(new Error("locked"))
  const { result } = renderHook(() => useProviderSettings())
  await act(async () => {
    await Promise.resolve()
  })
  expect(result.current.readinessProviderSettings?.codex.apiKey).toBe("")
  await act(async () => {
    await result.current.testProvider("codex")
  })
  expect(result.current.testResults.codex?.success).toBe(false)
  expect(testProviderConnection).not.toHaveBeenCalled()
})

it("projects CommandCode vault readiness and tests without persisting the key", async () => {
  settingsState.settings!.providerSettings = { commandcode: { enabled: true, apiKey: "" } }
  subscriptionCredential.mockImplementation(async (id: string) =>
    id === "commandcode"
      ? { apiKey: "cmd-vault-secret", baseURL: "https://api.commandcode.ai/provider/v1" }
      : null
  )
  testProviderConnection.mockResolvedValue({ success: true, message: "Connected" })
  const { result } = renderHook(() => useProviderSettings())
  await waitFor(() =>
    expect(result.current.readinessProviderSettings?.commandcode.apiKey).toMatch(/^subscription:/)
  )
  expect(result.current.providerSettings.commandcode.apiKey).toBe("")
  await act(async () => {
    await result.current.testProvider("commandcode")
  })
  expect(testProviderConnection).toHaveBeenCalledWith(
    "commandcode",
    "cmd-vault-secret",
    "https://api.commandcode.ai/provider/v1",
    undefined,
    expect.objectContaining({})
  )
})

it("projects custom subscription readiness without leaking the vault credential into editing or persistence", async () => {
  settingsState.settings!.customProviders = [
    {
      id: "custom-vault",
      customName: "Custom Vault",
      baseURL: "https://custom.example/v1",
      apiProtocol: "anthropic",
      customModels: ["claude-test"],
      defaultModel: "claude-test",
      subscription: {},
    },
  ]
  subscriptionCredential.mockImplementation(async (id: string) =>
    id === "custom-vault"
      ? {
          apiKey: "vault-custom-secret",
          baseURL: "https://relay.example",
          headers: { "X-Tenant": "tenant" },
        }
      : null
  )
  testCustomProviderConnectionByProtocol.mockResolvedValue({
    success: true,
    message: "Connected",
    outcome: "verified",
  })
  const { result } = renderHook(() => useProviderSettings())
  await waitFor(() =>
    expect(result.current.readinessCustomProviders?.["custom-vault"].apiKey).toMatch(
      /^subscription:/
    )
  )
  expect(result.current.customProviders["custom-vault"].apiKey).toBeUndefined()
  await act(async () => {
    await result.current.testCustomProvider("custom-vault")
  })
  expect(testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
    "https://relay.example",
    "vault-custom-secret",
    "anthropic",
    "claude-test",
    { "X-Tenant": "tenant" },
    "custom-vault"
  )
  const saved = settingsState.updateCustomProvider.mock.calls.at(-1)?.[1]
  expect(saved.verificationStatus).toBe("verified")
  expect(saved).not.toHaveProperty("apiKey")
  expect(JSON.stringify(saved)).not.toContain("vault-custom-secret")
  // The fingerprint binds to the vault credential's identity, never the secret.
  const fingerprint = JSON.parse(saved.verificationFingerprint)
  expect(fingerprint.verificationContract).toBe("provider-connectivity-v4")
  expect(fingerprint.credential).toEqual(expect.any(String))
  expect(saved.verificationFingerprint).not.toBe(
    buildProviderVerificationFingerprint({
      ...settingsState.settings!.customProviders[0],
      apiKey: "vault-custom-secret",
    })
  )
})

it("discards custom subscription test results when its credential changes during the request", async () => {
  settingsState.settings!.customProviders = [
    {
      id: "custom-vault",
      customName: "Custom Vault",
      baseURL: "https://custom.example/v1",
      apiProtocol: "openai",
      customModels: ["model"],
      defaultModel: "model",
      subscription: {},
    },
  ]
  subscriptionCredential.mockImplementation(async (id: string) =>
    id === "custom-vault" ? { apiKey: "old-secret", baseURL: "https://custom.example/v1" } : null
  )
  let complete!: (result: ApiTestResult) => void
  testCustomProviderConnectionByProtocol.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve
      })
  )
  const { result } = renderHook(() => useProviderSettings())
  await waitFor(() =>
    expect(result.current.readinessCustomProviders?.["custom-vault"].apiKey).toMatch(
      /^subscription:/
    )
  )
  let pending!: Promise<ApiTestResult | null>
  await act(async () => {
    pending = result.current.testCustomProvider("custom-vault")
  })
  await waitFor(() => expect(testCustomProviderConnectionByProtocol).toHaveBeenCalled())
  subscriptionCredential.mockResolvedValue(null)
  act(() => notifySubscriptionChanged())
  await act(async () => {
    complete({ success: true, message: "Old success", outcome: "verified" })
    await pending
  })
  expect(settingsState.updateCustomProvider).not.toHaveBeenCalled()
  expect(result.current.customTestResults["custom-vault"]).toBeUndefined()
  expect(result.current.readinessCustomProviders?.["custom-vault"].apiKey).toBeUndefined()
})

it("discovers plugin providers dynamically and tests their declared protocol", async () => {
  const { registerPluginSubscriptionProvider, unregisterSubscriptionProvidersByPlugin } =
    await import("@/lib/subscription/core/provider-registry")
  subscriptionCredential.mockImplementation(async (id: string) =>
    id === "settings-test:vendor"
      ? { apiKey: "plugin-secret", baseURL: "https://plugin.example" }
      : null
  )
  testCustomProviderConnectionByProtocol.mockResolvedValue({
    success: true,
    message: "Connected",
    outcome: "verified",
  })
  const { result } = renderHook(() => useProviderSettings())
  expect(result.current.filteredProviders.some(([id]) => id === "settings-test:vendor")).toBe(false)
  try {
    act(() => {
      registerPluginSubscriptionProvider(
        {
          id: "vendor",
          name: "Plugin Vendor",
          baseUrl: "https://plugin.example",
          protocol: "anthropic",
          models: ["claude-test"],
        },
        "settings-test"
      )
    })
    await waitFor(() =>
      expect(result.current.filteredProviders.some(([id]) => id === "settings-test:vendor")).toBe(
        true
      )
    )
    await act(async () => {
      await result.current.testProvider("settings-test:vendor")
    })
    expect(testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
      "https://plugin.example",
      "plugin-secret",
      "anthropic",
      "claude-test",
      undefined,
      "settings-test:vendor"
    )
  } finally {
    act(() => {
      unregisterSubscriptionProvidersByPlugin("settings-test")
    })
  }
  await waitFor(() =>
    expect(result.current.filteredProviders.some(([id]) => id === "settings-test:vendor")).toBe(
      false
    )
  )
})

describe("subscription-only provider credential isolation", () => {
  const pluginId = "settings-subscription-only"
  const id = `${pluginId}:coding`

  async function register(subscriptionOnly = true) {
    const registry = await import("@/lib/subscription/core/provider-registry")
    registry.registerPluginSubscriptionProvider(
      {
        id: "coding",
        name: "Coding subscription",
        baseUrl: "https://subscription.example/coding/v1",
        protocol: "anthropic",
        models: ["coding-model"],
        billingMode: subscriptionOnly ? "subscription" : undefined,
      },
      pluginId
    )
    settingsState.settings!.providerSettings[id] = {
      enabled: true,
      defaultModel: "coding-model",
      apiKey: "stale-metered-key",
      apiKeys: ["stale-pooled-key"],
      apiKeyRotationEnabled: true,
      currentKeyIndex: 1,
      baseURL: "https://metered.example/v1",
      apiProtocol: "openai",
      apiFlavor: "responses",
      customHeaders: { Authorization: "Bearer stale-auth-header" },
    }
    return registry
  }

  it("retains manual credential precedence for legacy subscription definitions", async () => {
    const registry = await register(false)
    subscriptionCredential.mockResolvedValue({
      apiKey: "legacy-vault-secret",
      baseURL: "https://subscription.example/coding/v1",
    })
    testCustomProviderConnectionByProtocol.mockResolvedValue({
      success: true,
      message: "Connected",
    })
    try {
      const { result } = renderHook(() => useProviderSettings())
      await act(async () => {
        await result.current.testProvider(id)
      })
      // Rotation is on, so the next turn sends a pooled key; the test does too.
      expect(testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
        "https://metered.example/v1",
        "stale-pooled-key",
        "anthropic",
        "coding-model",
        { Authorization: "Bearer stale-auth-header" },
        id
      )
      expect(result.current.readinessProviderSettings?.[id].apiKey).toBe("stale-metered-key")
      expect(subscriptionCredential).not.toHaveBeenCalledWith(id, expect.anything())
    } finally {
      await act(async () => {
        registry.unregisterSubscriptionProvidersByPlugin(pluginId)
      })
    }
  })

  it("uses vault credentials despite stale manual keys, protocol, endpoint, and headers", async () => {
    const registry = await register()
    subscriptionCredential.mockImplementation(async (providerId: string) =>
      providerId === id
        ? {
            apiKey: "selected-account-secret",
            baseURL: "https://subscription.example/coding/v1",
            headers: { Authorization: "Bearer selected-account-secret" },
          }
        : null
    )
    testCustomProviderConnectionByProtocol.mockResolvedValue({
      success: true,
      message: "Connected",
    })
    try {
      const { result } = renderHook(() => useProviderSettings())
      expect(result.current.readinessProviderSettings?.[id].apiKey).toBe("")
      await waitFor(() =>
        expect(result.current.readinessProviderSettings?.[id].apiKey).toMatch(/^subscription:/)
      )
      expect(result.current.readinessProviderSettings?.[id]).toMatchObject({
        apiKeys: [],
        apiKeyRotationEnabled: false,
        currentKeyIndex: 0,
        baseURL: "https://subscription.example/coding/v1",
        apiProtocol: "anthropic",
      })
      expect(result.current.readinessProviderSettings?.[id].customHeaders).toBeUndefined()
      expect(JSON.stringify(result.current.readinessProviderSettings)).not.toContain(
        "selected-account-secret"
      )
      await act(async () => {
        await result.current.testProvider(id)
      })
      expect(testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
        "https://subscription.example/coding/v1",
        "selected-account-secret",
        "anthropic",
        "coding-model",
        { Authorization: "Bearer selected-account-secret" },
        id
      )
      expect(JSON.stringify(settingsState.setProviderConfig.mock.calls)).not.toContain(
        "selected-account-secret"
      )
      expect(result.current.providerSettings[id].apiKey).toBe("stale-metered-key")
    } finally {
      await act(async () => {
        registry.unregisterSubscriptionProvidersByPlugin(pluginId)
      })
    }
  })

  it.each(["missing", "locked"])(
    "does not use manual credentials when the vault is %s",
    async (state) => {
      const registry = await register()
      if (state === "locked") subscriptionCredential.mockRejectedValue(new Error("Vault locked"))
      else subscriptionCredential.mockResolvedValue(null)
      try {
        const { result } = renderHook(() => useProviderSettings())
        await act(async () => {
          await result.current.testProvider(id)
        })
        expect(result.current.readinessProviderSettings?.[id].apiKey).toBe("")
        expect(result.current.readinessProviderSettings?.[id].apiKeys).toEqual([])
        expect(
          getBuiltInProviderReadiness(id, result.current.readinessProviderSettings?.[id])
            .eligibility.enable.allowed
        ).toBe(false)
        expect(testCustomProviderConnectionByProtocol).not.toHaveBeenCalled()
        expect(testProviderConnection).not.toHaveBeenCalled()
      } finally {
        await act(async () => {
          registry.unregisterSubscriptionProvidersByPlugin(pluginId)
        })
      }
    }
  )

  it("revokes readiness and connection tests after unloading the plugin", async () => {
    const registry = await register()
    subscriptionCredential.mockResolvedValue({
      apiKey: "vault-secret",
      baseURL: "https://subscription.example/coding/v1",
    })
    const { result } = renderHook(() => useProviderSettings())
    try {
      await waitFor(() =>
        expect(result.current.readinessProviderSettings?.[id].apiKey).toMatch(/^subscription:/)
      )
      act(() => {
        registry.unregisterSubscriptionProvidersByPlugin(pluginId)
      })
      expect(result.current.readinessProviderSettings?.[id].apiKey).toBe("")
      await act(async () => {
        await result.current.testProvider(id)
      })
      expect(testCustomProviderConnectionByProtocol).not.toHaveBeenCalled()
      expect(testProviderConnection).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        registry.unregisterSubscriptionProvidersByPlugin(pluginId)
      })
    }
  })
})

it("keeps a successful result when persisting verification refreshes the store", async () => {
  testProviderConnection.mockResolvedValue({ success: true, message: "Connected" })
  const { result, rerender } = renderHook(() => useProviderSettings())
  settingsState.setProviderConfig.mockImplementationOnce(async (id, patch) => {
    settingsState.settings = {
      ...settingsState.settings!,
      providerSettings: {
        ...settingsState.settings!.providerSettings,
        [id]: { ...settingsState.settings!.providerSettings[id], ...patch },
      },
    }
    rerender()
  })
  let outcome: ApiTestResult | null = null
  await act(async () => {
    outcome = await result.current.testProvider("openai")
  })
  expect(outcome).toMatchObject({ success: true })
  expect(result.current.testResults.openai?.success).toBe(true)
})

it("keeps custom success when persisting verification refreshes the store", async () => {
  testCustomProviderConnectionByProtocol.mockResolvedValue({ success: true, message: "Connected" })
  const { result, rerender } = renderHook(() => useProviderSettings())
  settingsState.updateCustomProvider.mockImplementationOnce(async (_id, patch) => {
    const [row] = settingsState.settings!.customProviders
    settingsState.settings = {
      ...settingsState.settings!,
      customProviders: [{ ...row, ...patch }],
    }
    rerender()
  })
  let outcome: ApiTestResult | null = null
  await act(async () => {
    outcome = await result.current.testCustomProvider("cp1")
  })
  expect(outcome).toMatchObject({ success: true })
  expect(result.current.customTestResults.cp1).toBe("success")
})

it("does not reread vault credentials for unrelated settings changes", async () => {
  settingsState.settings!.providerSettings.codex = { enabled: true, apiKey: "" }
  subscriptionCredential.mockImplementation(async (id: string) =>
    id === "codex" ? { apiKey: "vault-secret", baseURL: "https://account.example" } : null
  )
  const { result, rerender } = renderHook(() => useProviderSettings())
  await waitFor(() =>
    expect(result.current.readinessProviderSettings?.codex.apiKey).toMatch(/^subscription:/)
  )
  subscriptionCredential.mockClear()
  settingsState.settings = Object.assign({}, settingsState.settings, { theme: "dark" })
  rerender()
  await act(async () => {
    await Promise.resolve()
  })
  expect(subscriptionCredential).not.toHaveBeenCalled()
  expect(result.current.readinessProviderSettings?.codex.apiKey).toMatch(/^subscription:/)

  settingsState.settings = Object.assign({}, settingsState.settings, {
    defaultAccountIds: { codex: "replacement-account" },
  })
  rerender()
  await waitFor(() =>
    expect(subscriptionCredential).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ defaultAccountIds: { codex: "replacement-account" } })
    )
  )
})

it("uses Host for paired provider Test without fetching from the browser", async () => {
  mockHostRoute.mockReturnValue(true)
  settingsState.settings!.providerSettings.openai.defaultModel = "gpt-5.6-luna"
  const { result } = renderHook(() => useProviderSettings())
  await act(async () => {
    await result.current.testProvider("openai")
  })
  expect(hostProbe).toHaveBeenCalledWith(
    "openai",
    expect.objectContaining({ apiKey: "k1", defaultModel: "gpt-5.6-luna" })
  )
  expect(testProviderConnection).not.toHaveBeenCalled()
  expect(testCustomProviderConnectionByProtocol).not.toHaveBeenCalled()
})
it("uses Host for paired custom provider Test", async () => {
  mockHostRoute.mockReturnValue(true)
  const { result } = renderHook(() => useProviderSettings())
  await act(async () => {
    await result.current.testCustomProvider("cp1")
  })
  expect(hostProbe).toHaveBeenCalledWith(
    "cp1",
    expect.objectContaining({ apiKey: "ck", protocol: "openai" })
  )
  expect(testCustomProviderConnectionByProtocol).not.toHaveBeenCalled()
})

it("does not persist a probe result into a different Host context", async () => {
  const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
    await import("@/lib/runtime/runtime-target-context")
  setActiveRuntimeTargetContext("account-one", "host-one")
  mockHostRoute.mockReturnValue(true)
  let settle!: (value: unknown) => void
  hostProbe.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        settle = resolve
      })
  )
  const { result } = renderHook(() => useProviderSettings())
  let pending!: ReturnType<typeof result.current.testProvider>
  await act(async () => {
    pending = result.current.testProvider("openai")
  })
  await waitFor(() => expect(hostProbe).toHaveBeenCalled())
  settingsState.setProviderConfig.mockClear()
  await act(async () => {
    setActiveRuntimeTargetContext("account-two", "host-two")
    settle({ success: true, outcome: "verified" })
    expect(await pending).toBeNull()
  })
  expect(settingsState.setProviderConfig).not.toHaveBeenCalled()
  clearActiveRuntimeTargetContext()
})

describe("a test and the row it was made for", () => {
  const region = (name: string) => ({
    providerId: "bedrock",
    enabled: true,
    defaultModel: "m",
    bedrock: { authMode: "default-chain" as const, region: name },
  })

  it("writes discovery and verification in one patch", async () => {
    settingsState.settings!.providerSettings.bedrock = region("us-east-1")
    testAndDiscoverBedrock.mockResolvedValue({
      test: { success: true, outcome: "verified", message: "ok" },
      models: [{ id: "us-only", name: "US" }],
    })
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await result.current.testProvider("bedrock")
    })
    expect(settingsState.setProviderConfig).toHaveBeenCalledTimes(1)
    expect(settingsState.setProviderConfig).toHaveBeenCalledWith(
      "bedrock",
      expect.objectContaining({
        discoveredModels: [{ id: "us-only", name: "US" }],
        verificationStatus: "verified",
      })
    )
  })

  it("does not store models listed by a region the row has left", async () => {
    settingsState.settings!.providerSettings.bedrock = region("us-east-1")
    let answer!: (value: unknown) => void
    testAndDiscoverBedrock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      const pending = result.current.testProvider("bedrock")
      await waitFor(() => expect(testAndDiscoverBedrock).toHaveBeenCalled())
      settingsState.settings!.providerSettings.bedrock = region("eu-west-1")
      answer({
        test: { success: true, outcome: "verified", message: "ok" },
        models: [{ id: "us-only", name: "US" }],
      })
      await expect(pending).resolves.toBeNull()
    })
    expect(settingsState.setProviderConfig).not.toHaveBeenCalled()
  })

  it("tests the custom provider as it is when its turn comes and writes only what it learned", async () => {
    testCustomProviderConnectionByProtocol.mockResolvedValue({ success: true, message: "ok" })
    const { result } = renderHook(() => useProviderSettings())
    // What a batch captured at its start; the row changes before its turn.
    const testFromTheFirstRender = result.current.testCustomProvider
    settingsState.settings!.customProviders = [
      { id: "cp1", baseURL: "https://moved", apiKey: "ck2", apiProtocol: "openai" },
    ]
    await act(async () => {
      await testFromTheFirstRender("cp1")
    })
    expect(testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
      "https://moved",
      "ck2",
      "openai",
      undefined,
      undefined,
      "cp1"
    )
    const [, patch] = settingsState.updateCustomProvider.mock.calls[0]
    expect(Object.keys(patch).sort()).toEqual([
      "healthStatus",
      "lastVerifiedAt",
      "verificationFingerprint",
      "verificationMessage",
      "verificationStatus",
    ])
  })

  it("waits for the edit that the same click saves", async () => {
    providerEditsSettled.mockImplementationOnce(async () => {
      settingsState.settings!.providerSettings.openai = {
        apiKey: "typed",
        baseURL: "https://api.openai.com",
      }
    })
    testProviderConnection.mockResolvedValue({ success: true, message: "ok" })
    const { result } = renderHook(() => useProviderSettings())
    await act(async () => {
      await expect(result.current.testProvider("openai")).resolves.toMatchObject({ success: true })
    })
    expect(testProviderConnection.mock.calls[0][1]).toBe("typed")
  })
})

describe("the account a subscription provider is signed in with", () => {
  const vault = async (id: string) =>
    id === "codex" ? { apiKey: "vault-secret", baseURL: "https://account.example" } : null
  const codexKey = (result: { current: ReturnType<typeof useProviderSettings> }) =>
    result.current.readinessProviderSettings?.codex?.apiKey

  beforeEach(() => {
    settingsState.settings!.providerSettings.codex = { enabled: true, apiKey: "" }
    subscriptionCredential.mockImplementation(vault)
  })

  it("stays shown while a provider edit asks the vault again", async () => {
    const seen: (string | undefined)[] = []
    const { result, rerender } = renderHook(() => {
      const value = useProviderSettings()
      seen.push(value.readinessProviderSettings?.codex?.apiKey)
      return value
    })
    await waitFor(() => expect(codexKey(result)).toMatch(/^subscription:/))
    const before = codexKey(result)
    seen.length = 0

    settingsState.settings = {
      ...settingsState.settings!,
      providerSettings: {
        ...settingsState.settings!.providerSettings,
        openai: { apiKey: "k2" },
        codex: { enabled: false, apiKey: "" },
      },
    }
    await act(async () => rerender())
    expect(new Set(seen)).toEqual(new Set([before]))
    // The rest of the row is the current one, not the one the vault was asked for.
    expect(result.current.readinessProviderSettings?.codex.enabled).toBe(false)
  })

  it("is not shown over a key the user typed", async () => {
    const { result, rerender } = renderHook(() => useProviderSettings())
    await waitFor(() => expect(codexKey(result)).toMatch(/^subscription:/))
    settingsState.settings = {
      ...settingsState.settings!,
      providerSettings: { codex: { enabled: true, apiKey: "typed" } },
    }
    rerender()
    expect(codexKey(result)).toBe("typed")
    await act(async () => {})
  })
})
