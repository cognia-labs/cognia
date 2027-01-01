jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  startToolExecutionRun: jest.fn(async () => ({ id: "admitted-child" })),
  finishToolExecutionRun: jest.fn(async () => undefined),
}))
// Authority storage is exercised with real IndexedDB in run-authority.test.ts.
jest.mock("@/lib/execution/run-authority", () => ({
  ...jest.requireActual("@/lib/execution/run-authority"),
  resolveRunAuthority: jest.fn(async () => ({})),
  enforceRunAuthorityOnSendOptions: jest.fn(async () => undefined),
}))
import { addAgentUsage, agentTurnCapabilityGrant, runAgentTurn } from "./agent-turn"
import { RunBudgetError } from "@/lib/execution/run-ledger"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

const mockStartSpan = jest.fn(() => ({ spanId: "span1", traceId: "trace1" }))
const mockEndSpan = jest.fn()
jest.mock("@cognia/agent-trace/emitter", () => ({
  startSpan: (...args: unknown[]) => mockStartSpan(...(args as [])),
  endSpan: (...args: unknown[]) => mockEndSpan(...(args as [])),
}))

// ADR-0090: `runAgentTurn` dispatches through the unified service, which
// consumes these rails directly. There is no `executeAgent` hop to mock any
// more — asserting on the rail is asserting on what the turn actually ran.
const mockRunAgentRail = jest.fn()
const mockRunCompletionRail = jest.fn()
jest.mock("@/lib/ai/agent/agent-executor", () => ({
  runAgentRail: (...args: unknown[]) => mockRunAgentRail(...(args as [])),
  runCompletionRail: (...args: unknown[]) => mockRunCompletionRail(...(args as [])),
}))

const mockIsTauri = jest.fn(() => false)
jest.mock("@/lib/tauri", () => ({
  isTauri: () => mockIsTauri(),
}))

const mockIsHeadlessHost = jest.fn(() => false)
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => mockIsHeadlessHost(),
  detectPlatform: () => (mockIsHeadlessHost() ? "headless" : mockIsTauri() ? "tauri" : "web"),
}))

jest.mock("@/lib/db/settings", () => ({
  getSettings: jest.fn().mockResolvedValue({
    defaultProvider: "openai",
    providerSettings: { openai: { apiKey: "k" } },
    customProviders: [],
    modelMappings: [],
    routingConfig: { strategy: "reliability", maxFallbackAttempts: 2 },
    autoRouting: { enabled: true, defaultSelection: "auto" },
  }),
}))

jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    workflowRuns: {
      get: jest.fn(async () => ({
        triggeredBy: { initiator: { authenticated: true, principalId: "verified-subject" } },
      })),
    },
  }),
}))

function makeCtx(
  params: Record<string, unknown>,
  extra: Partial<StepExecutionContext> = {}
): StepExecutionContext {
  return {
    runId: "run1",
    workflowId: "wf1",
    stepId: "n1",
    params,
    upstream: {},
    trigger: { kind: "trigger.manual", payload: {} } as StepExecutionContext["trigger"],
    signal: new AbortController().signal,
    log: jest.fn(),
    resolveSecret: jest.fn().mockResolvedValue(undefined),
    ...extra,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockIsTauri.mockReturnValue(false)
  mockIsHeadlessHost.mockReturnValue(false)
  const reply = {
    text: "agent reply",
    finishReason: "stop",
    channel: "text",
    toolsAvailable: false,
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
  }
  mockRunCompletionRail.mockResolvedValue(reply)
  mockRunAgentRail.mockResolvedValue(reply)
})

describe("runAgentTurn", () => {
  it("runs in the workflow's own workspace, whichever one is open", async () => {
    const run = (extra: Partial<StepExecutionContext>) =>
      runAgentTurn(makeCtx({ prompt: "p" }, extra))
    await run({ projectId: "ws-b" })
    mockIsTauri.mockReturnValue(true)
    await run({ projectId: "ws-b" })
    for (const rail of [mockRunCompletionRail, mockRunAgentRail]) {
      expect(rail).toHaveBeenCalledWith(
        "p",
        expect.objectContaining({
          ledger: expect.objectContaining({ featureId: "workflow:n1", workspaceId: "ws-b" }),
        })
      )
    }
  })

  it("carries durable public-entry identity and frozen revisions into agent execution", async () => {
    await runAgentTurn(
      makeCtx(
        { prompt: "read library", triggeredBy: { initiator: { principalId: "forged" } } },
        {
          executionBinding: {
            versionId: "v1",
            deploymentId: "deployment",
            deploymentRevision: 1,
            entrypoint: "http",
            caller: "caller",
            dependencyLock: {
              workflows: {},
              indexes: { "knowledge:kb-1:source-1": "generation-1" },
            },
          },
        }
      )
    )
    expect(mockRunCompletionRail).toHaveBeenCalledWith(
      "read library",
      expect.objectContaining({
        executionIdentity: { runId: "admitted-child", sessionId: "run1" },
        parentRunId: "execution:workflow:run1",
        knowledgeAccess: {
          entrypoint: "http",
          triggeredBy: { initiator: { authenticated: true, principalId: "verified-subject" } },
          revisionBindings: { "kb-1": ["generation-1"] },
          allowedKnowledgeBaseIds: ["kb-1"],
        },
      })
    )
  })

  it("forces connector-origin prompts through the block/redact policy", async () => {
    const extra = {
      securityContext: {
        piiEgressRequired: true,
        sourceTriggerKind: "trigger.connector.inbound" as const,
      },
    }
    await expect(
      runAgentTurn(makeCtx({ prompt: "email alice@example.com", piiGate: "off" }, extra))
    ).rejects.toMatchObject({ code: "pii_blocked", retryable: false })
    expect(mockRunCompletionRail).not.toHaveBeenCalled()

    const result = await runAgentTurn(
      makeCtx({ prompt: "email alice@example.com", piiGate: "redact" }, extra)
    )
    expect(mockRunCompletionRail).toHaveBeenCalledWith(
      expect.not.stringContaining("alice@example.com"),
      expect.any(Object)
    )
    expect(result.output).toMatchObject({ piiRedacted: true })
  })

  it("rejects an empty prompt with a non-retryable error", async () => {
    await expect(runAgentTurn(makeCtx({ prompt: "  " }))).rejects.toThrow(/non-empty 'prompt'/)
    try {
      await runAgentTurn(makeCtx({}))
    } catch (err) {
      expect((err as Error & { retryable?: boolean }).retryable).toBe(false)
    }
    expect(mockRunCompletionRail).not.toHaveBeenCalled()
  })

  it("runs the agent and returns text + channel + usage", async () => {
    const reportUsage = jest.fn()
    const result = await runAgentTurn(makeCtx({ prompt: "do it", model: "m1" }, { reportUsage }))
    const output = result.output as Record<string, unknown>
    expect(output.text).toBe("agent reply")
    expect(output.channel).toBe("text")
    expect(output.toolsAvailable).toBe(false)
    expect(output.usage).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30 })
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalTokens: 30, modelId: "m1" })
    )
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ outputPreview: "agent reply" })
    )
  })

  it("names the run it is a step of", async () => {
    await runAgentTurn(makeCtx({ prompt: "do it", model: "m1" }))
    expect(mockRunCompletionRail).toHaveBeenLastCalledWith(
      "do it",
      expect.objectContaining({ parentRunId: "execution:workflow:run1" })
    )
  })

  it("runs the picked model on the provider it was picked from", async () => {
    await runAgentTurn(makeCtx({ prompt: "do it", model: "m1", provider: "openai" }))
    expect(mockRunCompletionRail).toHaveBeenLastCalledWith(
      "do it",
      expect.objectContaining({ model: "m1", provider: "openai" })
    )
  })

  it("reports the served provider, model and cost so the turn can be priced", async () => {
    mockIsTauri.mockReturnValue(true)
    mockRunAgentRail.mockResolvedValue({
      text: "done",
      channel: "sidecar",
      toolsAvailable: true,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cacheReadTokens: 30,
        cacheCreationTokens: 7,
        costUsd: 0.012,
      },
      servedBy: { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
    })
    const reportUsage = jest.fn()
    await runAgentTurn(makeCtx({ prompt: "fix it", model: "alias" }, { reportUsage }))

    expect(reportUsage).toHaveBeenCalledWith({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cacheReadTokens: 30,
      cacheCreationTokens: 7,
      providerId: "anthropic",
      modelId: "claude-sonnet-4-5",
      costUsd: 0.012,
    })
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ responseModel: "claude-sonnet-4-5" })
    )
  })

  it("names the text channel's served model when the node set none", async () => {
    mockRunCompletionRail.mockResolvedValue({
      text: "reply",
      channel: "text",
      toolsAvailable: false,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      servedBy: { providerId: "openai", modelId: "gpt-4o" },
    })
    const reportUsage = jest.fn()
    await runAgentTurn(makeCtx({ prompt: "go" }, { reportUsage }))
    expect(reportUsage).toHaveBeenCalledWith({
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      providerId: "openai",
      modelId: "gpt-4o",
    })
  })

  it("threads params + provider snapshot into executeAgent", async () => {
    await runAgentTurn(
      makeCtx({
        prompt: "go",
        characterId: "char1",
        systemPrompt: "be brief",
        allowedTools: ["Bash"],
        maxTurns: 5,
        temperature: 0.2,
        cwd: "C:/repo",
      })
    )
    expect(mockRunCompletionRail).toHaveBeenCalledWith(
      "go",
      expect.objectContaining({
        characterId: "char1",
        systemPrompt: "be brief",
        allowedTools: ["Bash"],
        maxSteps: 5,
        capabilityGrants: [expect.objectContaining({ tools: { restrictTo: ["Bash"] } })],
        temperature: 0.2,
        cwd: "C:/repo",
        toolsEnabled: true,
        timeoutMs: 600_000,
        defaultProvider: "openai",
        modelMappings: [],
        routingConfig: expect.objectContaining({ strategy: "reliability" }),
        autoRouting: expect.objectContaining({ defaultSelection: "auto" }),
      })
    )
  })

  it("injects the node's capability fields as one grant attributed to the step", async () => {
    await runAgentTurn(
      makeCtx({
        prompt: "go",
        characterId: "char1",
        skillIds: ["report", " ", "report"],
        mcpServerIds: ["github"],
        knowledgeBaseIds: ["kb-1"],
        disallowedTools: ["Bash"],
        instructions: "  Cite sources.  ",
        permissionCap: "plan",
      })
    )
    expect(mockRunCompletionRail).toHaveBeenCalledWith(
      "go",
      expect.objectContaining({
        grantSource: { kind: "workflow", id: "wf1:n1" },
        capabilityGrants: [
          {
            schemaVersion: 1,
            source: { kind: "workflow", id: "wf1:n1" },
            skills: { add: ["report"] },
            mcpServers: { add: ["github"] },
            knowledgeBases: { add: ["kb-1"] },
            tools: { deny: ["Bash"] },
            instructions: ["Cite sources."],
            permissionMode: "plan",
          },
        ],
      })
    )
  })

  it("sends no grant for a node that injects nothing", async () => {
    await runAgentTurn(makeCtx({ prompt: "go", characterId: "char1" }))
    const cfg = mockRunCompletionRail.mock.calls[0]?.[1] as Record<string, unknown>
    expect(cfg).not.toHaveProperty("capabilityGrants")
  })

  it("runs injected instructions through the same egress guard as the prompt", async () => {
    await runAgentTurn(
      makeCtx(
        { prompt: "go", instructions: "Email me at alice@example.com", piiGate: "redact" },
        {
          securityContext: {
            piiEgressRequired: true,
            sourceTriggerKind: "trigger.connector.inbound" as const,
          },
        }
      )
    )
    const cfg = mockRunCompletionRail.mock.calls[0]?.[1] as {
      capabilityGrants?: Array<{ instructions?: string[] }>
    }
    expect(cfg.capabilityGrants?.[0]?.instructions?.[0]).not.toContain("alice@example.com")
  })

  it("applies the parent IM ceiling only to the dynamic agent turn", async () => {
    const permissionCeiling = { allowedTools: ["Read"], disallowedTools: ["Bash"] }
    await runAgentTurn(
      makeCtx(
        { prompt: "go" },
        {
          securityContext: {
            piiEgressRequired: true,
            sourceTriggerKind: "trigger.manual",
            permissionCeiling,
          },
        }
      )
    )

    expect(mockRunCompletionRail).toHaveBeenCalledWith(
      "go",
      expect.objectContaining({ permissionCeiling })
    )
  })

  it("warns when tools were requested but unavailable (honest degradation)", async () => {
    const ctx = makeCtx({ prompt: "go" })
    await runAgentTurn(ctx)
    expect(ctx.log).toHaveBeenCalledWith("warn", expect.stringContaining("text-only completion"))
  })

  it("fails fast (non-retryable) when requireTools is set off-desktop", async () => {
    mockIsTauri.mockReturnValue(false)
    await expect(runAgentTurn(makeCtx({ prompt: "go", requireTools: true }))).rejects.toThrow(
      /tools required/
    )
    expect(mockRunCompletionRail).not.toHaveBeenCalled()
  })

  it("proceeds with requireTools on desktop", async () => {
    mockIsTauri.mockReturnValue(true)
    mockRunAgentRail.mockResolvedValue({
      text: "tooled reply",
      channel: "sidecar",
      toolsAvailable: true,
    })
    const ctx = makeCtx({ prompt: "go", requireTools: true })
    const result = await runAgentTurn(ctx)
    expect((result.output as { toolsAvailable: boolean }).toolsAvailable).toBe(true)
    expect(ctx.log).not.toHaveBeenCalled()
  })

  it("skips usage reporting when the channel reports none", async () => {
    mockRunCompletionRail.mockResolvedValue({
      text: "x",
      channel: "sidecar",
      toolsAvailable: true,
    })
    const reportUsage = jest.fn()
    await runAgentTurn(makeCtx({ prompt: "go" }, { reportUsage }))
    expect(reportUsage).not.toHaveBeenCalled()
  })

  it("ends the span with error info and rethrows on failure", async () => {
    mockRunCompletionRail.mockRejectedValue(new Error("agent exploded"))
    await expect(runAgentTurn(makeCtx({ prompt: "go" }))).rejects.toThrow("agent exploded")
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ errorMessage: "agent exploded" })
    )
  })

  it("forwards ctx.emitStream as the delta sink", async () => {
    const emitStream = jest.fn()
    await runAgentTurn(makeCtx({ prompt: "go" }, { emitStream }))
    expect(mockRunCompletionRail).toHaveBeenCalledWith(
      "go",
      expect.objectContaining({ onDelta: emitStream })
    )
  })

  it("projects commentary events through the dedicated workflow progress sink", async () => {
    const emitCommentary = jest.fn()
    mockRunCompletionRail.mockImplementation(async (_prompt, config) => {
      config.onEvent?.({
        type: "commentary-delta",
        delta: "Checking the repository",
        messageId: "c1",
        done: false,
      })
      return { text: "done", channel: "sidecar", toolsAvailable: true }
    })

    await runAgentTurn(makeCtx({ prompt: "go" }, { emitCommentary }))

    expect(emitCommentary).toHaveBeenCalledWith("Checking the repository")
  })

  describe("typed output (D3)", () => {
    const schema = {
      type: "object",
      properties: { verdict: { type: "string" }, score: { type: "number" } },
      required: ["verdict", "score"],
    }

    it("requests outputFormat and surfaces a validated object", async () => {
      mockRunCompletionRail.mockResolvedValue({
        text: '{"verdict":"ok","score":1}',
        channel: "text",
        toolsAvailable: false,
        object: { verdict: "ok", score: 1 },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      })
      const result = await runAgentTurn(makeCtx({ prompt: "judge", outputSchema: schema }))
      const output = result.output as Record<string, unknown>
      expect(output.object).toEqual({ verdict: "ok", score: 1 })
      expect(output.schemaValid).toBe(true)
      expect(mockRunCompletionRail).toHaveBeenCalledWith(
        "judge",
        expect.objectContaining({ outputFormat: { type: "json_schema", schema } })
      )
    })

    const draft = {
      text: 'verdict={"verdict":"ok"}',
      channel: "sidecar",
      toolsAvailable: true,
      object: { verdict: "ok" },
      servedBy: { providerId: "anthropic", modelId: "claude-opus-5-6" },
      usage: { inputTokens: 4, outputTokens: 4, totalTokens: 8 },
    }
    const corrected = {
      text: '{"verdict":"ok","score":3}',
      channel: "text",
      toolsAvailable: false,
      object: { verdict: "ok", score: 3 },
      usage: { inputTokens: 6, outputTokens: 6, totalTokens: 12 },
    }

    it("corrects the reply once without running the task again or handing out tools", async () => {
      mockIsTauri.mockReturnValue(true)
      mockRunAgentRail.mockResolvedValue(draft)
      mockRunCompletionRail.mockResolvedValue(corrected)
      const reportUsage = jest.fn()
      const result = await runAgentTurn(
        makeCtx(
          {
            prompt: "deploy it, then judge",
            outputSchema: schema,
            requireTools: true,
            characterId: "c1",
            skillIds: ["s1"],
            mcpServerIds: ["m1"],
            instructions: "be brief",
            allowedTools: ["Bash"],
          },
          { reportUsage }
        )
      )
      expect(mockRunAgentRail).toHaveBeenCalledTimes(1)
      expect(mockRunCompletionRail).toHaveBeenCalledTimes(1)
      const [prompt, cfg] = mockRunCompletionRail.mock.calls[0]
      expect(prompt).toContain(draft.text)
      expect(prompt).toMatch(/score/)
      expect(prompt).not.toContain("deploy it")
      expect(cfg).toMatchObject({
        toolsEnabled: false,
        provider: "anthropic",
        model: "claude-opus-5-6",
        modelMappings: [],
        outputFormat: { type: "json_schema", schema },
      })
      for (const field of ["characterId", "capabilityGrants", "allowedTools", "systemPrompt"]) {
        expect(cfg[field]).toBeUndefined()
      }
      const usage = { inputTokens: 10, outputTokens: 10, totalTokens: 20 }
      expect(result.output).toMatchObject({
        schemaValid: true,
        object: { verdict: "ok", score: 3 },
        text: corrected.text,
        channel: "sidecar",
        toolsAvailable: true,
        usage,
      })
      expect(reportUsage).toHaveBeenCalledTimes(1)
      expect(reportUsage).toHaveBeenCalledWith(expect.objectContaining(usage))
    })

    it("reports both calls once when the correction misses the schema too", async () => {
      mockRunCompletionRail.mockResolvedValue({ ...draft, channel: "text", toolsAvailable: false })
      const reportUsage = jest.fn()
      await expect(
        runAgentTurn(makeCtx({ prompt: "judge", outputSchema: schema }, { reportUsage }))
      ).rejects.toThrow(/did not satisfy/)
      expect(reportUsage).toHaveBeenCalledTimes(1)
      expect(reportUsage).toHaveBeenCalledWith(
        expect.objectContaining({ totalTokens: 16, modelId: "claude-opus-5-6" })
      )
      expect(mockEndSpan).toHaveBeenCalledWith(
        "span1",
        expect.objectContaining({
          errorType: "SchemaViolationError",
          usage: expect.objectContaining({ inputTokens: 8 }),
        })
      )
    })

    it("keeps the draft when the correction cannot be made", async () => {
      mockRunCompletionRail
        .mockResolvedValueOnce({ ...draft, channel: "text", toolsAvailable: false })
        .mockRejectedValueOnce(new Error("provider down"))
      const log = jest.fn()
      const params = { prompt: "judge", outputSchema: schema, onSchemaViolation: "soft" }
      const result = await runAgentTurn(makeCtx(params, { log }))
      expect(result.output).toMatchObject({ schemaValid: false, object: { verdict: "ok" } })
      expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("provider down"))
    })

    it("does not keep the draft of a run that was stopped or is out of budget", async () => {
      const controller = new AbortController()
      const params = { prompt: "judge", outputSchema: schema, onSchemaViolation: "soft" }
      const first = { ...draft, channel: "text", toolsAvailable: false }
      mockRunCompletionRail
        .mockResolvedValueOnce(first)
        .mockImplementationOnce(async () => {
          controller.abort()
          throw new Error("stopped")
        })
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new RunBudgetError("budget_exhausted"))
      await expect(runAgentTurn(makeCtx(params, { signal: controller.signal }))).rejects.toThrow(
        "stopped"
      )
      await expect(runAgentTurn(makeCtx(params))).rejects.toBeInstanceOf(RunBudgetError)
    })

    it.each([
      ["an empty reply", { ...draft, text: " " }],
      ["a reply whose model is unknown", { ...draft, servedBy: undefined }],
    ])("asks nobody to correct %s", async (_name, reply) => {
      mockRunCompletionRail.mockResolvedValue(reply)
      await expect(
        runAgentTurn(makeCtx({ prompt: "judge", outputSchema: schema }))
      ).rejects.toThrow(/did not satisfy/)
      expect(mockRunCompletionRail).toHaveBeenCalledTimes(1)
    })

    it("returns the unvalidated object in soft mode", async () => {
      mockRunCompletionRail.mockResolvedValue({
        text: "{}",
        channel: "text",
        toolsAvailable: false,
        object: { verdict: "ok" },
      })
      const result = await runAgentTurn(
        makeCtx({ prompt: "judge", outputSchema: schema, onSchemaViolation: "soft" })
      )
      const output = result.output as Record<string, unknown>
      expect(output.schemaValid).toBe(false)
      expect(output.object).toEqual({ verdict: "ok" })
      expect((output.schemaErrors as string[]).join("\n")).toMatch(/score/)
    })

    it("ignores an empty schema (no typed-output path)", async () => {
      await runAgentTurn(makeCtx({ prompt: "go", outputSchema: {} }))
      expect(mockRunCompletionRail).toHaveBeenCalledWith(
        "go",
        expect.not.objectContaining({ outputFormat: expect.anything() })
      )
    })
  })

  describe("ADR-0090 unified service path", () => {
    beforeEach(() => {
      mockRunCompletionRail.mockResolvedValue({
        text: "completion rail",
        finishReason: "stop",
        channel: "text",
        toolsAvailable: false,
      })
      mockRunAgentRail.mockResolvedValue({
        text: "agent rail",
        finishReason: "stop",
        channel: "sidecar",
        toolsAvailable: true,
      })
    })
    it("requireTools with no host fails closed with the PINNED legacy copy, before any spend", async () => {
      mockIsTauri.mockReturnValue(false)
      await expect(runAgentTurn(makeCtx({ prompt: "go", requireTools: true }))).rejects.toThrow(
        "action.agent.turn: tools required but the desktop sidecar is unavailable " +
          "(web/mobile run). Unset 'requireTools' to allow the text-only fallback."
      )
      expect(mockRunAgentRail).not.toHaveBeenCalled()
      expect(mockRunCompletionRail).not.toHaveBeenCalled()
    })

    it("legacy tool degradation surfaces degradedReason on the node output", async () => {
      mockIsTauri.mockReturnValue(false)
      const result = await runAgentTurn(makeCtx({ prompt: "go" }))
      const output = result.output as Record<string, unknown>
      expect(output.text).toBe("completion rail")
      expect(output.channel).toBe("text")
      expect(output.degradedReason).toBe("legacy-completion-fallback")
      expect(mockRunAgentRail).not.toHaveBeenCalled()
    })

    it("routes through the agent rail on a desktop host", async () => {
      mockIsTauri.mockReturnValue(true)
      const result = await runAgentTurn(makeCtx({ prompt: "go", requireTools: true }))
      const output = result.output as Record<string, unknown>
      expect(output.text).toBe("agent rail")
      expect(output.channel).toBe("sidecar")
      expect(output.degradedReason).toBeUndefined()
      expect(mockRunAgentRail).toHaveBeenCalledTimes(1)
    })

    it("routes through the agent rail on a headless host", async () => {
      mockIsHeadlessHost.mockReturnValue(true)
      const result = await runAgentTurn(makeCtx({ prompt: "go", requireTools: true }))
      const output = result.output as Record<string, unknown>
      expect(output.text).toBe("agent rail")
      expect(output.channel).toBe("sidecar")
      expect(mockRunAgentRail).toHaveBeenCalledTimes(1)
      expect(mockRunCompletionRail).not.toHaveBeenCalled()
    })
  })
})

describe("agentTurnCapabilityGrant", () => {
  const source = { workflowId: "wf", stepId: "s" }

  it("keeps own maxSteps and an empty tool list out of descendant caps", () => {
    expect(
      agentTurnCapabilityGrant({ maxTurns: 5, allowedTools: [] }, undefined, source)
    ).toBeUndefined()
  })

  it("is undefined when nothing is injected", () => {
    expect(
      agentTurnCapabilityGrant({ skillIds: [" "], mcpServerIds: [] }, "  ", source)
    ).toBeUndefined()
  })

  it("carries only the fields that were set", () => {
    expect(agentTurnCapabilityGrant({ permissionCap: "acceptEdits" }, undefined, source)).toEqual({
      schemaVersion: 1,
      source: { kind: "workflow", id: "wf:s" },
      permissionMode: "acceptEdits",
    })
  })
})

describe("addAgentUsage", () => {
  it("sums tokens and keeps a cost only when every call reported one", () => {
    const priced = { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.1 }
    const unpriced = { inputTokens: 2, outputTokens: 2, totalTokens: 4, cacheReadTokens: 5 }
    expect(addAgentUsage(undefined, priced)).toEqual(priced)
    expect(addAgentUsage(priced, priced)).toEqual({
      ...priced,
      inputTokens: 2,
      outputTokens: 2,
      totalTokens: 4,
      costUsd: 0.2,
    })
    expect(addAgentUsage(priced, unpriced)).toEqual({
      inputTokens: 3,
      outputTokens: 3,
      totalTokens: 6,
      cacheReadTokens: 5,
    })
  })
})
