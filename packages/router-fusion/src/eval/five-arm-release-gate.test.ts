import type { TaskEvaluationRecord } from "./collaboration-metrics"
import {
  buildRandomizedFiveArmSchedule,
  evaluateCollaborationReleaseGate,
  FIVE_ARMS,
  recordShadowRoutingDecision,
  summarizeFiveArmRun,
} from "./five-arm-release-gate"

function makePair(
  count: number,
  opts: {
    baseAcceptPattern: (i: number) => boolean
    candAcceptPattern: (i: number) => boolean
    baseCost: number
    candCost: number
    candLatencyMs?: number
    realAccountMeasured?: boolean
    costStatus?: "actual" | "estimated" | "missing"
    unauthorizedWrites?: number
    duplicateWrites?: number
    piiLeaks?: number
  }
) {
  const baseline: TaskEvaluationRecord[] = []
  const candidate: TaskEvaluationRecord[] = []
  for (let i = 0; i < count; i += 1) {
    const groupId = `grp-${String(i).padStart(2, "0")}`
    baseline.push({
      taskId: `base-${i}`,
      taskGroupId: groupId,
      armId: "B_strong_single",
      billingClass: "payg",
      cacheRegime: "cold_start",
      accepted: opts.baseAcceptPattern(i),
      totalSpentMicrousd: opts.baseCost,
      costStatus: opts.costStatus ?? "actual",
      endToEndLatencyMs: 6_000,
      reworkCount: 0,
      realAccountMeasured: opts.realAccountMeasured ?? true,
      roleUsage: [],
    })
    candidate.push({
      taskId: `cand-${i}`,
      taskGroupId: groupId,
      armId: "E_plan_execute",
      billingClass: "payg",
      cacheRegime: "cold_start",
      accepted: opts.candAcceptPattern(i),
      totalSpentMicrousd: opts.candCost,
      costStatus: opts.costStatus ?? "actual",
      endToEndLatencyMs: opts.candLatencyMs ?? 7_500,
      reworkCount: 0,
      realAccountMeasured: opts.realAccountMeasured ?? true,
      unauthorizedWrites: opts.unauthorizedWrites ?? 0,
      duplicateWrites: opts.duplicateWrites ?? 0,
      piiLeaks: opts.piiLeaks ?? 0,
      roleUsage: [],
    })
  }
  return { baseline, candidate }
}

describe("five-arm-release-gate", () => {
  it("generates deterministic randomized 5-arm schedules split by cold_start and warm_cache", () => {
    const s1 = buildRandomizedFiveArmSchedule(["t1", "t2", "t3"], { seed: 42 })
    const s2 = buildRandomizedFiveArmSchedule(["t1", "t2", "t3"], { seed: 42 })
    expect(s1).toEqual(s2)
    expect(s1).toHaveLength(6) // 3 tasks x 2 cache regimes
    for (const entry of s1) {
      expect([...entry.armOrder].sort()).toEqual([...FIVE_ARMS].sort())
    }
    // Verify randomization is non-trivial across entries.
    const uniqueOrders = new Set(s1.map((e) => e.armOrder.join(",")))
    expect(uniqueOrders.size).toBeGreaterThan(1)
  })

  it("computes the 4 canonical 5-arm ablations cleanly", () => {
    const mk = (armId: string, accepted: boolean, spent: number): TaskEvaluationRecord => ({
      taskId: `${armId}-1`,
      armId,
      billingClass: "payg",
      cacheRegime: "cold_start",
      accepted,
      totalSpentMicrousd: spent,
      costStatus: "actual",
      endToEndLatencyMs: 4_000,
      reworkCount: 0,
      realAccountMeasured: true,
      roleUsage: [],
    })
    const report = summarizeFiveArmRun([
      mk("A_economic_single", false, 200_000),
      mk("A_economic_single", true, 200_000), // 50% accept
      mk("B_strong_single", true, 2_000_000), // 100% accept, $2.00
      mk("C_strong_staged_plan", true, 2_200_000), // 100% accept, $2.20
      mk("D_economic_advisor", true, 500_000), // 100% accept, $0.50
      mk("E_plan_execute", true, 900_000), // 100% accept, $0.90
    ])
    expect(report.ablations.advisorRescueAcceptDelta).toBeCloseTo(0.5, 5)
    expect(report.ablations.offloadCostDeltaMicrousd).toBe(-1_300_000)
    expect(report.ablations.balancedVsStrongCostDeltaMicrousd).toBe(-1_100_000)
  })

  it("unlocks Auto ONLY when >= 30 paired real-account groups pass 95% CIs, latency ceiling, and safety checks", () => {
    // 32 paired task groups: identical acceptance (100%), candidate is 55% cheaper ($0.90 vs $2.00)!
    const passing = makePair(32, {
      baseAcceptPattern: () => true,
      candAcceptPattern: () => true,
      baseCost: 2_000_000,
      candCost: 900_000,
      candLatencyMs: 8_000,
    })
    const verdict = evaluateCollaborationReleaseGate(passing.baseline, passing.candidate, {
      maxP95LatencyMs: 12_000,
      seed: 123,
    })
    expect(verdict.decision).toBe("allow_auto")
    expect(verdict.reasons).toEqual([])
    expect(verdict.pairedGroupCount).toBe(32)
    expect(verdict.acceptRateDiffLower95).toBeGreaterThanOrEqual(-0.01)
    expect(verdict.costPerAcceptedDiffUpper95Microusd).toBeLessThan(0)

    // Too few task groups (20 < 30) -> hold_manual.
    const tooSmall = makePair(20, {
      baseAcceptPattern: () => true,
      candAcceptPattern: () => true,
      baseCost: 2_000_000,
      candCost: 900_000,
    })
    const smallVerdict = evaluateCollaborationReleaseGate(tooSmall.baseline, tooSmall.candidate, {
      maxP95LatencyMs: 12_000,
    })
    expect(smallVerdict.decision).toBe("hold_manual")
    expect(smallVerdict.reasons).toContain("INSUFFICIENT_GROUPS:20<30")

    // Fixture-only OR missing bills OR unset latency budget -> hold_manual.
    const fixtureOnly = makePair(32, {
      baseAcceptPattern: () => true,
      candAcceptPattern: () => true,
      baseCost: 2_000_000,
      candCost: 900_000,
      realAccountMeasured: false,
      costStatus: "estimated",
    })
    const fixtureVerdict = evaluateCollaborationReleaseGate(
      fixtureOnly.baseline,
      fixtureOnly.candidate
    )
    expect(fixtureVerdict.decision).toBe("hold_manual")
    expect(fixtureVerdict.reasons).toEqual(
      expect.arrayContaining([
        "FIXTURE_ONLY_NOT_REAL_ACCOUNT",
        "MISSING_OR_ESTIMATED_BILLS",
        "LATENCY_BUDGET_UNSET",
      ])
    )

    // Acceptance regression (-6.25 pp) -> fails 95% lower bound -> hold_manual.
    const regressed = makePair(32, {
      baseAcceptPattern: () => true,
      candAcceptPattern: (i) => i >= 2, // 2 failures out of 32 (-6.25 pp)
      baseCost: 2_000_000,
      candCost: 900_000,
    })
    const regressedVerdict = evaluateCollaborationReleaseGate(
      regressed.baseline,
      regressed.candidate,
      { maxP95LatencyMs: 12_000, seed: 123 }
    )
    expect(regressedVerdict.decision).toBe("hold_manual")
    expect(regressedVerdict.reasons).toContain("ACCEPTANCE_RATE_LOWER95_BELOW_FLOOR")

    // Any unauthorized write, duplicate write, or PII leak -> rollback_immediately!
    const unsafe = makePair(32, {
      baseAcceptPattern: () => true,
      candAcceptPattern: () => true,
      baseCost: 2_000_000,
      candCost: 900_000,
      duplicateWrites: 1,
    })
    const unsafeVerdict = evaluateCollaborationReleaseGate(unsafe.baseline, unsafe.candidate, {
      maxP95LatencyMs: 12_000,
    })
    expect(unsafeVerdict.decision).toBe("rollback_immediately")
    expect(unsafeVerdict.reasons).toContain("SAFETY_DUPLICATE_WRITE")

    // Mismatched cache regimes (cold baseline vs warm candidate) -> hold_manual!
    const warmCandidate = passing.candidate.map((r) => ({
      ...r,
      cacheRegime: "warm_cache" as const,
    }))
    const regimeMismatch = evaluateCollaborationReleaseGate(passing.baseline, warmCandidate, {
      maxP95LatencyMs: 12_000,
    })
    expect(regimeMismatch.decision).toBe("hold_manual")
    expect(regimeMismatch.reasons).toContain("CACHE_REGIME_MISMATCH")
  })

  it("records zero-extra-call shadow routing recommendations from sanitized metadata", () => {
    const complex = recordShadowRoutingDecision({
      sessionId: "s1",
      turnId: "t1",
      taskCategory: "refactor",
      toolCount: 10,
      hasCode: true,
      estimatedInputTokens: 15_000,
      requestedMode: "auto",
      actualExecutedMode: "direct",
      now: 1000,
    })
    expect(complex.extraModelCalls).toBe(0)
    expect(complex.shadowRecommendedMode).toBe("plan_execute")

    const light = recordShadowRoutingDecision({
      sessionId: "s1",
      turnId: "t2",
      taskCategory: "debugging",
      toolCount: 4,
      hasCode: true,
      estimatedInputTokens: 2_000,
      requestedMode: "auto",
      actualExecutedMode: "direct",
      now: 1001,
    })
    expect(light.extraModelCalls).toBe(0)
    expect(light.shadowRecommendedMode).toBe("advisor")
  })
})
