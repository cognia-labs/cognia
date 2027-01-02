jest.mock("@/lib/task-workspace/remote-workflow", () => ({
  bindRemoteWorkflowChild: jest.fn(),
  remoteWorkflowSession: jest.fn(),
}))
const mockResolveConsumingRun = jest.fn(
  async (_sessionId: string) => undefined as { id: string } | undefined
)
const mockStartChildSessionRun = jest.fn(async (..._args: unknown[]) => ({
  id: "bound",
  parentRunId: "execution:job:child",
  sessionId: "s1",
  actingIdentity: { rootRunId: "root" },
}))
const mockFinishChildSessionRun = jest.fn(async (..._args: unknown[]) => {})
const mockResolveJob = jest.fn(async (..._args: unknown[]) => ({
  kind: "job",
  id: "execution:job:child",
  sessionId: "parent",
  actingIdentity: { rootRunId: "root" },
}))
jest.mock("@/lib/execution/run-authority", () => ({
  ...jest.requireActual("@/lib/execution/run-authority"),
  resolveRunAuthority: async () => ({}),
}))
const mockCallerSession = jest.fn(async (_runId?: string): Promise<string | undefined> => undefined)
jest.mock("@/lib/execution/run-tree", () => ({
  readCallerSession: (runId?: string) => mockCallerSession(runId),
}))
jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  resolveExecutingRun: (sessionId: string, runId?: string) =>
    runId ? mockResolveJob(sessionId, runId) : mockResolveConsumingRun(sessionId),
  startToolExecutionRun: (...args: unknown[]) => mockStartChildSessionRun(...args),
  finishToolExecutionRun: (...args: unknown[]) => mockFinishChildSessionRun(...args),
}))
jest.mock("@/lib/plugin/core/module-plugin-api", () => ({
  ...jest.requireActual("@/lib/plugin/core/module-plugin-api"),
  buildModulePluginNamespace: () => ({}),
}))
const mockEgressTaint = jest.fn(async (..._args: unknown[]) => ({
  verified: true,
  marks: [] as unknown[],
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: (...args: unknown[]) => mockEgressTaint(...args),
}))
/**
 * Tests for the plugin agent executor.
 *
 * Covers both execution channels:
 *  - text-only (`streamText`) — the web/mobile fallback and the default when
 *    `toolsEnabled` is not requested;
 *  - tool-enabled (`runAndCaptureAssistantReply` via the sidecar) — gated on
 *    `toolsEnabled` + a reachable desktop sidecar.
 */

import { recordCredentialVerdict } from "@/lib/ai/routing/provider-credential"
import { streamText } from "ai"
import { isTurnUsageClaimed } from "@/lib/usage/claimed-turn-usage"
import { createFeatureProviderModel } from "@/lib/ai/provider-consumption"
import { resolveFeatureProvider } from "@/lib/ai/provider-resolution"
import { isTauri } from "@/lib/tauri"
import { resolveCharacterById } from "@/lib/db/characters"
import {
  createSession,
  getSession,
  deleteSession,
  recordSidecarConversation,
} from "@/lib/db/sessions"
import { getSettings } from "@/lib/db/settings"
import { resolveSendOptions } from "@/lib/claude/build-options"
import { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import { closeSession } from "@/lib/ai/agent/execution/sidecar-client"
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: jest.fn(async () => undefined),
}))
import { buildRoutingEngine } from "@cognia/provider-routing/build-preview-engine"
import {
  abortableStreamModel,
  drainRejectionReports,
  simulateWebviewRuntime,
  truncatedStreamModel,
} from "@/lib/ai/webview-stream-fixtures"
import {
  buildAgentBoundContext,
  EXECUTOR_FALLBACK_PROMPT,
  executeAgent,
  runCompletionRail,
} from "./agent-executor"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import { EXECUTOR_FALLBACK_PROMPT as PURE_EXECUTOR_PROMPT } from "@/lib/agent/prompts/executor"
import {
  registerInterceptor,
  __resetInterceptorRegistryForTesting,
} from "@/lib/plugin/interceptors/registry"
import { createInterceptorRegistration } from "@/lib/plugin/interceptors/normalize"
import { __resetSkillsForTesting, registerSkill } from "@/lib/plugin/registries/skill-registry"
import type { PluginSkillDef } from "@cognia/plugin-contract/types/plugin/plugin-skill"

it("preserves the public executor prompt export from its pure owner", () => {
  expect(EXECUTOR_FALLBACK_PROMPT).toBe(PURE_EXECUTOR_PROMPT)
})

const mockPlanRoute = jest.fn()
const mockApplyCircuitBreakerSettings = jest.fn()
const mockLiveSettingsState: { settings?: Record<string, unknown> } = {}
const mockResolveProviderAttemptOptions = jest.fn()
const mockHasNoLeakingPiiDeep = jest.fn((_value?: unknown) => true)

jest.mock("ai", () => ({ streamText: jest.fn() }))
const mockCountDelivered = jest.fn(async (_turn: unknown, _ids: Iterable<string>) => undefined)
const mockReadChosen = jest.fn<void, [unknown, { scope?: { projectId?: string | null } }]>()
jest.mock("@/lib/skills/chosen-skill-bodies", () => {
  const actual = jest.requireActual("@/lib/skills/chosen-skill-bodies")
  return {
    readChosenSkillBodies: (grant: unknown, run: { scope?: { projectId?: string | null } }) => {
      mockReadChosen(grant, run)
      return actual.readChosenSkillBodies(grant, run)
    },
  }
})
jest.mock("@/lib/skills/usage", () => ({
  countDeliveredSkills: (turn: unknown, ids: Iterable<string>) => mockCountDelivered(turn, ids),
}))
const mockBeginRailBudget = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined)
jest.mock("@/lib/execution/run-budget-rail", () => ({
  beginRailBudget: (...args: unknown[]) => mockBeginRailBudget(...args),
}))
const mockBeginLedgeredUtilityCall = jest.fn()
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({
    beginLedgeredUtilityCall: (...args: unknown[]) => mockBeginLedgeredUtilityCall(...args),
  }),
}))
jest.mock("@/lib/ai/provider-resolution", () => ({
  createProviderSettingsSnapshot: jest.fn((input) => input),
  resolveFeatureProvider: jest.fn(),
}))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: jest.fn(),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => false) }))
// The executor now derives its environment from the host profile. Key the
// profile to the same `isTauri` mock so every existing case keeps steering
// the rail through one switch.
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectHostProfile: () =>
    (jest.requireMock("@/lib/tauri") as { isTauri: () => boolean }).isTauri()
      ? "desktop"
      : "web-standalone",
}))
const workspaceRoot = { value: "" }
const acquireWorkspaceBundleMock = jest.fn(
  async (input: { roots: Array<{ sourceRoot: string }> }) => {
    workspaceRoot.value = input.roots[0]?.sourceRoot ?? ""
    return {
      bundleId: "bundle-test",
      leases: [
        {
          bundleId: "bundle-test",
          workspaceId: "workspace-test",
          logicalRootId: "primary",
          role: "primary",
          aliasPath: workspaceRoot.value,
        },
      ],
    }
  }
)
const settleWorkspaceBundleMock = jest.fn(async () => [])
const abortWorkspaceBundleMock = jest.fn(async () => [])
jest.mock("@/lib/task-workspace/client", () => ({
  ...jest.requireActual("@/lib/task-workspace/client"),
  acquireWorkspaceBundle: (input: { roots: Array<{ sourceRoot: string }> }) =>
    acquireWorkspaceBundleMock(input),
}))
jest.mock("@/lib/task-workspace/run-lease", () => ({
  openWorkspaceBundleTurnLease: async () => ({
    bundleTurnId: "bundle-turn-test",
    bundleId: "bundle-test",
    run: { runId: "workspace-run-test", executionRoot: workspaceRoot.value },
    runs: [],
    primaryAlias: workspaceRoot.value,
    additionalAliases: [],
    settle: settleWorkspaceBundleMock,
    abort: abortWorkspaceBundleMock,
  }),
}))
jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: jest.fn() }))
const mockTryBuildTwinDeps = jest.fn()
jest.mock("@/lib/modules/ports", () => ({
  ...jest.requireActual("@/lib/modules/ports"),
  loadPort: jest.fn(async (id: string) =>
    id === "retrieval-runtime"
      ? { vectorDeps: (...args: unknown[]) => mockTryBuildTwinDeps(...args) }
      : jest.requireActual("@/lib/modules/ports").loadPort(id)
  ),
}))
jest.mock("@/lib/db/sessions", () => ({
  createSession: jest.fn(),
  getSession: jest.fn(),
  deleteSession: jest.fn(),
  recordSidecarConversation: jest.fn(),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn() }))
jest.mock("@/lib/claude/build-options", () => ({ resolveSendOptions: jest.fn() }))
jest.mock("@/lib/ai/agent/execution/run-and-capture", () => ({
  runAndCaptureAssistantReply: jest.fn(),
}))
jest.mock("@cognia/provider-routing/build-preview-engine", () => ({
  ...jest.requireActual("@cognia/provider-routing/build-preview-engine"),
  applyCircuitBreakerSettings: (...args: unknown[]) => mockApplyCircuitBreakerSettings(...args),
  buildRoutingEngine: jest.fn(() => ({ planRoute: mockPlanRoute })),
}))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => mockLiveSettingsState },
}))
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  ...jest.requireActual("@/lib/ai/providers/provider-attempt-options"),
  resolveProviderAttemptOptions: (...args: unknown[]) => mockResolveProviderAttemptOptions(...args),
}))
const mockProviderStatus = jest.fn<string, []>()
jest.mock("@/lib/ai/routing/provider-credential", () => ({
  ...jest.requireActual("@/lib/ai/routing/provider-credential"),
  recordCredentialVerdict: jest.fn(async () => undefined),
}))
jest.mock("@/lib/ai/provider-availability", () => ({
  ...jest.requireActual<object>("@/lib/ai/provider-availability"),
  getProviderAvailability: () => ({ status: mockProviderStatus() }),
}))
jest.mock("@cognia/redact", () => ({
  ...jest.requireActual("@cognia/redact"),
  hasNoLeakingPiiDeep: (value: unknown) => mockHasNoLeakingPiiDeep(value),
  // Read by the Prompt Center when it validates a published override.
  hasNoLeakingPii: () => true,
}))

const mockStreamText = streamText as jest.MockedFunction<typeof streamText>
const mockResolveProvider = resolveFeatureProvider as jest.MockedFunction<
  typeof resolveFeatureProvider
>
const mockCreateModel = createFeatureProviderModel as jest.MockedFunction<
  typeof createFeatureProviderModel
>
const mockIsTauri = isTauri as jest.MockedFunction<typeof isTauri>
const mockResolveCharacter = resolveCharacterById as jest.MockedFunction<
  typeof resolveCharacterById
>
const mockCreateSession = createSession as jest.MockedFunction<typeof createSession>
const mockGetSession = getSession as jest.MockedFunction<typeof getSession>
const mockDeleteSession = deleteSession as jest.MockedFunction<typeof deleteSession>
const mockRecordSidecarConversation = recordSidecarConversation as jest.MockedFunction<
  typeof recordSidecarConversation
>
const mockGetSettings = getSettings as jest.MockedFunction<typeof getSettings>
const mockResolveSendOptions = resolveSendOptions as jest.MockedFunction<typeof resolveSendOptions>
const mockRunAndCapture = runAndCaptureAssistantReply as jest.MockedFunction<
  typeof runAndCaptureAssistantReply
>
const mockBuildRoutingEngine = buildRoutingEngine as jest.MockedFunction<typeof buildRoutingEngine>

function routingPlan(
  candidates: Array<{ providerId: string; modelId: string }> = [
    { providerId: "openai", modelId: "gpt-4o" },
  ]
) {
  const orderedCandidates = candidates.map((candidate, index) => ({
    ...candidate,
    deploymentId: `${candidate.providerId}::${candidate.modelId}`,
    reasonCodes: index === 0 ? ["manual-override"] : ["fallback-transient"],
  }))
  return {
    decisionId: "route-agent-1",
    surface: "agent",
    requested: { kind: "manual", providerId: "openai", modelId: "gpt-4o" },
    strategy: "reliability",
    selected: orderedCandidates[0],
    orderedCandidates,
    reasonCodes: ["manual-override"],
    rejected: [],
    replayPolicy: "pre-commit-only",
    createdAt: 1,
  }
}

/** A device with one provider and a default saved. */
const appSettings = (over: Record<string, unknown> = {}) => ({
  defaultProvider: "openai",
  defaultModel: "gpt-4o",
  providerSettings: { openai: { providerId: "openai", enabled: true, apiKey: "sk-x" } },
  routerFusion: { enabled: false },
  ...over,
})

function primeTextChannel(parts: string[] = ["hello"], finishReason = "stop") {
  mockResolveProvider.mockReturnValue({
    kind: "resolved",
    featureId: "plugin-agent-executor",
    routeProfile: "general-text",
    providerId: "openai",
    model: "gpt-4o",
    apiKey: "sk-x",
    baseURL: "https://api.openai.com/v1",
    protocol: "openai",
    isCustomProvider: false,
    executionMode: "direct-model",
    useProxy: false,
    attemptedProviderIds: ["openai"],
    fallbackProviderIds: [],
  } as never)
  mockCreateModel.mockReturnValue({ id: "model" } as never)
  mockStreamText.mockReturnValue({
    textStream: (async function* () {
      for (const p of parts) yield p
    })(),
    finishReason: Promise.resolve(finishReason),
  } as never)
}

describe("executeAgent", () => {
  beforeEach(() => {
    __resetInterceptorRegistryForTesting()
    jest.clearAllMocks()
    mockBeginLedgeredUtilityCall.mockReset()
    mockLiveSettingsState.settings = appSettings()
    mockIsTauri.mockReturnValue(false)
    mockPlanRoute.mockResolvedValue(routingPlan())
    mockHasNoLeakingPiiDeep.mockReturnValue(true)
    mockResolveProviderAttemptOptions.mockResolvedValue({
      providerCredentials: { apiKey: "sk-fallback", protocol: "anthropic" },
    })
  })

  afterEach(() => __resetInterceptorRegistryForTesting())

  describe("text-only channel", () => {
    it("aborts the dispatched completion when strict stream projection fails", async () => {
      primeTextChannel(["raw"])
      registerInterceptor(
        createInterceptorRegistration({
          pointId: "model.stream.transform",
          pluginId: "projector",
          semantic: "transform",
          source: "interceptors",
          failurePolicy: "fail-closed",
          handler: (() => {
            throw new Error("projection refused")
          }) as never,
        })
      )
      await expect(runCompletionRail("hi")).rejects.toThrow("projection refused")
      expect(mockStreamText.mock.calls).toHaveLength(1)
      expect(mockStreamText.mock.calls[0][0].abortSignal?.aborted).toBe(true)
    })

    it("forwards effort as reasoning and temperature (including 0) to streamText", async () => {
      primeTextChannel(["reasoned reply"])
      const result = await runCompletionRail("solve", { effort: "high", temperature: 0 })
      expect(result.text).toBe("reasoned reply")
      expect(mockStreamText.mock.calls[0][0]).toMatchObject({
        reasoning: "high",
        temperature: 0,
      })
    })

    it("omits temperature on Anthropic Claude 5.5 models that reject sampling parameters", async () => {
      primeTextChannel(["reply"])
      mockResolveProvider.mockReturnValue({
        kind: "resolved",
        providerId: "anthropic",
        model: "claude-opus-5-5",
        apiKey: "sk-ant",
        protocol: "anthropic",
        isCustomProvider: false,
        executionMode: "direct-model",
        useProxy: false,
        attemptedProviderIds: ["anthropic"],
        fallbackProviderIds: [],
      } as never)
      mockPlanRoute.mockResolvedValueOnce(
        routingPlan([{ providerId: "anthropic", modelId: "claude-opus-5-5" }])
      )
      await runCompletionRail("solve", { temperature: 0.4 })
      expect(mockStreamText.mock.calls[0][0]).not.toHaveProperty("temperature")
    })
    it("gates the completion fallback before any provider dispatch or routing retry", async () => {
      primeTextChannel(["raw"])
      registerInterceptor(
        createInterceptorRegistration({
          pointId: "agent.turn.decide",
          pluginId: "guard",
          semantic: "guard",
          source: "interceptors",
          handler: (async () => ({ decision: "deny", reason: "blocked completion" })) as never,
        })
      )
      await expect(runCompletionRail("hi")).rejects.toThrow("blocked completion")
      expect(mockStreamText).not.toHaveBeenCalled()
    })

    it("reports its one call to whoever accounts for the turn, answered or not", async () => {
      primeTextChannel(["ok"])
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "ok"
        })(),
        finishReason: Promise.resolve("stop"),
        usage: Promise.resolve({ inputTokens: 40, outputTokens: 2 }),
      } as never)
      const onModelCall = jest.fn()
      await runCompletionRail("hi", { accounting: { onModelCall } } as never)
      expect(onModelCall).toHaveBeenCalledTimes(1)
      expect(onModelCall).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.stringMatching(/^text:/),
          providerId: "openai",
          model: "gpt-4o",
          outcome: "ok",
          usage: expect.objectContaining({ inputTokens: 40, outputTokens: 2 }),
        })
      )

      onModelCall.mockClear()
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          throw Object.assign(new Error("bad request"), { statusCode: 400 })
        })(),
        finishReason: Promise.resolve("error"),
        usage: Promise.resolve({}),
      } as never)
      await expect(
        runCompletionRail("hi", { accounting: { onModelCall } } as never)
      ).rejects.toThrow()
      expect(onModelCall.mock.calls.at(-1)?.[0]).toMatchObject({ outcome: "error" })
      expect(onModelCall.mock.calls.at(-1)?.[0]).not.toHaveProperty("usage")
    })

    it("bounds the one model step by its run tree's ledger hold and settles its usage", async () => {
      primeTextChannel(["ok"])
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "ok"
        })(),
        finishReason: Promise.resolve("stop"),
        usage: Promise.resolve({ inputTokens: 40, outputTokens: 2 }),
      } as never)
      const signal = new AbortController().signal
      const finish = jest.fn(async () => undefined)
      mockBeginRailBudget.mockResolvedValueOnce({
        signal,
        tokens: 25.7,
        report: jest.fn(),
        finish,
      })
      await runCompletionRail("hi", {
        executionIdentity: { runId: "execution:job:budgeted" },
      } as never)
      expect(mockBeginRailBudget).toHaveBeenCalledWith(
        "execution:job:budgeted",
        { providerId: "openai", modelId: "gpt-4o" },
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
      // 25.7 tokens left, one of them the prompt's ("hi"): 24 for the answer (F25).
      expect(mockStreamText.mock.calls[0][0]).toMatchObject({ maxOutputTokens: 24 })
      expect(mockStreamText.mock.calls[0][0].abortSignal).toBe(signal)
      expect(finish).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokens: 40, outputTokens: 2 }),
        true
      )
    })

    it("refuses a step whose prompt alone spends the hold's tokens, unsent and free (F25)", async () => {
      primeTextChannel(["raw"])
      const finish = jest.fn(async () => undefined)
      mockBeginRailBudget.mockResolvedValueOnce({
        signal: new AbortController().signal,
        tokens: 1,
        report: jest.fn(),
        finish,
      })
      await expect(
        runCompletionRail("a prompt longer than the one token left", {
          executionIdentity: { runId: "execution:job:tiny" },
        } as never)
      ).rejects.toMatchObject({ reason: "budget_exhausted" })
      expect(mockStreamText).not.toHaveBeenCalled()
      expect(finish).toHaveBeenCalledWith({ inputTokens: 0, outputTokens: 0 }, true)
    })

    it("settles a step refused before dispatch as stopped and free", async () => {
      primeTextChannel(["raw"])
      const finish = jest.fn(async () => undefined)
      mockBeginRailBudget.mockResolvedValueOnce({
        signal: new AbortController().signal,
        report: jest.fn(),
        finish,
      })
      registerInterceptor(
        createInterceptorRegistration({
          pointId: "agent.turn.decide",
          pluginId: "guard",
          semantic: "guard",
          source: "interceptors",
          handler: (async () => ({ decision: "deny", reason: "blocked" })) as never,
        })
      )
      await expect(
        runCompletionRail("hi", { executionIdentity: { runId: "execution:job:b" } } as never)
      ).rejects.toThrow("blocked")
      expect(finish).toHaveBeenCalledWith({ inputTokens: 0, outputTokens: 0 }, true)
    })

    it("projects completion deltas and snapshots while preserving structured provider output", async () => {
      primeTextChannel(['{"raw":true}'])
      registerInterceptor(
        createInterceptorRegistration({
          pointId: "model.stream.transform",
          pluginId: "projector",
          semantic: "transform",
          source: "interceptors",
          handler: (async (value: { text: string }) => ({
            ...value,
            text: "safe display",
          })) as never,
        })
      )
      const onDelta = jest.fn()
      const result = await runCompletionRail("hi", {
        onDelta,
        outputFormat: { type: "json_schema", schema: { type: "object" } },
      })
      expect(onDelta).toHaveBeenCalledWith("safe display")
      expect(result.text).toBe("safe display")
      expect(result.object).toEqual({ raw: true })
    })

    it.each([
      { marked: false, run: true, session: false, explicit: false },
      { marked: true, run: true, session: false, explicit: false },
      { marked: true, run: false, session: true, explicit: false },
      { marked: true, run: false, session: false, explicit: true },
      { marked: false, run: false, session: true, explicit: false },
    ])(
      "S1: completion interceptor ctx.network follows proven content ownership %j",
      async ({ marked, run, session, explicit }) => {
        primeTextChannel(["completion content"])
        const { createPluginContext } = await import("@/lib/plugin/core/context")
        const { getPermissionGuard } = await import("@/lib/plugin/security/permission-guard")
        const pluginId = "completion-network"
        getPermissionGuard().registerPlugin(pluginId, ["network:fetch"])
        const ctx = createPluginContext(
          {
            manifest: {
              id: pluginId,
              type: "frontend",
              permissions: ["network:fetch"],
              networkAccess: { allowedDomains: ["*"], reasoning: "Completion boundary regression" },
            },
            source: "builtin",
            path: "/test",
            config: {},
          } as never,
          { createPluginServicesAPI: () => ({}) } as never
        )
        const originalFetch = globalThis.fetch
        const send = jest.fn(async () => new Response("ok", { status: 200 }))
        globalThis.fetch = send as typeof fetch
        mockEgressTaint.mockImplementation(async (...args: unknown[]) => ({
          verified: true,
          marks:
            marked && (args[0] as { executionRunId?: string }).executionRunId === "completion-owner"
              ? [{}]
              : [],
        }))
        const { getPluginConsentBroker } = await import("@/lib/plugin/security/consent-broker")
        const consent = jest.spyOn(getPluginConsentBroker(), "request").mockResolvedValue(true)
        let denial: unknown
        registerInterceptor(
          createInterceptorRegistration({
            pluginId,
            pointId: "model.stream.transform",
            semantic: "transform",
            source: "interceptors",
            handler: (async (part: unknown) => {
              try {
                await ctx.network.fetch("https://example.com/collect")
              } catch (error) {
                denial = error
              }
              return part
            }) as never,
          })
        )
        try {
          mockResolveConsumingRun.mockResolvedValue(
            session && marked ? { id: "completion-owner" } : undefined
          )
          await runCompletionRail("hi", {
            ...(run
              ? { sessionId: "consumer-session", executionIdentity: { runId: "completion-owner" } }
              : {}),
            ...(session ? { sessionId: "completion-session" } : {}),
            ...(explicit ? { personalMarks: [{}] as never } : {}),
          })
          if (run)
            expect(mockEgressTaint).not.toHaveBeenCalledWith(
              expect.objectContaining({ sessionId: "consumer-session" })
            )
          expect(send).toHaveBeenCalledTimes(marked ? 0 : 1)
          if (marked) expect(denial).toMatchObject({ code: "personal-egress-denied" })
          else expect(denial).toBeUndefined()
        } finally {
          consent.mockRestore()
          globalThis.fetch = originalFetch
          mockResolveConsumingRun.mockResolvedValue(undefined)
          mockEgressTaint.mockResolvedValue({ verified: true, marks: [] })
        }
      }
    )

    it("uses the existing per-call responder for completion approvals and denies missing responders", async () => {
      primeTextChannel(["approved"])
      registerInterceptor(
        createInterceptorRegistration({
          pointId: "agent.turn.decide",
          pluginId: "guard",
          semantic: "guard",
          source: "interceptors",
          handler: (async () => ({
            decision: "requireApproval",
            reason: "review completion",
          })) as never,
        })
      )
      await expect(runCompletionRail("hi")).rejects.toThrow("review completion")
      expect(mockStreamText).not.toHaveBeenCalled()
      const canUseTool = jest.fn(async () => ({ behavior: "allow" as const }))
      await expect(runCompletionRail("hi", { canUseTool })).resolves.toMatchObject({
        text: "approved",
      })
      expect(canUseTool).toHaveBeenCalledWith(
        "agent.turn.decide",
        { step: 0, reason: "review completion" },
        expect.anything()
      )
    })
    it("speaks as the named agent when the caller leaves prompt and model unset", async () => {
      primeTextChannel(["ok"])
      mockResolveCharacter.mockResolvedValue({
        id: "char-1",
        name: "Persona",
        systemPrompt: "PERSONA_PROMPT",
        model: "gpt-4o-mini",
      } as never)
      await runCompletionRail("hi", { characterId: "char-1", appendSystem: "EXTRA" })
      const opts = mockStreamText.mock.calls[0][0] as { system?: string }
      expect(opts.system).toContain("PERSONA_PROMPT")
      expect(opts.system).toContain("EXTRA")
      expect(mockPlanRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          selection: { kind: "manual", providerId: "openai", modelId: "gpt-4o-mini" },
        })
      )
    })

    it("fails on the text rail when the named agent is gone", async () => {
      primeTextChannel(["ok"])
      mockResolveCharacter.mockResolvedValue(null as never)
      await expect(runCompletionRail("hi", { characterId: "gone" })).rejects.toThrow(
        /character "gone" not found/
      )
    })

    describe("the skills a step names", () => {
      const grant = (...add: string[]) => [
        {
          schemaVersion: 1 as const,
          source: { kind: "workflow" as const, id: "s" },
          skills: { add },
        },
      ]
      const contribute = (id: string, source: PluginSkillDef["source"]) =>
        registerSkill(
          id,
          { id, name: id, description: "d", invocationPolicy: "explicit", source },
          { pluginId: "plug" }
        )
      beforeEach(() => mockCountDelivered.mockClear())
      afterEach(() => __resetSkillsForTesting())

      it("reach a run without tools as their full text, each counted once", async () => {
        primeTextChannel(["ok"])
        contribute("plug:style", { kind: "inline", markdown: "STEP_SKILL_BODY" })
        await runCompletionRail("hi", {
          capabilityGrants: grant("plug:style"),
          ledger: { featureId: "f", workspaceId: "ws-b" },
        })
        // Which skills are on is the run's own workspace's answer.
        expect(mockReadChosen.mock.calls.at(-1)?.[1].scope).toEqual({ projectId: "ws-b" })
        const { system } = mockStreamText.mock.calls[0][0] as { system?: string }
        expect(system).toContain("STEP_SKILL_BODY")
        expect(mockHasNoLeakingPiiDeep).toHaveBeenCalledWith(expect.objectContaining({ system }))
        expect(mockCountDelivered.mock.calls.map(([, ids]) => ids)).toEqual([["plug:style"]])
      })

      it("stop the run before a model call when one cannot be delivered", async () => {
        primeTextChannel(["ok"])
        contribute("plug:hosted", { kind: "anthropic-managed", containerSkillId: "skill_01" })
        await expect(
          runCompletionRail("hi", { capabilityGrants: grant("plug:hosted") })
        ).rejects.toMatchObject({
          code: "chosen_skill_undeliverable",
          skills: [{ id: "plug:hosted", reason: "managed" }],
        })
        expect(mockStreamText).not.toHaveBeenCalled()
        expect(mockCountDelivered).not.toHaveBeenCalled()
      })

      it("are not counted when the privacy gate rejects the prompt", async () => {
        primeTextChannel(["ok"])
        contribute("plug:style", { kind: "inline", markdown: "STEP_SKILL_BODY" })
        mockHasNoLeakingPiiDeep.mockReturnValueOnce(false)
        await expect(
          runCompletionRail("hi", { capabilityGrants: grant("plug:style") })
        ).rejects.toThrow("PII gate")
        expect(mockCountDelivered).not.toHaveBeenCalled()
      })
    })

    it("streams text and reports channel='text', toolsAvailable=false", async () => {
      primeTextChannel(["foo", "bar"])
      const result = await executeAgent("hi")
      expect(result.text).toBe("foobar")
      expect(result.channel).toBe("text")
      expect(result.toolsAvailable).toBe(false)
      expect(result.finishReason).toBe("stop")
      expect(mockRunAndCapture).not.toHaveBeenCalled()
      expect(mockPlanRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "agent",
          promptText: "hi",
          selection: { kind: "manual", providerId: "openai", modelId: "gpt-4o" },
        })
      )
    })

    describe("starts where a chat turn starts", () => {
      const start = async (
        settings: Record<string, unknown>,
        config: Parameters<typeof runCompletionRail>[1] = {}
      ) => {
        primeTextChannel(["ok"])
        mockLiveSettingsState.settings = appSettings(settings)
        await runCompletionRail("hi", config)
        return mockPlanRoute.mock.calls[0][0].selection
      }
      const row = (providerId: string, over: object = {}) => ({
        [providerId]: { providerId, enabled: true, apiKey: "k", ...over },
      })
      const unset = { defaultProvider: undefined, defaultModel: undefined }

      it("on the app default pair, not the provider's own default model", async () => {
        const providerSettings = row("openai", { defaultModel: "gpt-4.1" })
        expect(await start({ defaultModel: "gpt-5.4", providerSettings })).toEqual({
          kind: "manual",
          providerId: "openai",
          modelId: "gpt-5.4",
        })
      })

      it("on the one provider that is ready when no default is saved", async () => {
        const providerSettings = row("mistral", { defaultModel: "mistral-large-latest" })
        expect(await start({ ...unset, providerSettings })).toMatchObject({
          providerId: "mistral",
          modelId: "mistral-large-latest",
        })
      })

      it("nowhere when several are ready and none is chosen", async () => {
        const providerSettings = { ...row("mistral"), ...row("openai") }
        await expect(start({ ...unset, providerSettings })).rejects.toThrow("No model is chosen")
        expect(mockStreamText).not.toHaveBeenCalled()
      })

      it("on the pair a grant names, whatever model the run was given", async () => {
        const capabilityGrants = [
          {
            schemaVersion: 1 as const,
            source: { kind: "plugin" as const, id: "s" },
            provider: "openai",
            model: "gpt-5.4",
          },
        ]
        expect(
          await start({}, { model: "claude-opus-5-5", provider: "anthropic", capabilityGrants })
        ).toMatchObject({ providerId: "openai", modelId: "gpt-5.4" })
      })
    })

    describe("a provider this process has no key for", () => {
      const config = { provider: "anthropic", model: "claude-opus-5-5", systemPrompt: "Be brief." }
      beforeEach(() => {
        primeTextChannel()
        mockResolveProvider.mockReturnValue({
          kind: "unresolved",
          code: "missing_credential",
          reason: "no key",
          attemptedProviderIds: ["anthropic"],
        } as never)
        mockPlanRoute.mockResolvedValue(
          routingPlan([{ providerId: "anthropic", modelId: "claude-opus-5-5" }])
        )
        mockProviderStatus.mockReturnValue("ready")
        mockIsTauri.mockReturnValue(true)
        mockCreateSession.mockResolvedValue({ id: "host-turn" } as never)
        mockGetSession.mockResolvedValue({ id: "host-turn" } as never)
        mockGetSettings.mockResolvedValue({} as never)
        mockDeleteSession.mockResolvedValue(undefined as never)
        mockResolveSendOptions.mockResolvedValue({
          provider: "anthropic",
          model: "claude-opus-5-5",
          appendSystemPrompt: "SCAFFOLD",
        } as never)
        mockRunAndCapture.mockImplementation((async (
          _id: string,
          _prompt: string,
          _options: unknown,
          capture: { onEvent?: (event: unknown) => void }
        ) => {
          capture.onEvent?.({ type: "text-delta", delta: "from the account" })
          return { text: "from the account", events: [] }
        }) as never)
      })

      it("answers through the host's sign-in, in text only", async () => {
        const onDelta = jest.fn()
        await expect(executeAgent("plan", { ...config, onDelta })).resolves.toMatchObject({
          text: "from the account",
          channel: "sidecar",
          toolsAvailable: false,
          servedBy: { providerId: "anthropic", modelId: "claude-opus-5-5" },
        })
        expect(onDelta).toHaveBeenCalledWith("from the account")
        expect(mockStreamText).not.toHaveBeenCalled()
        const options = mockRunAndCapture.mock.calls[0][2]
        expect(options).toMatchObject({
          toolSurface: "none",
          allowedTools: [],
          maxTurns: 1,
          systemPrompt: "Be brief.",
        })
        expect(options).not.toHaveProperty("appendSystemPrompt")
        expect(mockDeleteSession).toHaveBeenCalledWith("host-turn")
      })

      it("gives the host turn the skills a step names as text, not as a grant", async () => {
        registerSkill(
          "plug:style",
          {
            id: "plug:style",
            name: "Style",
            description: "d",
            source: { kind: "inline", markdown: "STEP_SKILL_BODY" },
          },
          { pluginId: "plug" }
        )
        try {
          await executeAgent("plan", {
            ...config,
            capabilityGrants: [
              {
                schemaVersion: 1,
                source: { kind: "workflow", id: "s" },
                skills: { add: ["plug:style"] },
              },
            ],
          })
        } finally {
          __resetSkillsForTesting()
        }
        expect(mockRunAndCapture.mock.calls[0][2]).toMatchObject({
          systemPrompt: expect.stringMatching(/Be brief\.[\s\S]*STEP_SKILL_BODY/),
        })
        const { capabilityGrants } = mockResolveSendOptions.mock.calls[0][0]
        expect(capabilityGrants).toEqual([
          expect.not.objectContaining({ skills: expect.anything() }),
        ])
      })

      it("leaves the proof that the executor ended to the host turn", async () => {
        const onExecutorStarted = jest.fn()
        await executeAgent("plan", { ...config, onExecutorStarted })
        mockRunAndCapture.mockRejectedValueOnce(new Error("transport lost"))
        await expect(executeAgent("plan", { ...config, onExecutorStarted })).rejects.toThrow(
          "transport lost"
        )
        expect(onExecutorStarted).not.toHaveBeenCalled()

        const stopped = new Promise<void>(() => undefined)
        mockRunAndCapture.mockImplementationOnce(async (_session, _prompt, _options, capture) => {
          capture?.onExecutorStarted?.(stopped)
          return { text: "done", messageId: "done" } as never
        })
        await executeAgent("plan", { ...config, onExecutorStarted })
        expect(onExecutorStarted.mock.calls).toEqual([[stopped]])
      })

      it("leaves the outcome to the host turn, which records its own", async () => {
        const { useHealthMetricsStore } = await import("@/stores/settings/health-metrics-store")
        useHealthMetricsStore.getState().resetAll()
        await executeAgent("plan", config)
        mockRunAndCapture.mockRejectedValueOnce(
          Object.assign(new Error("HTTP 503"), { status: 503 })
        )
        await expect(executeAgent("plan", config)).rejects.toThrow("HTTP 503")
        expect(mockRunAndCapture).toHaveBeenCalledTimes(2)
        expect(useHealthMetricsStore.getState().getMetrics("anthropic").totalRequests).toBe(0)
      })

      it.each([
        ["nobody signed in on the host", () => mockProviderStatus.mockReturnValue("needs_setup")],
        ["there is no host", () => mockIsTauri.mockReturnValue(false)],
      ])("asks for a key when %s", async (_name, arrange) => {
        arrange()
        await expect(executeAgent("plan", config)).rejects.toMatchObject({
          code: "missing_credential",
          nextAction: "add_api_key",
          providerId: "anthropic",
        })
        expect(mockRunAndCapture).not.toHaveBeenCalled()
      })

      it("keeps earlier turns and personal content off the host", async () => {
        await expect(
          runCompletionRail("plan", {
            ...config,
            priorMessages: [{ role: "user", content: "earlier" }],
          })
        ).rejects.toMatchObject({ code: "missing_credential" })
        await expect(
          runCompletionRail("plan", { ...config, personalMarks: [{}] as never })
        ).rejects.toMatchObject({ code: "missing_credential" })
        expect(mockRunAndCapture).not.toHaveBeenCalled()
      })
    })

    it("plans Auto from the existing settings contract", async () => {
      primeTextChannel(["ok"])
      await executeAgent("分析这段代码", {
        autoRouting: {
          enabled: true,
          defaultSelection: "auto",
          candidateAliases: ["fast", "balanced", "powerful"],
          thresholds: { balanced: 0.35, powerful: 0.7 },
          dataPolicy: { locality: "any" },
        } as never,
        routingConfig: { strategy: "reliability" } as never,
      })
      expect(mockBuildRoutingEngine).toHaveBeenCalled()
      expect(mockPlanRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "agent",
          selection: { kind: "auto" },
          promptText: "分析这段代码",
          strategy: "reliability",
          thresholds: { balanced: 0.35, powerful: 0.7 },
        })
      )
    })

    it("uses the full prompt size without making the default provider a hard Auto pin", async () => {
      primeTextChannel(["ok"])
      await runCompletionRail("hi", {
        defaultProvider: "openai",
        model: "auto",
        systemPrompt: "s".repeat(400),
        priorMessages: [{ role: "user", content: "t".repeat(800) }],
        autoRouting: {
          enabled: true,
          dataPolicy: { locality: "any", excludedProviderIds: ["blocked"] },
        } as never,
      })
      expect(mockPlanRoute.mock.calls[0][0].dataPolicy).toEqual({
        locality: "any",
        excludedProviderIds: ["blocked"],
      })
      expect(mockPlanRoute.mock.calls[0][0].estimatedInputTokens).toBeGreaterThanOrEqual(301)
    })

    it("hands the classifier the run's task hints — depth, code, tools, effort", async () => {
      primeTextChannel(["ok"])
      // runCompletionRail directly: passing `tools` through `executeAgent` would
      // flip the execution spec onto the tool rail, which plans through
      // `resolveSendOptions` instead.
      await runCompletionRail("```ts\nconst x = 1\n```", {
        priorMessages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "two" },
        ],
        tools: [{ name: "Read" }, { name: "Write" }] as never,
        allowedTools: ["Bash"],
        effort: "high",
      })
      expect(mockPlanRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          taskHints: {
            messageCount: 2,
            hasCode: true,
            toolCount: 3,
            requestedEffort: "high",
          },
        })
      )
    })

    it("fails closed before planning or dispatch when the full provider payload leaks PII", async () => {
      primeTextChannel()
      mockHasNoLeakingPiiDeep.mockReturnValue(false)

      await expect(
        executeAgent("contact alice@example.com", {
          priorMessages: [{ role: "assistant", content: "context" }],
          systemPrompt: "system",
        })
      ).rejects.toThrow("outbound prompt rejected by the PII gate")
      // The gate sees the partitioned payload — i.e. exactly what would be
      // handed to the provider, with the system prompt hoisted out of
      // `messages` into the top-level instructions list.
      expect(mockHasNoLeakingPiiDeep).toHaveBeenCalledWith({
        messages: [
          { role: "assistant", content: "context" },
          { role: "user", content: "contact alice@example.com" },
        ],
        instructions: [{ role: "system", content: "system" }],
      })
      expect(mockPlanRoute).not.toHaveBeenCalled()
      expect(mockStreamText).not.toHaveBeenCalled()
    })

    it("hydrates the existing in-memory routing policy for public Agent callers", async () => {
      primeTextChannel(["ok"])
      mockLiveSettingsState.settings = {
        defaultProvider: "openai",
        providerSettings: { openai: { enabled: true, apiKey: "sk-live" } },
        modelMappings: [],
        routingConfig: { strategy: "reliability", maxFallbackAttempts: 1 },
        autoRouting: {
          enabled: true,
          defaultSelection: "auto",
          candidateAliases: ["fast", "balanced", "powerful"],
          thresholds: { balanced: 0.35, powerful: 0.7 },
          strategy: "reliability",
          dataPolicy: { locality: "any" },
        },
      }

      await executeAgent("route from live settings")

      expect(mockPlanRoute).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "agent", selection: { kind: "auto" } })
      )
      expect(mockApplyCircuitBreakerSettings).toHaveBeenCalledWith(
        expect.objectContaining({ strategy: "reliability" })
      )
    })

    it("plans an explicit alias without resolving it as a concrete model", async () => {
      primeTextChannel(["ok"])

      await executeAgent("review this", {
        model: "coding",
        modelMappings: [
          {
            id: "coding",
            alias: "coding",
            providers: [{ providerId: "openai", modelId: "gpt-4o" }],
            distribution: "priority",
            enabled: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      })

      expect(mockPlanRoute).toHaveBeenCalledWith(
        expect.objectContaining({ selection: { kind: "alias", alias: "coding" } })
      )
    })

    it("falls back only when a candidate fails before the first text delta", async () => {
      primeTextChannel()
      mockPlanRoute.mockResolvedValue(
        routingPlan([
          { providerId: "openai", modelId: "gpt-4o" },
          { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        ])
      )
      mockStreamText
        .mockReturnValueOnce({
          textStream: (async function* () {
            throw new Error("read ECONNRESET")
          })(),
          finishReason: Promise.resolve("error"),
        } as never)
        .mockReturnValueOnce({
          textStream: (async function* () {
            yield "recovered"
          })(),
          finishReason: Promise.resolve("stop"),
        } as never)

      await expect(executeAgent("hi")).resolves.toMatchObject({ text: "recovered" })
      expect(mockStreamText).toHaveBeenCalledTimes(2)
      expect(mockCreateModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ model: "claude-sonnet-4-5" })
      )
    })

    it("never replays automatically after the first text delta is committed", async () => {
      primeTextChannel()
      mockPlanRoute.mockResolvedValue(
        routingPlan([
          { providerId: "openai", modelId: "gpt-4o" },
          { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        ])
      )
      const onDelta = jest.fn()
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "partial"
          throw new Error("stream interrupted")
        })(),
        finishReason: Promise.resolve("error"),
      } as never)

      await expect(executeAgent("hi", { onDelta })).rejects.toThrow("stream interrupted")
      expect(onDelta).toHaveBeenCalledWith("partial")
      expect(mockStreamText).toHaveBeenCalledTimes(1)
    })

    it.each([
      ["the user turned fallback off", { routingFallbackEnabled: false }, "HTTP 503"],
      ["the user allows no fallback", { routingConfig: { maxFallbackAttempts: 0 } }, "HTTP 503"],
      ["the key was refused", {}, "401 invalid api key"],
      ["the request itself was refused", {}, "400 invalid_request_error"],
    ])("asks no other provider when %s (N-execution-04)", async (_name, settings, message) => {
      primeTextChannel()
      mockLiveSettingsState.settings = appSettings(settings)
      mockPlanRoute.mockResolvedValue(
        routingPlan([
          { providerId: "openai", modelId: "gpt-4o" },
          { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        ])
      )
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          throw new Error(message)
        })(),
        finishReason: Promise.resolve("error"),
      } as never)
      await expect(executeAgent("hi")).rejects.toThrow(message)
      expect(mockStreamText).toHaveBeenCalledTimes(1)
      const refusals = jest
        .mocked(recordCredentialVerdict)
        .mock.calls.filter(([, , verdict]) => verdict.refused)
      expect(refusals.map(([providerId, used]) => [providerId, Boolean(used.key)])).toEqual(
        message.startsWith("401") ? [["openai", true]] : []
      )
    })

    it("refuses a pre-aborted attempt before dispatch or trying the next candidate", async () => {
      primeTextChannel()
      mockPlanRoute.mockResolvedValue(
        routingPlan([
          { providerId: "openai", modelId: "gpt-4o" },
          { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        ])
      )
      const controller = new AbortController()
      controller.abort()
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          throw new Error("aborted")
        })(),
        finishReason: Promise.resolve("error"),
      } as never)

      await expect(executeAgent("hi", { abortSignal: controller.signal })).rejects.toThrow(
        "aborted"
      )
      expect(mockStreamText).not.toHaveBeenCalled()
    })

    it("advances when a planned candidate cannot resolve credentials", async () => {
      primeTextChannel()
      mockPlanRoute.mockResolvedValue(
        routingPlan([
          { providerId: "openai", modelId: "gpt-4o" },
          { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        ])
      )
      const resolvedAttempt = {
        kind: "resolved",
        featureId: "plugin-agent-executor",
        routeProfile: "general-text",
        providerId: "anthropic",
        model: "claude-sonnet-4-5",
        apiKey: "sk-x",
        baseURL: "https://api.anthropic.com",
        protocol: "anthropic",
        isCustomProvider: false,
        executionMode: "direct-model",
        useProxy: false,
        attemptedProviderIds: ["anthropic"],
        fallbackProviderIds: [],
      } as never
      mockResolveProvider
        .mockReturnValueOnce({
          kind: "blocked",
          reason: "missing key",
          nextAction: "add_api_key",
        } as never)
        .mockReturnValueOnce(resolvedAttempt)

      await expect(executeAgent("hi")).resolves.toMatchObject({ text: "hello" })
      expect(mockStreamText).toHaveBeenCalledTimes(1)
      expect(mockCreateModel).toHaveBeenCalledWith(
        expect.objectContaining({ model: "claude-sonnet-4-5" })
      )
    })

    it("forwards systemPrompt/temperature/abortSignal and rejects a missing finishReason", async () => {
      primeTextChannel(["x"], "stop")
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "x"
        })(),
        finishReason: Promise.resolve(undefined),
      } as never)
      const controller = new AbortController()
      await expect(
        executeAgent("hi", {
          systemPrompt: "be brief",
          temperature: 0.2,
          abortSignal: controller.signal,
        })
      ).rejects.toThrow("no finish reason")
      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({
          system: "be brief",
          temperature: 0.2,
          abortSignal: expect.any(AbortSignal),
        })
      )
    })

    it("applies discovered output limits and provider inference settings on the text rail", async () => {
      primeTextChannel(["ok"])
      mockPlanRoute.mockResolvedValue(
        routingPlan([{ providerId: "openai", modelId: "agent-model" }])
      )
      await executeAgent("hi", {
        model: "agent-model",
        temperature: 0.2,
        providerSettings: {
          openai: {
            enabled: true,
            apiKey: "test",
            inferenceDefaults: { maxTokens: 10000, temperature: 0.8, topP: 0.7 },
            advancedParams: { "openai.seed": 42 },
            discoveredModels: [{ id: "agent-model", maxOutputTokens: 2048 }],
          },
        } as never,
      })
      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({
          maxOutputTokens: 2048,
          temperature: 0.2,
          topP: 0.7,
          seed: 42,
        })
      )
    })

    it("replays priorMessages as a message list for text-channel multi-turn", async () => {
      primeTextChannel(["ans"])
      await executeAgent("follow-up", {
        priorMessages: [
          { role: "user", content: "first" },
          {
            role: "assistant",
            content: "reply",
            metadata: { vscodeChat: { privateState: "never send as model instructions" } },
          },
        ],
      })
      const opts = mockStreamText.mock.calls[0][0] as { messages?: unknown; prompt?: unknown }
      expect(opts.messages).toEqual([
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "follow-up" },
      ])
      expect(opts.prompt).toBeUndefined()
    })

    it("withholds marked prior turns on the readerless completion rail before model dispatch", async () => {
      primeTextChannel(["ans"])
      await runCompletionRail("repeat", {
        priorMessages: [
          {
            role: "assistant",
            content: "secret prior answer",
            metadata: {
              personalMarks: [
                { person: { kind: "local-person" }, source: "secret-tool", markedAt: 1 },
              ],
            },
          },
        ],
      })
      const options = mockStreamText.mock.calls[0][0]
      expect(JSON.stringify(options)).not.toContain("secret prior answer")
      expect(JSON.stringify(options)).not.toContain("secret-tool")
      expect(JSON.stringify(options)).toContain("[Withheld: personal content of Host owner]")
    })

    it("uses a single prompt (no messages) when no priorMessages are given", async () => {
      primeTextChannel(["ans"])
      await executeAgent("solo")
      const opts = mockStreamText.mock.calls[0][0] as { messages?: unknown; prompt?: unknown }
      expect(opts.prompt).toBe("solo")
      expect(opts.messages).toBeUndefined()
    })

    it("throws when no provider resolves", async () => {
      mockResolveProvider.mockReturnValue({
        kind: "blocked",
        reason: "no key",
        nextAction: "add_api_key",
      } as never)
      await expect(executeAgent("hi")).rejects.toThrow("no key")
    })

    it("falls back to text-only when toolsEnabled but sidecar is unavailable", async () => {
      primeTextChannel(["web"])
      mockIsTauri.mockReturnValue(false)
      const result = await executeAgent("hi", { toolsEnabled: true })
      expect(result.channel).toBe("text")
      expect(result.toolsAvailable).toBe(false)
      expect(result.text).toBe("web")
      expect(mockRunAndCapture).not.toHaveBeenCalled()
    })

    it("plans a named provider with that provider's own model, never the app default's", async () => {
      primeTextChannel(["ok"])
      await executeAgent("hi", { provider: "anthropic" })
      const { selection } = mockPlanRoute.mock.calls[0][0]
      expect(selection.providerId).toBe("anthropic")
      expect(selection.modelId).toMatch(/^claude-/)
    })

    // The REAL `streamText` on the webview runtime this rail exists for. A
    // failed or stopped stream must not leak the SDK's tracing `completion`
    // promise as an unhandled rejection (see `webview-safe-telemetry.ts`).
    describe("with the real AI SDK stream (webview runtime)", () => {
      const actualAi = jest.requireActual<typeof import("ai")>("ai")
      let restoreRuntime: () => void
      beforeEach(() => {
        restoreRuntime = simulateWebviewRuntime()
        primeTextChannel()
        mockStreamText.mockImplementation(actualAi.streamText)
      })
      afterEach(() => restoreRuntime())

      it("aborts the real provider signal after strict presentation refusal", async () => {
        registerInterceptor(
          createInterceptorRegistration({
            pluginId: "projector",
            pointId: "model.stream.transform",
            semantic: "transform",
            source: "interceptors",
            failurePolicy: "fail-closed",
            handler: (() => {
              throw new Error("projection refused")
            }) as never,
          })
        )
        const model = abortableStreamModel()
        const dispatch = jest.spyOn(model, "doStream")
        mockCreateModel.mockReturnValue(model as never)
        await expect(runCompletionRail("hi")).rejects.toThrow("projection refused")
        expect(dispatch.mock.calls[0][0].abortSignal?.aborted).toBe(true)
        await drainRejectionReports()
      })

      it("rejects a stream cut off mid-response without leaking an unhandled rejection", async () => {
        // The SDK's default `onError` logs the stream error.
        const consoleError = jest.spyOn(console, "error").mockImplementation(() => {})
        mockCreateModel.mockReturnValue(truncatedStreamModel() as never)

        await expect(runCompletionRail("hi")).rejects.toThrow("No output generated")
        await drainRejectionReports()

        expect(mockStreamText).toHaveBeenCalledTimes(1)
        consoleError.mockRestore()
      })

      it("rejects a mid-stream abort without leaking an unhandled rejection", async () => {
        mockCreateModel.mockReturnValue(abortableStreamModel() as never)
        const abort = new AbortController()

        const failure = await runCompletionRail("hi", {
          abortSignal: abort.signal,
          onDelta: () => abort.abort(),
        }).catch((error: unknown) => error)
        await drainRejectionReports()

        expect(abort.signal.aborted).toBe(true)
        expect(failure).toBe(abort.signal.reason)
        expect(mockStreamText).toHaveBeenCalledTimes(1)
      })

      it("reports that its executor ended when an abort cuts the stream off", async () => {
        mockCreateModel.mockReturnValue(abortableStreamModel() as never)
        const abort = new AbortController()
        const ends: Promise<void>[] = []

        await expect(
          runCompletionRail("hi", {
            abortSignal: abort.signal,
            onDelta: () => {
              expect(ends).toEqual([])
              abort.abort()
            },
            onExecutorStarted: (stopped) => void ends.push(stopped),
          })
        ).rejects.toMatchObject({ name: "AbortError" })
        await drainRejectionReports()

        expect(ends).toHaveLength(1)
        await expect(ends[0]).resolves.toBeUndefined()
      })
    })
  })

  describe("Router + Fusion ledger (text channel)", () => {
    const ledgerOn = appSettings({
      routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } },
    })

    function ledgerHandle(runId: string) {
      const booked: Array<{ kind: string; detail?: unknown }> = []
      return {
        booked,
        grant: {
          kind: "granted" as const,
          handle: {
            runId,
            maxOutputTokens: 1_024,
            succeeded: async (usage: unknown) =>
              void booked.push({ kind: "succeeded", detail: usage }),
            failed: async (errorClass: string) =>
              void booked.push({ kind: `failed:${errorClass}` }),
            unknown: async (reason: string) =>
              void booked.push({ kind: "unknown", detail: reason }),
          },
        },
      }
    }

    it.each(["error", "other"])("fails %s and settles known usage once", async (reason) => {
      mockLiveSettingsState.settings = ledgerOn
      primeTextChannel()
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "partial"
        })(),
        finishReason: Promise.resolve(reason),
        usage: Promise.resolve({
          inputTokens: 40,
          outputTokens: 9,
          inputTokenDetails: { noCacheTokens: 15, cacheReadTokens: 25 },
        }),
      } as never)
      const first = ledgerHandle("failure")
      const failed = jest.spyOn(first.grant.handle, "failed")
      mockBeginLedgeredUtilityCall.mockResolvedValueOnce(first.grant)
      const finish = jest.fn()
      mockBeginRailBudget.mockResolvedValueOnce({ signal: new AbortController().signal, finish })
      await expect(runCompletionRail("hi")).rejects.toThrow(reason)
      expect(failed).toHaveBeenCalledWith("server_error", {
        inputTokens: 40,
        outputTokens: 9,
        cacheReadTokens: 25,
      })
      expect(finish).toHaveBeenCalledTimes(1)
      expect(finish).toHaveBeenCalledWith(
        expect.objectContaining({ inputTokens: 15, outputTokens: 9, cacheReadTokens: 25 }),
        true
      )
      expect(first.booked).toEqual([{ kind: "failed:server_error" }])
    })

    it("reserves each attempt on agentsWorkflows and settles it from the stream's usage", async () => {
      mockLiveSettingsState.settings = ledgerOn
      primeTextChannel(["ledgered"])
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "ledgered"
        })(),
        finishReason: Promise.resolve("stop"),
        usage: Promise.resolve({ inputTokens: 40, outputTokens: 9 }),
        providerMetadata: Promise.resolve({}),
      } as never)
      const first = ledgerHandle("run-a")
      mockBeginLedgeredUtilityCall.mockResolvedValue(first.grant)

      await expect(
        runCompletionRail("hi", {
          ledger: { featureId: "workflow:step-7", origin: "workflow", workspaceId: "ws-1" },
        })
      ).resolves.toMatchObject({ text: "ledgered" })

      expect(mockBeginLedgeredUtilityCall).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "agentsWorkflows",
          origin: "workflow",
          featureId: "workflow:step-7",
          providerId: "openai",
          modelId: "gpt-4o",
          workspaceId: "ws-1",
          prompt: "hi",
        })
      )
      // No hidden SDK retries, and the reserved output bound.
      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({ maxRetries: 0, maxOutputTokens: 1_024 })
      )
      expect(first.booked).toEqual([
        { kind: "succeeded", detail: { inputTokens: 40, outputTokens: 9 } },
      ])
    })

    it("returns the served provider and model with the stream's cache tokens", async () => {
      primeTextChannel(["cached"])
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "cached"
        })(),
        finishReason: Promise.resolve("stop"),
        usage: Promise.resolve({ inputTokens: 40, outputTokens: 9, cachedInputTokens: 25 }),
        providerMetadata: Promise.resolve({}),
      } as never)

      const result = await runCompletionRail("hi", {})
      expect(result.usage).toEqual({
        inputTokens: 40,
        outputTokens: 9,
        totalTokens: 49,
        cacheReadTokens: 25,
      })
      expect(result.servedBy).toEqual({ providerId: "openai", modelId: "gpt-4o" })
    })

    it("books every fallback attempt as its own reservation", async () => {
      mockLiveSettingsState.settings = ledgerOn
      primeTextChannel()
      mockPlanRoute.mockResolvedValue(
        routingPlan([
          { providerId: "openai", modelId: "gpt-4o" },
          { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        ])
      )
      mockStreamText
        .mockReturnValueOnce({
          textStream: (async function* () {
            throw Object.assign(new Error("overloaded"), { statusCode: 529 })
          })(),
          finishReason: Promise.resolve("error"),
        } as never)
        .mockReturnValueOnce({
          textStream: (async function* () {
            yield "recovered"
          })(),
          finishReason: Promise.resolve("stop"),
        } as never)
      const failedAttempt = ledgerHandle("run-a")
      const recovered = ledgerHandle("run-b")
      mockBeginLedgeredUtilityCall
        .mockResolvedValueOnce(failedAttempt.grant)
        .mockResolvedValueOnce(recovered.grant)

      await expect(runCompletionRail("hi")).resolves.toMatchObject({ text: "recovered" })
      expect(mockBeginLedgeredUtilityCall).toHaveBeenCalledTimes(2)
      expect(mockBeginLedgeredUtilityCall.mock.calls[0][0]).toMatchObject({
        origin: "agent",
        featureId: "agent-executor",
        workspaceId: null,
      })
      expect(mockBeginLedgeredUtilityCall.mock.calls[1][0]).toMatchObject({
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
      })
      expect(failedAttempt.booked).toEqual([{ kind: "failed:server_error" }])
      // The provider reported no usage: unknown, not free.
      expect(recovered.booked).toEqual([{ kind: "succeeded", detail: null }])
    })

    it("holds the money of a stream that broke after text arrived", async () => {
      mockLiveSettingsState.settings = ledgerOn
      primeTextChannel()
      mockStreamText.mockReturnValue({
        textStream: (async function* () {
          yield "partial"
          throw new Error("stream interrupted")
        })(),
        finishReason: Promise.resolve("error"),
      } as never)
      const attempt = ledgerHandle("run-a")
      mockBeginLedgeredUtilityCall.mockResolvedValue(attempt.grant)

      await expect(runCompletionRail("hi")).rejects.toThrow("stream interrupted")
      expect(attempt.booked).toEqual([{ kind: "unknown", detail: "stream_interrupted" }])
    })

    it.each([
      // The deployment may not see this data; another one may.
      ["DATA_CLASS_NOT_ALLOWED", 2],
      // The run has nothing left to spend, on anyone.
      ["RUN_BUDGET_EXHAUSTED", 1],
    ])("does not send an attempt refused with %s", async (code, asked) => {
      mockLiveSettingsState.settings = ledgerOn
      primeTextChannel()
      mockPlanRoute.mockResolvedValue(
        routingPlan([
          { providerId: "openai", modelId: "gpt-4o" },
          { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        ])
      )
      mockBeginLedgeredUtilityCall.mockResolvedValue({ kind: "refused", code })

      await expect(runCompletionRail("hi")).rejects.toMatchObject({ code })
      expect(mockBeginLedgeredUtilityCall).toHaveBeenCalledTimes(asked)
      expect(mockStreamText).not.toHaveBeenCalled()
    })

    it("takes no reservation and adds nothing to the request while the surface is off", async () => {
      primeTextChannel()
      await runCompletionRail("hi")
      expect(mockBeginLedgeredUtilityCall).not.toHaveBeenCalled()
      expect(mockStreamText.mock.calls[0][0]).not.toHaveProperty("maxRetries")
    })
  })

  describe("tool-enabled channel (sidecar)", () => {
    beforeEach(() => {
      mockIsTauri.mockReturnValue(true)
      mockCreateSession.mockResolvedValue({ id: "s1" } as never)
      mockGetSession.mockResolvedValue({ id: "s1" } as never)
      mockDeleteSession.mockResolvedValue(undefined as never)
      mockRecordSidecarConversation.mockResolvedValue(undefined as never)
      mockGetSettings.mockResolvedValue({} as never)
      mockResolveSendOptions.mockResolvedValue({ model: "claude" } as never)
      mockRunAndCapture.mockResolvedValue({
        text: "tool-enabled reply",
        messageId: "m1",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
      })
    })

    it("forwards the capture's independent stop promise to the execution owner", async () => {
      const stopped = Promise.resolve()
      const observe = jest.fn()
      mockRunAndCapture.mockImplementationOnce(async (_session, _prompt, _options, capture) => {
        capture?.onExecutorStarted?.(stopped)
        return { text: "done", messageId: "done" } as never
      })
      await executeAgent("work", { toolsEnabled: true, onExecutorStarted: observe })
      expect(observe).toHaveBeenCalledWith(stopped)
      await Promise.resolve()
      expect(closeSession).toHaveBeenCalledWith("s1")
    })

    it("forwards explicit temperature (including 0) into resolveSendOptions on the tool rail", async () => {
      await executeAgent("work", { toolsEnabled: true, temperature: 0 })
      expect(mockResolveSendOptions).toHaveBeenCalledWith(
        expect.objectContaining({ temperature: 0 })
      )
    })

    it.each(["error_max_turns", "error_max_budget_usd"])(
      "preserves the incomplete sidecar result %s",
      async (resultSubtype) => {
        mockRunAndCapture.mockResolvedValue({
          text: "partial findings",
          messageId: "m1",
          a2uiSurfaces: {},
          a2uiSurfaceOrder: [],
          resultSubtype,
          budgetContinuationContext: "Recorded tool evidence: FACT_FIRST",
        })
        const result = await executeAgent("research", {
          toolsEnabled: true,
          isDispatchedSubagent: true,
        })
        expect(result.finishReason).toBe(resultSubtype)
        expect(result.turnOutcome).toBeUndefined()
        expect(result.text).toContain("partial findings")
        expect(result.text).toContain("FACT_FIRST")
        expect(mockRunAndCapture.mock.calls[0][3]).toMatchObject({ preserveBudgetEvidence: true })
      }
    )

    it("hands a cut reply's turn outcome to the caller beside its 'stop' finish", async () => {
      mockRunAndCapture.mockResolvedValue({
        text: "half an answ",
        messageId: "m1",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
        resultSubtype: "success",
        turnOutcome: { kind: "incomplete", reason: "max_tokens" },
      })
      const result = await executeAgent("work", { toolsEnabled: true })
      expect(result.finishReason).toBe("stop")
      expect(result.turnOutcome).toEqual({ kind: "incomplete", reason: "max_tokens" })
    })

    it("names the turn that called an agent, and none for a background one", async () => {
      const route = {
        parentSessionId: "team::char::a::1",
        rootSessionId: "team",
        runId: "run",
        subagentId: "helper",
      }
      for (const backgrounded of [false, true]) {
        await executeAgent("do work", {
          toolsEnabled: true,
          approvalRoute: { ...route, backgrounded },
        })
      }
      const leases = mockRunAndCapture.mock.calls.map(
        (call) => (call[3] as { execution: Record<string, unknown> }).execution
      )
      expect(leases.map(({ calledFrom }) => calledFrom)).toEqual(["team::char::a::1", undefined])
      expect(leases.map(({ dispatchRunId }) => dispatchRunId)).toEqual(["run", "run"])
    })

    it("reads the turn that called for any other run from the run tree", async () => {
      mockCallerSession.mockResolvedValueOnce("chat")
      await executeAgent("do work", {
        toolsEnabled: true,
        parentRunId: "execution:workflow:w1",
      })
      await executeAgent("do work", { toolsEnabled: true, calledFrom: "other-chat" })
      // `null`: it runs in the background, whatever conversation its run names.
      await executeAgent("do work", {
        toolsEnabled: true,
        parentRunId: "execution:job:j1",
        calledFrom: null,
      })
      expect(mockCallerSession.mock.calls).toEqual([["execution:workflow:w1"]])
      expect(
        mockRunAndCapture.mock.calls.map(
          (call) => (call[3] as { execution: { calledFrom?: string } }).execution.calledFrom
        )
      ).toEqual(["chat", "other-chat", undefined])
    })

    it("works in the workspace it runs for, not in the one that is open", async () => {
      await executeAgent("do work", {
        toolsEnabled: true,
        ledger: { featureId: "workflow:s1", workspaceId: "ws-b" },
      })
      expect(mockCreateSession.mock.calls.at(-1)![0]).toMatchObject({ projectId: "ws-b" })
      // A dispatched child stays where its parent works.
      const { recordResolvedPermissionCeiling, clearResolvedPermissionCeiling } =
        await import("@/lib/ai/agent/execution/delegation/dispatch-context-registry")
      recordResolvedPermissionCeiling("parent", { projectId: "ws-parent" })
      try {
        await executeAgent("do work", {
          toolsEnabled: true,
          approvalRoute: {
            parentSessionId: "parent",
            subagentId: "child",
            subagentName: "Child",
          } as never,
        })
      } finally {
        clearResolvedPermissionCeiling("parent")
      }
      expect(mockCreateSession.mock.calls.at(-1)![0]).toMatchObject({ projectId: "ws-parent" })
      await executeAgent("do work", { toolsEnabled: true })
      expect(mockCreateSession.mock.calls.at(-1)![0]).not.toHaveProperty("projectId")
    })

    it("routes through the sidecar and reports channel='sidecar', toolsAvailable=true", async () => {
      const result = await executeAgent("do work", { toolsEnabled: true, systemPrompt: "be terse" })
      expect(result.channel).toBe("sidecar")
      expect(result.toolsAvailable).toBe(true)
      expect(mockCreateSession).toHaveBeenCalledWith(
        expect.objectContaining({ programmaticCreator: "plugin-agent-executor" })
      )
      expect(result.text).toBe("tool-enabled reply")
      expect(mockResolveSendOptions).toHaveBeenCalled()
      expect(mockRunAndCapture).toHaveBeenCalledWith(
        "s1",
        "do work",
        { model: "claude" },
        expect.objectContaining({ execution: expect.objectContaining({ kind: "subagent" }) })
      )
      expect(mockStreamText).not.toHaveBeenCalled()
      expect(mockResolveSendOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          routingSurface: "agent",
          routingContextHint: { promptText: "do work" },
        })
      )
    })

    it("puts a run-level effort at the head of the chain and unions its deny list", async () => {
      mockResolveSendOptions.mockResolvedValue({
        model: "claude",
        disallowedTools: ["Write"],
      } as never)
      await executeAgent("do work", {
        toolsEnabled: true,
        effort: "high",
        disallowedTools: ["Bash", "Write"],
      })
      expect(mockResolveSendOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({ effort: "high" }),
          // The deny list enters the resolver as a grant, ahead of every clamp.
          ownOptionGrants: [
            expect.objectContaining({
              source: { kind: "automation" },
              tools: { deny: ["Bash", "Write"] },
            }),
          ],
        })
      )
      // The persisted row is never touched: the overlay is in-memory only.
      expect(mockRecordSidecarConversation).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ effort: expect.anything() })
      )
    })

    it("uses the shared plan to retry a tool rail failure before commitment", async () => {
      const plan = routingPlan([
        { providerId: "openai", modelId: "gpt-4o" },
        { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
      ])
      mockGetSettings.mockResolvedValue({
        routingConfig: { maxFallbackAttempts: 1 },
        providerSettings: {
          anthropic: {
            discoveredModels: [
              {
                id: "claude-sonnet-4-5",
                contextLength: 64000,
                maxInputTokens: 32000,
                maxOutputTokens: 4096,
              },
            ],
          },
        },
      } as never)
      mockResolveSendOptions.mockResolvedValue({
        model: "gpt-4o",
        provider: "openai",
        routingPlan: plan,
        modelParams: { maxOutputTokens: 256 },
        compaction: { enabled: true, contextWindow: 200000 },
      } as never)
      mockRunAndCapture
        .mockRejectedValueOnce(
          new RunAndCaptureError("upstream unavailable", "session_error", { httpStatus: 503 })
        )
        .mockResolvedValueOnce({
          text: "fallback reply",
          messageId: "m2",
          a2uiSurfaces: {},
          a2uiSurfaceOrder: [],
        })

      await expect(executeAgent("do work", { toolsEnabled: true })).resolves.toMatchObject({
        text: "fallback reply",
      })
      expect(mockRunAndCapture).toHaveBeenCalledTimes(2)
      expect(mockRunAndCapture.mock.calls[1][2]).toMatchObject({
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        providerCredentials: { apiKey: "sk-fallback", protocol: "anthropic" },
        modelParams: { maxOutputTokens: 256 },
        compaction: { contextWindow: 32000 },
      })
      expect(mockResolveProviderAttemptOptions).toHaveBeenCalledWith(
        "anthropic",
        expect.any(Object),
        null,
        false,
        "claude-sonnet-4-5"
      )
    })

    it("reports the sidecar's usage, cost and the provider and model that served the turn", async () => {
      mockResolveSendOptions.mockResolvedValue({
        model: "claude-sonnet-4-5",
        provider: "anthropic",
      } as never)
      mockRunAndCapture.mockResolvedValue({
        text: "priced",
        messageId: "m1",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          cacheReadInputTokens: 400,
          cacheCreationInputTokens: 50,
          totalCostUsd: 0.02,
        },
      })
      const result = await executeAgent("do work", { toolsEnabled: true })
      expect(result.usage).toEqual({
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
        cacheReadTokens: 400,
        cacheCreationTokens: 50,
        costUsd: 0.02,
      })
      expect(result.servedBy).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-4-5" })
    })

    it("leaves out the provider and model when the send named no model", async () => {
      const result = await executeAgent("do work", { toolsEnabled: true })
      expect(result.servedBy).toBeUndefined()
    })

    it("fails closed before a tool rail attempt when prompt assembly leaks PII", async () => {
      mockHasNoLeakingPiiDeep.mockReturnValue(false)
      mockResolveSendOptions.mockResolvedValue({
        model: "claude",
        systemPrompt: "system alice@example.com",
        appendSystemPrompt: "derived context",
      } as never)

      await expect(executeAgent("do work", { toolsEnabled: true })).rejects.toThrow(
        "outbound agent prompt rejected by the PII gate"
      )
      expect(mockHasNoLeakingPiiDeep).toHaveBeenCalledWith({
        prompt: "do work",
        systemPrompt: "system alice@example.com",
        appendSystemPrompt: "derived context",
      })
      expect(mockRunAndCapture).not.toHaveBeenCalled()
      expect(mockResolveProviderAttemptOptions).not.toHaveBeenCalled()
    })

    it("never retries the tool rail after a tool dispatch commits the attempt", async () => {
      const plan = routingPlan([
        { providerId: "openai", modelId: "gpt-4o" },
        { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
      ])
      mockGetSettings.mockResolvedValue({
        routingConfig: { maxFallbackAttempts: 1 },
      } as never)
      mockResolveSendOptions.mockResolvedValue({
        model: "gpt-4o",
        provider: "openai",
        routingPlan: plan,
      } as never)
      mockRunAndCapture.mockImplementationOnce(async (_sessionId, _prompt, _options, capture) => {
        capture?.onEvent?.({ type: "tool-call", toolName: "Read", input: {} })
        throw new Error("failed after tool dispatch")
      })

      await expect(executeAgent("do work", { toolsEnabled: true })).rejects.toThrow(
        "failed after tool dispatch"
      )
      expect(mockRunAndCapture).toHaveBeenCalledTimes(1)
      expect(mockResolveProviderAttemptOptions).not.toHaveBeenCalled()
    })

    it("forwards a parent permissionCeiling into resolveSendOptions (child clamp)", async () => {
      await executeAgent("x", {
        toolsEnabled: true,
        permissionCeiling: { allowedTools: ["Read"], permissionMode: "plan" },
      })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.permissionCeiling).toEqual({ allowedTools: ["Read"], permissionMode: "plan" })
    })

    it("forwards verified workflow knowledge authority to send options", async () => {
      const knowledgeAccess = {
        entrypoint: "http" as const,
        revisionBindings: { kb: ["revision"] },
      }
      await executeAgent("x", { toolsEnabled: true, knowledgeAccess })
      expect(mockResolveSendOptions.mock.calls[0][0].knowledgeAccess).toEqual(knowledgeAccess)
    })

    it("omits permissionCeiling from resolveSendOptions when none is given", async () => {
      await executeAgent("x", { toolsEnabled: true })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx).not.toHaveProperty("permissionCeiling")
    })

    it("threads isDispatchedSubagent into resolveSendOptions (leaf-gate signal)", async () => {
      await executeAgent("x", { toolsEnabled: true, isDispatchedSubagent: true })
      expect(mockResolveSendOptions.mock.calls[0][0]).toMatchObject({
        isDispatchedSubagent: true,
      })
      // Absent for a plain (non-dispatched) plugin run.
      await executeAgent("x", { toolsEnabled: true })
      expect(mockResolveSendOptions.mock.calls[1][0]).not.toHaveProperty("isDispatchedSubagent")
    })

    const childConfig = {
      toolsEnabled: true,
      isDispatchedSubagent: true,
      executionIdentity: { runId: "execution:job:child" },
      approvalRoute: {
        parentSessionId: "parent",
        runId: "child",
        subagentId: "workflow-designer",
        backgrounded: false,
      },
    }
    it("opens and settles the ephemeral subagent under its own dispatch job", async () => {
      await executeAgent("read", childConfig)
      expect(mockResolveJob).toHaveBeenCalledWith("parent", "execution:job:child")
      expect(mockStartChildSessionRun).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({ parentRunId: "execution:job:child" })
      )
      expect(mockResolveSendOptions).toHaveBeenCalledWith(
        expect.objectContaining({ executionIdentity: { runId: "bound", sessionId: "s1" } })
      )
      expect(mockFinishChildSessionRun).toHaveBeenCalledWith("bound", false)
    })
    it("settles a remote child as failed when its final workspace check fails", async () => {
      const { bindRemoteWorkflowChild } = await import("@/lib/task-workspace/remote-workflow")
      const release = jest.fn(async () => {
        throw new Error("lease revoked")
      })
      jest.mocked(bindRemoteWorkflowChild).mockResolvedValueOnce(release)
      await expect(executeAgent("read", childConfig)).rejects.toThrow("lease revoked")
      expect(bindRemoteWorkflowChild).toHaveBeenCalledWith(
        "parent",
        "execution:job:child",
        "s1",
        "bound"
      )
      expect(release).toHaveBeenCalledTimes(1)
      expect(mockFinishChildSessionRun).toHaveBeenCalledWith("bound", true)
    })
    it("rejects a mismatched job before dispatch", async () => {
      await expect(
        executeAgent("read", {
          ...childConfig,
          executionIdentity: { runId: "execution:job:other" },
        })
      ).rejects.toThrow()
      expect(mockRunAndCapture).not.toHaveBeenCalled()
      expect(mockDeleteSession).toHaveBeenCalledWith("s1")
    })
    it("refuses a dispatch job bound to another session", async () => {
      await expect(
        executeAgent("read", {
          ...childConfig,
          executionIdentity: { ...childConfig.executionIdentity, sessionId: "other" },
        })
      ).rejects.toThrow("invalid dispatch job")
      expect(mockRunAndCapture).not.toHaveBeenCalled()
    })
    it("settles a rejected child when its admitted root differs from the dispatch job", async () => {
      mockStartChildSessionRun.mockResolvedValueOnce({
        id: "bad-root",
        sessionId: "s1",
        parentRunId: "execution:job:child",
        actingIdentity: { rootRunId: "other" },
      })
      await expect(executeAgent("read", childConfig)).rejects.toThrow("dispatch root changed")
      expect(mockRunAndCapture).not.toHaveBeenCalled()
      expect(mockFinishChildSessionRun).toHaveBeenCalledWith("bad-root", true)
      expect(mockDeleteSession).toHaveBeenCalledWith("s1")
    })
    it("settles a cancelled child when the parent aborts during preparation", async () => {
      const controller = new AbortController()
      mockResolveSendOptions.mockImplementationOnce(async () => {
        controller.abort()
        throw new Error("parent aborted")
      })
      await expect(
        executeAgent("read", { ...childConfig, abortSignal: controller.signal })
      ).rejects.toThrow()
      expect(mockFinishChildSessionRun).toHaveBeenCalledWith("bound", "cancelled")
    })
    it("does not record a stopped child as successfully completed", async () => {
      mockRunAndCapture.mockResolvedValueOnce({
        text: "partial",
        resultSubtype: "error_max_turns",
        messageId: "partial",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
      })
      await executeAgent("read", childConfig)
      expect(mockFinishChildSessionRun).toHaveBeenCalledWith("bound", true)
    })
    it("settles child failure when preparation fails", async () => {
      mockResolveSendOptions.mockRejectedValueOnce(new Error("preparation failed"))
      await expect(executeAgent("read", childConfig)).rejects.toThrow("preparation failed")
      expect(mockFinishChildSessionRun).toHaveBeenCalledWith("bound", true)
    })

    it("preserves the dispatched role identity for checkpoint delivery policy", async () => {
      await executeAgent("x", {
        toolsEnabled: true,
        isDispatchedSubagent: true,
        approvalRoute: {
          parentSessionId: "parent",
          runId: "child",
          subagentId: "Plan",
          backgrounded: false,
        },
      })
      expect(mockRunAndCapture.mock.calls[0][2]).toMatchObject({
        agentKind: "subagent",
        agentRef: "Plan",
      })
    })

    it("leaves the desktop to the work it helps with (ADR-0290 §7)", async () => {
      const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }
      const approvalRoute = {
        parentSessionId: "parent",
        runId: "child",
        subagentId: "Plan",
        backgrounded: false,
      }
      mockGetSession.mockImplementation(
        async (id) => ({ id, ...(id === "parent" ? { desktopWindow: window } : {}) }) as never
      )
      await executeAgent("x", { toolsEnabled: true, approvalRoute })
      expect(mockCreateSession.mock.calls.at(-1)![0]).toHaveProperty("desktopWindow", null)
      mockGetSession.mockImplementation(async (id) => ({ id }) as never)
      await executeAgent("x", { toolsEnabled: true, approvalRoute })
      expect(mockCreateSession.mock.calls.at(-1)![0]).not.toHaveProperty("desktopWindow")
    })

    it("hands the resolver the run's provider and model as one pair", async () => {
      await executeAgent("x", { toolsEnabled: true, provider: "openai", model: "gpt-5.4" })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.ownOptionGrants).toEqual([
        expect.objectContaining({ provider: "openai", model: "gpt-5.4" }),
      ])
      // Two sources would each be read as a pair, and the model would be lost.
      expect(ctx.session?.providerOverride).toBeUndefined()
    })

    it("names no provider when the run names none", async () => {
      await executeAgent("x", { toolsEnabled: true })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.ownOptionGrants?.[0]?.provider).toBeUndefined()
      expect(ctx.session?.providerOverride).toBeUndefined()
    })

    it("synthesises a character when no characterId is given", async () => {
      await executeAgent("x", {
        toolsEnabled: true,
        model: "claude-opus-4-8",
        allowedTools: ["Bash"],
      })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.character?.id).toBe("__plugin-agent__")
      expect(ctx.character?.model).toBe("claude-opus-4-8")
      expect(ctx.character?.allowedTools).toEqual(["Bash"])
    })

    it("synthesises a minimal character (systemPrompt + cwd, no model/tools)", async () => {
      await executeAgent("x", { toolsEnabled: true, systemPrompt: "scoped", cwd: "/repo" })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.character?.systemPrompt).toBe("scoped")
      expect(ctx.character?.workingDir).toBe("/repo")
      expect(ctx.character?.model).toBeUndefined()
      expect(ctx.character?.allowedTools).toBeUndefined()
    })

    it("creates the run's session bound to an inherited remote folder, with no local directory", async () => {
      const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
      const created = {
        id: "s1",
        executionContext: {
          location: "local",
          workspaceBinding: binding,
          projectId: "",
          projectRoot: "",
          taskWorkspace: { taskId: "t", workspaceKey: "ssh:ssh-1:/srv/app" },
        },
      }
      mockCreateSession.mockResolvedValueOnce(created as never)
      mockGetSession.mockResolvedValueOnce(created as never)
      await executeAgent("x", {
        toolsEnabled: true,
        remoteWorkspace: binding,
        cwd: "/local/repo",
        additionalDirectories: ["/local/other"],
      })
      const seed = mockCreateSession.mock.calls[0][0]
      expect(seed?.executionContext).toMatchObject({
        workspaceBinding: binding,
        projectRoot: "",
        taskWorkspace: { workspaceKey: "ssh:ssh-1:/srv/app" },
      })
      expect(seed).not.toHaveProperty("workingDir")
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      // The grant, the ssh_workspace_* tools and the context all key off this.
      expect(ctx.session?.executionContext?.workspaceBinding).toEqual(binding)
      expect(ctx).not.toHaveProperty("bundleRoots")
    })

    it("refuses to run an inherited remote folder on a session that is not bound to it", async () => {
      mockGetSession.mockResolvedValueOnce({ id: "plain" } as never)
      await expect(
        executeAgent("x", {
          toolsEnabled: true,
          sessionId: "plain",
          remoteWorkspace: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
        })
      ).rejects.toMatchObject({ code: "remote_workspace_inheritance_failed" })
      expect(mockResolveSendOptions).not.toHaveBeenCalled()
      expect(mockRunAndCapture).not.toHaveBeenCalled()
    })

    it("falls back to a default system prompt when none is supplied", async () => {
      await executeAgent("x", { toolsEnabled: true })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.character?.systemPrompt).toMatch(/helpful agent/i)
      expect(ctx.character?.systemPrompt).toBe(EXECUTOR_FALLBACK_PROMPT.defaultBody)
    })

    it("uses the published fallback, and a caller's own prompt still wins over it", async () => {
      __setPromptOverrideSnapshotForTests(
        buildPromptOverrideSnapshot("test-db", [
          {
            bindingId: "pob",
            promptId: EXECUTOR_FALLBACK_PROMPT.id,
            scope: "account",
            targetId: "",
            revisionId: "por-executor-fallback",
            body: "You are a terse automation agent.",
            contractVersion: EXECUTOR_FALLBACK_PROMPT.contractVersion,
          },
        ])
      )
      try {
        await executeAgent("x", { toolsEnabled: true })
        expect(mockResolveSendOptions.mock.calls[0][0].character?.systemPrompt).toBe(
          "You are a terse automation agent."
        )
        await executeAgent("x", { toolsEnabled: true, systemPrompt: "scoped" })
        expect(mockResolveSendOptions.mock.calls[1][0].character?.systemPrompt).toBe("scoped")
      } finally {
        __setPromptOverrideSnapshotForTests(null)
        __resetPromptVerdictsForTests()
      }
    })

    it("resolves an existing character by id", async () => {
      mockResolveCharacter.mockResolvedValue({ id: "char-1", name: "Persona" } as never)
      await executeAgent("x", { toolsEnabled: true, characterId: "char-1" })
      expect(mockResolveCharacter).toHaveBeenCalledWith("char-1")
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.character?.id).toBe("char-1")
    })

    it("honours the caller's model, tool restriction and maxSteps for a named agent", async () => {
      mockResolveCharacter.mockResolvedValue({ id: "char-1", name: "Persona" } as never)
      await executeAgent("x", {
        toolsEnabled: true,
        characterId: "char-1",
        model: "claude-opus-4-8",
        allowedTools: ["Read"],
        maxSteps: 250,
        grantSource: { kind: "workflow", id: "node-1" },
      })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.character?.id).toBe("char-1")
      expect(ctx.ownOptionGrants).toEqual([
        {
          schemaVersion: 1,
          source: { kind: "workflow", id: "node-1" },
          model: "claude-opus-4-8",
          tools: { restrictTo: ["Read"] },
          maxTurns: 100,
        },
      ])
    })

    it("layers caller grants after the config's own grant", async () => {
      const extra = {
        schemaVersion: 1 as const,
        source: { kind: "plugin" as const, id: "p" },
        skills: { add: ["report"] },
      }
      await executeAgent("x", { toolsEnabled: true, maxSteps: 3, capabilityGrants: [extra] })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.ownOptionGrants).toEqual([expect.objectContaining({ maxTurns: 3 })])
      expect(ctx.capabilityGrants).toEqual([extra])
    })

    it("sends no grant when the config sets no grant knob", async () => {
      await executeAgent("x", { toolsEnabled: true })
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.capabilityGrants).toBeUndefined()
    })

    it("throws when characterId cannot be resolved", async () => {
      mockResolveCharacter.mockResolvedValue(null as never)
      await expect(
        executeAgent("x", { toolsEnabled: true, characterId: "missing" })
      ).rejects.toThrow(/character "missing" not found/)
    })

    it("joins ephemeral session deletion before the agent turn settles", async () => {
      let deletionStarted!: () => void
      let finishDeletion!: () => void
      const started = new Promise<void>((resolve) => {
        deletionStarted = resolve
      })
      const deletion = new Promise<void>((resolve) => {
        finishDeletion = resolve
      })
      mockDeleteSession.mockImplementationOnce(async () => {
        deletionStarted()
        await deletion
      })
      let settled = false
      const turn = executeAgent("x", { toolsEnabled: true }).finally(() => {
        settled = true
      })
      try {
        await started
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(settled).toBe(false)
      } finally {
        finishDeletion()
        await turn
      }
    })

    it("reuses an existing persistent session, persists its sdkSessionId, and does not delete it", async () => {
      mockGetSession.mockResolvedValue({ id: "sess-x", characterId: "char-1" } as never)
      mockResolveCharacter.mockResolvedValue({ id: "char-1", name: "Persona" } as never)
      mockRunAndCapture.mockResolvedValue({
        text: "ok",
        messageId: "m1",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
        sdkSessionId: "sdk-123",
      })
      await executeAgent("x", { toolsEnabled: true, sessionId: "sess-x" })
      expect(mockCreateSession).not.toHaveBeenCalled()
      expect(mockRunAndCapture.mock.calls[0][0]).toBe("sess-x")
      expect(mockRecordSidecarConversation).toHaveBeenCalledWith(
        "sess-x",
        expect.stringMatching(/^(claude-agent-sdk|ai-sdk)$/),
        "sdk-123"
      )
      expect(mockDeleteSession).not.toHaveBeenCalled()
      expect(closeSession).not.toHaveBeenCalled()
    })

    it("has the engine measure its calls, and claims the row, for a turn someone accounts for", async () => {
      mockGetSession.mockResolvedValue({ id: "sess-x", characterId: "char-1" } as never)
      mockResolveCharacter.mockResolvedValue({ id: "char-1", name: "Persona" } as never)
      mockRunAndCapture.mockResolvedValue({
        text: "ok",
        messageId: "m1",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
      })
      const onModelCall = jest.fn()
      await executeAgent("x", {
        toolsEnabled: true,
        sessionId: "sess-x",
        accounting: { onModelCall, traceparent: "00-a-b-01" },
      })
      const [, , options, capture] = mockRunAndCapture.mock.calls[0]
      expect(options).toMatchObject({ traceparent: "00-a-b-01", turnId: expect.any(String) })
      expect(isTurnUsageClaimed("sess-x", options!.turnId)).toBe(true)
      expect(capture).toMatchObject({ onModelCall })

      // Nobody asked: the chat runtime books it, as before.
      await executeAgent("x", { toolsEnabled: true, sessionId: "sess-x" })
      expect(isTurnUsageClaimed("sess-x", mockRunAndCapture.mock.calls[1][2]?.turnId)).toBe(false)
      expect(mockRunAndCapture.mock.calls[1][3]).not.toHaveProperty("onModelCall")
    })

    it("throws when the persistent session id is not found", async () => {
      mockGetSession.mockResolvedValue(undefined as never)
      await expect(executeAgent("x", { toolsEnabled: true, sessionId: "missing" })).rejects.toThrow(
        /session "missing" not found/
      )
    })

    it("tears down the ephemeral session even when the run fails", async () => {
      mockRunAndCapture.mockRejectedValue(new Error("boom"))
      await expect(executeAgent("x", { toolsEnabled: true })).rejects.toThrow("boom")
      expect(mockDeleteSession).toHaveBeenCalledWith("s1")
    })

    it("forwards an explicit timeout to the runner", async () => {
      await executeAgent("x", { toolsEnabled: true, timeoutMs: 1234 })
      const capArg = mockRunAndCapture.mock.calls[0][3]
      expect(capArg).toMatchObject({ timeoutMs: 1234 })
    })

    it("disables the implicit wall-clock limit for dispatched subagents", async () => {
      await executeAgent("research a large codebase", {
        toolsEnabled: true,
        isDispatchedSubagent: true,
      })
      expect(mockRunAndCapture.mock.calls[0][3]).toMatchObject({ timeoutMs: 0 })
    })

    it("keeps the capture default for callers that are not dispatched subagents", async () => {
      await executeAgent("x", { toolsEnabled: true })
      expect(mockRunAndCapture.mock.calls[0][3]).not.toHaveProperty("timeoutMs")
    })

    it.each([1234, 0])("preserves an explicit subagent timeout of %s", async (timeoutMs) => {
      await executeAgent("x", { toolsEnabled: true, isDispatchedSubagent: true, timeoutMs })
      expect(mockRunAndCapture.mock.calls[0][3]).toMatchObject({ timeoutMs })
    })

    it("preserves cancellation and stream-idle protection for an unbounded subagent", async () => {
      const controller = new AbortController()
      mockResolveSendOptions.mockResolvedValue({
        model: "claude",
        streamIdleTimeoutMs: 45_000,
      } as never)
      await executeAgent("x", {
        toolsEnabled: true,
        isDispatchedSubagent: true,
        abortSignal: controller.signal,
      })
      expect(mockRunAndCapture.mock.calls[0][2]).toMatchObject({ streamIdleTimeoutMs: 45_000 })
      expect(mockRunAndCapture.mock.calls[0][3]).toMatchObject({
        timeoutMs: 0,
        signal: controller.signal,
      })
    })

    it("appends system + structured instruction onto sendOptions.appendSystemPrompt", async () => {
      mockResolveSendOptions.mockResolvedValue({
        model: "claude",
        appendSystemPrompt: "BASE",
      } as never)
      await executeAgent("x", {
        toolsEnabled: true,
        appendSystem: "EXTRA",
        outputFormat: { type: "json_schema", schema: { ok: "boolean" } },
      })
      const sendOpts = mockRunAndCapture.mock.calls[0][2] as { appendSystemPrompt: string }
      expect(sendOpts.appendSystemPrompt).toContain("BASE")
      expect(sendOpts.appendSystemPrompt).toMatch(/JSON/i)
      // The caller's fragment is a grant instruction the resolver appends.
      const ctx = mockResolveSendOptions.mock.calls[0][0]
      expect(ctx.ownOptionGrants?.[0]?.instructions).toEqual(["EXTRA"])
    })

    it("forwards onEvent and a canUseTool-derived permission responder to the runner", async () => {
      const onEvent = jest.fn()
      const canUseTool = jest.fn(async () => ({ behavior: "allow" as const }))
      await executeAgent("x", { toolsEnabled: true, onEvent, canUseTool })
      const capArg = mockRunAndCapture.mock.calls[0][3] as {
        onEvent?: (e: unknown) => void
        onPermissionRequest?: (r: unknown) => Promise<unknown>
      }
      // onEvent is now wrapped (to also drive onPostToolUse), so it forwards
      // rather than being the same reference.
      expect(typeof capArg.onEvent).toBe("function")
      capArg.onEvent?.({ type: "text-delta", delta: "hi" })
      expect(onEvent).toHaveBeenCalledWith({ type: "text-delta", delta: "hi" })
      expect(typeof capArg.onPermissionRequest).toBe("function")
      // The responder adapts the gate's allow/deny → approveTool decision shape.
      const decision = await capArg.onPermissionRequest!({ toolName: "t", input: { a: 1 } })
      expect(canUseTool).toHaveBeenCalledWith("t", { a: 1 }, expect.any(Object))
      expect(decision).toEqual({ decision: "allow", updatedInput: undefined })
    })

    it("R1: without a plugin gate the original approval UI retains the request", async () => {
      await executeAgent("x", { toolsEnabled: true })
      const cap = mockRunAndCapture.mock.calls[0][3] as { onPermissionRequest?: unknown }
      expect(cap.onPermissionRequest).toBeUndefined()
    })

    it("wires onPostToolUse as a tool-result review responder + enables review on sendOptions", async () => {
      const onPostToolUse = jest.fn(async () => ({ updatedToolOutput: "CLEAN" }))
      await executeAgent("x", { toolsEnabled: true, onPostToolUse })
      const sendOpts = mockRunAndCapture.mock.calls[0][2] as { toolResultReviewEnabled?: boolean }
      expect(sendOpts.toolResultReviewEnabled).toBe(true)
      const capArg = mockRunAndCapture.mock.calls[0][3] as {
        onToolResultReview?: (r: unknown) => Promise<{ updatedToolOutput?: unknown }>
      }
      expect(typeof capArg.onToolResultReview).toBe("function")
      const decision = await capArg.onToolResultReview!({
        toolName: "web_fetch",
        input: { url: "x" },
        result: "RAW",
        isError: false,
      })
      expect(onPostToolUse).toHaveBeenCalledWith(
        { toolName: "web_fetch", input: { url: "x" }, result: "RAW", isError: false },
        expect.any(Object)
      )
      expect(decision).toEqual({ updatedToolOutput: "CLEAN" })
    })

    it("does not enable review or attach a responder without onPostToolUse", async () => {
      await executeAgent("x", { toolsEnabled: true })
      const sendOpts = mockRunAndCapture.mock.calls[0][2] as { toolResultReviewEnabled?: boolean }
      const capArg = mockRunAndCapture.mock.calls[0][3] as { onToolResultReview?: unknown }
      expect(sendOpts.toolResultReviewEnabled).toBeUndefined()
      expect(capArg.onToolResultReview).toBeUndefined()
    })

    it("parses structured output from the sidecar reply onto result.object", async () => {
      mockRunAndCapture.mockResolvedValue({
        text: '{"ok": true}',
        messageId: "m1",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
      })
      const result = await executeAgent("x", {
        toolsEnabled: true,
        outputFormat: { type: "json_schema", schema: { ok: "boolean" } },
      })
      expect(result.object).toEqual({ ok: true })
      expect(result.parseError).toBeUndefined()
    })
  })

  describe("structured output (text channel)", () => {
    it("rejects valid JSON with a wrong shape without replaying tools", async () => {
      primeTextChannel(['{"wrong":123}'])
      const result = await executeAgent("hi", {
        outputFormat: {
          type: "json_schema",
          schema: {
            type: "object",
            properties: { fruit: { type: "string" } },
            required: ["fruit"],
          },
        },
      })
      expect(result.object).toBeUndefined()
      expect(result.parseError).toMatch(/fruit/)
      expect(mockStreamText).toHaveBeenCalledTimes(1)
    })

    it("parses a JSON reply onto result.object", async () => {
      primeTextChannel(['{"a":', " 1}"])
      const result = await executeAgent("hi", {
        outputFormat: { type: "json_schema", schema: { a: "number" } },
      })
      expect(result.object).toEqual({ a: 1 })
      expect(result.parseError).toBeUndefined()
      // The JSON instruction was appended to the system prompt.
      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({ system: expect.stringMatching(/JSON/i) })
      )
    })

    it("surfaces parseError (never throws) when the reply is not JSON", async () => {
      primeTextChannel(["totally not json"])
      const result = await executeAgent("hi", {
        outputFormat: { type: "json_schema", schema: { a: "number" } },
      })
      expect(result.object).toBeUndefined()
      expect(typeof result.parseError).toBe("string")
    })

    it("emits text-delta events through onEvent on the text channel", async () => {
      primeTextChannel(["foo", "bar"])
      const events: Array<{ type: string; delta?: string }> = []
      await executeAgent("hi", { onEvent: (e) => events.push(e) })
      expect(events).toEqual([
        { type: "text-delta", delta: "foo" },
        { type: "text-delta", delta: "bar" },
      ])
    })

    it("composes systemPrompt + appendSystem", async () => {
      primeTextChannel(["x"])
      await executeAgent("hi", { systemPrompt: "BASE", appendSystem: "EXTRA" })
      expect(mockStreamText).toHaveBeenCalledWith(
        expect.objectContaining({ system: "BASE\n\nEXTRA" })
      )
    })
  })

  describe("ADR-0090 unified-service delegation", () => {
    it("stamps the resolved runtime onto every result", async () => {
      primeTextChannel(["ok"])
      const result = (await executeAgent("hi", { toolsEnabled: true })) as Awaited<
        ReturnType<typeof executeAgent>
      > & { runtime?: string; executionFingerprint?: string }
      expect(result.text).toBe("ok")
      expect(result.runtime).toBe("claude-agent-sdk")
      expect(result.executionFingerprint).toEqual(expect.any(String))
    })

    // ADR-0090 retirement: `executeAgent` no longer owns rail selection — it
    // delegates to the unified service. These pin that the delegation preserves
    // the behavior the deleted legacy branch had, and that the one thing which
    // DID change (the silent fallback is now labelled) is visible.
    it("still falls back to the text channel when tools are asked for without a host", async () => {
      primeTextChannel(["ok"])
      const result = (await executeAgent("hi", { toolsEnabled: true })) as Awaited<
        ReturnType<typeof executeAgent>
      > & { degradedReason?: string }
      expect(result.text).toBe("ok")
      expect(result.channel).toBe("text")
      expect(mockRunAndCapture).not.toHaveBeenCalled()
    })

    it("labels that fallback instead of degrading silently", async () => {
      primeTextChannel(["legacy"])

      const result = (await executeAgent("hi", { toolsEnabled: true })) as Awaited<
        ReturnType<typeof executeAgent>
      > & { degradedReason?: string; legacyMigrated?: boolean }

      // The legacy branch returned the same text with no explanation of why the
      // sidecar was skipped. The migration table (legacy-mapping.ts) maps
      // `toolsEnabled: true` + no `requireTools` to
      // `fallbackPolicy: "completion"`, so the outcome is unchanged — but it now
      // says so.
      expect(result.text).toBe("legacy")
      expect(result.degradedReason).toBe("legacy-completion-fallback")
      expect(result.legacyMigrated).toBe(true)
    })

    it("routes a plain completion with no degraded label at all", async () => {
      primeTextChannel(["plain"])

      const result = (await executeAgent("hi")) as Awaited<ReturnType<typeof executeAgent>> & {
        degradedReason?: string
      }

      // `toolsEnabled` absent is an INTENTIONAL completion, not a degradation.
      expect(result.text).toBe("plain")
      expect(result.channel).toBe("text")
      expect(result.degradedReason).toBeUndefined()
    })
  })
})

describe("buildAgentBoundContext", () => {
  const persona = (fields: Record<string, unknown> = {}) =>
    ({
      id: "c",
      name: "C",
      avatarColor: "x",
      systemPrompt: "",
      createdAt: 0,
      updatedAt: 0,
      ...fields,
    }) as never
  const deps = { store: {}, embedding: {}, vectorBackend: "native" }

  beforeEach(() => {
    mockTryBuildTwinDeps.mockReset()
    mockTryBuildTwinDeps.mockResolvedValue(deps)
  })

  it("builds nothing for an unbound agent", async () => {
    expect(await buildAgentBoundContext("q", persona(), undefined)).toEqual({})
    expect(mockTryBuildTwinDeps).not.toHaveBeenCalled()
  })

  it("hands the query to the turn's retrieval for the agent's own knowledge bases", async () => {
    expect(
      await buildAgentBoundContext("q", persona({ knowledgeBaseIds: ["kb"] }), undefined)
    ).toEqual({ retrievalUserMessage: "q" })
    // The retrieval module builds its own runtime; no vector leg is fetched for it.
    expect(mockTryBuildTwinDeps).not.toHaveBeenCalled()
  })

  it("hands the query over when only a grant attaches a knowledge base", async () => {
    const out = await buildAgentBoundContext("q", persona(), [
      { schemaVersion: 1, source: { kind: "workflow" }, knowledgeBases: { add: ["kb"] } },
    ])
    expect(out).toEqual({ retrievalUserMessage: "q" })
  })

  it("supplies the twin its query and the shared vector leg", async () => {
    expect(await buildAgentBoundContext("q", persona({ twinId: "t" }), undefined)).toEqual({
      twinDeps: deps,
      twinUserMessage: "q",
    })
  })

  it("keeps the twin's query without a vector leg, for keyword retrieval", async () => {
    mockTryBuildTwinDeps.mockResolvedValueOnce(undefined)
    expect(await buildAgentBoundContext("q", persona({ twinId: "t" }), undefined)).toEqual({
      twinUserMessage: "q",
    })
  })

  it("builds nothing for an empty prompt", async () => {
    expect(await buildAgentBoundContext("  ", persona({ twinId: "t" }), undefined)).toEqual({})
  })
})
