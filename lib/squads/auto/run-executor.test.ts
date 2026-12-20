const mockRunRoutedPrompt = jest.fn()
const mockDefaultRoutedPromptDeps = jest.fn(async (_options: unknown) => ({ routed: true }))
jest.mock("@/lib/workflow/nodes/ai/ai-prompt-routed", () => ({
  runRoutedPrompt: (...args: unknown[]) => mockRunRoutedPrompt(...args),
  defaultRoutedPromptDeps: (options: unknown) => mockDefaultRoutedPromptDeps(options),
}))

import { routedAgentPrompt, runPanelFromProposal, runSingleSendFromProposal } from "./run-executor"
import type { RunExecutorDeps } from "./run-executor"
import type { AutoOrchestrationProposal } from "./types"
import type { TeamRoutingAssessment } from "@cognia/plugin-contract/types/agent/agent-team"

const assessment: TeamRoutingAssessment = {
  recommendedPattern: "single_agent_recommended",
  confidence: 0.7,
  reason: "r",
  factors: {
    taskComplexity: "simple",
    specializationNeeded: false,
    contextIsolationNeeded: false,
    delegationCandidate: false,
    budgetPressure: "low",
  },
  createdAt: new Date(0),
}

const proposal = (objective: string): AutoOrchestrationProposal => ({
  objective,
  assessment,
  roster: [],
  tasks: [],
})

/** Fake routed runner that echoes the alias + records every call. */
function fakeDeps(aliases: string[]): RunExecutorDeps & {
  calls: Array<{ modelAlias: string; userPrompt: string }>
} {
  const calls: Array<{ modelAlias: string; userPrompt: string }> = []
  return {
    calls,
    loadAliases: async () => aliases,
    runPrompt: async ({ modelAlias, userPrompt }) => {
      calls.push({ modelAlias, userPrompt })
      return { completion: `answer(${modelAlias})` }
    },
  }
}

const ANSWER = {
  kind: "answered" as const,
  runId: "run-1",
  mode: "panel" as const,
  text: "Use a queue.",
  qualityStatus: "accepted" as const,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  spentMicrousd: 1_000,
  modelCalls: 4,
  warnings: [],
}

describe("runPanelFromProposal", () => {
  it("asks a Panel about the redacted objective and reports its answer", async () => {
    const ask = jest.fn(async (_input: Record<string, unknown>) => ANSWER)
    const settings = { routerFusion: { enabled: true } }
    const res = await runPanelFromProposal(proposal("REDACTED objective"), {
      settings,
      workspaceId: "ws-1",
      scopeId: "session-1",
      featureId: "squad-auto-compose:panel",
      ask: ask as never,
    })
    expect(ask).toHaveBeenCalledWith({
      question: "REDACTED objective",
      origin: "agent",
      featureId: "squad-auto-compose:panel",
      settings,
      workspaceId: "ws-1",
      scopeId: "session-1",
    })
    expect(res.ok).toBe(true)
    expect(res.markdown).toMatch(/^Use a queue\./)
    expect(res.markdown).toContain("Panel · verified")
  })

  it("returns ok:false with the reason when Router + Fusion is off or refuses", async () => {
    const off = await runPanelFromProposal(proposal("x"), {
      settings: null,
      featureId: "f",
      ask: (async () => ({ kind: "off" })) as never,
    })
    expect(off).toEqual({ ok: false, markdown: expect.stringMatching(/Router \+ Fusion is off/) })
    const refused = await runPanelFromProposal(proposal("x"), {
      settings: null,
      featureId: "f",
      ask: (async () => ({ kind: "refused", code: "PII_BLOCKED", reasons: [] })) as never,
    })
    expect(refused.ok).toBe(false)
    expect(refused.markdown).toContain("PII_BLOCKED")
  })
})

describe("routedAgentPrompt", () => {
  it("books each routed attempt on the ledger it is given, as Agent work", async () => {
    mockRunRoutedPrompt.mockResolvedValue({ completion: "done", provider: "p", model: "m" })
    const ledger = {
      surface: "agentsWorkflows" as const,
      origin: "agent" as const,
      featureId: "agent-team-auto:single-send",
      workspaceId: null,
    }
    const run = await routedAgentPrompt(ledger)
    await expect(run({ modelAlias: "fast", userPrompt: "hi" })).resolves.toEqual({
      completion: "done",
    })
    expect(mockDefaultRoutedPromptDeps).toHaveBeenCalledWith({ routingSurface: "agent", ledger })
    expect(mockRunRoutedPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ modelAlias: "fast", userPrompt: "hi" }),
      { routed: true }
    )
  })
})

describe("runSingleSendFromProposal (F10/T07)", () => {
  it("dispatches a single model call on the primary alias without roster/team overhead", async () => {
    const deps = fakeDeps(["fast", "balanced"])
    const res = await runSingleSendFromProposal(proposal("Explain this stack trace"), deps)
    expect(res).toEqual({ markdown: "answer(fast)", ok: true })
    expect(deps.calls).toEqual([{ modelAlias: "fast", userPrompt: "Explain this stack trace" }])
  })

  it("falls back to the renderer LLM client when no routing aliases are configured", async () => {
    const complete = jest.fn(async (prompt: string) => `direct(${prompt})`)
    const deps = { ...fakeDeps([]), client: { complete } }
    const res = await runSingleSendFromProposal(proposal("Summarize release"), deps)
    expect(res).toEqual({ markdown: "direct(Summarize release)", ok: true })
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it("returns ok:false with an actionable message when neither alias nor client exists", async () => {
    const res = await runSingleSendFromProposal(proposal("x"), fakeDeps([]))
    expect(res.ok).toBe(false)
    expect(res.markdown).toMatch(/No active model/i)
  })
})
