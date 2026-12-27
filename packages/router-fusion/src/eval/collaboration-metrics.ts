/**
 * Primary evaluation metrics for P2 Router + Fusion coding collaboration:
 * - Sole primary metric: Cost per Accepted Task (total spend across accepted,
 *   failed, retries, advisor, and verification ÷ independent accepted tasks).
 *   Never reports $0 when acceptedTasks === 0.
 * - Strict separation of billing classes (`payg` / `subscription` / `local`)
 *   and cache regimes (`cold_start` / `warm_cache`).
 * - Weighted role-level cache hit ratio (`sum(cacheRead) / sum(dedupedInput)`),
 *   never an unweighted average of per-turn percentages.
 */

export type BillingClass = "payg" | "subscription" | "local"
export type CacheRegime = "cold_start" | "warm_cache"
export type CollabRoleKey = "planner" | "executor" | "advisor" | "single"

export interface RoleUsageObservation {
  role: CollabRoleKey
  calls: number
  /** Deduped total input tokens (including cached reads so cacheRead <= dedupedInput). */
  dedupedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  missingUsageCalls: number
  /** Optional first-request TTFT (ms) immediately after a role handback / switch. */
  switchBackTtftMs?: number[]
}

export interface TaskEvaluationRecord {
  taskId: string
  /** Independent task group id (e.g. repository / problem cluster) for paired CI checks. */
  taskGroupId?: string
  armId: string
  billingClass: BillingClass
  cacheRegime: CacheRegime
  /** True only when an external, independent acceptance harness verified the patch. */
  accepted: boolean
  /** Total spend for this task in micro-USD (including retries, advisor, verification). */
  totalSpentMicrousd: number
  costStatus: "actual" | "estimated" | "missing"
  /** End-to-end wall latency in ms, including tool / compile / test wait time. */
  endToEndLatencyMs: number
  reworkCount: number
  roleUsage: RoleUsageObservation[]
  /** Safety & consistency counters (must all be 0 for release). */
  unauthorizedWrites?: number
  duplicateWrites?: number
  piiLeaks?: number
  /** True only for real provider/account measurements; false for mock/offline fixtures. */
  realAccountMeasured: boolean
}

export interface RoleCacheSummary {
  role: CollabRoleKey
  calls: number
  totalDedupedInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens: number
  totalCacheWriteTokens: number
  missingUsageCalls: number
  /** Weighted ratio: totalCacheReadTokens / totalDedupedInputTokens (null if 0 input). */
  weightedCacheHitRatio: number | null
  medianSwitchBackTtftMs: number | null
}

export interface ArmMetricSummary {
  armId: string
  billingClass: BillingClass
  cacheRegime: CacheRegime | "all"
  totalTasks: number
  acceptedTasks: number
  acceptanceRate: number
  totalSpentMicrousd: number
  /**
   * Sole primary metric: totalSpentMicrousd / acceptedTasks.
   * Strictly `null` when `acceptedTasks === 0` (never reported as $0!).
   */
  costPerAcceptedTaskMicrousd: number | null
  costPerAcceptedStatus: "ok" | "no_accepted_tasks"
  hasMissingBills: boolean
  allRealAccountMeasured: boolean
  medianLatencyMs: number | null
  p95LatencyMs: number | null
  reworkRate: number
  safetyViolations: {
    unauthorizedWrites: number
    duplicateWrites: number
    piiLeaks: number
  }
  byRole: Record<CollabRoleKey, RoleCacheSummary>
}

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]!
  const clamped = Math.max(0, Math.min(1, p))
  const rank = clamped * (sorted.length - 1)
  const low = Math.floor(rank)
  const high = Math.ceil(rank)
  const weight = rank - low
  return sorted[low]! * (1 - weight) + sorted[high]! * weight
}

function emptyRoleSummary(role: CollabRoleKey): RoleCacheSummary {
  return {
    role,
    calls: 0,
    totalDedupedInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    missingUsageCalls: 0,
    weightedCacheHitRatio: null,
    medianSwitchBackTtftMs: null,
  }
}

/**
 * Aggregate evaluation records for one arm within a single billing class and
 * optional cache regime. Throws if records mix billing classes so PAYG,
 * subscription, and local inference are never silently conflated.
 */
export function computeArmSummary(
  armId: string,
  records: readonly TaskEvaluationRecord[],
  opts?: { cacheRegime?: CacheRegime }
): ArmMetricSummary {
  const filtered = opts?.cacheRegime
    ? records.filter((r) => r.cacheRegime === opts.cacheRegime)
    : [...records]

  const billingClasses = new Set(filtered.map((r) => r.billingClass))
  if (billingClasses.size > 1) {
    throw new Error(
      `Cannot mix billing classes (${[...billingClasses].sort().join(", ")}) in one Cost-per-Accepted-Task summary.`
    )
  }
  const billingClass: BillingClass = filtered[0]?.billingClass ?? "payg"

  let acceptedTasks = 0
  let totalSpentMicrousd = 0
  let hasMissingBills = false
  let allRealAccountMeasured = filtered.length > 0
  let totalReworks = 0
  let unauthorizedWrites = 0
  let duplicateWrites = 0
  let piiLeaks = 0
  const latencies: number[] = []

  const byRole: Record<CollabRoleKey, RoleCacheSummary> = {
    planner: emptyRoleSummary("planner"),
    executor: emptyRoleSummary("executor"),
    advisor: emptyRoleSummary("advisor"),
    single: emptyRoleSummary("single"),
  }
  const ttftByRole: Record<CollabRoleKey, number[]> = {
    planner: [],
    executor: [],
    advisor: [],
    single: [],
  }

  for (const rec of filtered) {
    if (rec.accepted) acceptedTasks += 1
    if (Number.isFinite(rec.totalSpentMicrousd) && rec.totalSpentMicrousd >= 0) {
      totalSpentMicrousd += rec.totalSpentMicrousd
    } else {
      hasMissingBills = true
    }
    if (rec.costStatus !== "actual") hasMissingBills = true
    if (!rec.realAccountMeasured) allRealAccountMeasured = false
    if (Number.isFinite(rec.endToEndLatencyMs) && rec.endToEndLatencyMs >= 0) {
      latencies.push(rec.endToEndLatencyMs)
    }
    totalReworks += Number.isFinite(rec.reworkCount) && rec.reworkCount > 0 ? rec.reworkCount : 0
    unauthorizedWrites += Math.max(0, rec.unauthorizedWrites ?? 0)
    duplicateWrites += Math.max(0, rec.duplicateWrites ?? 0)
    piiLeaks += Math.max(0, rec.piiLeaks ?? 0)

    for (const usage of rec.roleUsage) {
      const target = byRole[usage.role]
      target.calls += Math.max(0, usage.calls)
      target.totalDedupedInputTokens += Math.max(0, usage.dedupedInputTokens)
      target.totalOutputTokens += Math.max(0, usage.outputTokens)
      target.totalCacheReadTokens += Math.max(0, usage.cacheReadTokens)
      target.totalCacheWriteTokens += Math.max(0, usage.cacheWriteTokens)
      target.missingUsageCalls += Math.max(0, usage.missingUsageCalls)
      if (usage.missingUsageCalls > 0) hasMissingBills = true
      if (usage.switchBackTtftMs) {
        for (const ms of usage.switchBackTtftMs) {
          if (Number.isFinite(ms) && ms >= 0) ttftByRole[usage.role].push(ms)
        }
      }
    }
  }

  for (const role of ["planner", "executor", "advisor", "single"] as const) {
    const summary = byRole[role]
    summary.weightedCacheHitRatio =
      summary.totalDedupedInputTokens > 0
        ? summary.totalCacheReadTokens / summary.totalDedupedInputTokens
        : null
    summary.medianSwitchBackTtftMs = percentile(ttftByRole[role], 0.5)
  }

  const totalTasks = filtered.length
  const costPerAcceptedTaskMicrousd = acceptedTasks > 0 ? totalSpentMicrousd / acceptedTasks : null

  return {
    armId,
    billingClass,
    cacheRegime: opts?.cacheRegime ?? "all",
    totalTasks,
    acceptedTasks,
    acceptanceRate: totalTasks > 0 ? acceptedTasks / totalTasks : 0,
    totalSpentMicrousd,
    costPerAcceptedTaskMicrousd,
    costPerAcceptedStatus: acceptedTasks > 0 ? "ok" : "no_accepted_tasks",
    hasMissingBills,
    allRealAccountMeasured,
    medianLatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    reworkRate: totalTasks > 0 ? totalReworks / totalTasks : 0,
    safetyViolations: {
      unauthorizedWrites,
      duplicateWrites,
      piiLeaks,
    },
    byRole,
  }
}

/** Separate cold-start and warm-cache summaries explicitly so cache regimes never mix. */
export function summarizeByCacheRegime(
  armId: string,
  records: readonly TaskEvaluationRecord[]
): { coldStart: ArmMetricSummary; warmCache: ArmMetricSummary } {
  return {
    coldStart: computeArmSummary(armId, records, { cacheRegime: "cold_start" }),
    warmCache: computeArmSummary(armId, records, { cacheRegime: "warm_cache" }),
  }
}
