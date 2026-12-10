import { __resetBreakerForTesting } from "./breaker"
import { __resetFusionScopesForTesting } from "./explicit-run"
import { RouterFusionInfrastructureError, RouterFusionUnavailableError } from "./faults"
import type { RouterFusionHost } from "./load-engine"
import { askPanel, panelReportMarkdown, type PanelOutcome } from "./panel-run"

const ANSWER = {
  kind: "answered" as const,
  runId: "run-1",
  mode: "panel" as const,
  text: "Both agree: ship it.",
  qualityStatus: "accepted" as const,
  usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
  spentMicrousd: 12_345,
  modelCalls: 4,
  warnings: [],
}

function hostAnswering(answer: unknown) {
  const runAgentsWorkflowsFusion = jest.fn(async (_input: Record<string, unknown>) => answer)
  return {
    runAgentsWorkflowsFusion,
    loadHost: async () => ({ runAgentsWorkflowsFusion }) as unknown as RouterFusionHost,
  }
}

afterEach(() => {
  __resetBreakerForTesting()
  __resetFusionScopesForTesting()
})

describe("askPanel", () => {
  it("runs a Panel by name with Router + Fusion on by default", async () => {
    const { runAgentsWorkflowsFusion, loadHost } = hostAnswering(ANSWER)
    const outcome = await askPanel({
      question: "  Should we ship?  ",
      instructions: "Answer as a release manager.",
      origin: "agent",
      featureId: "slash-council",
      // Never configured: the Agents ledger and Router + Fusion are on.
      settings: {},
      workspaceId: "ws-1",
      scopeId: "session-1",
      loadHost,
    })
    expect(outcome).toEqual(ANSWER)
    expect(runAgentsWorkflowsFusion).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "panel",
        origin: "agent",
        featureId: "slash-council",
        workspaceId: "ws-1",
        messages: [
          { role: "system", content: "Answer as a release manager." },
          { role: "user", content: "Should we ship?" },
        ],
      })
    )
  })

  it("runs with the Agents ledger switched off: a Panel by name is explicit work", async () => {
    const { loadHost } = hostAnswering(ANSWER)
    const outcome = await askPanel({
      question: "q",
      origin: "agent",
      featureId: "f",
      settings: { routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } } },
      loadHost,
    })
    expect(outcome.kind).toBe("answered")
  })

  it("loads nothing and says so while Router + Fusion is off", async () => {
    const loadHost = jest.fn()
    for (const settings of [null, { routerFusion: { enabled: false } }]) {
      await expect(
        askPanel({ question: "q", origin: "agent", featureId: "f", settings, loadHost })
      ).resolves.toEqual({ kind: "off" })
    }
    expect(loadHost).not.toHaveBeenCalled()
  })

  it("hands a refusal back as a value and a fault as unavailable", async () => {
    const refused = { kind: "refused", code: "ROUTE_NO_SOLUTION", reasons: ["no alias"] }
    await expect(
      askPanel({
        question: "q",
        origin: "workflow",
        featureId: "f",
        settings: {},
        loadHost: hostAnswering(refused).loadHost,
      })
    ).resolves.toEqual(refused)
    await expect(
      askPanel({
        question: "q",
        origin: "agent",
        featureId: "f",
        settings: {},
        loadHost: async () => {
          throw new RouterFusionInfrastructureError("import_failed", "chunk")
        },
      })
    ).rejects.toBeInstanceOf(RouterFusionUnavailableError)
  })
})

describe("panelReportMarkdown", () => {
  it("writes the answer and how it was reached", () => {
    expect(panelReportMarkdown(ANSWER)).toBe(
      "Both agree: ship it.\n\n---\n*Panel · verified · 4 model calls · $0.0123*"
    )
    const degraded: PanelOutcome = {
      ...ANSWER,
      qualityStatus: "degraded",
      modelCalls: 1,
      warnings: ["panel_b failed"],
    }
    expect(panelReportMarkdown(degraded)).toContain(
      "*Panel · degraded: one member's answer survived · 1 model call · $0.0123 · panel_b failed*"
    )
  })

  it("says why nothing was answered, and how to set a Panel up", () => {
    expect(panelReportMarkdown({ kind: "off" })).toMatch(/Router \+ Fusion is off/)
    const refused = panelReportMarkdown({
      kind: "refused",
      code: "ROUTE_NO_SOLUTION",
      reasons: ["alias fast has no model"],
    })
    expect(refused).toMatch(/did not answer \(ROUTE_NO_SOLUTION\): alias fast has no model/)
    expect(refused).toMatch(/fast and balanced model aliases/)
  })
})
