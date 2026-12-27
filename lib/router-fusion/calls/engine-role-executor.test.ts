import type { AppSettings } from "@cognia/agent-config-types"
import type { RoleCallRequest, RoleCallExecutor } from "@cognia/router-fusion"
import { getExecutionBroker } from "@/lib/execution/broker"

import {
  RunAndCaptureError,
  type RunAndCaptureResult,
} from "@/lib/ai/agent/execution/capture-types"
import type { ExternalAgentResult } from "@cognia/plugin-contract/types/agent/external-agent"

// The refusal texts come from the runtime translator; its key is asserted.
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async () => (key: string) => key,
}))

const mockFenced = jest.fn(async (_context: unknown) => false)
jest.mock("@/lib/execution/personal-egress", () => ({
  personalEgressFenced: (context: unknown) => mockFenced(context),
}))

import {
  ANTHROPIC_NATIVE_SEMANTICS,
  classifyClaudeCodeFailure,
  createDispatchingRoleCallExecutor,
  createEngineRoleExecutor,
  decideCodexRolePermission,
  type ClaudeCodeRoleTurn,
  type CodexRoleTurn,
} from "./engine-role-executor"

const SETTINGS = {} as AppSettings

function request(overrides: Partial<RoleCallRequest> = {}): RoleCallRequest {
  return {
    runId: "run-1",
    logicalStepId: "panel:candidate:a",
    attemptId: "attempt-1",
    role: "panel_a",
    deploymentId: "claude-code::sonnet",
    messages: [
      { role: "system", content: "You are panel member A." },
      { role: "user", content: "Which module owns the fusion ledger?" },
    ],
    maxOutputTokens: 4096,
    toolPolicyId: null,
    ...overrides,
  }
}

function captured(overrides: Partial<RunAndCaptureResult> = {}): RunAndCaptureResult {
  return {
    text: "lib/router-fusion/db owns it.",
    messageId: "msg-1",
    a2uiSurfaces: {},
    a2uiSurfaceOrder: [],
    usage: {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadInputTokens: 800,
      cacheCreationInputTokens: 100,
    },
    resultSubtype: "success",
    ...overrides,
  } as RunAndCaptureResult
}

function codexResult(overrides: Partial<ExternalAgentResult> = {}): ExternalAgentResult {
  return {
    success: true,
    sessionId: "s",
    finalResponse: "It lives in lib/router-fusion/db.",
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 10,
    tokenUsage: {
      promptTokens: 900,
      completionTokens: 120,
      totalTokens: 1020,
      cacheReadTokens: 400,
      promptTokensIncludeCache: true,
    },
    ...overrides,
  } as ExternalAgentResult
}

describe("the run an engine role works for", () => {
  beforeEach(() => mockFenced.mockReset().mockResolvedValue(false))

  it("binds both engines to the run that asked", async () => {
    const waitFor = jest.spyOn(getExecutionBroker(), "waitFor")
    const runClaudeCode = jest.fn(async (_turn: ClaudeCodeRoleTurn) => captured())
    const runCodex = jest.fn(async (_turn: CodexRoleTurn) => codexResult())
    const executor = createEngineRoleExecutor({
      appSettings: SETTINGS,
      workspaceRoot: "/repo",
      parentExecutionRunId: "execution:team:t-1",
      sessionId: "conv-1",
      runClaudeCode,
      runCodex,
    })
    await executor.call(request(), new AbortController().signal)
    await executor.call(
      request({ deploymentId: "cognia:external-agent:codex-1::gpt-5" }),
      new AbortController().signal
    )
    expect(runClaudeCode.mock.calls[0]![0]).toMatchObject({
      executionRunId: "execution:team:t-1",
      sessionId: "conv-1",
    })
    expect(waitFor).toHaveBeenCalledWith("conv-1", expect.any(Function))
    expect(runCodex.mock.calls[0]![0].executionRunId).toBe("execution:team:t-1")
    expect(mockFenced).toHaveBeenCalledWith({
      personalSources: [
        { executionRunId: "execution:team:t-1" },
        { sessionId: "conv-1", sessionDerived: true },
      ],
    })
  })

  it("sends nothing when the conversation or that run carries personal content", async () => {
    mockFenced.mockResolvedValue(true)
    const runClaudeCode = jest.fn(async () => captured())
    const executor = createEngineRoleExecutor({
      appSettings: SETTINGS,
      workspaceRoot: "/repo",
      sessionId: "conv-1",
      runClaudeCode,
    })
    await expect(executor.call(request(), new AbortController().signal)).resolves.toMatchObject({
      outcome: "error",
      errorClass: "invalid_request",
    })
    expect(runClaudeCode).not.toHaveBeenCalled()
  })
})

describe("Claude Code roles", () => {
  it("runs one read-only turn in the run's directory and books Anthropic-native usage", async () => {
    const turns: ClaudeCodeRoleTurn[] = []
    const executor = createEngineRoleExecutor({
      appSettings: SETTINGS,
      workspaceRoot: "/repo",
      runClaudeCode: async (turn) => {
        turns.push(turn)
        return captured()
      },
    })
    const deltas: string[] = []
    const response = await executor.call(
      request({ onDelta: (text) => deltas.push(text) }),
      new AbortController().signal
    )
    expect(turns).toEqual([
      expect.objectContaining({
        model: "sonnet",
        systemPrompt: "You are panel member A.",
        prompt: "Which module owns the fusion ledger?",
        cwd: "/repo",
        label: "Router + Fusion panel_a",
      }),
    ])
    expect(response).toEqual({
      outcome: "ok",
      text: "lib/router-fusion/db owns it.",
      usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 800, cacheWriteTokens: 100 },
      semantics: ANTHROPIC_NATIVE_SEMANTICS,
      providerRequestId: "msg-1",
      finishReason: "stop",
    })
    expect(deltas).toEqual(["lib/router-fusion/db owns it."])
  })

  it("asks for JSON with the shared instruction and the SDK's structured output, and returns the parsed value", async () => {
    const schema = { type: "object", properties: { verdict: { type: "string" } } }
    const turns: ClaudeCodeRoleTurn[] = []
    const executor = createEngineRoleExecutor({
      appSettings: SETTINGS,
      workspaceRoot: null,
      runClaudeCode: async (turn) => {
        turns.push(turn)
        return captured({ text: "prose", structuredOutput: { verdict: "pass" } })
      },
    })
    const response = await executor.call(
      request({ role: "judge", jsonSchema: schema }),
      new AbortController().signal
    )
    expect(turns[0]?.jsonSchema).toBe(schema)
    expect(turns[0]?.systemPrompt).toContain("Respond with a single JSON document")
    expect(turns[0]?.cwd).toBeNull()
    expect(response).toMatchObject({ outcome: "ok", text: '{"verdict":"pass"}' })
  })

  it("classifies a failed turn by whether anything was sent", async () => {
    const fail = (error: unknown) =>
      createEngineRoleExecutor({
        appSettings: SETTINGS,
        workspaceRoot: null,
        runClaudeCode: async () => {
          throw error
        },
      }).call(request(), new AbortController().signal)
    await expect(
      fail(new RunAndCaptureError("busy", "session_error", { httpStatus: 429, retryAfterMs: 2000 }))
    ).resolves.toMatchObject({ outcome: "error", errorClass: "rate_limited", retryAfterMs: 2000 })
    await expect(fail(new RunAndCaptureError("down", "send_failed"))).resolves.toMatchObject({
      errorClass: "not_sent",
    })
    await expect(fail(new RunAndCaptureError("stop", "aborted"))).resolves.toMatchObject({
      errorClass: "cancelled",
    })
    await expect(fail(new Error("socket closed"))).resolves.toMatchObject({
      errorClass: "timeout_after_send",
    })
    expect(classifyClaudeCodeFailure({ httpStatus: 401 })).toBe("auth")
    expect(classifyClaudeCodeFailure({ httpStatus: 503 })).toBe("server_error")
    expect(classifyClaudeCodeFailure({ httpStatus: 400 })).toBe("invalid_request")
    expect(classifyClaudeCodeFailure({ code: "policy_refused" })).toBe("refusal")
  })

  it("does not start a turn for a cancelled run", async () => {
    const runClaudeCode = jest.fn()
    const controller = new AbortController()
    controller.abort()
    const response = await createEngineRoleExecutor({
      appSettings: SETTINGS,
      workspaceRoot: null,
      runClaudeCode,
    }).call(request(), controller.signal)
    expect(response).toMatchObject({ outcome: "error", errorClass: "cancelled" })
    expect(runClaudeCode).not.toHaveBeenCalled()
  })
})

describe("Codex roles", () => {
  const codexRequest = request({
    deploymentId: "cognia:external-agent:codex-1::gpt-5",
    role: "cheap",
  })

  it("runs the configuration in plan mode on the named model and books its own usage", async () => {
    const turns: CodexRoleTurn[] = []
    const response = await createEngineRoleExecutor({
      appSettings: SETTINGS,
      workspaceRoot: "/repo",
      runCodex: async (turn) => {
        turns.push(turn)
        return codexResult()
      },
    }).call(codexRequest, new AbortController().signal)
    expect(turns).toEqual([
      expect.objectContaining({
        agentId: "codex-1",
        model: "gpt-5",
        systemPrompt: "You are panel member A.",
        cwd: "/repo",
      }),
    ])
    expect(response).toEqual({
      outcome: "ok",
      text: "It lives in lib/router-fusion/db.",
      usage: { inputTokens: 900, outputTokens: 120, cacheReadTokens: 400 },
      semantics: {
        inputIncludesCacheRead: true,
        inputIncludesCacheWrite: true,
        outputIncludesReasoning: true,
      },
      providerRequestId: null,
      finishReason: "stop",
    })
  })

  it("reports an unavailable configuration as not sent and an unfinished turn with its usage", async () => {
    const run = (result: ExternalAgentResult | null) =>
      createEngineRoleExecutor({
        appSettings: SETTINGS,
        workspaceRoot: null,
        runCodex: async () => result,
      }).call(codexRequest, new AbortController().signal)
    await expect(run(null)).resolves.toMatchObject({ outcome: "error", errorClass: "not_sent" })
    await expect(run(codexResult({ success: false, error: "turn failed" }))).resolves.toMatchObject(
      {
        outcome: "error",
        errorClass: "timeout_after_send",
        message: "turn failed",
        usage: { inputTokens: 900, outputTokens: 120 },
      }
    )
  })

  it("allows reads once and refuses everything else without asking", () => {
    expect(
      decideCodexRolePermission({
        id: "p1",
        kind: "read",
        options: [{ optionId: "ok", kind: "allow_once", name: "Allow" }],
      } as never)
    ).toEqual({ requestId: "p1", granted: true, scope: "once", optionId: "ok" })
    expect(
      decideCodexRolePermission({
        id: "p2",
        kind: "execute",
        options: [{ optionId: "no", kind: "reject_once", name: "Reject" }],
      } as never)
    ).toMatchObject({ requestId: "p2", granted: false, optionId: "no" })
  })
})

describe("createDispatchingRoleCallExecutor", () => {
  it("sends engine deployments to the engine and every other one to the AI SDK", async () => {
    const seen: string[] = []
    const executor = (name: string): RoleCallExecutor => ({
      call: async (req) => {
        seen.push(`${name}:${req.deploymentId}`)
        return {
          outcome: "ok",
          text: "",
          usage: { inputTokens: 0, outputTokens: 0 },
          semantics: ANTHROPIC_NATIVE_SEMANTICS,
          providerRequestId: null,
          finishReason: "stop",
        }
      },
    })
    const dispatch = createDispatchingRoleCallExecutor({
      aiSdk: executor("ai"),
      engine: executor("engine"),
    })
    const signal = new AbortController().signal
    await dispatch.call(request({ deploymentId: "anthropic::claude-sonnet-5" }), signal)
    await dispatch.call(request({ deploymentId: "claude-code::sonnet" }), signal)
    await dispatch.call(request({ deploymentId: "cognia:external-agent:c::gpt-5" }), signal)
    expect(seen).toEqual([
      "ai:anthropic::claude-sonnet-5",
      "engine:claude-code::sonnet",
      "engine:cognia:external-agent:c::gpt-5",
    ])
  })

  it("refuses a provider deployment sent straight to the engine executor", async () => {
    await expect(
      createEngineRoleExecutor({ appSettings: SETTINGS, workspaceRoot: null }).call(
        request({ deploymentId: "openai::gpt-5" }),
        new AbortController().signal
      )
    ).resolves.toMatchObject({ outcome: "error", errorClass: "invalid_request" })
  })
})

describe("a run whose conversation works in an SSH workspace", () => {
  it("refuses every engine role instead of reading this desktop's files", async () => {
    const runClaudeCode = jest.fn()
    const runCodex = jest.fn()
    const executor = createEngineRoleExecutor({
      appSettings: SETTINGS,
      workspaceRoot: null,
      remoteWorkspace: true,
      runClaudeCode,
      runCodex,
    })
    for (const deploymentId of ["claude-code::sonnet", "cognia:external-agent:codex-1::gpt-5"]) {
      await expect(
        executor.call(request({ deploymentId }), new AbortController().signal)
      ).resolves.toEqual({
        outcome: "error",
        errorClass: "invalid_request",
        message: "fusionEngineRoleRefused",
      })
    }
    expect(runClaudeCode).not.toHaveBeenCalled()
    expect(runCodex).not.toHaveBeenCalled()
  })
})
