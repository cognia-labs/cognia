import { useFusionCollabStore } from "./fusion-collab-store"

beforeEach(() => {
  useFusionCollabStore.setState({ bySession: {} })
})

describe("useFusionCollabStore", () => {
  it("tracks Advisor consultations and settles cleanly on turn_summary", () => {
    const store = useFusionCollabStore.getState()
    store.applyEvent(
      "s1",
      {
        mode: "advisor",
        event: "session_started",
        activeRole: "executor",
        maxConsultations: 3,
      },
      100
    )
    expect(useFusionCollabStore.getState().bySession.s1).toMatchObject({
      mode: "advisor",
      active: true,
      activeRole: "executor",
      consultationsUsed: 0,
      maxConsultations: 3,
    })

    store.applyEvent(
      "s1",
      {
        mode: "advisor",
        event: "advisor_consulted",
        status: "ok",
        consultationIndex: 1,
        maxConsultations: 3,
        roleUsage: {
          executor: {
            calls: 2,
            inputTokens: 900,
            outputTokens: 150,
            cacheReadTokens: 400,
            cacheWriteTokens: 0,
            missingUsageCalls: 0,
            providerId: "deepseek",
            model: "deepseek-chat",
          },
          advisor: {
            calls: 1,
            inputTokens: 300,
            outputTokens: 80,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            missingUsageCalls: 0,
            providerId: "anthropic",
            model: "claude-opus",
          },
        },
      },
      200
    )
    expect(useFusionCollabStore.getState().bySession.s1).toMatchObject({
      consultationsUsed: 1,
      lastReason: "advisor_ok",
      roleUsage: {
        advisor: { calls: 1, inputTokens: 300 },
        executor: { calls: 2, cacheReadTokens: 400 },
      },
    })

    store.applyEvent("s1", { mode: "advisor", event: "turn_summary", consultationsUsed: 1 }, 300)
    expect(useFusionCollabStore.getState().bySession.s1?.active).toBe(false)

    // `settle()` closes an in-flight strip cleanly on abort/error before `turn_summary`.
    store.applyEvent("s3", { mode: "plan_execute", event: "phase_changed", phase: "execute" }, 400)
    expect(useFusionCollabStore.getState().bySession.s3?.active).toBe(true)
    expect(useFusionCollabStore.getState().bySession.s3?.terminalState).toBe("running")
    store.settle("s3", "failed", "error", 450)
    expect(useFusionCollabStore.getState().bySession.s3).toMatchObject({
      active: false,
      terminalState: "failed",
      lastReason: "error",
    })
    // Out-of-order frames after settlement must NOT re-open the spinner.
    store.applyEvent(
      "s3",
      { mode: "plan_execute", event: "phase_changed", phase: "execute", reason: "handoff" },
      460
    )
    expect(useFusionCollabStore.getState().bySession.s3?.active).toBe(false)

    store.clear("s1")
    expect(useFusionCollabStore.getState().bySession.s1).toBeUndefined()
  })

  it("tracks Plan-Execute phases, handoffs, active & step-cap handbacks, and scope expansion", () => {
    const store = useFusionCollabStore.getState()
    store.applyEvent("s2", {
      mode: "plan_execute",
      event: "phase_changed",
      phase: "plan",
      activeRole: "planner",
      maxReplanCycles: 3,
    })
    store.applyEvent("s2", {
      mode: "plan_execute",
      event: "phase_changed",
      phase: "execute",
      reason: "handoff",
      activeRole: "executor",
      handoffCount: 1,
      allowedPaths: ["src/search/store.ts"],
    })
    expect(useFusionCollabStore.getState().bySession.s2).toMatchObject({
      phase: "execute",
      activeRole: "executor",
      handoffCount: 1,
      allowedPaths: ["src/search/store.ts"],
    })

    store.applyEvent("s2", {
      mode: "plan_execute",
      event: "phase_changed",
      phase: "plan",
      reason: "handback_active",
      activeRole: "planner",
      replanCycles: 1,
      requestedScopeExpansion: ["src/search/cache.ts"],
    })
    expect(useFusionCollabStore.getState().bySession.s2).toMatchObject({
      phase: "plan",
      lastReason: "handback_active",
      replanCycles: 1,
      requestedScopeExpansion: ["src/search/cache.ts"],
    })

    // Next handoff back into execute clears previous requestedScopeExpansion.
    store.applyEvent("s2", {
      mode: "plan_execute",
      event: "phase_changed",
      phase: "execute",
      reason: "handoff",
      handoffCount: 2,
      allowedPaths: ["src/search/store.ts", "src/search/cache.ts"],
    })
    expect(useFusionCollabStore.getState().bySession.s2?.requestedScopeExpansion).toEqual([])
  })
})
