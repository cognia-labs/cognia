import { buildProviderRegistration, canSwitchProvider, ccswitchProviderRefId } from "./provider"
import { ANTHROPIC_FALLBACK_MODEL_ID } from "@cognia/provider-types/built-in-provider-catalog"
import { getActiveCredential } from "@cognia/provider-core/providers/completeness"
import type { CcswitchProvider } from "@/types/ccswitch"

function provider(overrides: Partial<CcswitchProvider>): CcswitchProvider {
  return {
    id: "p1",
    kind: "claude",
    name: "Anthropic Official",
    apiKey: "sk-ant-x",
    baseUrl: "https://api.anthropic.com",
    ...overrides,
  }
}

describe("ccswitchProviderRefId", () => {
  it("prefixes the id", () => {
    expect(ccswitchProviderRefId(provider({ id: "abc" }))).toBe("ccswitch:claude:abc")
  })
})

describe("buildProviderRegistration", () => {
  const kimi = (): CcswitchProvider =>
    provider({
      id: "kimi",
      name: "Kimi",
      kind: "claude",
      apiKey: "sk-moon",
      baseUrl: "https://api.moonshot.cn/anthropic",
      model: "kimi-k2-0905",
      opusModel: "kimi-k2-thinking",
      sonnetModel: "kimi-k2-0905",
      haikuModel: "kimi-k2-turbo",
      smallFastModel: "kimi-k2-turbo",
      customHeaders: { "anthropic-beta": "context-1m-2025-08-07" },
    })

  it("registers the relay's tier models under the anthropic provider", () => {
    const reg = buildProviderRegistration(kimi(), undefined)
    expect(reg).not.toBeNull()
    const a = reg!.anthropic
    expect(a.enabled).toBe(true)
    expect(a.apiKey).toBe("sk-moon")
    expect(a.baseURL).toBe("https://api.moonshot.cn/anthropic")
    expect(a.customHeaders).toEqual(kimi().customHeaders)
    // Deduped by id, priority order preserved (opus, sonnet(dupe id dropped),
    // haiku, small-fast(dupe id dropped), primary(dupe id dropped)).
    expect(a.enabledModels).toEqual(["kimi-k2-thinking", "kimi-k2-0905", "kimi-k2-turbo"])
    // Primary = ANTHROPIC_MODEL.
    expect(reg!.defaultModel).toBe("kimi-k2-0905")
  })

  it("stamps a 1M context window on every tier when the beta header is present", () => {
    const reg = buildProviderRegistration(kimi(), undefined)
    const models = reg!.anthropic.discoveredModels ?? []
    expect(models).toHaveLength(3)
    expect(models.every((m) => m.contextLength === 1_000_000)).toBe(true)
    expect(models[0]).toMatchObject({ id: "kimi-k2-thinking", name: "Kimi · Opus" })
    expect(reg!.anthropic.customHeaders).toEqual({ "anthropic-beta": "context-1m-2025-08-07" })
  })

  it("does not stamp 1M without a context-1m header", () => {
    const reg = buildProviderRegistration({ ...kimi(), customHeaders: undefined }, undefined)
    const models = reg!.anthropic.discoveredModels ?? []
    expect(models.every((m) => m.contextLength === undefined)).toBe(true)
    expect(reg!.anthropic.customHeaders).toEqual({})
  })

  it("sends no key of the present row to the relay, and keeps its other settings", () => {
    const { anthropic } = buildProviderRegistration(kimi(), {
      providerId: "anthropic",
      enabled: true,
      defaultModel: "claude",
      apiKey: "fake-own",
      apiKeys: ["fake-own", "fake-own-2"],
      apiKeyRotationEnabled: true,
      apiKeyUsageStats: { "fake-own": { usageCount: 1, lastUsed: 1, errorCount: 0 } },
      currentKeyIndex: 0,
      verificationStatus: "verified",
      verificationFingerprint: "of the own key",
      inferenceDefaults: { temperature: 0.2 },
    })!
    expect(getActiveCredential(anthropic)).toBe("sk-moon")
    expect(JSON.stringify(anthropic)).not.toContain("fake-own")
    expect(anthropic.apiKeyRotationEnabled).toBeUndefined()
    expect(anthropic.verificationStatus).toBeUndefined()
    expect(anthropic.inferenceDefaults).toEqual({ temperature: 0.2 })
  })

  it("is provider-agnostic — a GLM coding-plan relay registers identically", () => {
    // Same code path as Kimi, keyed off env shape not provider identity: GLM's
    // Anthropic-compatible coding endpoint declares its own tier models + 1M
    // header and must surface with zero provider-specific handling.
    const glm = provider({
      id: "glm",
      name: "GLM Coding",
      kind: "claude",
      apiKey: "glm-key",
      baseUrl: "https://open.bigmodel.cn/api/anthropic",
      model: "glm-4.6",
      sonnetModel: "glm-4.6",
      haikuModel: "glm-4.5-air",
      customHeaders: { "anthropic-beta": "context-1m-2025-08-07" },
    })
    const reg = buildProviderRegistration(glm, undefined)
    expect(reg).not.toBeNull()
    expect(reg!.anthropic.enabledModels).toEqual(["glm-4.6", "glm-4.5-air"])
    expect(reg!.defaultModel).toBe("glm-4.6")
    const models = reg!.anthropic.discoveredModels ?? []
    expect(models.every((m) => m.contextLength === 1_000_000)).toBe(true)
    expect(models.map((m) => m.name)).toEqual(["GLM Coding · Sonnet", "GLM Coding · Haiku"])
  })

  it("registers a single-model relay that only declares ANTHROPIC_MODEL", () => {
    // Many coding plans set just ANTHROPIC_MODEL (no tier overrides) — still
    // must produce a one-model registration, not an empty group.
    const reg = buildProviderRegistration(
      provider({ id: "solo", name: "Solo Plan", kind: "claude", model: "some-coder-model" }),
      undefined
    )
    expect(reg!.anthropic.enabledModels).toEqual(["some-coder-model"])
    expect(reg!.defaultModel).toBe("some-coder-model")
  })

  it("returns null for non-claude kinds", () => {
    expect(buildProviderRegistration(provider({ kind: "codex" }), undefined)).toBeNull()
    expect(buildProviderRegistration(provider({ kind: "gemini" }), undefined)).toBeNull()
  })

  it("updates credentials and the endpoint even when no models are declared", () => {
    const reg = buildProviderRegistration(provider({ model: undefined }), undefined)!
    expect(reg.defaultModel).toBe(ANTHROPIC_FALLBACK_MODEL_ID)
    expect(reg.anthropic).toMatchObject({
      apiKey: "sk-ant-x",
      baseURL: "https://api.anthropic.com",
    })
  })

  it("clears relay credentials, endpoint and headers for an official provider", () => {
    const reg = buildProviderRegistration(provider({ apiKey: undefined, baseUrl: undefined }), {
      providerId: "anthropic",
      apiKey: "old",
      enabled: true,
      defaultModel: "old-model",
      baseURL: "https://old.test",
      customHeaders: { "X-Route": "old" },
    })!
    expect(reg.anthropic.apiKey).toBeUndefined()
    expect(reg.anthropic.baseURL).toBeUndefined()
    expect(reg.anthropic.customHeaders).toEqual({})
  })

  it("does not guess a missing app type", () => {
    expect(canSwitchProvider(provider({ kind: undefined }))).toBe(false)
    expect(canSwitchProvider(provider({ kind: "claude" }))).toBe(true)
    expect(canSwitchProvider(provider({ kind: "codex" }))).toBe(false)
  })
})
