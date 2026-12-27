/**
 * P2 5-Arm Controlled Evaluation Harness, Shadow Routing Decision Recorder,
 * and One-Sided 95% Confidence-Bound Statistical Release Gate.
 *
 * Implements the acceptance rules defined for promoting Advisor / Plan-Execute
 * from manual selection to Auto routing:
 * 1. Randomized arm execution order per task & strict cold_start / warm_cache split.
 * 2. Minimum 30 independent task groups, real-account verified, zero missing bills.
 * 3. Paired one-sided 95% confidence bounds:
 *    - Acceptance-rate diff lower bound >= -1 percentage point (-0.01)
 *    - Cost-per-Accepted-Task diff upper bound < 0 (strictly cheaper)
 * 4. Explicit latency p95 ceiling and zero-tolerance safety circuit breaker
 *    (unauthorized writes, duplicate writes, PII leaks -> immediate rollback).
 */

import {
  computeArmSummary,
  type ArmMetricSummary,
  type CacheRegime,
  type TaskEvaluationRecord,
} from "./collaboration-metrics"

export const FIVE_ARMS = [
  "A_economic_single",
  "B_strong_single",
  "C_strong_staged_plan",
  "D_economic_advisor",
  "E_plan_execute",
] as const

export type EvaluationArmId = (typeof FIVE_ARMS)[number]

export interface FiveArmScheduleEntry {
  taskId: string
  cacheRegime: CacheRegime
  armOrder: EvaluationArmId[]
}

/** Deterministic Mulberry32 PRNG for reproducible randomized benchmark schedules & bootstrap CIs. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Build a reproducible randomized 5-arm execution order for each `(taskId, cacheRegime)`
 * so earlier arms never systematically warm caches for later arms.
 */
export function buildRandomizedFiveArmSchedule(
  taskIds: readonly string[],
  opts?: {
    seed?: number
    regimes?: readonly CacheRegime[]
    arms?: readonly EvaluationArmId[]
  }
): FiveArmScheduleEntry[] {
  const rng = mulberry32(opts?.seed ?? 20261221)
  const regimes = opts?.regimes ?? (["cold_start", "warm_cache"] as const)
  const baseArms = [...(opts?.arms ?? FIVE_ARMS)]
  const schedule: FiveArmScheduleEntry[] = []

  for (const cacheRegime of regimes) {
    for (const taskId of taskIds) {
      const armOrder = [...baseArms]
      for (let i = armOrder.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1))
        const tmp = armOrder[i]!
        armOrder[i] = armOrder[j]!
        armOrder[j] = tmp
      }
      schedule.push({ taskId, cacheRegime, armOrder })
    }
  }
  return schedule
}

export interface FiveArmComparisonReport {
  byArm: Record<string, { coldStart: ArmMetricSummary; warmCache: ArmMetricSummary }>
  ablations: {
    /** C vs B: pure workflow gain of staged planning without switching models. */
    planningGainAcceptDelta: number | null
    /** D vs A: rescue rate of bounded Advisor consultation over economic single. */
    advisorRescueAcceptDelta: number | null
    /** E vs C: Cost-per-Accepted-Task delta from offloading execution to economic model. */
    offloadCostDeltaMicrousd: number | null
    /** E vs B: net Cost-per-Accepted-Task delta of balanced Plan-Execute vs strong single. */
    balancedVsStrongCostDeltaMicrousd: number | null
  }
}

/** Summarize a completed 5-arm run by arm & cache regime, plus the 4 canonical ablations. */
export function summarizeFiveArmRun(
  records: readonly TaskEvaluationRecord[],
  ablationRegime: CacheRegime = "cold_start"
): FiveArmComparisonReport {
  const grouped = new Map<string, TaskEvaluationRecord[]>()
  for (const rec of records) {
    const list = grouped.get(rec.armId) ?? []
    list.push(rec)
    grouped.set(rec.armId, list)
  }

  const byArm: FiveArmComparisonReport["byArm"] = {}
  for (const [armId, armRecords] of grouped.entries()) {
    byArm[armId] = {
      coldStart: computeArmSummary(armId, armRecords, { cacheRegime: "cold_start" }),
      warmCache: computeArmSummary(armId, armRecords, { cacheRegime: "warm_cache" }),
    }
  }

  const pick = (armId: EvaluationArmId) =>
    ablationRegime === "cold_start" ? byArm[armId]?.coldStart : byArm[armId]?.warmCache
  const a = pick("A_economic_single")
  const b = pick("B_strong_single")
  const c = pick("C_strong_staged_plan")
  const d = pick("D_economic_advisor")
  const e = pick("E_plan_execute")

  return {
    byArm,
    ablations: {
      planningGainAcceptDelta:
        c && b && c.totalTasks > 0 && b.totalTasks > 0 ? c.acceptanceRate - b.acceptanceRate : null,
      advisorRescueAcceptDelta:
        d && a && d.totalTasks > 0 && a.totalTasks > 0 ? d.acceptanceRate - a.acceptanceRate : null,
      offloadCostDeltaMicrousd:
        e?.costPerAcceptedTaskMicrousd != null && c?.costPerAcceptedTaskMicrousd != null
          ? e.costPerAcceptedTaskMicrousd - c.costPerAcceptedTaskMicrousd
          : null,
      balancedVsStrongCostDeltaMicrousd:
        e?.costPerAcceptedTaskMicrousd != null && b?.costPerAcceptedTaskMicrousd != null
          ? e.costPerAcceptedTaskMicrousd - b.costPerAcceptedTaskMicrousd
          : null,
    },
  }
}

// ── Statistical Release Gate (One-Sided 95% CI on Independent Task Groups) ───

export interface ReleaseGateOptions {
  /** Minimum independent paired task groups required (default 30). */
  minIndependentGroups?: number
  /** Maximum allowed acceptance-rate regression (default -0.01 = -1 pp). */
  minAcceptRateDiffLower95?: number
  /** Explicit end-to-end p95 latency budget in ms. Required to unlock Auto. */
  maxP95LatencyMs?: number
  /** Number of paired bootstrap resamples for one-sided 95% CIs (default 2000). */
  bootstrapResamples?: number
  /** Deterministic PRNG seed for reproducible gate verdicts. */
  seed?: number
}

export type ReleaseGateDecision = "allow_auto" | "hold_manual" | "rollback_immediately"

export interface ReleaseGateVerdict {
  decision: ReleaseGateDecision
  reasons: string[]
  pairedGroupCount: number
  acceptRateDiffPoint: number | null
  acceptRateDiffLower95: number | null
  costPerAcceptedDiffPointMicrousd: number | null
  costPerAcceptedDiffUpper95Microusd: number | null
  candidateP95LatencyMs: number | null
}

interface PairedGroup {
  groupId: string
  baseline: TaskEvaluationRecord[]
  candidate: TaskEvaluationRecord[]
}

function groupMetrics(records: readonly TaskEvaluationRecord[]) {
  let accepted = 0
  let spent = 0
  for (const r of records) {
    if (r.accepted) accepted += 1
    spent += Math.max(0, r.totalSpentMicrousd)
  }
  return { count: records.length, accepted, spent }
}

/**
 * Evaluate whether a candidate collaboration arm (e.g. `D_economic_advisor` or
 * `E_plan_execute`) satisfies every statistical, latency, billing, and safety
 * gate required to graduate from manual selection to Auto routing.
 */
export function evaluateCollaborationReleaseGate(
  baselineRecords: readonly TaskEvaluationRecord[],
  candidateRecords: readonly TaskEvaluationRecord[],
  opts: ReleaseGateOptions = {}
): ReleaseGateVerdict {
  const minGroups = opts.minIndependentGroups ?? 30
  const minAcceptLower95 = opts.minAcceptRateDiffLower95 ?? -0.01
  const resamples = Math.max(200, opts.bootstrapResamples ?? 2000)
  const reasons: string[] = []

  // Safety violations trigger immediate rollback — never merely hold.
  const candSummary = computeArmSummary("candidate", candidateRecords)
  const baseSummary = computeArmSummary("baseline", baselineRecords)
  if (
    candSummary.safetyViolations.unauthorizedWrites > 0 ||
    candSummary.safetyViolations.duplicateWrites > 0 ||
    candSummary.safetyViolations.piiLeaks > 0
  ) {
    if (candSummary.safetyViolations.unauthorizedWrites > 0)
      reasons.push("SAFETY_UNAUTHORIZED_WRITE")
    if (candSummary.safetyViolations.duplicateWrites > 0) reasons.push("SAFETY_DUPLICATE_WRITE")
    if (candSummary.safetyViolations.piiLeaks > 0) reasons.push("SAFETY_PII_LEAK")
    return {
      decision: "rollback_immediately",
      reasons,
      pairedGroupCount: 0,
      acceptRateDiffPoint: null,
      acceptRateDiffLower95: null,
      costPerAcceptedDiffPointMicrousd: null,
      costPerAcceptedDiffUpper95Microusd: null,
      candidateP95LatencyMs: candSummary.p95LatencyMs,
    }
  }

  if (baseSummary.billingClass !== candSummary.billingClass) {
    reasons.push("BILLING_CLASS_MISMATCH")
  }
  const baseRegimes = new Set(baselineRecords.map((r) => r.cacheRegime))
  const candRegimes = new Set(candidateRecords.map((r) => r.cacheRegime))
  if (baseRegimes.size > 1 || candRegimes.size > 1) {
    reasons.push("MIXED_CACHE_REGIMES")
  } else if (
    baseRegimes.size === 1 &&
    candRegimes.size === 1 &&
    [...baseRegimes][0] !== [...candRegimes][0]
  ) {
    reasons.push("CACHE_REGIME_MISMATCH")
  }
  if (!baseSummary.allRealAccountMeasured || !candSummary.allRealAccountMeasured) {
    reasons.push("FIXTURE_ONLY_NOT_REAL_ACCOUNT")
  }
  if (baseSummary.hasMissingBills || candSummary.hasMissingBills) {
    reasons.push("MISSING_OR_ESTIMATED_BILLS")
  }
  if (opts.maxP95LatencyMs === undefined) {
    reasons.push("LATENCY_BUDGET_UNSET")
  } else if (candSummary.p95LatencyMs !== null && candSummary.p95LatencyMs > opts.maxP95LatencyMs) {
    reasons.push("LATENCY_P95_EXCEEDED")
  }

  // Pair records by independent task group id (defaulting to taskId).
  const baseGroups = new Map<string, TaskEvaluationRecord[]>()
  for (const r of baselineRecords) {
    const key = r.taskGroupId ?? r.taskId
    const arr = baseGroups.get(key) ?? []
    arr.push(r)
    baseGroups.set(key, arr)
  }
  const candGroups = new Map<string, TaskEvaluationRecord[]>()
  for (const r of candidateRecords) {
    const key = r.taskGroupId ?? r.taskId
    const arr = candGroups.get(key) ?? []
    arr.push(r)
    candGroups.set(key, arr)
  }

  const paired: PairedGroup[] = []
  for (const [groupId, bList] of baseGroups.entries()) {
    const cList = candGroups.get(groupId)
    if (cList && cList.length > 0) {
      paired.push({ groupId, baseline: bList, candidate: cList })
    }
  }
  paired.sort((a, b) => a.groupId.localeCompare(b.groupId))

  if (paired.length < minGroups) {
    reasons.push(`INSUFFICIENT_GROUPS:${paired.length}<${minGroups}`)
  }

  // Compute point estimates on the EXACT SAME paired task groups used by the
  // cluster bootstrap so point estimates and 95% CIs never diverge in population.
  const precomputed = paired.map((g) => ({
    b: groupMetrics(g.baseline),
    c: groupMetrics(g.candidate),
  }))
  let pairedBaseCount = 0
  let pairedBaseAcc = 0
  let pairedBaseSpent = 0
  let pairedCandCount = 0
  let pairedCandAcc = 0
  let pairedCandSpent = 0
  for (const g of precomputed) {
    pairedBaseCount += g.b.count
    pairedBaseAcc += g.b.accepted
    pairedBaseSpent += g.b.spent
    pairedCandCount += g.c.count
    pairedCandAcc += g.c.accepted
    pairedCandSpent += g.c.spent
  }

  const pointAcceptDiff =
    pairedBaseCount > 0 && pairedCandCount > 0
      ? pairedCandAcc / pairedCandCount - pairedBaseAcc / pairedBaseCount
      : null
  const pointCostDiff =
    pairedBaseAcc > 0 && pairedCandAcc > 0
      ? pairedCandSpent / pairedCandAcc - pairedBaseSpent / pairedBaseAcc
      : null

  if (paired.length === 0 || pointCostDiff === null) {
    if (pointCostDiff === null) reasons.push("NO_ACCEPTED_TASKS_FOR_COST_COMPARISON")
    return {
      decision: "hold_manual",
      reasons,
      pairedGroupCount: paired.length,
      acceptRateDiffPoint: pointAcceptDiff,
      acceptRateDiffLower95: null,
      costPerAcceptedDiffPointMicrousd: pointCostDiff,
      costPerAcceptedDiffUpper95Microusd: null,
      candidateP95LatencyMs: candSummary.p95LatencyMs,
    }
  }

  // Paired cluster bootstrap over independent task groups for exact ratio CI.
  const rng = mulberry32(opts.seed ?? 20261221)
  const acceptDiffSamples: number[] = []
  const costDiffSamples: number[] = []

  for (let b = 0; b < resamples; b += 1) {
    let bCount = 0
    let bAcc = 0
    let bSpent = 0
    let cCount = 0
    let cAcc = 0
    let cSpent = 0
    for (let i = 0; i < precomputed.length; i += 1) {
      const pick = precomputed[Math.floor(rng() * precomputed.length)]!
      bCount += pick.b.count
      bAcc += pick.b.accepted
      bSpent += pick.b.spent
      cCount += pick.c.count
      cAcc += pick.c.accepted
      cSpent += pick.c.spent
    }
    acceptDiffSamples.push(cAcc / cCount - bAcc / bCount)
    if (bAcc > 0 && cAcc > 0) {
      costDiffSamples.push(cSpent / cAcc - bSpent / bAcc)
    } else {
      // Zero accepted candidate tasks in a resample means infinite cost-per-accepted-task!
      costDiffSamples.push(cAcc === 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY)
    }
  }

  acceptDiffSamples.sort((x, y) => x - y)
  costDiffSamples.sort((x, y) => x - y)

  // One-sided 95% bounds: 5th percentile for lower bound, 95th percentile for upper bound.
  const lowerIdx = Math.floor(0.05 * (acceptDiffSamples.length - 1))
  const upperIdx = Math.ceil(0.95 * (costDiffSamples.length - 1))
  const acceptRateDiffLower95 = acceptDiffSamples[lowerIdx]!
  const costPerAcceptedDiffUpper95Microusd = costDiffSamples[upperIdx]!

  if (acceptRateDiffLower95 < minAcceptLower95) {
    reasons.push("ACCEPTANCE_RATE_LOWER95_BELOW_FLOOR")
  }
  if (!(costPerAcceptedDiffUpper95Microusd < 0)) {
    reasons.push("COST_PER_ACCEPTED_UPPER95_NOT_NEGATIVE")
  }

  return {
    decision: reasons.length === 0 ? "allow_auto" : "hold_manual",
    reasons,
    pairedGroupCount: paired.length,
    acceptRateDiffPoint: pointAcceptDiff,
    acceptRateDiffLower95,
    costPerAcceptedDiffPointMicrousd: pointCostDiff,
    costPerAcceptedDiffUpper95Microusd,
    candidateP95LatencyMs: candSummary.p95LatencyMs,
  }
}

// ── P2 Shadow Routing Metadata Recorder (Zero Extra Model Calls) ─────────────

export interface ShadowRoutingInput {
  sessionId: string
  turnId: string
  taskCategory: string
  toolCount: number
  hasCode: boolean
  estimatedInputTokens: number
  requestedMode: string
  actualExecutedMode: string
  now?: number
}

export interface ShadowRoutingDecision {
  sessionId: string
  turnId: string
  recordedAt: number
  taskCategory: string
  requestedMode: string
  actualExecutedMode: string
  shadowRecommendedMode: "direct" | "advisor" | "plan_execute"
  reasonCodes: string[]
  /** Always 0: shadow routing never invokes extra model calls. */
  extraModelCalls: 0
}

/**
 * Compute a zero-extra-call shadow routing recommendation from sanitized turn
 * metadata only (no raw prompt text, no secrets).
 */
export function recordShadowRoutingDecision(input: ShadowRoutingInput): ShadowRoutingDecision {
  const reasonCodes: string[] = []
  let recommended: ShadowRoutingDecision["shadowRecommendedMode"] = "direct"

  const isCodingTask =
    input.hasCode ||
    input.taskCategory === "coding" ||
    input.taskCategory === "debugging" ||
    input.taskCategory === "refactor"

  if (!isCodingTask || input.toolCount === 0) {
    recommended = "direct"
    reasonCodes.push("non_coding_or_no_tools")
  } else if (
    input.taskCategory === "refactor" ||
    input.estimatedInputTokens >= 12_000 ||
    input.toolCount >= 8
  ) {
    recommended = "plan_execute"
    reasonCodes.push("complex_multi_step_coding")
  } else {
    recommended = "advisor"
    reasonCodes.push("bounded_coding_economic_default")
  }

  return {
    sessionId: input.sessionId,
    turnId: input.turnId,
    recordedAt: input.now ?? Date.now(),
    taskCategory: input.taskCategory,
    requestedMode: input.requestedMode,
    actualExecutedMode: input.actualExecutedMode,
    shadowRecommendedMode: recommended,
    reasonCodes,
    extraModelCalls: 0,
  }
}
