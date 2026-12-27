import {
  DEFAULT_AUTO_ROUTER_SETTINGS,
  TASK_CATEGORIES,
  type ModelRoutingSelection,
  type RoutingPlan,
  type TaskCategory,
} from "./auto-router"

describe("DEFAULT_AUTO_ROUTER_SETTINGS", () => {
  it("keeps auto opt-in and defaults routed requests to reliability", () => {
    expect(DEFAULT_AUTO_ROUTER_SETTINGS).toMatchObject({
      enabled: false,
      strategy: "reliability",
      showRoutingIndicator: true,
      enableCache: true,
      cacheTTL: 300,
      defaultSelection: "manual",
      dataPolicy: { locality: "any" },
      candidateAliases: ["fast", "balanced", "powerful"],
      categoryAliases: {},
    })
  })

  it("defaults to no fallback tier retry", () => {
    // Absent by design: a tier retry only runs after the ladder already found
    // no viable candidate, so defaulting to a ladder alias adds nothing.
    expect(DEFAULT_AUTO_ROUTER_SETTINGS.fallbackTier).toBeUndefined()
  })
})

describe("TASK_CATEGORIES", () => {
  it("lists every TaskCategory exactly once", () => {
    // Pinned to the union: a category added to TaskCategory without updating
    // this list breaks the settings UI's category-alias rows silently.
    const expected: TaskCategory[] = [
      "general",
      "coding",
      "analysis",
      "creative",
      "research",
      "conversation",
      "math",
      "translation",
      "summarization",
    ]
    expect([...TASK_CATEGORIES].sort()).toEqual([...expected].sort())
    expect(new Set(TASK_CATEGORIES).size).toBe(TASK_CATEGORIES.length)
  })
})

describe("routing plan contract", () => {
  it("uses an explicit manual selection that cannot be confused with auto routing", () => {
    const selection: ModelRoutingSelection = {
      kind: "manual",
      providerId: "openai",
      modelId: "gpt-test",
    }
    const selected = {
      providerId: "openai",
      modelId: "gpt-test",
      deploymentId: "openai::gpt-test",
      reasonCodes: ["manual-override" as const],
    }
    const plan: RoutingPlan = {
      decisionId: "decision-1",
      surface: "chat",
      requested: selection,
      strategy: "reliability",
      selected,
      orderedCandidates: [selected],
      reasonCodes: ["manual-override"],
      rejected: [],
      replayPolicy: "pre-commit-only",
      createdAt: 1,
    }

    expect(plan.requested.kind).toBe("manual")
    expect(plan.orderedCandidates[0]).toBe(plan.selected)
  })
})
