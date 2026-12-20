jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalHistory: async (_sessionId: unknown, messages: readonly { id: string }[]) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(messages, [])
  },
  preparePersonalDerivedHistory: async (
    _sessionId: unknown,
    messages: readonly { id: string }[],
    source: { sessionId?: string } = {}
  ) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(
      source.sessionId === "private-source"
        ? messages.map((m) => ({
            ...m,
            metadata: {
              personalMarks: [{ person: { kind: "local-person" }, source: "read", markedAt: 1 }],
            },
          }))
        : messages,
      []
    )
  },
}))
import { createTargetFromSpec, type TargetDepsBundle } from "./create-from-spec"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"

const span: AgentTraceSpan = {
  id: "s",
  traceId: "t",
  spanId: "s",
  sessionId: "x",
  startTime: 1,
  operationName: "chat",
  providerName: "anthropic",
  surface: "chat",
}

const deps: TargetDepsBundle = {
  chat: {
    runTurn: jest.fn(async () => ({ text: "chat-out", sessionId: "sess" })),
    fetchSpans: jest.fn(async () => [span]),
    isToolCapable: () => true,
  },
  team: {
    runTeam: jest.fn(async ({ traceId }) => ({
      runId: "r",
      status: "completed",
      text: "team-out",
      traceId,
    })),
    fetchSpansByTrace: jest.fn(async () => [span]),
    isToolCapable: () => true,
  },
  workflow: {
    runWorkflow: jest.fn(async ({ traceId }) => ({
      runId: "r",
      status: "succeeded",
      output: "wf-out",
      traceId,
    })),
    fetchSpansByTrace: jest.fn(async () => [span]),
  },
  promptSlot: {
    settings: { defaultProvider: "openai", providerSettings: {}, customProviders: [] },
    isLocal: () => false,
    model: {
      createSnapshot: (() => ({})) as never,
      resolveProvider: (() => ({
        kind: "resolved",
        providerId: "openai",
        protocol: "openai",
        model: "m",
      })) as never,
      createModel: (() => ({})) as never,
      generateText: jest.fn(async () => ({
        text: "slot-out",
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1 },
      })) as never,
      now: () => 0,
    },
  },
}

const evalCase = {
  id: "c1",
  datasetId: "d",
  input: "go",
  capability: "x",
  source: "handwritten" as const,
  createdAt: 0,
  updatedAt: 0,
}

describe("createTargetFromSpec", () => {
  it("builds a chat target", async () => {
    const target = createTargetFromSpec(
      { kind: "chat", label: "c", model: "claude-opus-4-8" },
      deps
    )
    expect(target.label).toBe("c")
    expect((await target.run(evalCase)).output).toBe("chat-out")
  })

  it("builds a team target", async () => {
    const target = createTargetFromSpec({ kind: "team", label: "t", teamId: "tm" }, deps)
    expect((await target.run(evalCase)).output).toBe("team-out")
  })

  it("builds a workflow target", async () => {
    const target = createTargetFromSpec({ kind: "workflow", label: "w", workflowId: "wf" }, deps)
    expect((await target.run(evalCase)).output).toBe("wf-out")
  })

  it("builds a Twin target on the Chat execution seam", async () => {
    const target = createTargetFromSpec(
      { kind: "twin", label: "Alice", twinId: "alice", providerId: "anthropic", model: "m" },
      deps
    )
    expect((await target.run(evalCase)).output).toBe("chat-out")
    expect((deps.chat.runTurn as jest.Mock).mock.calls.at(-1)?.[0]).toMatchObject({
      model: "m",
      providerId: "anthropic",
      character: expect.objectContaining({ twinId: "alice" }),
    })
  })

  it("builds a Prompt Center slot target that renders the frozen template per case", async () => {
    const target = createTargetFromSpec(
      {
        kind: "prompt-slot",
        label: "Plan mode · Shipped",
        promptId: "agent.plan-mode",
        versions: ["shipped"],
        template: "Goal: {{goal}}",
        templateDigest: "sha256:x",
        variables: [{ name: "goal", required: true, maxChars: 50 }],
        providerId: "openai",
        model: "m",
      },
      deps
    )
    expect(target.label).toBe("Plan mode · Shipped")
    expect((await target.run({ ...evalCase, inputVars: { goal: "ship" } })).output).toBe("slot-out")
    const generateText = deps.promptSlot.model?.generateText as unknown as jest.Mock
    expect(generateText.mock.calls.at(-1)?.[0]).toMatchObject({ system: "Goal: ship" })
  })

  it("threads the chat optional fields (characterId / cwd / timeoutMs)", async () => {
    const target = createTargetFromSpec(
      { kind: "chat", label: "c", model: "m", characterId: "char-1", cwd: "/tmp", timeoutMs: 5000 },
      deps
    )
    await target.run(evalCase)
    expect((deps.chat.runTurn as jest.Mock).mock.calls[0][0]).toMatchObject({
      characterId: "char-1",
      cwd: "/tmp",
      timeoutMs: 5000,
    })
  })

  it("threads the explicit providerId into chat execution", async () => {
    const target = createTargetFromSpec(
      { kind: "chat", label: "c", providerId: "anthropic", model: "m" },
      deps
    )
    await target.run(evalCase)
    expect((deps.chat.runTurn as jest.Mock).mock.calls.at(-1)?.[0]).toMatchObject({
      providerId: "anthropic",
    })
  })

  it("threads team / workflow timeoutMs", async () => {
    const team = createTargetFromSpec(
      { kind: "team", label: "t", teamId: "tm", timeoutMs: 9000 },
      deps
    )
    await team.run(evalCase)
    expect((deps.team.runTeam as jest.Mock).mock.calls[0][0].timeoutMs).toBe(9000)
    const wf = createTargetFromSpec(
      { kind: "workflow", label: "w", workflowId: "wf", timeoutMs: 7000 },
      deps
    )
    await wf.run(evalCase)
    expect((deps.workflow.runWorkflow as jest.Mock).mock.calls[0][0].timeoutMs).toBe(7000)
  })

  it("forwards an explicit Team case spend cap and its price provenance", async () => {
    const price = { inputPerMillion: 1, outputPerMillion: 2, currency: "USD" }
    const target = createTargetFromSpec(
      { kind: "team", label: "budgeted", teamId: "tm", maxCostUsd: 0.5, price },
      deps
    )
    await target.run(evalCase)
    expect(deps.team.runTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxCostUsd: 0.5, price })
    )
  })
})
