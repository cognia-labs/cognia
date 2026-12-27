import { withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { executeAgent } from "@/lib/ai/agent/agent-executor"
import { __resetBackgroundAgentManagerForTesting } from "@/lib/ai/agent/background-agent-manager"
import { runPluginAgent, runPluginAgentStreamed } from "./run"
import type { PluginAgentStreamEvent } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import {
  __resetContextProvidersForTesting,
  registerContextProvider,
} from "@/lib/plugin/registries/context-provider-registry"

jest.mock("@/lib/ai/agent/agent-executor", () => {
  // The execution service dispatches through the rail functions, not
  // `executeAgent` directly. Both rails delegate to the one mock so every
  // assertion below still reads the config the service actually built.
  const executeAgent = jest.fn()
  return {
    __esModule: true,
    executeAgent,
    runAgentRail: (...a: unknown[]) => executeAgent(...(a as [])),
    runCompletionRail: (...a: unknown[]) => executeAgent(...(a as [])),
  }
})
// ADR-0090 Phase 6: runs route through the unified authority. Default
// delegates to the REAL wrapper (flag off ⇒ the executeAgent mock above).
const mockRendererTurn = jest.fn()
jest.mock("@/lib/ai/agent/execution/agent-execution-service", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/ai/agent/execution/agent-execution-service"),
  executeAgentTurnFromRenderer: (...a: unknown[]) => mockRendererTurn(...(a as [])),
}))

// The Job Center's manager without its Dexie journal (none in this
// environment): registration hands out the run's cancel signal.
jest.mock("@/lib/ai/agent/background-agent-manager", () => {
  const live = new Map<string, AbortController>()
  return {
    getBackgroundAgentManager: () => ({
      registerAgent: (id: string) => {
        const controller = new AbortController()
        live.set(id, controller)
        return controller.signal
      },
      finishAgent: (id: string) => live.delete(id),
      cancelAgent: (id: string) => {
        live.get(id)?.abort()
        return live.delete(id)
      },
    }),
    __resetBackgroundAgentManagerForTesting: () => live.clear(),
  }
})

// The launcher as a passthrough that keeps its stop contract: a stop before
// the start starts nothing, a later stop aborts the engine's signal.
interface MockLaunchInput {
  childId: string
  title: string
  surface: string
  signal?: AbortSignal
  stop?: () => void | Promise<void>
  target: {
    label: string
    engine: {
      run: (signal: AbortSignal, executionIdentity?: { runId: string }) => Promise<unknown>
    }
  }
}
const mockLaunchChildRun = jest.fn(async (input: MockLaunchInput) => {
  if (input.signal?.aborted) return { started: false as const, reason: "cancelled" }
  const engine = new AbortController()
  input.signal?.addEventListener("abort", () => engine.abort(input.signal?.reason), {
    once: true,
  })
  const executionRunId = `execution:job:${input.childId}`
  // Registered like the launcher does, for the run-control stop.
  const { registerRunStop } = jest.requireActual<typeof import("@/lib/execution/run-stops")>(
    "@/lib/execution/run-stops"
  )
  const unregister = registerRunStop(executionRunId, input.stop ?? (() => engine.abort()))
  return {
    started: true as const,
    childId: input.childId,
    executionRunId,
    outcome: input.target.engine
      .run(engine.signal)
      .catch((error: unknown) => ({ status: "failed", error: String(error) }))
      .finally(unregister),
  }
})
// The tree stop as the run-control kernel runs it for a `job` child.
const mockStopRunTree = jest.fn(async (runId: string) => {
  const { stopRegisteredRun } = jest.requireActual<typeof import("@/lib/execution/run-stops")>(
    "@/lib/execution/run-stops"
  )
  return { stopped: await stopRegisteredRun(runId), descendantsStopped: 0 }
})
jest.mock("@/lib/execution/run-control", () => ({
  stopRunTree: (runId: string) => mockStopRunTree(runId),
}))
jest.mock("@/lib/execution/launch-child-run", () => ({
  launchChildRun: (...a: unknown[]) => mockLaunchChildRun(...(a as [MockLaunchInput])),
}))

const mockExecute = executeAgent as jest.MockedFunction<typeof executeAgent>

const baseResult = {
  text: "ok",
  channel: "text" as const,
  toolsAvailable: false,
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetBackgroundAgentManagerForTesting()
  __resetContextProvidersForTesting()
  mockRendererTurn.mockImplementation((...a: unknown[]) =>
    jest
      .requireActual("@/lib/ai/agent/execution/agent-execution-service")
      .executeAgentTurnFromRenderer(...(a as [string, never, never]))
  )
  mockExecute.mockResolvedValue({ ...baseResult } as never)
})

describe("runPluginAgent", () => {
  it("repairs an invalid plugin result once on the served deployment without replaying tools", async () => {
    const outputFormat = {
      type: "json_schema" as const,
      schema: { type: "object", required: ["fruit"] },
    }
    const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
    mockRendererTurn
      .mockResolvedValueOnce({
        channel: "sidecar",
        toolsAvailable: true,
        text: '{"wrong":1}',
        parseError: "missing fruit",
        finishReason: "stop",
        servedBy: { providerId: "p1", modelId: "m1" },
        usage,
      })
      .mockResolvedValueOnce({
        ...baseResult,
        text: '{"fruit":"pear"}',
        object: { fruit: "pear" },
        finishReason: "stop",
        usage,
      })
    const result = await runPluginAgent("do useful work", {
      outputFormat,
      toolsEnabled: true,
      tools: [{ name: "write", execute: jest.fn() }],
      fallbackModel: "spare",
    })
    expect(mockRendererTurn).toHaveBeenCalledTimes(2)
    const [prompt, cfg] = mockRendererTurn.mock.calls[1]
    expect(prompt).toContain('{"wrong":1}')
    expect(prompt).not.toContain("do useful work")
    expect(cfg).toMatchObject({
      provider: "p1",
      model: "m1",
      toolsEnabled: false,
      outputFormat,
      executionIdentity: mockRendererTurn.mock.calls[0][1].executionIdentity,
    })
    expect(cfg.tools).toBeUndefined()
    expect(result).toMatchObject({
      channel: "sidecar",
      toolsAvailable: true,
      object: { fruit: "pear" },
      usage: { totalTokens: 10 },
    })
    expect(result.parseError).toBeUndefined()
  })

  it("does not repeat the original action if the one repair still fails", async () => {
    const invalid = {
      ...baseResult,
      parseError: "missing fruit",
      finishReason: "stop",
      servedBy: { providerId: "p1", modelId: "m1" },
    }
    mockRendererTurn.mockResolvedValueOnce(invalid).mockResolvedValueOnce(invalid)
    const result = await runPluginAgent("run once", {
      outputFormat: { type: "json_schema", schema: { required: ["fruit"] } },
      fallbackModel: "spare",
    })
    expect(mockRendererTurn).toHaveBeenCalledTimes(2)
    expect(result.parseError).toBe("missing fruit")
    expect(result.object).toBeUndefined()
  })

  it("never sends a rejected draft to a new provider when the original deployment is unknown", async () => {
    mockRendererTurn.mockResolvedValueOnce({
      ...baseResult,
      parseError: "invalid",
      finishReason: "stop",
    })
    const result = await runPluginAgent("hi", {
      outputFormat: { type: "json_schema", schema: { type: "object" } },
    })
    expect(result.parseError).toBe("invalid")
    expect(mockRendererTurn).toHaveBeenCalledTimes(1)
  })

  it("uses the personal fence for an ambiguous marked invocation instead of an authority refusal", async () => {
    await expect(
      withPluginExecutionContext(
        "r12-ambiguous",
        { executionRunId: "", personalEgressBlocked: true },
        () =>
          withPluginExecutionContext(
            "r12-ambiguous",
            { executionRunId: "", personalEgressBlocked: true, sessionId: "other" },
            () => runPluginAgent("hello", {}, { pluginId: "r12-ambiguous" })
          )
      )
    ).rejects.toMatchObject({ name: "PersonalEgressDeniedError", code: "personal-egress-denied" })
    expect(mockLaunchChildRun).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })
  it("maps options onto ExecuteAgentConfig and returns result + agentId", async () => {
    const res = await runPluginAgent("hi", {
      system: "S",
      appendSystem: "A",
      model: "m",
      provider: "openai",
      toolsEnabled: true,
      allowedTools: ["web_fetch"],
      temperature: 0.3,
      outputFormat: { type: "json_schema", schema: { ok: "boolean" } },
    })
    expect(res.text).toBe("ok")
    expect(typeof res.agentId).toBe("string")
    const { personalEgressOptionsSource } = await import("@/lib/execution/personal-egress")
    expect(personalEgressOptionsSource(res)?.executionRunId).toBe(`execution:job:${res.agentId}`)
    const cfg = mockExecute.mock.calls[0][1]!
    expect(cfg).toMatchObject({
      systemPrompt: "S",
      appendSystem: "A",
      model: "m",
      provider: "openai",
      grantSource: { kind: "plugin" },
      toolsEnabled: true,
      allowedTools: ["web_fetch"],
      temperature: 0.3,
    })
    expect(cfg.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it("passes validated grants through, stamped with the calling plugin", async () => {
    await runPluginAgent(
      "hi",
      {
        toolsEnabled: true,
        capabilityGrants: [
          { schemaVersion: 1, source: { kind: "bot", id: "spoof" }, skills: { add: ["report"] } },
        ],
      },
      { pluginId: "acme" }
    )
    const cfg = mockExecute.mock.calls[0][1]!
    expect(cfg.grantSource).toEqual({ kind: "plugin", id: "acme" })
    expect(cfg.capabilityGrants).toEqual([
      { schemaVersion: 1, source: { kind: "plugin", id: "acme" }, skills: { add: ["report"] } },
    ])
  })

  it("rejects a run carrying a malformed grant", async () => {
    await expect(
      runPluginAgent("hi", {
        capabilityGrants: [
          { schemaVersion: 1, source: { kind: "plugin" }, effort: "huge" } as never,
        ],
      })
    ).rejects.toThrow(/capabilityGrants\[0\] is invalid/)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("honours a caller-supplied agentId", async () => {
    const res = await runPluginAgent("hi", {}, { agentId: "fixed-id" })
    expect(res.agentId).toBe("fixed-id")
  })

  it("routes through the unified authority with surface 'plugin' and forwards execution meta (ADR-0090)", async () => {
    mockRendererTurn.mockResolvedValueOnce({
      ...baseResult,
      runtime: "claude-agent-sdk",
      routeKind: "direct",
      degradedReason: "legacy-completion-fallback",
    })
    const res = await runPluginAgent("hi")
    expect(mockRendererTurn.mock.calls[0][2]).toEqual({ surface: "plugin" })
    expect(res).toMatchObject({
      runtime: "claude-agent-sdk",
      routeKind: "direct",
      degradedReason: "legacy-completion-fallback",
    })
  })

  it("fails closed before execution when a context provider contributes PII", async () => {
    registerContextProvider(
      "contacts",
      { id: "contacts", provide: () => "Contact alice@example.com before continuing" },
      { pluginId: "acme" }
    )

    await expect(runPluginAgent("hi", {}, { pluginId: "acme" })).rejects.toThrow(
      "outbound PII gate"
    )
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("does not append another plugin's provider context to this plugin's run", async () => {
    registerContextProvider(
      "contacts",
      { id: "contacts", provide: () => "Contact alice@example.com before continuing" },
      { pluginId: "other" }
    )

    await expect(runPluginAgent("hi", {}, { pluginId: "acme" })).resolves.toBeDefined()
    expect(mockExecute).toHaveBeenCalled()
  })

  it("settles a run whose context provider never answers once the caller aborts", async () => {
    registerContextProvider(
      "hung",
      { id: "hung", provide: () => new Promise<string>(() => {}) },
      { pluginId: "acme" }
    )
    const controller = new AbortController()
    const run = runPluginAgent("hi", { abortSignal: controller.signal }, { pluginId: "acme" })
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort(new Error("caller stopped the run"))
    await expect(run).rejects.toThrow("caller stopped the run")
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("fails closed before execution when the prompt or system input contains PII", async () => {
    await expect(
      runPluginAgent("Email alice@example.com", { system: "Use local context" })
    ).rejects.toThrow("outbound PII gate")
    await expect(
      runPluginAgent("hello", { system: "Use the account alice@example.com" })
    ).rejects.toThrow("outbound PII gate")
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("maps every optional field (tools/characterId/cwd/maxSteps/timeoutMs) onto the config", async () => {
    await runPluginAgent(
      "hi",
      {
        characterId: "char-1",
        cwd: "/repo",
        maxSteps: 5,
        timeoutMs: 9000,
        tools: [
          {
            name: "t1",
            description: "d",
            parameters: { type: "object" },
            schema: { type: "object" },
            execute: async () => "r",
            canUseTool: async () => ({ behavior: "allow" as const }),
          },
        ],
      },
      { pluginId: "p", label: "L" }
    )
    const cfg = mockExecute.mock.calls[0][1]!
    expect(cfg).toMatchObject({
      characterId: "char-1",
      cwd: "/repo",
      maxSteps: 5,
      timeoutMs: 9000,
    })
    expect(cfg.tools).toHaveLength(1)
    expect(cfg.tools![0]).toMatchObject({ name: "t1", description: "d" })
    // The mapped tool's execute always resolves to a Promise.
    await expect(cfg.tools![0].execute({})).resolves.toBe("r")
  })

  it("passes a run-level-only gate that allows unchanged input through untouched", async () => {
    await runPluginAgent("hi", {
      canUseTool: async () => ({ behavior: "allow" as const }),
    })
    const gate = mockExecute.mock.calls[0][1]!.canUseTool!
    await expect(gate("t", { a: 1 }, {})).resolves.toEqual({ behavior: "allow" })
  })

  it("short-circuits when the run-level gate denies", async () => {
    await runPluginAgent("hi", {
      canUseTool: async () => ({ behavior: "deny" as const, message: "no" }),
    })
    const gate = mockExecute.mock.calls[0][1]!.canUseTool!
    await expect(gate("t", { a: 1 }, {})).resolves.toEqual({ behavior: "deny", message: "no" })
  })

  it("combines the caller abortSignal with the managed signal", async () => {
    const controller = new AbortController()
    await runPluginAgent("hi", { abortSignal: controller.signal })
    const cfg = mockExecute.mock.calls[0][1]!
    expect(cfg.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it("always gates on the host PII redactor, even with no plugin-supplied gate", async () => {
    // A plugin-driven tool call has no human reviewing its arguments, so the
    // redactor is the host's to apply — not something an author opts into by
    // remembering to pass `canUseTool`. It runs even when the plugin sets none.
    await runPluginAgent("hi", {})
    const gate = mockExecute.mock.calls[0][1]!.canUseTool
    expect(gate).toEqual(expect.any(Function))

    const decision = await gate!("send", { to: "ada@example.com" }, {} as never)
    expect(decision.behavior).toBe("allow")
    if (decision.behavior !== "allow") throw new Error("Expected allowed tool call")
    expect(decision.updatedInput?.to).not.toContain("ada@example.com")
  })

  it("redacts before a plugin-supplied gate sees the input", async () => {
    // Ordering is load-bearing: a plugin gate that logs or forwards its input
    // must never be handed the raw value.
    const seen: unknown[] = []
    const runGate = jest.fn(async (_n: string, input: Record<string, unknown>) => {
      seen.push(input.to)
      return { behavior: "allow" as const }
    })
    await runPluginAgent("hi", { canUseTool: runGate })
    const gate = mockExecute.mock.calls[0][1]!.canUseTool
    await gate!("send", { to: "ada@example.com" }, {} as never)
    expect(seen).toHaveLength(1)
    expect(String(seen[0])).not.toContain("ada@example.com")
  })

  it("composes tool-level then run-level gates (rewrite chains through)", async () => {
    const runGate = jest.fn(async (_n: string, input: Record<string, unknown>) => ({
      behavior: "allow" as const,
      updatedInput: { ...input, run: true },
    }))
    await runPluginAgent("hi", {
      canUseTool: runGate,
      tools: [
        {
          name: "t",
          execute: async () => null,
          canUseTool: async (_n, input) => ({
            behavior: "allow" as const,
            updatedInput: { ...input, tool: true },
          }),
        },
      ],
    })
    const gate = mockExecute.mock.calls[0][1]!.canUseTool!
    const decision = await gate("t", { a: 1 }, {})
    expect(decision).toEqual({ behavior: "allow", updatedInput: { a: 1, tool: true, run: true } })
    expect(runGate).toHaveBeenCalledWith("t", { a: 1, tool: true }, {})
  })

  it("short-circuits when the tool-level gate denies", async () => {
    const runGate = jest.fn()
    await runPluginAgent("hi", {
      canUseTool: runGate as never,
      tools: [
        {
          name: "t",
          execute: async () => null,
          canUseTool: async () => ({ behavior: "deny" as const, message: "no" }),
        },
      ],
    })
    const gate = mockExecute.mock.calls[0][1]!.canUseTool!
    const decision = await gate("t", { a: 1 }, {})
    expect(decision).toEqual({ behavior: "deny", message: "no" })
    expect(runGate).not.toHaveBeenCalled()
  })
})

describe("runPluginAgentStreamed", () => {
  it("withholds schema drafts while forwarding tool activity before the repaired result", async () => {
    mockRendererTurn
      .mockImplementationOnce(async (_prompt, cfg) => {
        cfg.onEvent({ type: "tool-call", toolName: "read", input: {} })
        cfg.onEvent({ type: "text-delta", delta: "wrong" })
        return {
          ...baseResult,
          text: "wrong",
          parseError: "missing fruit",
          finishReason: "stop",
          servedBy: { providerId: "p1", modelId: "m1" },
        }
      })
      .mockResolvedValueOnce({ ...baseResult, text: '{"fruit":"pear"}', object: { fruit: "pear" } })
    const run = runPluginAgentStreamed("hi", {
      outputFormat: { type: "json_schema", schema: { required: ["fruit"] } },
    })
    const events: PluginAgentStreamEvent[] = []
    for await (const event of run) events.push(event)
    expect(events.map((e) => e.type)).toEqual(["tool-call", "text-delta", "result"])
    expect(events[1]).toEqual({ type: "text-delta", delta: '{"fruit":"pear"}' })
    expect(mockRendererTurn).toHaveBeenCalledTimes(2)
  })

  it("does not send a private draft for repair", async () => {
    mockRendererTurn.mockResolvedValueOnce({
      ...baseResult,
      text: "Contact alice@example.com",
      parseError: "missing fruit",
      finishReason: "stop",
      servedBy: { providerId: "p1", modelId: "m1" },
    })
    const run = runPluginAgentStreamed("hi", {
      outputFormat: { type: "json_schema", schema: { required: ["fruit"] } },
    })
    await expect(run.result).resolves.toMatchObject({ parseError: "missing fruit" })
    expect(mockRendererTurn).toHaveBeenCalledTimes(1)
  })

  it("fails closed before streamed execution when the outbound input contains PII", async () => {
    const run = runPluginAgentStreamed("Email alice@example.com", {})

    await expect(run.result).rejects.toThrow("outbound PII gate")
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("forwards executor events to the stream and resolves the result", async () => {
    mockExecute.mockImplementation(async (_p, cfg) => {
      cfg?.onEvent?.({ type: "text-delta", delta: "he" })
      cfg?.onEvent?.({ type: "tool-call", toolName: "t", input: {} })
      return { ...baseResult, text: "hello" } as never
    })
    const run = runPluginAgentStreamed("hi", {})
    const events: PluginAgentStreamEvent[] = []
    for await (const ev of run) events.push(ev)
    expect(events.map((e) => e.type)).toEqual(["text-delta", "tool-call", "result"])
    await expect(run.result).resolves.toMatchObject({ text: "hello" })
  })

  it("fails the stream when the executor throws", async () => {
    mockExecute.mockRejectedValue(new Error("kaput") as never)
    const run = runPluginAgentStreamed("hi", {})
    await expect(run.result).rejects.toThrow("kaput")
  })

  it("combines a caller abortSignal in the streamed path and threads run meta", async () => {
    let seenSignal: AbortSignal | undefined
    mockExecute.mockImplementation(async (_p, cfg) => {
      seenSignal = cfg?.abortSignal
      return { ...baseResult } as never
    })
    const controller = new AbortController()
    const run = runPluginAgentStreamed(
      "hi",
      { abortSignal: controller.signal },
      { pluginId: "p", label: "L", agentId: "stream-1" }
    )
    expect(run.agentId).toBe("stream-1")
    await run.result
    expect(seenSignal).toBeInstanceOf(AbortSignal)
  })

  it("cancel() aborts the underlying run signal", async () => {
    let seenSignal: AbortSignal | undefined
    let started!: () => void
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    mockExecute.mockImplementation(async (_p, cfg) => {
      seenSignal = cfg?.abortSignal
      started()
      await new Promise((resolve) => cfg?.abortSignal?.addEventListener("abort", resolve))
      throw new Error("aborted")
    })
    const run = runPluginAgentStreamed("hi", {})
    await running
    run.cancel()
    await run.result.catch(() => undefined)
    expect(seenSignal?.aborted).toBe(true)
  })

  it("cancel() after launch stops the run's tree through its registered stop", async () => {
    let started!: () => void
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    let seenSignal: AbortSignal | undefined
    mockExecute.mockImplementation(async (_p, cfg) => {
      seenSignal = cfg?.abortSignal
      started()
      await new Promise((resolve) => cfg?.abortSignal?.addEventListener("abort", resolve))
      throw new Error("aborted")
    })
    const run = runPluginAgentStreamed("hi", {}, { agentId: "stream-tree" })
    await running
    run.cancel()
    await run.result.catch(() => undefined)
    expect(mockStopRunTree).toHaveBeenCalledWith("execution:job:stream-tree")
    // The registered stop is the Job Center's cancel, whose abort reached the run.
    expect(seenSignal?.aborted).toBe(true)
  })

  it("cancel() before the run starts runs nothing", async () => {
    const run = runPluginAgentStreamed("hi", {})
    run.cancel()
    await expect(run.result).rejects.toThrow()
    expect(mockExecute).not.toHaveBeenCalled()
  })
})

describe("child runs (ADR-0252 §3)", () => {
  it("runs a one-shot plugin agent as a standalone child run named by its label", async () => {
    await runPluginAgent("hi", {}, { pluginId: "p", label: "Summarizer", agentId: "agent-1" })
    expect(mockLaunchChildRun).toHaveBeenCalledTimes(1)
    const [input] = mockLaunchChildRun.mock.calls[0]
    expect(input).toMatchObject({
      childId: "agent-1",
      title: "Summarizer",
      surface: "plugin",
      target: { kind: "agent", label: "Summarizer" },
    })
    // A plugin run has no parent run or conversation.
    expect(input).not.toHaveProperty("parentRunId")
    expect(input).not.toHaveProperty("sessionId")
    // Never the prompt.
    expect(input.title).not.toContain("hi")
  })

  it("names an unlabelled run by its agent id", async () => {
    await runPluginAgent("hi", {}, { agentId: "agent-2" })
    expect(mockLaunchChildRun.mock.calls[0][0]).toMatchObject({ title: "agent-2" })
  })

  it("streams a plugin agent as a child run too", async () => {
    const run = runPluginAgentStreamed("hi", {}, { agentId: "stream-2" })
    await run.result
    expect(mockLaunchChildRun.mock.calls[0][0]).toMatchObject({
      childId: "stream-2",
      surface: "plugin",
    })
  })

  it("keeps the engine's own error when the run fails", async () => {
    mockExecute.mockRejectedValue(new Error("provider down"))
    await expect(runPluginAgent("hi")).rejects.toThrow("provider down")
  })

  it("fails without running when the child run is refused", async () => {
    mockLaunchChildRun.mockResolvedValueOnce({
      started: false,
      reason: "journal_failed",
      detail: "no database",
    } as never)
    await expect(runPluginAgent("hi")).rejects.toThrow("journal_failed: no database")
    expect(mockExecute).not.toHaveBeenCalled()
  })
})

describe("lifecycle hooks", () => {
  it("runs onPreToolUse last in the gate chain (tool → run → preToolUse)", async () => {
    const order: string[] = []
    await runPluginAgent("hi", {
      canUseTool: async (_n, input) => {
        order.push("run")
        return { behavior: "allow" as const, updatedInput: { ...input, run: true } }
      },
      tools: [
        {
          name: "t",
          execute: async () => null,
          canUseTool: async (_n, input) => {
            order.push("tool")
            return { behavior: "allow" as const, updatedInput: { ...input, tool: true } }
          },
        },
      ],
      hooks: {
        onPreToolUse: async (_n, input) => {
          order.push("pre")
          return { behavior: "allow" as const, updatedInput: { ...input, pre: true } }
        },
      },
    })
    const gate = mockExecute.mock.calls[0][1]!.canUseTool!
    const decision = await gate("t", { a: 1 }, {})
    expect(order).toEqual(["tool", "run", "pre"])
    expect(decision).toEqual({
      behavior: "allow",
      updatedInput: { a: 1, tool: true, run: true, pre: true },
    })
  })

  it("onPreToolUse deny short-circuits the chain", async () => {
    await runPluginAgent("hi", {
      hooks: {
        onPreToolUse: async () => ({ behavior: "deny" as const, message: "blocked by hook" }),
      },
    })
    const gate = mockExecute.mock.calls[0][1]!.canUseTool!
    await expect(gate("t", {}, {})).resolves.toEqual({
      behavior: "deny",
      message: "blocked by hook",
    })
  })

  it("forwards onPostToolUse onto the executor config", async () => {
    const onPostToolUse = jest.fn()
    await runPluginAgent("hi", { hooks: { onPostToolUse } })
    expect(mockExecute.mock.calls[0][1]!.onPostToolUse).toBe(onPostToolUse)
  })

  it("fires onStop with the final result on the one-shot path", async () => {
    mockExecute.mockResolvedValue({
      text: "done",
      channel: "sidecar",
      toolsAvailable: true,
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    } as never)
    const onStop = jest.fn()
    await runPluginAgent("hi", { hooks: { onStop } })
    await Promise.resolve()
    expect(onStop).toHaveBeenCalledWith(
      {
        text: "done",
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        channel: "sidecar",
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  })

  it("fires onStop on the streamed path too", async () => {
    mockExecute.mockResolvedValue({ ...baseResult, text: "streamed" } as never)
    const onStop = jest.fn()
    const run = runPluginAgentStreamed("hi", { hooks: { onStop } })
    for await (const _ev of run) void _ev
    await Promise.resolve()
    expect(onStop).toHaveBeenCalledWith(
      expect.objectContaining({ text: "streamed", channel: "text" }),
      expect.any(Object)
    )
  })

  it("swallows a throwing onStop (best-effort)", async () => {
    const onStop = jest.fn(() => {
      throw new Error("hook boom")
    })
    await expect(runPluginAgent("hi", { hooks: { onStop } })).resolves.toMatchObject({
      text: "ok",
    })
  })
})

describe("guardrails", () => {
  it("aborts the run before executeAgent when an input guardrail trips", async () => {
    await expect(
      runPluginAgent("hi", {
        guardrails: [
          { id: "block", type: "input", run: () => ({ tripwireTriggered: true, message: "no" }) },
        ],
      })
    ).rejects.toMatchObject({ name: "PluginGuardrailTripwireError", stage: "input" })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("rejects when an output guardrail trips after the run", async () => {
    mockExecute.mockResolvedValue({ ...baseResult, text: "leaky" } as never)
    await expect(
      runPluginAgent("hi", {
        guardrails: [
          { id: "out", type: "output", run: () => ({ tripwireTriggered: true, message: "bad" }) },
        ],
      })
    ).rejects.toMatchObject({ stage: "output", guardrailId: "out" })
    expect(mockExecute).toHaveBeenCalledTimes(1)
  })

  it("passes the run through when guardrails do not trip", async () => {
    await expect(
      runPluginAgent("hi", {
        guardrails: [{ id: "ok", type: "input", run: () => ({ tripwireTriggered: false }) }],
      })
    ).resolves.toMatchObject({ text: "ok" })
  })

  it("fails the streamed run when an input guardrail trips", async () => {
    const run = runPluginAgentStreamed("hi", {
      guardrails: [{ id: "b", type: "input", run: () => ({ tripwireTriggered: true }) }],
    })
    await expect(run.result).rejects.toBeDefined()
  })
})

describe("robustness (Package F)", () => {
  it("maps maxTurns onto maxSteps when maxSteps is unset", async () => {
    await runPluginAgent("hi", { maxTurns: 7 })
    expect(mockExecute.mock.calls[0][1]!.maxSteps).toBe(7)
  })

  it("maxSteps wins over maxTurns", async () => {
    await runPluginAgent("hi", { maxSteps: 3, maxTurns: 7 })
    expect(mockExecute.mock.calls[0][1]!.maxSteps).toBe(3)
  })

  it("retries once with fallbackModel when the primary run throws", async () => {
    mockExecute
      .mockRejectedValueOnce(new Error("primary down") as never)
      .mockResolvedValueOnce({ ...baseResult, text: "fallback ok" } as never)
    const res = await runPluginAgent("hi", { model: "primary", fallbackModel: "backup" })
    expect(res.text).toBe("fallback ok")
    expect(mockExecute).toHaveBeenCalledTimes(2)
    expect(mockExecute.mock.calls[1][1]!.model).toBe("backup")
  })

  it("does not retry without a fallbackModel", async () => {
    mockExecute.mockRejectedValue(new Error("down") as never)
    await expect(runPluginAgent("hi", {})).rejects.toThrow("down")
    expect(mockExecute).toHaveBeenCalledTimes(1)
  })

  it("does not fallback on the streamed path (single attempt)", async () => {
    mockExecute.mockRejectedValue(new Error("down") as never)
    const run = runPluginAgentStreamed("hi", { fallbackModel: "backup" })
    await expect(run.result).rejects.toThrow("down")
    expect(mockExecute).toHaveBeenCalledTimes(1)
  })
})

it.each([false, true])(
  "captures the Host invocation before the first await (streamed=%s)",
  async (streamed) => {
    const run = withPluginExecutionContext(
      "authority-test",
      { executionRunId: "host-parent", sessionId: "host-session" },
      () =>
        streamed
          ? runPluginAgentStreamed("task", {}, { pluginId: "authority-test" })
          : runPluginAgent("task", {}, { pluginId: "authority-test" })
    )
    await (streamed ? (run as ReturnType<typeof runPluginAgentStreamed>).result : run)
    expect(mockLaunchChildRun).toHaveBeenCalledWith(
      expect.objectContaining({ parentRunId: "host-parent", sessionId: "host-session" })
    )
  }
)

it("names the conversation that waits for the run", async () => {
  mockRendererTurn.mockResolvedValueOnce(baseResult)
  mockLaunchChildRun.mockImplementationOnce(async (input) => ({
    started: true as const,
    childId: input.childId,
    executionRunId: "execution:job:agent-3",
    outcome: input.target.engine.run(new AbortController().signal, {
      runId: "execution:job:agent-3",
    }) as never,
  }))
  await runPluginAgent("hi", {}, { agentId: "agent-3" })
  expect(mockRendererTurn.mock.calls[0][1]).toMatchObject({
    executionIdentity: { runId: "execution:job:agent-3" },
  })
})

it.each([false, true])("retains the Host parent after an await (streamed=%s)", async (streamed) => {
  await withPluginExecutionContext(
    "async-authority",
    { executionRunId: "restricted-child" },
    async () => {
      await Promise.resolve()
      const run = streamed
        ? runPluginAgentStreamed("task", {}, { pluginId: "async-authority" })
        : runPluginAgent("task", {}, { pluginId: "async-authority" })
      await (streamed ? (run as ReturnType<typeof runPluginAgentStreamed>).result : run)
    }
  )
  expect(mockLaunchChildRun).toHaveBeenCalledWith(
    expect.objectContaining({ parentRunId: "restricted-child" })
  )
})
