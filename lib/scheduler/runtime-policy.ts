/**
 * Pure helpers for scheduler runtime policy decisions: overlap policy
 * resolution (with legacy `allowConcurrent` fallback), scheduling jitter,
 * lifecycle limits (endAt / maxRuns), and the time-based catch-up window.
 *
 * Kept side-effect free so the engine (`task-scheduler.ts`) can be tested
 * against deterministic inputs.
 */

import type {
  ScheduledTask,
  TaskExecutionConfig,
  TaskMissedRunPolicy,
  TaskOverlapPolicy,
} from "@/types/scheduler"

/**
 * Resolve the effective overlap policy for a task config.
 * Explicit `overlapPolicy` wins; otherwise the legacy boolean maps
 * `allowConcurrent: true` → "allow", anything else → "skip".
 */
export function resolveOverlapPolicy(config: TaskExecutionConfig): TaskOverlapPolicy {
  if (config.overlapPolicy) return config.overlapPolicy
  return config.allowConcurrent ? "allow" : "skip"
}

/**
 * Resolve the effective missed-run catch-up policy for a task config.
 * Explicit `missedRunPolicy` wins; otherwise the legacy boolean maps
 * `runMissedOnStartup: true` → "bounded-all", `false` → "skip".
 */
export function resolveMissedRunPolicy(
  config: Pick<TaskExecutionConfig, "missedRunPolicy" | "runMissedOnStartup">
): TaskMissedRunPolicy {
  if (
    config.missedRunPolicy === "skip" ||
    config.missedRunPolicy === "latest" ||
    config.missedRunPolicy === "bounded-all"
  ) {
    return config.missedRunPolicy
  }
  return config.runMissedOnStartup ? "bounded-all" : "skip"
}

/**
 * Keep `missedRunPolicy` and the legacy `runMissedOnStartup` boolean aligned
 * when creating or updating a task config.
 *
 * Precedence:
 * 1. Explicit `override.missedRunPolicy`
 * 2. Explicit `override.runMissedOnStartup` (maps `true` → `"bounded-all"`, `false` → `"skip"`)
 * 3. `base` config's resolved policy
 */
export function normalizeMissedRunConfig(
  base: Pick<TaskExecutionConfig, "missedRunPolicy" | "runMissedOnStartup">,
  override?: Partial<Pick<TaskExecutionConfig, "missedRunPolicy" | "runMissedOnStartup">>
): { missedRunPolicy: TaskMissedRunPolicy; runMissedOnStartup: boolean } {
  let policy: TaskMissedRunPolicy
  if (override?.missedRunPolicy) {
    policy = override.missedRunPolicy
  } else if (override?.runMissedOnStartup !== undefined) {
    policy = override.runMissedOnStartup ? "bounded-all" : "skip"
  } else {
    policy = resolveMissedRunPolicy(base)
  }
  return {
    missedRunPolicy: policy,
    runMissedOnStartup: policy !== "skip",
  }
}

/**
 * Apply random scheduling jitter to an armed fire time. Returns
 * `baseMs + floor(rng() * (jitterMs + 1))`, i.e. a uniform offset in
 * [0, jitterMs]. Non-positive / undefined jitter returns the base unchanged.
 * The canonical slot must never be jittered — only the armed epoch.
 */
export function applyJitter(
  baseMs: number,
  jitterMs: number | undefined,
  rng: () => number = Math.random
): number {
  if (!jitterMs || jitterMs <= 0) return baseMs
  return baseMs + Math.floor(rng() * (jitterMs + 1))
}

/** Whether the task's `endAt` bound has passed (inclusive). */
export function isPastEndAt(task: ScheduledTask, now: Date): boolean {
  return task.endAt instanceof Date && now.getTime() >= task.endAt.getTime()
}

/** Whether the task has consumed its `maxRuns` budget (failures count). */
export function isAtMaxRuns(task: ScheduledTask): boolean {
  const maxRuns = task.config.maxRuns
  if (typeof maxRuns !== "number" || maxRuns <= 0) return false
  return task.runCount >= maxRuns
}

/**
 * Whether a missed slot is older than the catch-up window and should be
 * skipped ("catchup-window-expired") instead of re-run. Undefined or
 * non-positive window = unlimited (today's behavior).
 */
export function isSlotOutsideCatchupWindow(
  slot: Date,
  now: Date,
  catchupWindowMs: number | undefined
): boolean {
  if (typeof catchupWindowMs !== "number" || catchupWindowMs <= 0) return false
  return now.getTime() - slot.getTime() > catchupWindowMs
}

export interface PlanMissedRunSlotsInput {
  firstMissedSlot: Date
  now: Date
  policy: TaskMissedRunPolicy
  catchupWindowMs?: number
  maxMissedRuns?: number
  /** Return the next scheduled slot strictly after `cursor`. */
  nextSlotAfter: (cursor: Date) => Date | undefined
  /**
   * Optional O(1) lookup for the newest scheduled slot `<= now` (and `>= cursor`).
   * Used by `"latest"` so multi-year outages never walk slot-by-slot.
   */
  latestSlotAtOrBefore?: (cursor: Date, now: Date) => Date | undefined
  /** Optional O(1) jump to the first slot `>= cutoffMs`. */
  jumpToCutoff?: (cursor: Date, cutoffMs: number) => Date | undefined
  /** Optional O(1) jump to the first slot strictly `> now`. */
  jumpPastNow?: (cursor: Date, now: Date) => Date | undefined
}

export interface MissedRunSlotPlan {
  /** Slots to execute (oldest-first for `bounded-all`, 0–1 newest for `latest`, empty for `skip`). */
  dueSlots: Date[]
  /** Bounded diagnostic sample of slots older than `catchupWindowMs`. */
  expiredSlots: Date[]
  /** Bounded diagnostic sample of fresh slots coalesced into the newest slot by `latest`. */
  coalescedSlots: Date[]
  /** Bounded diagnostic sample of fresh slots skipped by `skip` or `maxMissedRuns === 0`. */
  skippedSlots: Date[]
  /** Bounded diagnostic sample of fresh slots dropped because `bounded-all` hit `maxMissedRuns`. */
  overflowSlots: Date[]
  /** First scheduled slot strictly after `now`. */
  nextFutureSlot?: Date
}

const MAX_DIAGNOSTIC_SAMPLE = 5

/**
 * Pure, shared planner for missed recurring slots across both the App
 * Scheduler (`TaskScheduler`) and workflow cron triggers (`cron-catchup.ts`).
 */
export function planMissedRunSlots(input: PlanMissedRunSlotsInput): MissedRunSlotPlan {
  const { firstMissedSlot, now, policy, catchupWindowMs, nextSlotAfter } = input
  const maxMissedRuns = Math.max(0, input.maxMissedRuns ?? 1)
  const dueSlots: Date[] = []
  const expiredSlots: Date[] = []
  const coalescedSlots: Date[] = []
  const skippedSlots: Date[] = []
  const overflowSlots: Date[] = []

  const advancePastNow = (from: Date): Date | undefined =>
    input.jumpPastNow ? input.jumpPastNow(from, now) : nextSlotAfter(now)

  if (firstMissedSlot.getTime() > now.getTime()) {
    return {
      dueSlots,
      expiredSlots,
      coalescedSlots,
      skippedSlots,
      overflowSlots,
      nextFutureSlot: firstMissedSlot,
    }
  }

  let cursor: Date | undefined = firstMissedSlot
  if (
    typeof catchupWindowMs === "number" &&
    catchupWindowMs > 0 &&
    isSlotOutsideCatchupWindow(cursor, now, catchupWindowMs)
  ) {
    // Retain bounded skip diagnostics, while ensuring expired slots never
    // consume the replay allowance of fresher slots inside the window.
    const expiredCap =
      policy === "latest"
        ? Math.max(1, Math.min(maxMissedRuns || 1, MAX_DIAGNOSTIC_SAMPLE))
        : maxMissedRuns
    let expired: Date | undefined = cursor
    while (
      expired &&
      isSlotOutsideCatchupWindow(expired, now, catchupWindowMs) &&
      expiredSlots.length < expiredCap
    ) {
      expiredSlots.push(expired)
      expired = nextSlotAfter(expired)
    }
    const cutoffMs = now.getTime() - catchupWindowMs
    cursor = input.jumpToCutoff
      ? input.jumpToCutoff(cursor, cutoffMs)
      : nextSlotAfter(new Date(cutoffMs - 1))
  }

  if (!cursor || cursor.getTime() > now.getTime()) {
    return {
      dueSlots,
      expiredSlots,
      coalescedSlots,
      skippedSlots,
      overflowSlots,
      nextFutureSlot: cursor ?? advancePastNow(firstMissedSlot),
    }
  }

  if (policy === "skip" || maxMissedRuns === 0) {
    skippedSlots.push(cursor)
    return {
      dueSlots,
      expiredSlots,
      coalescedSlots,
      skippedSlots,
      overflowSlots,
      nextFutureSlot: advancePastNow(cursor),
    }
  }

  if (policy === "latest") {
    let latestSlot: Date | undefined = input.latestSlotAtOrBefore?.(cursor, now)
    if (
      !latestSlot ||
      latestSlot.getTime() < cursor.getTime() ||
      latestSlot.getTime() > now.getTime()
    ) {
      // Safe bounded fallback when caller did not provide an O(1) reverse lookup.
      let walk: Date | undefined = cursor
      let lastValid = cursor
      let guard = 0
      while (walk && walk.getTime() <= now.getTime() && guard < 10_000) {
        lastValid = walk
        walk = nextSlotAfter(walk)
        guard += 1
      }
      latestSlot = lastValid
    }

    dueSlots.push(latestSlot)

    if (latestSlot.getTime() > cursor.getTime()) {
      const coalescedCap = Math.max(1, Math.min(maxMissedRuns, MAX_DIAGNOSTIC_SAMPLE))
      let sample: Date | undefined = cursor
      while (
        sample &&
        sample.getTime() < latestSlot.getTime() &&
        coalescedSlots.length < coalescedCap
      ) {
        coalescedSlots.push(sample)
        sample = nextSlotAfter(sample)
      }
    }

    return {
      dueSlots,
      expiredSlots,
      coalescedSlots,
      skippedSlots,
      overflowSlots,
      nextFutureSlot: advancePastNow(latestSlot),
    }
  }

  // `bounded-all`: replay oldest-first inside the window up to `maxMissedRuns`.
  while (cursor && cursor.getTime() <= now.getTime() && dueSlots.length < maxMissedRuns) {
    dueSlots.push(cursor)
    cursor = nextSlotAfter(cursor)
  }

  if (cursor && cursor.getTime() <= now.getTime()) {
    let overflow: Date | undefined = cursor
    while (
      overflow &&
      overflow.getTime() <= now.getTime() &&
      overflowSlots.length < MAX_DIAGNOSTIC_SAMPLE
    ) {
      overflowSlots.push(overflow)
      overflow = nextSlotAfter(overflow)
    }
    return {
      dueSlots,
      expiredSlots,
      coalescedSlots,
      skippedSlots,
      overflowSlots,
      nextFutureSlot: advancePastNow(cursor),
    }
  }

  return {
    dueSlots,
    expiredSlots,
    coalescedSlots,
    skippedSlots,
    overflowSlots,
    nextFutureSlot: cursor,
  }
}
