jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
jest.mock("@/lib/platform/web-companion", () => ({ hasWebCompanionTarget: jest.fn(() => false) }))
jest.mock("@/lib/claude/build-options", () => ({
  resolveSendOptions: jest.fn(async () => ({
    model: "resolved-model",
    appendSystemPrompt: "resolver append",
    allowedTools: ["Bash", "Read"],
    mcpServers: { a2ui: {} },
  })),
}))
jest.mock("@/lib/ai/agent/execution/run-and-capture", () => ({
  runAndCaptureAssistantReply: jest.fn(),
}))
let mockSettings: Record<string, unknown> = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: mockSettings }) },
}))

import { isTauri } from "@/lib/tauri"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { resolveSendOptions } from "@/lib/claude/build-options"
import { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import { getExecutionBroker } from "@/lib/execution/broker"
import {
  buildHeadlessTurnLlmClient,
  canRunHeadlessTurn,
  deltasFromRunningTotal,
} from "./headless-turn-llm-client"

const mockTauri = jest.mocked(isTauri)
const mockCompanion = jest.mocked(hasWebCompanionTarget)
const mockResolve = jest.mocked(resolveSendOptions)
const mockRun = jest.mocked(runAndCaptureAssistantReply)

beforeEach(() => {
  jest.clearAllMocks()
  mockSettings = { defaultProvider: "anthropic" }
  mockTauri.mockReturnValue(true)
  mockCompanion.mockReturnValue(false)
  mockRun.mockResolvedValue({
    text: "rewritten draft",
    messageId: "m1",
    a2uiSurfaces: {},
    a2uiSurfaceOrder: [],
  } as unknown as Awaited<ReturnType<typeof runAndCaptureAssistantReply>>)
})

describe("buildHeadlessTurnLlmClient", () => {
  it("has nothing to fall back to in a pure-web shell with no companion", () => {
    mockTauri.mockReturnValue(false)
    mockCompanion.mockReturnValue(false)
    expect(canRunHeadlessTurn()).toBe(false)
    expect(buildHeadlessTurnLlmClient({ session: null, label: "x" })).toBeNull()
  })

  it("builds a client whenever a transport exists", () => {
    mockTauri.mockReturnValue(false)
    mockCompanion.mockReturnValue(true)
    expect(buildHeadlessTurnLlmClient({ session: null, label: "x" })).not.toBeNull()
  })

  it("returns the captured reply text", async () => {
    const client = buildHeadlessTurnLlmClient({ session: null, label: "Prompt enhancement" })!
    await expect(client.complete("rewrite this")).resolves.toBe("rewritten draft")
  })

  it("clamps the turn to one toolless shot and lets the caller own the system prompt", async () => {
    const client = buildHeadlessTurnLlmClient({ session: null, label: "Prompt enhancement" })!
    await client.complete("rewrite this", { system: "You rewrite prompts." })

    const [, prompt, options] = mockRun.mock.calls[0]!
    expect(prompt).toBe("rewrite this")
    expect(options).toMatchObject({
      systemPrompt: "You rewrite prompts.",
      toolSurface: "none",
      allowedTools: [],
      mcpServers: {},
      maxTurns: 1,
    })
    // Mutually exclusive with `systemPrompt` — the resolver's append must not
    // ride along, or the SDK sees both.
    expect(options).not.toHaveProperty("appendSystemPrompt")
  })

  it("never runs the turn under the user's own session id", async () => {
    const session = { id: "real-session", model: "opus" } as never
    const client = buildHeadlessTurnLlmClient({ session, label: "Prompt enhancement" })!
    await client.complete("rewrite this")
    expect(mockRun.mock.calls[0]![0]).not.toBe("real-session")
  })

  it("names a turn that waits for the answer only when it is told of one", async () => {
    const waitFor = jest.spyOn(getExecutionBroker(), "waitFor")
    const session = { id: "chat-1", model: "opus" } as never
    await buildHeadlessTurnLlmClient({ session, label: "Title" })!.complete("name this")
    expect(mockRun.mock.calls[0]![3]?.execution).not.toHaveProperty("calledFrom")
    expect(waitFor).not.toHaveBeenCalled()

    await buildHeadlessTurnLlmClient({
      session,
      label: "Handoff",
      waitingSessionId: "chat-1",
    })!.complete("sum this up")
    expect(mockRun.mock.calls[1]![3]?.execution).toMatchObject({ calledFrom: "chat-1" })
    expect(waitFor).toHaveBeenCalledWith("chat-1", expect.any(Function))
  })
})

async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const delta of iterable) out.push(delta)
  return out
}

describe("streaming a headless turn", () => {
  it("yields the reply as deltas of the capture's running total", async () => {
    mockRun.mockImplementation(async (_id, _prompt, _options, cap) => {
      await cap?.onPartial?.("Hel")
      await cap?.onPartial?.("Hello, wor")
      await cap?.onPartial?.("Hello, world")
      return { text: "Hello, world" } as never
    })
    const client = buildHeadlessTurnLlmClient({ session: null, label: "Selection" })!
    const deltas = await collect(client.stream!("say hi"))
    expect(deltas.join("")).toBe("Hello, world")
    expect(deltas.length).toBeGreaterThan(1)
  })

  it("forwards the caller's abort signal and system prompt to the same clamped turn", async () => {
    const controller = new AbortController()
    const client = buildHeadlessTurnLlmClient({ session: null, label: "Selection" })!
    await collect(
      client.stream!("explain", { system: "You explain.", abortSignal: controller.signal })
    )
    const [, , options, cap] = mockRun.mock.calls[0]!
    expect(options).toMatchObject({
      systemPrompt: "You explain.",
      toolSurface: "none",
      maxTurns: 1,
    })
    expect(cap).toMatchObject({ signal: controller.signal })
    expect(typeof cap?.onPartial).toBe("function")
  })

  it("does not hand the non-streaming call a partial callback", async () => {
    const client = buildHeadlessTurnLlmClient({ session: null, label: "Selection" })!
    await client.complete("rewrite this")
    expect(mockRun.mock.calls[0]![3]).not.toHaveProperty("onPartial")
  })

  it("preserves explicit model/provider overrides and clears mismatched session accountId (#24)", async () => {
    mockResolve.mockResolvedValueOnce({
      provider: "openai",
      model: "gpt-4o-mini",
    })
    const client = buildHeadlessTurnLlmClient({
      session: {
        id: "s1",
        providerOverride: "anthropic",
        model: "claude-sonnet-4-6",
        accountId: "anth-acct",
      } as never,
      override: { providerOverride: "openai", model: "gpt-4o-mini" },
      label: "Selection rewrite",
    })!
    expect(client.provider).toBe("openai")
    expect(client.model).toBe("gpt-4o-mini")
    await client.complete("rewrite this")
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          providerOverride: "openai",
          model: "gpt-4o-mini",
        }),
      })
    )
    expect(mockResolve.mock.calls[0]![0].session).not.toHaveProperty("accountId")
  })

  it("does not pair an overridden provider with a session model from a different provider (#24)", async () => {
    const client = buildHeadlessTurnLlmClient({
      session: {
        id: "s1",
        providerOverride: "openai",
        model: "gpt-4o",
        accountId: "openai-acct",
      } as never,
      override: { providerOverride: "anthropic", model: "   " },
      label: "Selection rewrite",
    })!
    expect(client.provider).toBe("anthropic")
    expect(client.model).toBeUndefined()
    await client.complete("rewrite this")
    const passedSession = mockResolve.mock.calls[0]![0].session
    expect(passedSession?.providerOverride).toBe("anthropic")
    expect(passedSession).not.toHaveProperty("model")
    expect(passedSession).not.toHaveProperty("accountId")
  })

  it("forwards output limits, sampling params, non-interactive clamps, and usage (#26)", async () => {
    mockRun.mockResolvedValueOnce({
      text: "clean output",
      usage: { inputTokens: 12, outputTokens: 8 },
    } as unknown as Awaited<ReturnType<typeof runAndCaptureAssistantReply>>)
    const onUsage = jest.fn()
    const client = buildHeadlessTurnLlmClient({ session: null, label: "Selection rewrite" })!
    await expect(
      client.complete("rewrite this", {
        system: "Be concise.",
        maxTokens: 512,
        temperature: 0.2,
        stopSequences: ["END"],
        maxRetries: 1,
        onUsage,
      })
    ).resolves.toBe("clean output")

    const [, , sendOptions] = mockRun.mock.calls[0]!
    expect(sendOptions).toMatchObject({
      systemPrompt: "Be concise.",
      permissionMode: "dontAsk",
      compaction: { enabled: false },
      modelParams: {
        maxOutputTokens: 512,
        temperature: 0.2,
        stopSequences: ["END"],
        maxRetries: 1,
      },
    })
    expect(onUsage).toHaveBeenCalledWith({
      inputTokens: 12,
      outputTokens: 8,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    })
  })

  it.each([
    {
      label: "max_tokens truncation",
      turnOutcome: { kind: "degraded", reason: "output_truncated", stopReason: "max_tokens" },
    },
    {
      label: "refusal",
      turnOutcome: { kind: "degraded", reason: "refusal", stopReason: "refusal" },
    },
    {
      label: "max_turns ceiling",
      turnOutcome: { kind: "ceiling", reason: "max_turns", subtype: "error_max_turns" },
    },
  ])(
    "rejects partial content when the headless turn ends unfinished ($label) (#26)",
    async ({ turnOutcome }) => {
      mockRun.mockResolvedValueOnce({
        text: "truncated partial",
        turnOutcome,
      } as unknown as Awaited<ReturnType<typeof runAndCaptureAssistantReply>>)
      const client = buildHeadlessTurnLlmClient({ session: null, label: "Selection rewrite" })!
      await expect(client.complete("rewrite this")).rejects.toThrow(/Headless turn failed/)
    }
  )
})

describe("the data policy", () => {
  const localOnly = { enabled: false, dataPolicy: { locality: "local-only" } }
  const fast = {
    id: "m1",
    alias: "fast",
    providers: [{ providerId: "ollama", modelId: "llama3.2" }],
    distribution: "priority",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  }

  it("builds nothing when the session's or the app's provider is ruled out", () => {
    mockSettings = { defaultProvider: "anthropic", autoRouting: localOnly }
    for (const providerOverride of [
      undefined,
      "openai",
      // An external agent sends the text to its own service.
      "cognia:external-agent:codex",
    ]) {
      const session = { id: "s1", providerOverride } as never
      expect(buildHeadlessTurnLlmClient({ session, label: "Title" })).toBeNull()
    }
  })

  it("runs the cheapest tier model it allows, without the session's account", async () => {
    mockSettings = {
      defaultProvider: "anthropic",
      autoRouting: localOnly,
      modelMappings: [fast],
    }
    const client = buildHeadlessTurnLlmClient({
      session: { id: "s1", providerOverride: "anthropic", accountId: "acct" } as never,
      label: "Title",
    })!
    expect([client.provider, client.model]).toEqual(["ollama", "llama3.2"])
    await client.complete("name this")
    const session = mockResolve.mock.calls[0]![0].session
    expect(session).toMatchObject({ providerOverride: "ollama", model: "llama3.2" })
    expect(session).not.toHaveProperty("accountId")
  })

  it("does not bind a provider named for the feature", () => {
    mockSettings = { defaultProvider: "anthropic", autoRouting: localOnly }
    const client = buildHeadlessTurnLlmClient({
      session: null,
      override: { providerOverride: "openai", model: "gpt-4o-mini" },
      label: "Title",
    })
    expect(client?.provider).toBe("openai")
  })

  it("sends nothing when the session's agent brings a provider it rules out", async () => {
    mockSettings = {
      defaultProvider: "ollama",
      defaultModel: "llama3.2",
      autoRouting: localOnly,
    }
    mockResolve.mockResolvedValueOnce({ provider: "openai", model: "gpt-4o" })
    const client = buildHeadlessTurnLlmClient({
      session: { id: "s1", characterId: "agent-1" } as never,
      label: "Title",
    })!
    await expect(client.complete("name this")).rejects.toThrow(/data policy/)
    expect(mockRun).not.toHaveBeenCalled()
  })
})

describe("deltasFromRunningTotal", () => {
  it("delivers the settled text when the capture never reported progress", async () => {
    await expect(collect(deltasFromRunningTotal(async () => "all at once"))).resolves.toEqual([
      "all at once",
    ])
  })

  // A chat middleware can rewrite the text mid-stream. A delta cannot retract
  // what was already yielded, so a total that does not extend it is skipped
  // rather than yielded as garbage.
  it("skips a total that is not an extension of what was already yielded", async () => {
    const deltas = await collect(
      deltasFromRunningTotal(async (onTotal) => {
        onTotal("draft one")
        onTotal("rewritten")
        onTotal("draft one, continued")
        return "draft one, continued"
      })
    )
    expect(deltas.join("")).toBe("draft one, continued")
  })

  it("rethrows the turn's failure after yielding what arrived", async () => {
    const seen: string[] = []
    await expect(
      (async () => {
        for await (const delta of deltasFromRunningTotal(async (onTotal) => {
          onTotal("partial")
          await Promise.resolve()
          throw new Error("turn failed")
        })) {
          seen.push(delta)
        }
      })()
    ).rejects.toThrow("turn failed")
    expect(seen).toEqual(["partial"])
  })
})
