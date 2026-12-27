import type { AppSettings, SendOptions } from "@cognia/agent-config-types"

const resolveAccountId = jest.fn<string | null, unknown[]>(() => null)
const resolveAccountEnv = jest.fn<Promise<Record<string, string>>, unknown[]>(async () => ({}))
jest.mock("@/lib/ai/agent/execution/account-environment", () => ({
  ...jest.requireActual("@/lib/ai/agent/execution/account-environment"),
  resolveAccountId: (...args: unknown[]) => resolveAccountId(...args),
  resolveAccountEnv: (...args: unknown[]) => resolveAccountEnv(...args),
}))

import {
  resolveAgentExecutionSpec,
  sendSpecFromResolved,
} from "@/lib/ai/agent/execution/resolve-agent-execution-spec"
import { getAgentExecutionFlags } from "@/lib/ai/agent/execution/feature-flags"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import { prepareRoutedAttempt, type PrepareAttemptInput } from "./prepare-attempt"

const relay = (id: string, patch: object = {}) => ({
  id,
  providerId: id,
  customName: id,
  enabled: true,
  apiKey: `${id}-key`,
  baseURL: `https://${id}.example/v1`,
  apiProtocol: "openai",
  customModels: ["m", "n"],
  ...patch,
})
const settings = {
  customProviders: [
    relay("one"),
    relay("two", { customHeaders: { "x-team": "two" }, connectionParams: { concurrentLimit: 3 } }),
    relay("keyless", { apiKey: "", enabled: false }),
  ],
} as unknown as AppSettings

function execution(
  provider: string,
  runtimePolicy: "ai-sdk" | "claude-agent-sdk"
): NonNullable<SendOptions["execution"]> {
  const { spec } = resolveAgentExecutionSpec({
    surface: "chat",
    environment: { isTauri: true, isHeadlessHost: false },
    flags: getAgentExecutionFlags(),
    policy: { runtimePolicy },
    legacy: { providerId: provider, modelId: "m" },
    identity: { sessionId: "s", runId: "run-1" },
  })
  return { ...sendSpecFromResolved(spec), composition: { presetId: "p" } as never }
}

const previous: SendOptions = {
  provider: "one",
  model: "m",
  turnId: "t",
  cwd: "/work",
  providerCredentials: { protocol: "openai", apiKey: "one-key", baseURL: "https://one.example/v1" },
  env: { WORKSPACE_VAR: "1", ANTHROPIC_API_KEY: "a", CLAUDE_CONFIG_DIR: "/a" },
  resumeSessionId: "sdk-1",
  expectedRuntimeSessionId: "sdk-1",
  initialConversation: [],
  fallbackModel: "older",
  execution: execution("one", "ai-sdk"),
} as SendOptions

const prepare = (patch: Partial<PrepareAttemptInput> = {}) =>
  prepareRoutedAttempt({
    candidate: { providerId: "two", modelId: "n" },
    previous,
    settings,
    surface: "chat",
    sessionId: "s",
    ...patch,
  })

beforeEach(() => jest.clearAllMocks())

describe("prepareRoutedAttempt", () => {
  it("resolves the candidate's own key, endpoint, headers and limits (N-execution-03)", async () => {
    const next = await prepare()
    expect(next).toMatchObject({
      provider: "two",
      model: "n",
      cwd: "/work",
      providerConcurrencyLimit: 3,
      providerCredentials: {
        apiKey: "two-key",
        baseURL: "https://two.example/v1",
        headers: { "x-team": "two" },
      },
    })
    expect(next.fallbackModel).toBeUndefined()
    expect(JSON.stringify(next)).not.toContain("one-key")
  })

  it("leaves the previous account's environment behind and keeps the workspace's", async () => {
    resolveAccountEnv.mockResolvedValueOnce({ CODEX_API_KEY: "c" })
    expect((await prepare()).env).toEqual({ WORKSPACE_VAR: "1", CODEX_API_KEY: "c" })
  })

  it("starts another provider's own conversation, and continues the same one's", async () => {
    const moved = await prepare()
    expect(moved).toMatchObject({ turnId: "t" })
    expect([
      moved.resumeSessionId,
      moved.expectedRuntimeSessionId,
      moved.initialConversation,
    ]).toEqual([undefined, undefined, undefined])
    const sameProvider = await prepare({ candidate: { providerId: "one", modelId: "n" } })
    expect(sameProvider).toMatchObject({ resumeSessionId: "sdk-1", env: previous.env })
  })

  it("freezes the wire spec for the pair it now names and keeps what the turn is made of", async () => {
    const { execution: spec } = await prepare()
    expect(spec).toMatchObject({
      runtimeAdapter: "ai-sdk",
      route: { kind: "direct" },
      hostRef: previous.execution!.hostRef,
      identity: { runId: "run-1" },
      composition: { presetId: "p" },
    })
    expect(spec!.modelBindings).toEqual({ primary: "n" })
  })

  it("runs a candidate on its provider's engine unless the turn is pinned to one", async () => {
    const claude: SendOptions = {
      ...previous,
      provider: "anthropic",
      claudeAgentSdk: { maxThinkingTokens: 1 } as never,
      execution: execution("anthropic", "claude-agent-sdk"),
    }
    const free = await prepare({ previous: claude })
    expect(free.execution?.runtimeAdapter).toBe("ai-sdk")
    expect(free.claudeAgentSdk).toBeUndefined()

    const back = await prepare({ candidate: { providerId: "anthropic", modelId: "claude" } })
    expect(back.execution?.runtimeAdapter).toBe("claude-agent-sdk")
    await expect(
      prepare({ candidate: { providerId: "anthropic", modelId: "claude" }, engine: "ai-sdk" })
    ).rejects.toThrow(ProviderResolutionError)
  })

  it("refuses a candidate nobody can sign in to", async () => {
    await expect(
      prepare({ candidate: { providerId: "keyless", modelId: "m" } })
    ).rejects.toMatchObject({ code: "missing_credential", providerId: "keyless" })
    resolveAccountEnv.mockRejectedValueOnce(new Error("signed out"))
    await expect(
      prepare({ candidate: { providerId: "anthropic", modelId: "claude" } })
    ).rejects.toThrow("signed out")
  })

  it("keeps the summary model with the provider it belongs to (D09)", async () => {
    const summary = { model: "small" }
    const withSummary = (compaction: object): SendOptions => ({
      ...previous,
      compaction: { enabled: true, summary, ...compaction } as SendOptions["compaction"],
    })
    expect((await prepare({ previous: withSummary({}) })).compaction?.summary).toMatchObject({
      model: "small",
      providerId: "one",
      credentials: previous.providerCredentials,
    })
    const pinned = { model: "x", providerId: "three", credentials: { protocol: "openai" } }
    expect(
      (await prepare({ previous: withSummary({ summary: pinned }) })).compaction?.summary
    ).toMatchObject(pinned)
    const { providerCredentials: _none, ...ambient } = withSummary({})
    expect((await prepare({ previous: ambient })).compaction).not.toHaveProperty("summary")
  })

  it("applies the alias's values, then the turn's own temperature", async () => {
    const alias: SendOptions = {
      ...previous,
      aliasResolution: {
        alias: "coding",
        parameterDefaults: { temperature: 0.1, maxTokens: 50 },
        resolvedTo: { providerId: "one", modelId: "m" },
        fallbackEntries: [],
      },
    }
    expect(await prepare({ previous: alias })).toMatchObject({
      modelParams: { temperature: 0.1, maxOutputTokens: 50 },
      aliasResolution: { alias: "coding", resolvedTo: { providerId: "two", modelId: "n" } },
    })
    expect(await prepare({ previous: alias, temperature: 0.7 })).toMatchObject({
      modelParams: { temperature: 0.7, maxOutputTokens: 50 },
    })
  })
})
