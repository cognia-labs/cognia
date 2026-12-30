// The next attempt of a failed chat turn. Tests drive the cached send directly
// and assert against `sendPrompt` calls and the cache.

import { attemptFailureOf, sessionEndError } from "@/lib/ai/routing/attempt-failure"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { useInFlightStore } from "@/stores/settings/in-flight-store"
import { __resetCostBudgetGateForTesting } from "@/lib/usage/cost-budget-gate"
import { attemptRoutingFallback as attemptFallback } from "./routing-fallback"
import type { SendOptions } from "@cognia/agent-config-types"

/** The failure as the turn's `session_ended` carries it. */
const attemptRoutingFallback = async (
  sessionId: string,
  error: string,
  meta: { httpStatus?: number } = {}
) => {
  const failure = attemptFailureOf(sessionEndError({ error, ...meta }))
  if (failure.kind !== "provider") throw new Error("the fixture is no provider failure")
  return attemptFallback(sessionId, failure.errorClass)
}

const sendPromptMock = jest.fn<Promise<void>, unknown[]>()
const closeSessionMock = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  sendPrompt: (...args: unknown[]) => sendPromptMock(...args),
  closeSession: (...args: unknown[]) => closeSessionMock(...args),
}))

const dispatchDiagnosticMock = jest.fn()
jest.mock("@/lib/diagnostics/bus", () => ({
  dispatchDiagnostic: (...args: unknown[]) => dispatchDiagnosticMock(...args),
  dispatchHostDiagnostic: (...args: unknown[]) => dispatchDiagnosticMock(...args),
}))

const getSessionMock = jest.fn()
const resolveCharacterByIdMock = jest.fn()
const codexCredentialMock = jest.fn()
const opencodeCredentialMock = jest.fn()
const managedCredentialMock = jest.fn()
jest.mock("@/lib/subscription/core/managed-key-credential", () => ({
  resolveManagedSubscriptionCredential: (...args: unknown[]) => managedCredentialMock(...args),
}))
jest.mock("@/lib/db/sessions", () => ({
  getSession: (...args: unknown[]) => getSessionMock(...args),
}))
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (...args: unknown[]) => resolveCharacterByIdMock(...args),
}))
jest.mock("@/lib/subscription/codex/chat-bridge", () => ({
  resolveCodexVaultCredential: (...args: unknown[]) => codexCredentialMock(...args),
}))
jest.mock("@/lib/subscription/opencode/chat-bridge", () => ({
  resolveOpencodeVaultCredential: (...args: unknown[]) => opencodeCredentialMock(...args),
}))
// Router + Fusion (ADR-0188) reroute seam; untouched by every unledgered turn.
const rerouteRouterFusionSendMock = jest.fn()
const abortRouterFusionSendMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/router-fusion/gate/chat-send", () => ({
  ...jest.requireActual("@/lib/router-fusion/gate/chat-send"),
  rerouteRouterFusionSend: (...args: unknown[]) => rerouteRouterFusionSendMock(...args),
  abortRouterFusionSend: (...args: unknown[]) => abortRouterFusionSendMock(...args),
}))

// What was spent, and what a person answers when a limit is reached.
const spendMock = jest.fn()
const approveMock = jest.fn()
jest.mock("@/lib/usage/cost-budget-runtime", () => ({
  ...jest.requireActual("@/lib/usage/cost-budget-runtime"),
  readCostBudgetSpend: (...args: unknown[]) => spendMock(...args),
  notifyCostBudgetThreshold: async () => undefined,
  requestCostBudgetOverride: (...args: unknown[]) => approveMock(...args),
  requestUncheckedBudgetApproval: (...args: unknown[]) => approveMock(...args),
}))
jest.mock("@/lib/usage/cost-budget-gate", () => {
  const actual = jest.requireActual("@/lib/usage/cost-budget-gate")
  return {
    ...actual,
    enforceCostBudget: (input: object) =>
      actual.enforceCostBudget({
        ...input,
        loadSettings: async () => useSettingsStore.getState().settings,
      }),
  }
})

type Pair = { providerId: string; modelId: string }

/** The plan the send was routed by, over the same entries as its alias. */
const planned = (options: SendOptions, orderedCandidates: Pair[]): SendOptions => ({
  ...options,
  routingPlan: { decisionId: "d", orderedCandidates } as unknown as SendOptions["routingPlan"],
})

/** Makes the turn one of an alias the user wrote, which may move from a plan to a key. */
function askedByOwnAlias(sessionId: string) {
  const entry = useChatStore.getState().lastSendBySession[sessionId]
  const { options } = entry
  useChatStore.getState().setLastSend(sessionId, {
    ...entry,
    options: { ...options, routingPlan: { ...options.routingPlan!, mayChangePayer: true } },
  })
}

const baseOptions = (entries: Pair[]): SendOptions =>
  planned(
    {
      provider: entries[0]?.providerId,
      model: entries[0]?.modelId,
      ...(entries.length
        ? {
            aliasResolution: {
              alias: "fast",
              resolvedTo: entries[0],
              fallbackEntries: entries,
            },
          }
        : {}),
    },
    entries
  )

function seedCache(sessionId: string, fallbackEntries: Pair[], attemptIndex = 0) {
  useChatStore.getState().setLastSend(sessionId, {
    content: "hello",
    options: baseOptions(fallbackEntries),
    attemptIndex,
    ...(attemptIndex > 0
      ? {
          attemptCursor: {
            chain: "main" as const,
            positions: { main: attemptIndex },
            retriesByClass: {},
          },
        }
      : {}),
  })
}

function setRoutingEnabled(enabled: boolean) {
  useSettingsStore.setState({
    settings: {
      routingFallbackEnabled: enabled,
      providerSettings: Object.fromEntries(
        ["openai", "anthropic", "google", "mistral", "groq"].map((providerId) => [
          providerId,
          { providerId, enabled: true, apiKey: `${providerId}-key` },
        ])
      ),
      customProviders: [
        {
          id: "local",
          customName: "local",
          enabled: true,
          apiKey: "local-key",
          baseURL: "https://local.example/v1",
          apiProtocol: "openai",
          customModels: ["uncensored-model"],
        },
      ],
    } as never,
  })
}

describe("attemptRoutingFallback", () => {
  beforeEach(() => {
    sendPromptMock.mockReset()
    sendPromptMock.mockResolvedValue(undefined)
    dispatchDiagnosticMock.mockClear()
    useChatStore.getState().clear()
    setRoutingEnabled(true)
  })

  it("discloses the provider substitution once the retry is actually in flight", async () => {
    // The turn is now running somewhere the user did not choose, which changes
    // cost and output quality. The previous English `toast.message(...)` fired
    // BEFORE the retry was issued, so it announced a swap that could still fail.
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    await attemptRoutingFallback("s1", "rate limit exceeded")

    expect(dispatchDiagnosticMock).toHaveBeenCalledTimes(1)
    expect(dispatchDiagnosticMock.mock.calls[0][0]).toMatchObject({
      code: "degradedFallback",
      source: "provider",
      severity: "info",
      meta: { sessionId: "s1", providerId: "anthropic", modelId: "claude-haiku-4-5" },
    })
  })

  it("uses the fallback model's discovered limits and preserves a smaller turn output cap", async () => {
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        providerSettings: {
          openai: {
            enabled: true,
            apiKey: "test",
            defaultModel: "provider-default",
            inferenceDefaults: { maxTokens: 10000 },
            discoveredModels: [
              { id: "fallback-model", contextLength: 64000, maxOutputTokens: 4096 },
            ],
          },
        },
      } as never,
    })
    const entries = [
      { providerId: "anthropic", modelId: "initial-model" },
      { providerId: "openai", modelId: "fallback-model" },
    ]
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      attemptIndex: 0,
      options: {
        ...baseOptions(entries),
        compaction: { enabled: true, contextWindow: 200000 } as SendOptions["compaction"],
        modelParams: { maxOutputTokens: 1024 },
      },
    })
    await expect(attemptRoutingFallback("s1", "rate limit exceeded")).resolves.toBe(true)
    const cached = useChatStore.getState().lastSendBySession.s1
    expect(cached?.options.compaction?.contextWindow).toBe(64000 - 1024)
    expect(cached?.options.modelParams?.maxOutputTokens).toBe(1024)
  })

  it("keeps an addressed turn's route stamp across the provider swap", async () => {
    const routeStamp = { handle: "claude", label: "Claude", runtimeKind: "builtin" as const }
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      options: baseOptions([
        { providerId: "openai", modelId: "gpt-4o-mini" },
        { providerId: "anthropic", modelId: "claude-haiku-4-5" },
      ]),
      attemptIndex: 0,
      routeStamp,
    })
    await expect(attemptRoutingFallback("s1", "rate limit exceeded")).resolves.toBe(true)
    expect(useChatStore.getState().lastSendBySession.s1?.routeStamp).toEqual(routeStamp)

    // An unaddressed turn gains no stamp.
    seedCache("s2", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    await attemptRoutingFallback("s2", "rate limit exceeded")
    expect(useChatStore.getState().lastSendBySession.s2).not.toHaveProperty("routeStamp")
  })

  it("stays silent when the retry itself could not be issued", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    sendPromptMock.mockRejectedValueOnce(new Error("ipc down"))
    await attemptRoutingFallback("s1", "rate limit exceeded")
    expect(dispatchDiagnosticMock).not.toHaveBeenCalled()
  })

  it("returns false when routingFallbackEnabled is false", async () => {
    setRoutingEnabled(false)
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    const result = await attemptRoutingFallback("s1", "rate limit exceeded")
    expect(result).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("returns false when no cache entry exists for the session", async () => {
    const result = await attemptRoutingFallback("missing", "503")
    expect(result).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("returns false when the plan has nobody else", async () => {
    seedCache("s1", [])
    const result = await attemptRoutingFallback("s1", "503")
    expect(result).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("returns false on permanent errors", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    const result = await attemptRoutingFallback("s1", "401 unauthorized")
    expect(result).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("retries on transient errors and swaps provider+model", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    const result = await attemptRoutingFallback("s1", "rate limit exceeded")
    expect(result).toBe(true)
    expect(sendPromptMock).toHaveBeenCalledTimes(1)
    const [sessionId, content, options] = sendPromptMock.mock.calls[0] as [
      string,
      unknown,
      SendOptions,
    ]
    expect(sessionId).toBe("s1")
    expect(content).toBe("hello")
    expect(options.provider).toBe("anthropic")
    expect(options.model).toBe("claude-haiku-4-5")
    expect(options.aliasResolution?.resolvedTo).toEqual({
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
    })
  })

  it("resolves credentials again for the fallback provider", async () => {
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        defaultProvider: "openai",
        providerSettings: {
          openai: { apiKey: "sk-primary" },
          groq: { apiKey: "sk-fallback" },
        },
      } as never,
    })
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "groq", modelId: "llama" },
    ])
    const cached = useChatStore.getState().lastSendBySession.s1!
    useChatStore.getState().setLastSend("s1", {
      ...cached,
      options: {
        ...cached.options,
        providerCredentials: { apiKey: "sk-primary", protocol: "openai" },
      },
    })

    await attemptRoutingFallback("s1", "rate limit exceeded")
    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.providerCredentials).toMatchObject({
      apiKey: "sk-fallback",
      protocol: "openai",
    })
    expect(options.providerCredentials?.apiKey).not.toBe("sk-primary")
  })

  it("retries using the structured httpStatus when the message is unclassifiable", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    // Message matches no transient pattern, but the real status is 429.
    const result = await attemptRoutingFallback("s1", "upstream connect error", {
      httpStatus: 429,
    })
    expect(result).toBe(true)
    expect(sendPromptMock).toHaveBeenCalledTimes(1)
  })

  it("does NOT retry an unclassifiable message with no structured status", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    const result = await attemptRoutingFallback("s1", "upstream connect error")
    expect(result).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("never retries after the turn has emitted visible output or a tool frame", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    useChatStore.getState().markLastSendCommitted("s1")

    await expect(attemptRoutingFallback("s1", "503")).resolves.toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("bumps attemptIndex in the cache before issuing the IPC", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    await attemptRoutingFallback("s1", "ECONNRESET")
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(1)
  })

  it("returns false when the chain is exhausted", async () => {
    seedCache(
      "s1",
      [
        { providerId: "openai", modelId: "gpt-4o-mini" },
        { providerId: "anthropic", modelId: "claude-haiku-4-5" },
      ],
      1
    )
    const result = await attemptRoutingFallback("s1", "rate limit exceeded")
    expect(result).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("counts the retry as in flight on its deployment before it goes out", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    let during: string | undefined
    sendPromptMock.mockImplementationOnce(async () => {
      during = useInFlightStore.getState().bySession.s1
    })
    await attemptRoutingFallback("s1", "503")
    expect(during).toBe("anthropic::claude-haiku-4-5")
    expect(closeSessionMock).toHaveBeenCalledWith("s1")
  })

  it("does not send a retry for a turn that ended while it was being prepared", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    getSessionMock.mockImplementationOnce(async () => {
      useChatStore.getState().clearLastSend("s1")
      return undefined
    })
    await expect(attemptRoutingFallback("s1", "503")).resolves.toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("does not affect a different session's cache", async () => {
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    seedCache("s2", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    await attemptRoutingFallback("s1", "503")
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(1)
    expect(useChatStore.getState().lastSendBySession.s2?.attemptIndex).toBe(0)
  })

  it("returns false (caller surfaces error) when the IPC throws", async () => {
    sendPromptMock.mockRejectedValueOnce(new Error("ipc dead"))
    seedCache("s1", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    const result = await attemptRoutingFallback("s1", "503")
    expect(result).toBe(false)
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(1)
    expect(useInFlightStore.getState().bySession?.s1).toBeUndefined()
  })
})

describe("attemptRoutingFallback — the next provider's own spending limit", () => {
  const chain = [
    { providerId: "openai", modelId: "gpt-4o-mini" },
    { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    { providerId: "google", modelId: "gemini-flash" },
  ]
  const limit = (costBudget: Record<string, unknown>) => {
    const { settings } = useSettingsStore.getState()
    useSettingsStore.setState({ settings: { ...settings, costBudget } as never })
  }
  const sentTo = () => sendPromptMock.mock.calls.map((call) => (call[2] as SendOptions).provider)

  beforeEach(() => {
    __resetCostBudgetGateForTesting()
    sendPromptMock.mockReset().mockResolvedValue(undefined)
    dispatchDiagnosticMock.mockClear()
    getSessionMock.mockReset().mockResolvedValue({ id: "s1", projectId: "p1" })
    abortRouterFusionSendMock.mockClear()
    approveMock.mockReset().mockResolvedValue({ approved: false, scopeKey: "" })
    spendMock.mockReset().mockResolvedValue({
      dayUsd: 10,
      monthUsd: 10,
      byProviderDayUsd: { anthropic: 10, google: 10 },
    })
    useChatStore.getState().clear()
    setRoutingEnabled(true)
    seedCache("s1", chain)
  })

  it("passes over a provider at its limit without asking, at the cost of no attempt", async () => {
    limit({ perProviderDailyUsd: { anthropic: 10 } })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(sentTo()).toEqual(["google"])
    expect(approveMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(1)
  })

  it("sends nothing when everyone left is over and the person says no", async () => {
    limit({ perProviderDailyUsd: { anthropic: 10, google: 10 } })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sentTo()).toEqual([])
    expect(approveMock).toHaveBeenCalledTimes(1)
    // The failed turn still stands where it was.
    expect(useChatStore.getState().lastSendBySession.s1?.options.provider).toBe("openai")
  })

  it("asks once, about the first of them, and goes there on a yes", async () => {
    approveMock.mockResolvedValue({ approved: true, scopeKey: "" })
    limit({ perProviderDailyUsd: { anthropic: 10, google: 10 } })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(approveMock).toHaveBeenCalledTimes(1)
    expect(approveMock.mock.calls[0][0]).toMatchObject({ target: "anthropic" })
    expect(sentTo()).toEqual(["anthropic"])
    // The next failure goes on after the provider that was approved.
    expect(useChatStore.getState().lastSendBySession.s1).toMatchObject({
      attemptIndex: 1,
      attemptCursor: { positions: { main: 1 } },
    })
  })

  it("checks the limits of the turn's project", async () => {
    limit({ perProjectDailyUsd: { p1: 5 } })
    spendMock.mockResolvedValue({ dayUsd: 5, monthUsd: 5, byProjectDayUsd: { p1: 5 } })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sentTo()).toEqual([])
  })

  it("asks once when the spend cannot be read", async () => {
    limit({ dailyUsd: 100 })
    spendMock.mockRejectedValue(new Error("no dexie"))
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(approveMock).toHaveBeenCalledTimes(1)
    expect(sentTo()).toEqual([])
  })

  it("does not send an approved fallback of a turn that ended meanwhile", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    limit({ perProviderDailyUsd: { anthropic: 10, google: 10 } })
    approveMock.mockImplementation(async () => {
      useChatStore.getState().clearLastSend("s1")
      return { approved: true, scopeKey: "" }
    })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sentTo()).toEqual([])
    warn.mockRestore()
  })

  it("leaves a ledgered fallback to the budget of its own run", async () => {
    limit({ perProviderDailyUsd: { anthropic: 10 } })
    seedCache("s1", chain)
    const entry = useChatStore.getState().lastSendBySession.s1!
    useChatStore.getState().setLastSend("s1", {
      ...entry,
      options: { ...entry.options, routerFusion: { runId: "rf-1" } } as unknown as SendOptions,
    })
    rerouteRouterFusionSendMock
      .mockReset()
      .mockImplementation(async (input: { options: SendOptions }) => ({
        kind: "send",
        options: { ...input.options, routerFusion: { runId: "rf-2" } },
      }))
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(sentTo()).toEqual(["anthropic"])
    expect(spendMock).not.toHaveBeenCalled()
  })
})

describe("attemptRoutingFallback — Router + Fusion ledgered turns (ADR-0188 D5)", () => {
  const stamp = { runId: "rf-1", providerId: "openai", modelId: "gpt-4o-mini" }
  const chain = [
    { providerId: "openai", modelId: "gpt-4o-mini" },
    { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    { providerId: "google", modelId: "gemini-flash" },
    { providerId: "mistral", modelId: "mistral-small" },
  ]
  const ledgered = (): SendOptions =>
    planned(
      {
        provider: "openai",
        model: "gpt-4o-mini",
        routerFusion: stamp,
        ledger: {
          runId: "rf-1",
          mode: "per_call",
          transportAttempts: 2,
          deploymentId: "openai::gpt-4o-mini",
        },
        aliasResolution: {
          alias: "fast",
          resolvedTo: { providerId: "openai", modelId: "gpt-4o-mini" },
          fallbackEntries: chain,
          specialFallbacks: {
            contentPolicy: [{ providerId: "local", modelId: "uncensored-model" }],
          },
        },
      } as unknown as SendOptions,
      chain
    )

  const newRun = (options: SendOptions, runId: string): SendOptions =>
    ({
      ...options,
      routerFusion: { ...stamp, runId, providerId: options.provider },
    }) as unknown as SendOptions

  beforeEach(() => {
    sendPromptMock.mockReset().mockResolvedValue(undefined)
    dispatchDiagnosticMock.mockClear()
    getSessionMock.mockReset().mockResolvedValue({ id: "s1", projectId: "p1" })
    rerouteRouterFusionSendMock
      .mockReset()
      .mockImplementation(async (input: { options: SendOptions }) => ({
        kind: "send",
        options: newRun(input.options, `rf-${input.options.provider}`),
      }))
    abortRouterFusionSendMock.mockClear()
    useChatStore.getState().clear()
    setRoutingEnabled(true)
    useChatStore
      .getState()
      .setLastSend("s1", { content: "hello", options: ledgered(), attemptIndex: 0 })
  })

  it("routes the next candidate as a new ledgered run before sending it, visibly", async () => {
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(rerouteRouterFusionSendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s1",
        workspaceId: "p1",
        options: expect.objectContaining({ provider: "anthropic", model: "claude-haiku-4-5" }),
      })
    )
    const sent = sendPromptMock.mock.calls[0][2] as SendOptions
    expect(sent.routerFusion?.runId).toBe("rf-anthropic")
    expect(sent.fallbackModel).toBeUndefined()
    expect(rerouteRouterFusionSendMock.mock.invocationCallOrder[0]).toBeLessThan(
      sendPromptMock.mock.invocationCallOrder[0]
    )
    const cached = useChatStore.getState().lastSendBySession.s1
    expect(cached?.options.routerFusion?.runId).toBe("rf-anthropic")
    expect(cached?.attemptIndex).toBe(1)
    expect(dispatchDiagnosticMock.mock.calls[0][0]).toMatchObject({ code: "degradedFallback" })
  })

  it("stops after two reroutes", async () => {
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(2)
  })

  it("[ACC:CACHE-04] never reroutes a ledgered turn once a tool call or visible output went out", async () => {
    useChatStore.getState().markLastSendCommitted("s1")
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(rerouteRouterFusionSendMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("never answers a content-policy refusal with another model", async () => {
    expect(await attemptRoutingFallback("s1", "blocked by content_policy")).toBe(false)
    expect(rerouteRouterFusionSendMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("[ACC:ISO-04] does not send a retry Router + Fusion refused", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    rerouteRouterFusionSendMock.mockResolvedValueOnce({
      kind: "refused",
      code: "RUN_BUDGET_EXHAUSTED",
    })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().lastSendBySession.s1?.options.routerFusion?.runId).toBe("rf-1")
    warn.mockRestore()
  })

  it("passes over a deployment Router + Fusion may not use, at the cost of no reroute", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    rerouteRouterFusionSendMock.mockResolvedValueOnce({
      kind: "refused",
      code: "ROUTE_NO_SOLUTION",
    })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect((sendPromptMock.mock.calls[0][2] as SendOptions).provider).toBe("google")
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(1)
    warn.mockRestore()
  })

  it("[ACC:ISO-02] does not send a retry the fusion infrastructure could not route", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    rerouteRouterFusionSendMock.mockRejectedValueOnce(new Error("fusion database unavailable"))
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    // The cache is untouched, so the turn keeps its original run.
    expect(useChatStore.getState().lastSendBySession.s1?.options.routerFusion?.runId).toBe("rf-1")
    expect(warn).toHaveBeenCalledWith("routing fallback could not be sent", expect.any(Error))
    warn.mockRestore()
  })

  it("releases the new run when the retry could not be sent", async () => {
    sendPromptMock.mockRejectedValueOnce(new Error("ipc closed"))
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(abortRouterFusionSendMock).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ routerFusion: expect.objectContaining({ runId: "rf-anthropic" }) }),
      "ipc closed"
    )
  })

  it("routes the fallback of a turn it chose but did not book, one on a plan's quota", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const { routerFusion: _stamp, ledger: _ledger, ...unbooked } = ledgered()
    const options = {
      ...unbooked,
      routerFusionRouting: { promptText: "hello", estimatedInputTokens: 1, hints: {} },
    } as unknown as SendOptions
    useChatStore.getState().setLastSend("s1", { content: "hello", options, attemptIndex: 0 })
    rerouteRouterFusionSendMock.mockResolvedValue({ kind: "refused", code: "ROUTE_NO_SOLUTION" })
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(rerouteRouterFusionSendMock).toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("[ACC:OFF-02] leaves an unledgered turn's fallback exactly as before", async () => {
    seedCache("s2", [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ])
    expect(await attemptRoutingFallback("s2", "rate limit exceeded")).toBe(true)
    expect(rerouteRouterFusionSendMock).not.toHaveBeenCalled()
  })
})

describe("attemptRoutingFallback — error-class routing (P3.3)", () => {
  const specialOptions = (overrides: Record<string, unknown> = {}): SendOptions => {
    const entries = (overrides.fallbackEntries as Pair[] | undefined) ?? [
      { providerId: "openai", modelId: "gpt-4o-mini" },
      { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    ]
    return planned(
      {
        provider: "openai",
        model: "gpt-4o-mini",
        aliasResolution: {
          alias: "fast",
          resolvedTo: { providerId: "openai", modelId: "gpt-4o-mini" },
          fallbackEntries: entries,
          specialFallbacks: {
            contextWindowExceeded: [
              { providerId: "google", modelId: "gemini-long-context" },
              { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
            ],
            contentPolicy: [{ providerId: "local", modelId: "uncensored-model" }],
          },
          ...overrides,
        },
      } as SendOptions,
      entries
    )
  }

  beforeEach(() => {
    sendPromptMock.mockReset()
    sendPromptMock.mockResolvedValue(undefined)
    useChatStore.getState().clear()
    setRoutingEnabled(true)
  })

  it("routes a context-window failure through its dedicated chain, not the main one", async () => {
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      options: specialOptions(),
      attemptIndex: 0,
    })
    const result = await attemptRoutingFallback(
      "s1",
      "prompt is too long: 224864 tokens > 200000 maximum"
    )
    expect(result).toBe(true)
    const sent = sendPromptMock.mock.calls[0][2] as SendOptions
    expect(sent.provider).toBe("google")
    expect(sent.model).toBe("gemini-long-context")
    expect(useChatStore.getState().lastSendBySession.s1).toMatchObject({
      attemptIndex: 1,
      attemptCursor: { chain: "contextWindowExceeded", positions: { main: 0 } },
      fallbackReason: "fallback-context",
    })
  })

  it("walks the special chain on repeated failures and exhausts it", async () => {
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      options: specialOptions(),
      attemptIndex: 0,
    })
    await attemptRoutingFallback("s1", "maximum context length exceeded")
    const second = await attemptRoutingFallback("s1", "maximum context length exceeded")
    expect(second).toBe(true)
    const sent = sendPromptMock.mock.calls[1][2] as SendOptions
    expect(sent.provider).toBe("anthropic")
    // Third failure: chain exhausted → no retry.
    const third = await attemptRoutingFallback("s1", "maximum context length exceeded")
    expect(third).toBe(false)
    expect(sendPromptMock).toHaveBeenCalledTimes(2)
  })

  it("routes content-policy failures to the contentPolicy chain", async () => {
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      options: specialOptions(),
      attemptIndex: 0,
    })
    const result = await attemptRoutingFallback("s1", "blocked by content_policy")
    expect(result).toBe(true)
    const sent = sendPromptMock.mock.calls[0][2] as SendOptions
    expect(sent.provider).toBe("local")
  })

  it("a special-class failure with NO dedicated chain never grinds the main chain", async () => {
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      options: specialOptions({ specialFallbacks: undefined }),
      attemptIndex: 0,
    })
    const result = await attemptRoutingFallback("s1", "prompt is too long")
    expect(result).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("honors the per-class retry budget on the main chain", async () => {
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      options: specialOptions({
        retryPolicy: { "rate-limit": { maxRetries: 0 } },
      }),
      attemptIndex: 0,
    })
    // rate-limit budget 0 → no retry even though the chain has entries.
    const rateLimited = await attemptRoutingFallback("s1", "HTTPError 429: rate_limit_error")
    expect(rateLimited).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    // A timeout (no budget configured) still retries through the chain.
    const timedOut = await attemptRoutingFallback("s1", "Request timed out")
    expect(timedOut).toBe(true)
  })

  it("counts a rate limit and a server failure against separate budgets", async () => {
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      options: specialOptions({
        retryPolicy: { "rate-limit": { maxRetries: 1 }, "server-error": { maxRetries: 1 } },
        fallbackEntries: ["one", "two", "three", "four"].map((modelId) => ({
          providerId: "openai",
          modelId,
        })),
      }),
      attemptIndex: 0,
    })
    expect(await attemptRoutingFallback("s1", "rate limit", { httpStatus: 429 })).toBe(true)
    expect(await attemptRoutingFallback("s1", "unavailable", { httpStatus: 503 })).toBe(true)
    expect(await attemptRoutingFallback("s1", "rate limit", { httpStatus: 429 })).toBe(false)
    expect(sendPromptMock).toHaveBeenCalledTimes(2)
  })
})

describe("subscription account identity on routing retry", () => {
  beforeEach(() => {
    getSessionMock.mockReset()
    resolveCharacterByIdMock.mockReset()
    codexCredentialMock.mockReset()
    opencodeCredentialMock.mockReset()
    sendPromptMock.mockClear().mockResolvedValue(undefined)
    useChatStore.getState().clear()
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        defaultProvider: "codex",
        providerSettings: {
          codex: { providerId: "codex", enabled: true, apiKey: "manual-key" },
          opencode: { providerId: "opencode", enabled: true, apiKey: "other-provider-manual" },
        },
      } as never,
    })
  })

  it.each(["session", "character"])(
    "retains an explicit %s account when retrying another model on the same provider",
    async (source) => {
      getSessionMock.mockResolvedValue(
        source === "session" ? { id: "s1", accountId: "pinned" } : { id: "s1", characterId: "c1" }
      )
      resolveCharacterByIdMock.mockResolvedValue({ accountIdOverride: "pinned" })
      codexCredentialMock.mockResolvedValue({
        apiKey: "pinned-key",
        baseURL: "https://selected.test",
      })
      seedCache("s1", [
        { providerId: "codex", modelId: "model-a" },
        { providerId: "codex", modelId: "model-b" },
      ])
      expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
      expect(codexCredentialMock).toHaveBeenCalledWith("codex", "pinned")
      expect(sendPromptMock).toHaveBeenCalledWith(
        "s1",
        "hello",
        expect.objectContaining({
          providerCredentials: expect.objectContaining({ apiKey: "pinned-key" }),
        })
      )
    }
  )

  it("uses the new provider's manual/default credentials for a cross-provider retry", async () => {
    getSessionMock.mockResolvedValue({ id: "s1", accountId: "codex-pinned" })
    seedCache("s1", [
      { providerId: "codex", modelId: "model-a" },
      { providerId: "opencode", modelId: "model-b" },
    ])
    askedByOwnAlias("s1")
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(codexCredentialMock).not.toHaveBeenCalled()
    expect(sendPromptMock).toHaveBeenCalledWith(
      "s1",
      "hello",
      expect.objectContaining({
        providerCredentials: expect.objectContaining({ apiKey: "other-provider-manual" }),
      })
    )
  })

  it("does not carry the original provider pin into a second retry within another provider family", async () => {
    getSessionMock.mockResolvedValue({
      id: "s1",
      providerOverride: "codex",
      accountId: "codex-pinned",
    })
    seedCache("s1", [
      { providerId: "opencode", modelId: "model-a" },
      { providerId: "opencode", modelId: "model-b" },
    ])
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(opencodeCredentialMock).not.toHaveBeenCalled()
    expect(sendPromptMock).toHaveBeenCalledWith(
      "s1",
      "hello",
      expect.objectContaining({
        providerCredentials: expect.objectContaining({ apiKey: "other-provider-manual" }),
      })
    )
  })

  it("does not retry when account ownership cannot be reloaded", async () => {
    getSessionMock.mockRejectedValue(new Error("account database locked"))
    seedCache("s1", [
      { providerId: "codex", modelId: "model-a" },
      { providerId: "codex", modelId: "model-b" },
    ])
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("does not retry with a manual key when the pinned account disappeared", async () => {
    getSessionMock.mockResolvedValue({ id: "s1", accountId: "removed" })
    codexCredentialMock.mockResolvedValue(null)
    seedCache("s1", [
      { providerId: "codex", modelId: "model-a" },
      { providerId: "codex", modelId: "model-b" },
    ])
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })
})

it("retains a custom subscription pin only within the same registered provider", async () => {
  useChatStore.getState().clear()
  const customProviders = ["custom-one", "custom-two"].map((id) => ({
    id,
    customName: id,
    baseURL: "https://example.com/v1",
    apiProtocol: "openai",
    customModels: ["model"],
    subscription: {},
  }))
  useSettingsStore.setState({
    settings: {
      routingFallbackEnabled: true,
      defaultProvider: "custom-one",
      customProviders,
    } as never,
  })
  getSessionMock.mockResolvedValue({
    id: "s1",
    providerOverride: "custom-one",
    accountId: "custom-pin",
  })
  managedCredentialMock
    .mockReset()
    .mockResolvedValue({ apiKey: "test", baseURL: "https://example.com/v1" })
  sendPromptMock.mockResolvedValue(undefined)
  seedCache("s1", [
    { providerId: "custom-one", modelId: "one" },
    { providerId: "custom-one", modelId: "two" },
  ])
  expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
  expect(managedCredentialMock).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "custom-one" }),
    "custom-pin"
  )
  seedCache("s1", [
    { providerId: "custom-one", modelId: "one" },
    { providerId: "custom-two", modelId: "two" },
  ])
  expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
  expect(managedCredentialMock).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "custom-two" }),
    null
  )
})

describe("SIWC routing boundary", () => {
  beforeEach(() => {
    sendPromptMock.mockReset()
    useChatStore.getState().clear()
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        customProviders: [
          {
            id: "siwc",
            apiProtocol: "chatgpt-siwc",
            enabled: true,
            baseURL: "siwc://a/c",
            defaultModel: "m",
          },
        ],
      } as never,
    })
  })
  it("does not activate SIWC from a saved legacy fallback chain", async () => {
    seedCache("s", [
      { providerId: "openai", modelId: "m" },
      { providerId: "siwc", modelId: "m" },
    ])
    expect(await attemptRoutingFallback("s", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })
  it("does not move a selected SIWC turn onto a paid legacy provider", async () => {
    seedCache("s", [
      { providerId: "siwc", modelId: "m" },
      { providerId: "openai", modelId: "m" },
    ])
    expect(await attemptRoutingFallback("s", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })
})

describe("subscription billing boundary on automatic routing retry", () => {
  const pluginId = "billing-fallback"
  const currentId = `${pluginId}:source`
  const subscriptionId = `${pluginId}:target`
  let registry: typeof import("@/lib/subscription/core/provider-registry")

  beforeEach(async () => {
    registry = await import("@/lib/subscription/core/provider-registry")
    for (const id of ["source", "target"]) {
      registry.registerPluginSubscriptionProvider(
        {
          id,
          name: id,
          billingMode: "subscription",
          baseUrl: `https://${id}.subscription.example/v1`,
          protocol: "openai",
          models: ["model-a", "model-b"],
        },
        pluginId
      )
    }
    sendPromptMock.mockReset().mockResolvedValue(undefined)
    dispatchDiagnosticMock.mockClear()
    managedCredentialMock.mockReset().mockImplementation(async (definition: { id: string }) => ({
      apiKey: `vault-${definition.id}`,
      baseURL: "https://target.subscription.example/v1",
    }))
    getSessionMock.mockReset().mockResolvedValue({ id: "s1" })
    resolveCharacterByIdMock.mockReset()
    rerouteRouterFusionSendMock.mockReset()
    abortRouterFusionSendMock.mockClear()
    useChatStore.getState().clear()
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        defaultProvider: currentId,
        defaultAccountIds: { [currentId]: "source-account", [subscriptionId]: "target-account" },
        providerSettings: {
          [currentId]: { enabled: true, apiKey: "stale-metered-key" },
          [subscriptionId]: { enabled: true, apiKey: "stale-metered-target-key" },
          openai: { enabled: true, apiKey: "metered-openai-key" },
        },
      } as never,
    })
  })

  afterEach(() => {
    registry.unregisterSubscriptionProvidersByPlugin(pluginId)
  })

  it.each(["openai", "unloaded:unknown"])(
    "does not retry a rate-limited subscription against %s or mutate the cached turn",
    async (targetId) => {
      seedCache("s1", [
        { providerId: currentId, modelId: "model-a" },
        { providerId: targetId, modelId: "model-b" },
      ])
      const cached = useChatStore.getState().lastSendBySession.s1
      expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
      expect(sendPromptMock).not.toHaveBeenCalled()
      expect(managedCredentialMock).not.toHaveBeenCalled()
      expect(useChatStore.getState().lastSendBySession.s1).toBe(cached)
    }
  )

  const codes = () => dispatchDiagnosticMock.mock.calls.map(([diagnostic]) => diagnostic.code)
  const seedPlanThenKey = (sessionId: string) =>
    seedCache(sessionId, [
      { providerId: currentId, modelId: "model-a" },
      { providerId: "openai", modelId: "model-b" },
    ])

  it("goes on with the key an alias of the user's own lists, and says that it bills", async () => {
    seedPlanThenKey("own-alias")
    askedByOwnAlias("own-alias")
    getSessionMock.mockResolvedValue({ id: "own-alias" })
    expect(await attemptRoutingFallback("own-alias", "rate limit exceeded")).toBe(true)
    expect(sendPromptMock).toHaveBeenCalledWith(
      "own-alias",
      "hello",
      expect.objectContaining({ provider: "openai", model: "model-b" })
    )
    expect(dispatchDiagnosticMock.mock.calls).toEqual([
      [
        expect.objectContaining({
          code: "billingStarted",
          meta: expect.objectContaining({
            sessionId: "own-alias",
            providerId: "openai",
            extra: { provider: "OpenAI", plan: expect.any(String) },
          }),
        }),
      ],
    ])

    // The user knows by now; the next swap is an ordinary one.
    seedPlanThenKey("own-alias")
    askedByOwnAlias("own-alias")
    expect(await attemptRoutingFallback("own-alias", "rate limit exceeded")).toBe(true)
    expect(codes()).toEqual(["billingStarted", "degradedFallback"])
  })

  it("says why Auto went no further when a key was next", async () => {
    seedPlanThenKey("auto-turn")
    expect(await attemptRoutingFallback("auto-turn", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(dispatchDiagnosticMock.mock.calls).toEqual([
      [
        expect.objectContaining({
          code: "autoKeepsPlan",
          meta: { sessionId: "auto-turn", providerId: currentId },
        }),
      ],
    ])
  })

  it("passes over a provider whose key was refused", async () => {
    const { settings } = useSettingsStore.getState()
    useSettingsStore.setState({
      settings: {
        ...settings,
        providerSettings: {
          ...settings!.providerSettings,
          openai: {
            providerId: "openai",
            enabled: true,
            apiKey: "k",
            apiKeyUsageStats: { k: { usageCount: 1, errorCount: 1, refusedAt: 1 } },
          },
          groq: { providerId: "groq", enabled: true, apiKey: "groq-key" },
        },
      } as never,
    })
    seedCache("s1", [
      { providerId: "groq", modelId: "a" },
      { providerId: "openai", modelId: "b" },
    ])
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("also rejects an explicitly pay-as-you-go plugin declaration", async () => {
    const targetId = registry.registerPluginSubscriptionProvider(
      {
        id: "metered",
        name: "Metered API",
        billingMode: "pay-as-you-go",
        baseUrl: "https://api.metered.example/v1",
        protocol: "openai",
        models: ["model-b"],
      },
      pluginId
    )
    seedCache("s1", [
      { providerId: currentId, modelId: "model-a" },
      { providerId: targetId, modelId: "model-b" },
    ])
    expect(await attemptRoutingFallback("s1", "HTTP 429")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(0)
  })

  it("retries a connected subscription using the target provider's selected default account", async () => {
    seedCache("s1", [
      { providerId: currentId, modelId: "model-a" },
      { providerId: subscriptionId, modelId: "model-b" },
    ])
    expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(true)
    expect(managedCredentialMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: subscriptionId, billingMode: "subscription" }),
      "target-account"
    )
    expect(sendPromptMock).toHaveBeenCalledWith(
      "s1",
      "hello",
      expect.objectContaining({
        provider: subscriptionId,
        model: "model-b",
        providerCredentials: expect.objectContaining({ apiKey: `vault-${subscriptionId}` }),
      })
    )
    expect(useChatStore.getState().lastSendBySession.s1?.attemptIndex).toBe(1)
  })

  it("allows a different model in the same subscription using its current vault account", async () => {
    seedCache("s1", [
      { providerId: currentId, modelId: "model-a" },
      { providerId: currentId, modelId: "model-b" },
    ])
    expect(await attemptRoutingFallback("s1", "HTTP 429")).toBe(true)
    expect(managedCredentialMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: currentId }),
      "source-account"
    )
  })

  it.each(["default", "explicit"])(
    "does not retry when the target %s vault account is missing",
    async (selection) => {
      managedCredentialMock.mockResolvedValue(null)
      if (selection === "explicit")
        getSessionMock.mockResolvedValue({
          id: "s1",
          providerOverride: currentId,
          accountId: "removed",
        })
      seedCache("s1", [
        { providerId: currentId, modelId: "model-a" },
        { providerId: selection === "explicit" ? currentId : subscriptionId, modelId: "model-b" },
      ])
      const cached = useChatStore.getState().lastSendBySession.s1
      expect(await attemptRoutingFallback("s1", "rate limit exceeded")).toBe(false)
      expect(sendPromptMock).not.toHaveBeenCalled()
      expect(useChatStore.getState().lastSendBySession.s1).toBe(cached)
    }
  )

  it("does not replay a cached turn after its subscription plugin is unloaded", async () => {
    seedCache("s1", [
      { providerId: currentId, modelId: "model-a" },
      { providerId: "openai", modelId: "model-b" },
    ])
    const cached = useChatStore.getState().lastSendBySession.s1
    registry.unregisterSubscriptionProvidersByPlugin(pluginId)
    expect(await attemptRoutingFallback("s1", "HTTP 429")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().lastSendBySession.s1).toBe(cached)
  })

  it("rechecks the billing boundary if Router + Fusion substitutes a metered target", async () => {
    const entries = [
      { providerId: currentId, modelId: "model-a" },
      { providerId: subscriptionId, modelId: "model-b" },
    ]
    useChatStore.getState().setLastSend("s1", {
      content: "hello",
      attemptIndex: 0,
      options: {
        ...baseOptions(entries),
        routerFusion: { runId: "original-run", providerId: currentId, modelId: "model-a" },
      } as SendOptions,
    })
    rerouteRouterFusionSendMock.mockImplementationOnce(
      async ({ options }: { options: SendOptions }) => ({
        kind: "send",
        options: { ...options, provider: "openai", routerFusion: { runId: "metered-run" } },
      })
    )
    const cached = useChatStore.getState().lastSendBySession.s1
    expect(await attemptRoutingFallback("s1", "HTTP 429")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().lastSendBySession.s1).toBe(cached)
    expect(abortRouterFusionSendMock).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ provider: "openai" }),
      expect.any(String)
    )
  })

  it("enforces maxFallbackAttempts=0 and local-only policy on special fallback chains", async () => {
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        routingConfig: { maxFallbackAttempts: 0 },
        autoRouting: { dataPolicy: { locality: "local-only" } },
      } as never,
    })
    useChatStore.getState().setLastSend("s-special-zero", {
      content: "hello",
      attemptIndex: 0,
      options: {
        provider: "ollama",
        model: "llama3",
        aliasResolution: {
          alias: "fast",
          resolvedTo: { providerId: "ollama", modelId: "llama3" },
          fallbackEntries: [],
          specialFallbacks: {
            contextWindowExceeded: [{ providerId: "ollama", modelId: "llama3-long" }],
          },
        },
        routingPlan: {
          decisionId: "d",
          orderedCandidates: [{ providerId: "ollama", modelId: "llama3" }],
        } as never,
      } as SendOptions,
    })
    expect(await attemptRoutingFallback("s-special-zero", "context_length_exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()

    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        routingConfig: { maxFallbackAttempts: 2 },
        autoRouting: { dataPolicy: { locality: "local-only" } },
      } as never,
    })
    useChatStore.getState().setLastSend("s-special-local", {
      content: "hello",
      attemptIndex: 0,
      options: {
        provider: "ollama",
        model: "llama3",
        aliasResolution: {
          alias: "fast",
          resolvedTo: { providerId: "ollama", modelId: "llama3" },
          fallbackEntries: [],
          specialFallbacks: {
            contextWindowExceeded: [{ providerId: "anthropic", modelId: "claude-sonnet-4-6" }],
          },
        },
        routingPlan: {
          decisionId: "d",
          orderedCandidates: [{ providerId: "ollama", modelId: "llama3" }],
        } as never,
      } as SendOptions,
    })
    expect(await attemptRoutingFallback("s-special-local", "context_length_exceeded")).toBe(false)
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("keeps the thread's engine, clears stale runtime session ids, and records fallback attribution", async () => {
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        routingConfig: { maxFallbackAttempts: 2 },
        providerSettings: {
          openai: { enabled: true, apiKey: "oa-key" },
          anthropic: { enabled: true, apiKey: "an-key" },
        },
      } as never,
    })
    useChatStore.getState().setLastSend("s-xprov", {
      content: "hello",
      attemptIndex: 0,
      options: {
        provider: "openai",
        model: "gpt-4o",
        expectedRuntimeSessionId: "old-openai-sess",
        resumeSessionId: "old-resume",
        execution: {
          specVersion: 2,
          runtimeAdapter: "ai-sdk",
          executionKind: "agent",
          executionFingerprint: "fp-old",
          route: { kind: "direct" },
          modelBindings: { primary: "gpt-4o" },
          capabilities: { effective: [], disabledOptional: [], support: {} },
          identity: { runId: "run-1", attemptId: "att-1" },
          hostRef: "desktop-local",
        },
        aliasResolution: {
          alias: "balanced",
          resolvedTo: { providerId: "openai", modelId: "gpt-4o" },
          fallbackEntries: [
            { providerId: "openai", modelId: "gpt-4o" },
            { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
          ],
        },
        routingPlan: {
          decisionId: "d",
          orderedCandidates: [
            { providerId: "openai", modelId: "gpt-4o" },
            { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
          ],
        } as never,
      } as SendOptions,
    })
    expect(await attemptRoutingFallback("s-xprov", "HTTP 429 rate limit")).toBe(true)
    const sent = sendPromptMock.mock.calls.at(-1)?.[2] as SendOptions
    expect(sent.provider).toBe("anthropic")
    expect(sent.model).toBe("claude-sonnet-4-6")
    // The provider never moves the engine (ADR-0268 §9): a Cognia-loop thread
    // stays on the Cognia loop when its fallback lands on Anthropic.
    expect(sent.execution?.runtimeAdapter).toBe("ai-sdk")
    expect(sent.expectedRuntimeSessionId).toBeUndefined()
    expect(sent.resumeSessionId).toBeUndefined()
    expect(useChatStore.getState().lastSendBySession["s-xprov"]).toMatchObject({
      requestedProviderId: "openai",
      requestedModelId: "gpt-4o",
      fallbackReason: expect.stringContaining("fallback-transient"),
    })
  })

  it("walks a Claude Code turn past providers it reaches only through a gateway lease", async () => {
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        routingConfig: { maxFallbackAttempts: 2 },
        providerSettings: {
          deepseek: { enabled: true, apiKey: "ds-key" },
          openai: { enabled: true, apiKey: "oa-key" },
          anthropic: { enabled: true, apiKey: "an-key" },
        },
      } as never,
    })
    useChatStore.getState().setLastSend("s-cc", {
      content: "hello",
      attemptIndex: 0,
      options: {
        provider: "deepseek",
        model: "deepseek-chat",
        // The lease the send resolver minted for the first provider: a replay
        // has no new one, so none of it may reach the next attempt.
        env: {
          ANTHROPIC_BASE_URL: "http://127.0.0.1:9/route/t1",
          ANTHROPIC_API_KEY: "ticket-secret",
          ANTHROPIC_AUTH_TOKEN: "",
          ANTHROPIC_CUSTOM_HEADERS: "x-relay: 1",
          CLAUDE_CODE_OAUTH_TOKEN: "",
        },
        execution: {
          specVersion: 2,
          runtimeAdapter: "claude-agent-sdk",
          executionKind: "agent",
          executionFingerprint: "fp-old",
          route: { kind: "gateway", endpoint: "http://127.0.0.1:9/route/t1", ticketId: "t1" },
          modelBindings: { primary: "deepseek-chat" },
          capabilities: { effective: [], disabledOptional: [], support: {} },
          identity: { runId: "run-1", attemptId: "att-1" },
          hostRef: "desktop-local",
        },
        aliasResolution: {
          alias: "balanced",
          resolvedTo: { providerId: "deepseek", modelId: "deepseek-chat" },
          fallbackEntries: [
            { providerId: "deepseek", modelId: "deepseek-chat" },
            { providerId: "openai", modelId: "gpt-4o" },
            { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
          ],
        },
        routingPlan: {
          decisionId: "d",
          orderedCandidates: [
            { providerId: "deepseek", modelId: "deepseek-chat" },
            { providerId: "openai", modelId: "gpt-4o" },
            { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
          ],
        } as never,
      } as SendOptions,
    })
    expect(await attemptRoutingFallback("s-cc", "HTTP 429 rate limit")).toBe(true)
    const sent = sendPromptMock.mock.calls.at(-1)?.[2] as SendOptions
    expect(sent.provider).toBe("anthropic")
    expect(sent.execution?.runtimeAdapter).toBe("claude-agent-sdk")
    expect(sent.env?.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(sent.env?.ANTHROPIC_API_KEY).toBeUndefined()
    expect(sent.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(sent.env?.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined()
    // OpenAI was passed over, which costs the turn no fallback.
    expect(useChatStore.getState().lastSendBySession["s-cc"]).toMatchObject({
      attemptIndex: 1,
      attemptCursor: { positions: { main: 2 } },
    })
  })

  it("ends a Claude Code turn's fallback when only gateway-reached providers remain", async () => {
    useSettingsStore.setState({
      settings: {
        routingFallbackEnabled: true,
        routingConfig: { maxFallbackAttempts: 2 },
        providerSettings: { anthropic: { enabled: true, apiKey: "an-key" } },
      } as never,
    })
    const before = sendPromptMock.mock.calls.length
    useChatStore.getState().setLastSend("s-cc2", {
      content: "hello",
      attemptIndex: 0,
      options: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        execution: {
          specVersion: 2,
          runtimeAdapter: "claude-agent-sdk",
          executionKind: "agent",
          executionFingerprint: "fp-old",
          route: { kind: "direct" },
          modelBindings: { primary: "claude-sonnet-4-6" },
          capabilities: { effective: [], disabledOptional: [], support: {} },
          identity: { runId: "run-1", attemptId: "att-1" },
          hostRef: "desktop-local",
        },
        aliasResolution: {
          alias: "balanced",
          resolvedTo: { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
          fallbackEntries: [
            { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
            { providerId: "openai", modelId: "gpt-4o" },
          ],
        },
        routingPlan: {
          decisionId: "d",
          orderedCandidates: [
            { providerId: "anthropic", modelId: "claude-sonnet-4-6" },
            { providerId: "openai", modelId: "gpt-4o" },
          ],
        } as never,
      } as SendOptions,
    })
    expect(await attemptRoutingFallback("s-cc2", "HTTP 429 rate limit")).toBe(false)
    expect(sendPromptMock.mock.calls.length).toBe(before)
  })
})
