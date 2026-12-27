import {
  computeArmSummary,
  percentile,
  summarizeByCacheRegime,
  type TaskEvaluationRecord,
} from "./collaboration-metrics"

function makeTask(overrides: Partial<TaskEvaluationRecord>): TaskEvaluationRecord {
  return {
    taskId: "t1",
    armId: "E_plan_execute",
    billingClass: "payg",
    cacheRegime: "cold_start",
    accepted: true,
    totalSpentMicrousd: 1_000_000,
    costStatus: "actual",
    endToEndLatencyMs: 5_000,
    reworkCount: 0,
    realAccountMeasured: true,
    roleUsage: [
      {
        role: "planner",
        calls: 2,
        dedupedInputTokens: 10_000,
        outputTokens: 500,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        missingUsageCalls: 0,
        switchBackTtftMs: [450],
      },
      {
        role: "executor",
        calls: 4,
        dedupedInputTokens: 40_000,
        outputTokens: 2_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 2_000,
        missingUsageCalls: 0,
      },
    ],
    ...overrides,
  }
}

describe("collaboration-metrics", () => {
  it("computes Cost per Accepted Task including failed tasks in the numerator and NEVER reports $0 when 0 pass", () => {
    // 1 accepted ($1.00) + 1 failed ($0.50) => $1.50 / 1 = $1.50 per accepted task!
    const summary = computeArmSummary("D_economic_advisor", [
      makeTask({ taskId: "t1", accepted: true, totalSpentMicrousd: 1_000_000 }),
      makeTask({ taskId: "t2", accepted: false, totalSpentMicrousd: 500_000 }),
    ])
    expect(summary.totalTasks).toBe(2)
    expect(summary.acceptedTasks).toBe(1)
    expect(summary.acceptanceRate).toBe(0.5)
    expect(summary.costPerAcceptedStatus).toBe("ok")
    expect(summary.costPerAcceptedTaskMicrousd).toBe(1_500_000)

    // 0 accepted tasks => strictly null + "no_accepted_tasks", NEVER 0!
    const zeroPass = computeArmSummary("A_economic_single", [
      makeTask({ taskId: "t1", accepted: false, totalSpentMicrousd: 300_000 }),
    ])
    expect(zeroPass.acceptedTasks).toBe(0)
    expect(zeroPass.costPerAcceptedTaskMicrousd).toBeNull()
    expect(zeroPass.costPerAcceptedStatus).toBe("no_accepted_tasks")
  })

  it("computes weighted role cache hit ratio (sum(read)/sum(input)) rather than unweighted turn average", () => {
    // Turn 1: 0 / 100 (0%), Turn 2: 9,900 / 10,000 (99%).
    // Unweighted mean would be 49.5%, whereas weighted ratio is 9,900 / 10,100 = 98.02%.
    const summary = computeArmSummary("E_plan_execute", [
      makeTask({
        taskId: "t1",
        roleUsage: [
          {
            role: "executor",
            calls: 1,
            dedupedInputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            missingUsageCalls: 0,
          },
        ],
      }),
      makeTask({
        taskId: "t2",
        roleUsage: [
          {
            role: "executor",
            calls: 1,
            dedupedInputTokens: 10_000,
            outputTokens: 200,
            cacheReadTokens: 9_900,
            cacheWriteTokens: 0,
            missingUsageCalls: 0,
          },
        ],
      }),
    ])
    expect(summary.byRole.executor.weightedCacheHitRatio).toBeCloseTo(9900 / 10100, 6)
  })

  it("rejects mixed billing classes and separates cold_start from warm_cache cleanly", () => {
    expect(() =>
      computeArmSummary("B_strong_single", [
        makeTask({ taskId: "t1", billingClass: "payg" }),
        makeTask({ taskId: "t2", billingClass: "subscription" }),
      ])
    ).toThrow(/Cannot mix billing classes/)

    const split = summarizeByCacheRegime("E_plan_execute", [
      makeTask({ taskId: "t1", cacheRegime: "cold_start", endToEndLatencyMs: 8_000 }),
      makeTask({ taskId: "t2", cacheRegime: "warm_cache", endToEndLatencyMs: 3_000 }),
    ])
    expect(split.coldStart.totalTasks).toBe(1)
    expect(split.coldStart.medianLatencyMs).toBe(8_000)
    expect(split.warmCache.totalTasks).toBe(1)
    expect(split.warmCache.medianLatencyMs).toBe(3_000)
    expect(percentile([10, 20, 30, 40, 50], 0.95)).toBeCloseTo(48, 5)

    // Non-finite spend marks hasMissingBills instead of producing NaN totals.
    const nanRec = computeArmSummary("E_plan_execute", [
      makeTask({ totalSpentMicrousd: Number.NaN, endToEndLatencyMs: Number.NaN }),
    ])
    expect(nanRec.hasMissingBills).toBe(true)
    expect(nanRec.totalSpentMicrousd).toBe(0)
    expect(nanRec.medianLatencyMs).toBeNull()
  })
})
