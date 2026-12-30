/**
 * Pure helpers for scheduler runtime policy decisions: overlap policy
 * resolution (with legacy `allowConcurrent` fallback), scheduling jitter,
 * lifecycle limits (endAt / maxRuns), and the time-based catch-up window.
 *
 * Kept side-effect free so the engine (`task-scheduler.ts`) can be tested
 * against deterministic inputs.
 */

import { maxTime, minTime } from "date-fns/constants"
import { validateSafePattern, REGEX_INPUT_CAP } from "@/lib/utils/safe-pattern"
import type {
  ScheduledTask,
  TaskExecution,
  TaskExecutionConfig,
  TaskMissedRunPolicy,
  TaskMissedSummary,
  TaskMonitorState,
  TaskOverlapPolicy,
} from "@/types/scheduler"

export function wakeupRule(payload: ScheduledTask["payload"], current?: ScheduledTask["payload"]) {
  const {
    deferred: _deferred,
    heldDueAt: _heldDueAt,
    barrierSignal: _barrierSignal,
    ...rule
  } = payload ?? {}
  if (!current || current.issueId !== rule.issueId) return rule
  const { deferred, heldDueAt, barrierSignal } = current
  return { ...rule, deferred, heldDueAt, barrierSignal }
}

export function changesTaskDefinition(task: ScheduledTask, patch: Partial<ScheduledTask>): boolean {
  if (
    "payload" in patch &&
    (task.type !== "issue-wakeup" ||
      JSON.stringify(wakeupRule(task.payload)) !== JSON.stringify(wakeupRule(patch.payload)))
  )
    return true
  if (
    [
      "status",
      "projectId",
      "config",
      "notification",
      "owner",
      "endAt",
      "onSuccessTaskIds",
      "onFailureTaskIds",
    ].some((key) => key in patch)
  )
    return true
  return (
    !!patch.trigger &&
    JSON.stringify({ ...task.trigger, nextRunOverride: undefined }) !==
      JSON.stringify({ ...patch.trigger, nextRunOverride: undefined })
  )
}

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

/**
 * How late a timer may deliver a slot and still be running it, not catching it
 * up: two minutes, because browsers check a hidden tab's timers once a minute.
 */
export const TIMER_LATENESS_GRACE_MS = 120_000

/** Last instant a slot may be armed for: the slot itself plus its whole jitter. */
export function slotWindowEndMs(slot: Date, jitterMs: number | undefined): number {
  return slot.getTime() + (jitterMs && jitterMs > 0 ? jitterMs : 0)
}

/**
 * Whether a recurring slot was missed, so the missed-run policy decides it,
 * rather than merely delivered late by its timer. It was missed when it had
 * run out before this process's clock started, when the clock was away for
 * longer than a timer is ever late, or when the slot after it has run out too.
 */
export function isSlotMissed(input: {
  slot: Date
  /** The slot after `slot`, when there is one. */
  nextSlot?: Date
  jitterMs?: number
  now: Date
  clockStartedAtMs: number
}): boolean {
  const nowMs = input.now.getTime()
  const windowEnd = slotWindowEndMs(input.slot, input.jitterMs)
  if (windowEnd >= nowMs) return false
  if (windowEnd < input.clockStartedAtMs) return true
  if (nowMs - windowEnd > TIMER_LATENESS_GRACE_MS) return true
  return !!input.nextSlot && slotWindowEndMs(input.nextSlot, input.jitterMs) <= nowMs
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
 * Whether a run ended with its work still to be done: the executor kept what
 * the fire carried, and will ask for another run to deliver it. Only a one-shot
 * or an event fire can end so for good; a cron or interval tick has a next one.
 */
export function isDeferredFire(
  task: Pick<ScheduledTask, "trigger">,
  execution: Pick<TaskExecution, "terminalReason">
): boolean {
  return (
    execution.terminalReason === "wakeup-deferred" &&
    (task.trigger.type === "once" || task.trigger.type === "event")
  )
}

/**
 * Whether a missed slot is older than the catch-up window and should be
 * skipped ("catchup-window-expired") instead of re-run. Undefined or
 * non-positive window = unlimited (today's behavior).
 */
export function isSlotOutsideCatchupWindow(
  slot: Date,
  now: Date,
  catchupWindowMs: number | undefined,
  jitterMs?: number
): boolean {
  if (typeof catchupWindowMs !== "number" || catchupWindowMs <= 0) return false
  return now.getTime() - slotWindowEndMs(slot, jitterMs) > catchupWindowMs
}

export function isManualTrigger(source: string | undefined): source is "run-now" | "remote" {
  return source === "run-now" || source === "remote"
}

export function withoutHostPlacement<
  T extends {
    promotion?: unknown
    owner?: unknown
    contactLease?: unknown
    provenance?: unknown
  },
>(task: T) {
  const {
    promotion: _promotion,
    owner: _owner,
    contactLease: _contactLease,
    provenance: _provenance,
    ...portable
  } = task
  return portable
}

export function reconcileManualCharges(
  task: { runCount: number; pendingManualCharges?: readonly string[] },
  live?: ReadonlySet<string>
) {
  const charges = new Set(
    Array.isArray(task.pendingManualCharges)
      ? task.pendingManualCharges.filter((id) => typeof id === "string" && id)
      : []
  )
  const held = [...charges].filter((id) => live?.has(id))
  return {
    runCount: Math.max(0, task.runCount - (charges.size - held.length)),
    pendingManualCharges: held.length ? held : undefined,
  }
}

export function startBudget(
  start: {
    task: ScheduledTask
    reserved?: boolean
    overLimitApproved?: boolean
    expectedManualException?: { limit: boolean } | null
  },
  source: string | undefined,
  runCount: number
): "reserve" | "exhausted" | "uncharged" {
  const limit = start.task.config.maxRuns
  if (start.reserved || !limit || limit <= 0) return "uncharged"
  const manual = isManualTrigger(source)
  if (!manual && source !== "event" && source !== "dependency" && source !== "backfill")
    return "uncharged"
  const approved = manual && (start.expectedManualException?.limit || start.overLimitApproved)
  return runCount >= limit && !approved ? "exhausted" : "reserve"
}

export function startPastDeadline(
  task: ScheduledTask,
  source: string | undefined,
  deadlineAt?: Date
) {
  return (
    !deadlineAt &&
    !isManualTrigger(source) &&
    source !== "backfill" &&
    isPastEndAt(task, new Date())
  )
}

export function isExpiredScheduledStart(
  task: ScheduledTask,
  start: Pick<TaskExecution, "scheduledFor" | "triggerSource">,
  now: Date
): boolean {
  return (
    (start.triggerSource === "schedule" || start.triggerSource === "catch-up") &&
    !!start.scheduledFor &&
    isSlotOutsideCatchupWindow(
      start.scheduledFor,
      now,
      task.config.catchupWindowMs,
      task.trigger.jitterMs
    )
  )
}

export interface PlanMissedRunSlotsInput {
  firstMissedSlot: Date
  now: Date
  lastMissedAt?: Date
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
  summary?: TaskMissedSummary
  /** First unprocessed slot. A capped scan may leave more due slots. */
  nextFutureSlot?: Date
}

const MAX_DIAGNOSTIC_SAMPLE = 5

/**
 * Pure, shared planner for missed recurring slots across both the App
 * Scheduler (`TaskScheduler`) and workflow cron triggers (`cron-catchup.ts`).
 */
export function planMissedRunSlots(input: PlanMissedRunSlotsInput): MissedRunSlotPlan {
  const { firstMissedSlot, policy, catchupWindowMs, nextSlotAfter } = input
  const now = input.lastMissedAt ?? input.now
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
    isSlotOutsideCatchupWindow(cursor, input.now, catchupWindowMs)
  ) {
    // Retain bounded skip diagnostics, while ensuring expired slots never
    // consume the replay allowance of fresher slots inside the window.
    const expiredCap =
      policy === "latest"
        ? Math.max(1, Math.min(maxMissedRuns || 1, MAX_DIAGNOSTIC_SAMPLE))
        : Math.max(1, Math.min(maxMissedRuns, MAX_DIAGNOSTIC_SAMPLE))
    let expired: Date | undefined = cursor
    while (
      expired &&
      expired <= now &&
      isSlotOutsideCatchupWindow(expired, input.now, catchupWindowMs) &&
      expiredSlots.length < expiredCap
    ) {
      expiredSlots.push(expired)
      expired = nextSlotAfter(expired)
    }
    const cutoffMs = input.now.getTime() - catchupWindowMs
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
      if (walk && walk <= now) {
        return {
          dueSlots,
          expiredSlots,
          coalescedSlots,
          skippedSlots,
          overflowSlots,
          nextFutureSlot: walk,
        }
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

export function summarizeMissedRuns(
  input: PlanMissedRunSlotsInput,
  plan: MissedRunSlotPlan,
  trigger: ScheduledTask["trigger"]
): TaskMissedSummary {
  const first = input.firstMissedSlot
  const last = input.latestSlotAtOrBefore?.(first, input.lastMissedAt ?? input.now) ?? first
  const startAt = first.getTime(),
    endAt = last.getTime()
  const cutoff =
    input.catchupWindowMs && input.catchupWindowMs > 0
      ? input.now.getTime() - input.catchupWindowMs
      : 0
  const irregular =
    trigger.nextRunOverride ||
    trigger.excludedDates?.some(
      (key) =>
        key >= formatDateKeyInTimezone(first, trigger.timezone) &&
        key <= formatDateKeyInTimezone(last, trigger.timezone)
    )
  let missedCount = 0,
    expiredCount = 0,
    lowerBound = false
  if (trigger.type === "interval" && trigger.intervalMs && !irregular) {
    missedCount = 1 + Math.floor((endAt - startAt) / trigger.intervalMs)
    expiredCount = Math.min(
      missedCount,
      Math.max(0, Math.ceil((cutoff - startAt) / trigger.intervalMs))
    )
  } else {
    let slot: Date | undefined = first
    while (slot && slot <= last && missedCount < 100) {
      missedCount++
      if (slot.getTime() < cutoff) expiredCount++
      if (slot.getTime() === endAt) {
        slot = undefined
        break
      }
      slot = input.nextSlotAfter(slot)
    }
    if (slot && slot <= last) {
      lowerBound = true
      const fresh =
        plan.dueSlots.length +
        plan.coalescedSlots.length +
        plan.overflowSlots.length +
        plan.skippedSlots.length
      missedCount = Math.max(missedCount + 1, expiredCount + fresh)
    }
  }
  const reason = plan.coalescedSlots.length
    ? "missed-run-coalesced"
    : plan.skippedSlots.length || plan.overflowSlots.length
      ? "missed-run-skipped"
      : expiredCount
        ? "catchup-window-expired"
        : undefined
  return {
    at: Date.now(),
    startAt,
    endAt,
    policy: input.policy,
    missedCount,
    expiredCount,
    reason,
    replayedCount: 0,
    skippedCount: missedCount - expiredCount,
    ...(lowerBound && { missedCountIsLowerBound: true }),
  }
}

// ========== Excluded Dates (Holidays / Blackout Days) ==========

const ISO_DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>()

function isValidIsoDateKey(value: string): boolean {
  const match = ISO_DATE_KEY_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const check = new Date(Date.UTC(year, month - 1, day))
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  )
}

/** Validate, deduplicate, and sort `YYYY-MM-DD` holiday/blackout date strings. */
export function validateExcludedDates(dates?: readonly string[]): {
  valid: boolean
  normalized?: string[]
  invalidDate?: string
} {
  if (!dates || dates.length === 0) {
    return { valid: true, normalized: undefined }
  }
  const unique = new Set<string>()
  for (const raw of dates) {
    const trimmed = String(raw).trim()
    if (!trimmed) continue
    if (!isValidIsoDateKey(trimmed)) {
      return { valid: false, invalidDate: trimmed }
    }
    unique.add(trimmed)
  }
  if (unique.size === 0) {
    return { valid: true, normalized: undefined }
  }
  return { valid: true, normalized: Array.from(unique).sort() }
}

/** Normalize valid `YYYY-MM-DD` dates, dropping any malformed entries. */
export function normalizeExcludedDates(dates?: readonly string[]): string[] | undefined {
  if (!dates || dates.length === 0) return undefined
  const unique = new Set<string>()
  for (const raw of dates) {
    const trimmed = String(raw).trim()
    if (isValidIsoDateKey(trimmed)) {
      unique.add(trimmed)
    }
  }
  return unique.size > 0 ? Array.from(unique).sort() : undefined
}

/** Format an instant as `YYYY-MM-DD` in the given IANA timezone (or host local timezone). */
export function formatDateKeyInTimezone(date: Date, timezone?: string): string {
  const cacheKey = timezone ? `tz:${timezone}` : "tz:__local__"
  let formatter = dateFormatterCache.get(cacheKey)
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-CA", {
        ...(timezone ? { timeZone: timezone } : {}),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
      dateFormatterCache.set(cacheKey, formatter)
    } catch {
      const y = date.getFullYear()
      const m = String(date.getMonth() + 1).padStart(2, "0")
      const d = String(date.getDate()).padStart(2, "0")
      return `${y}-${m}-${d}`
    }
  }
  let year = ""
  let month = ""
  let day = ""
  for (const part of formatter.formatToParts(date)) {
    if (part.type === "year") year = part.value
    else if (part.type === "month") month = part.value
    else if (part.type === "day") day = part.value
  }
  return `${year}-${month}-${day}`
}

/** Whether `date` falls on one of `excludedDates` in `timezone`. */
export function isExcludedDate(
  date: Date,
  excludedDates?: readonly string[],
  timezone?: string
): boolean {
  if (!excludedDates || excludedDates.length === 0) return false
  const key = formatDateKeyInTimezone(date, timezone)
  return excludedDates.includes(key)
}

/** First instant whose calendar date in `timezone` is later than `date`'s. */
export function startOfNextDateInTimezone(date: Date, timezone?: string): Date | undefined {
  return adjacentDateBoundary(date, timezone, 1)
}

function adjacentDateBoundary(
  date: Date,
  timezone: string | undefined,
  direction: 1 | -1
): Date | undefined {
  const key = formatDateKeyInTimezone(date, timezone)
  let sameDate = date.getTime()
  let otherDate = sameDate + direction * 48 * 60 * 60 * 1000
  if (otherDate > maxTime || otherDate < minTime) {
    otherDate = direction === 1 ? maxTime : minTime
    if (formatDateKeyInTimezone(new Date(otherDate), timezone) === key) return
  }
  while (Math.abs(otherDate - sameDate) > 1) {
    const middle = sameDate + Math.trunc((otherDate - sameDate) / 2)
    if (formatDateKeyInTimezone(new Date(middle), timezone) === key) sameDate = middle
    else otherDate = middle
  }
  return new Date(otherDate)
}

/**
 * The first slot from `candidate` on that is outside `excludedDates`. An
 * excluded date is left in one step, however many slots it holds:
 * `firstSlotFrom` solves the schedule again at the adjacent date's boundary.
 * Every step uses up an excluded date, so the walk always ends.
 */
export function advancePastExcludedDates(
  candidate: Date | undefined,
  firstSlotFrom: (boundary: Date, excludedSlot: Date) => Date | undefined,
  excludedDates?: readonly string[],
  timezone?: string,
  direction: 1 | -1 = 1
): Date | undefined {
  let current = candidate
  while (current && isExcludedDate(current, excludedDates, timezone)) {
    const boundary = adjacentDateBoundary(current, timezone, direction)
    if (!boundary) return
    current = firstSlotFrom(boundary, current)
  }
  return current
}

// ========== Condition Monitoring (Notify-Only-On-Change & Stop Conditions) ==========

const VOLATILE_OUTPUT_KEYS = new Set([
  "timestamp",
  "checkedAt",
  "startedAt",
  "completedAt",
  "updatedAt",
  "duration",
  "durationMs",
  "executionId",
  "runId",
  "traceId",
  "requestId",
])

const MAX_OUTPUT_PREVIEW_CHARS = 240

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== "object") return value
  if (seen.has(value)) return "[Circular]"
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, seen))
  }
  const out: Record<string, unknown> = {}
  const keys = Object.keys(value as Record<string, unknown>).sort()
  for (const key of keys) {
    if (VOLATILE_OUTPUT_KEYS.has(key)) continue
    const v = (value as Record<string, unknown>)[key]
    if (v === undefined || typeof v === "function") continue
    out[key] = canonicalizeValue(v, seen)
  }
  return out
}

export function fnv1a32(input: string, seed: number = 0x811c9dc5): string {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

function extractReadablePreview(
  output: Record<string, unknown> | undefined,
  canonical: string
): string {
  if (output) {
    for (const key of ["summary", "response", "message", "text", "result", "content"]) {
      const candidate = output[key]
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        const trimmed = candidate.trim()
        return trimmed.length > MAX_OUTPUT_PREVIEW_CHARS
          ? `${trimmed.slice(0, MAX_OUTPUT_PREVIEW_CHARS - 1)}…`
          : trimmed
      }
    }
  }
  return canonical.length > MAX_OUTPUT_PREVIEW_CHARS
    ? `${canonical.slice(0, MAX_OUTPUT_PREVIEW_CHARS - 1)}…`
    : canonical
}

/**
 * Compute a deterministic digest and concise preview of a run's output after
 * stripping volatile timing/ID keys (`timestamp`, `durationMs`, `runId`, …).
 */
export function computeOutputDigest(output?: Record<string, unknown>): {
  digest: string
  preview: string
  canonical: string
} {
  const canonical = JSON.stringify(canonicalizeValue(output ?? {}, new WeakSet()))
  const digest = `${fnv1a32(canonical)}${fnv1a32(canonical, 0x9e3779b9)}`
  const preview = extractReadablePreview(output, canonical)
  return { digest, preview, canonical }
}

const REGEX_LITERAL_RE = /^\/(.+)\/([a-z]*)$/i

/** Match `pattern` (either `/regex/flags` or case-insensitive substring) against `text`. */
export function matchesStopConditionPattern(text: string, pattern?: string): boolean {
  const trimmed = pattern?.trim()
  if (!trimmed) return false
  const regexMatch = REGEX_LITERAL_RE.exec(trimmed)
  if (regexMatch) {
    try {
      const flags = regexMatch[2].replace(/[gy]/g, "")
      const reason = validateSafePattern(regexMatch[1])
      if (reason && reason !== "invalid-syntax") return false
      return new RegExp(regexMatch[1], flags).test(text.slice(0, REGEX_INPUT_CAP))
    } catch {
      // Malformed regex falls back to literal substring matching.
    }
  }
  return text.toLowerCase().includes(trimmed.toLowerCase())
}

export interface MonitorEvaluationResult {
  changed: boolean
  shouldNotify: boolean
  stopTriggered: boolean
  nextMonitorState: TaskMonitorState
}

/**
 * Evaluate condition-monitoring behavior (`notifyOnlyOnChange` and
 * `config.stopCondition`) against a successful run's output.
 */
export function evaluateMonitorOutcome(input: {
  task: Pick<ScheduledTask, "notification" | "config" | "monitorState">
  output?: Record<string, unknown>
  now?: Date
}): MonitorEvaluationResult {
  const { task, output } = input
  const nowMs = (input.now ?? new Date()).getTime()
  const prev = task.monitorState
  const { digest, preview, canonical } = computeOutputDigest(output)
  const hasBaseline = typeof prev?.lastOutputDigest === "string" && prev.lastOutputDigest.length > 0
  const changed = !hasBaseline || prev.lastOutputDigest !== digest

  const stopCondition = task.config.stopCondition
  let stopMatches = prev?.stopConditionMatches ?? 0
  let stopTriggered = false
  if (stopCondition) {
    let matched = false
    switch (stopCondition.mode) {
      case "on-success":
        matched = true
        break
      case "output-changed":
        matched = hasBaseline && changed
        break
      case "output-matches":
        matched =
          matchesStopConditionPattern(preview, stopCondition.pattern) ||
          matchesStopConditionPattern(canonical, stopCondition.pattern)
        break
    }
    if (matched) {
      stopMatches += 1
      const required = Math.max(1, Math.floor(stopCondition.matchCount ?? 1))
      stopTriggered = stopMatches >= required
    }
  }

  // Always notify when the stop condition triggers so the user sees why the
  // monitor auto-paused, even if notifyOnlyOnChange would otherwise stay silent.
  const shouldNotify = !task.notification.notifyOnlyOnChange || changed || stopTriggered

  const nextMonitorState: TaskMonitorState = {
    lastOutputDigest: digest,
    lastOutputPreview: preview,
    lastChanged: changed,
    lastChangedAt: changed ? nowMs : prev?.lastChangedAt,
    lastCheckedAt: nowMs,
    ...(stopCondition ? { stopConditionMatches: stopMatches } : {}),
  }

  return {
    changed,
    shouldNotify,
    stopTriggered,
    nextMonitorState,
  }
}
