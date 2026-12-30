/**
 * Tests for the pure runtime-policy helpers (overlap policy resolution,
 * jitter, lifecycle limits, catch-up window).
 */

import type { ScheduledTask, TaskExecutionConfig } from "@/types/scheduler"

import { getNextCronTime } from "./cron-parser"
import {
  advancePastExcludedDates,
  applyJitter,
  changesTaskDefinition,
  computeOutputDigest,
  evaluateMonitorOutcome,
  formatDateKeyInTimezone,
  isAtMaxRuns,
  withoutHostPlacement,
  reconcileManualCharges,
  startBudget,
  isExcludedDate,
  isSlotMissed,
  isPastEndAt,
  isSlotOutsideCatchupWindow,
  matchesStopConditionPattern,
  normalizeExcludedDates,
  normalizeMissedRunConfig,
  planMissedRunSlots,
  startOfNextDateInTimezone,
  TIMER_LATENESS_GRACE_MS,
  resolveMissedRunPolicy,
  resolveOverlapPolicy,
  validateExcludedDates,
} from "./runtime-policy"

const baseConfig: TaskExecutionConfig = {
  timeout: 1000,
  maxRetries: 0,
  retryDelay: 100,
  runMissedOnStartup: false,
  allowConcurrent: false,
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t1",
    name: "Task",
    type: "custom",
    trigger: { type: "interval", intervalMs: 60_000 },
    config: { ...baseConfig },
    notification: { onStart: false, onComplete: false, onError: false },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  }
}

it("keeps pending work across accounting and one-shot overrides but replaces it for instruction changes", () => {
  const task = makeTask()
  expect(
    changesTaskDefinition(task, {
      trigger: { ...task.trigger, nextRunOverride: { runAt: new Date() } },
      successCount: 2,
    })
  ).toBe(false)
  expect(changesTaskDefinition(task, { trigger: { ...task.trigger, intervalMs: 90000 } })).toBe(
    true
  )
  expect(changesTaskDefinition(task, { payload: { prompt: "new" } })).toBe(true)
  expect(changesTaskDefinition(task, { owner: undefined })).toBe(true)
})

it("T005 changes the wakeup revision only for edits to the rule", () => {
  const payload = { issueId: "i", instruction: "respond" }
  const state = { ...payload, deferred: [{ ts: 12 }], heldDueAt: 8, barrierSignal: { readAt: 5 } }
  const task = makeTask({ type: "issue-wakeup", payload })
  expect(changesTaskDefinition(task, { payload: state })).toBe(false)
  expect(changesTaskDefinition({ ...task, payload: state }, { payload })).toBe(false)
  expect(changesTaskDefinition(task, { payload: { ...state, instruction: "edit" } })).toBe(true)
  expect(changesTaskDefinition(task, { payload: state, status: "paused" })).toBe(true)
  expect(changesTaskDefinition({ ...task, type: "test" }, { payload: state })).toBe(true)
})

describe("resolveOverlapPolicy", () => {
  it("returns the explicit overlapPolicy when set", () => {
    expect(resolveOverlapPolicy({ ...baseConfig, overlapPolicy: "queue-one" })).toBe("queue-one")
  })

  it("does not let allowConcurrent override an explicit policy", () => {
    expect(
      resolveOverlapPolicy({ ...baseConfig, allowConcurrent: true, overlapPolicy: "skip" })
    ).toBe("skip")
  })

  it("derives 'allow' from legacy allowConcurrent: true", () => {
    expect(resolveOverlapPolicy({ ...baseConfig, allowConcurrent: true })).toBe("allow")
  })

  it("derives 'skip' from legacy allowConcurrent: false", () => {
    expect(resolveOverlapPolicy({ ...baseConfig, allowConcurrent: false })).toBe("skip")
  })

  it("defaults to 'skip' when both fields are absent", () => {
    const config = { ...baseConfig }
    delete (config as Partial<TaskExecutionConfig>).allowConcurrent
    expect(resolveOverlapPolicy(config)).toBe("skip")
  })
})

describe("applyJitter", () => {
  it("returns the base time when jitter is undefined", () => {
    expect(applyJitter(1_000, undefined)).toBe(1_000)
  })

  it("returns the base time when jitter is zero or negative", () => {
    expect(applyJitter(1_000, 0)).toBe(1_000)
    expect(applyJitter(1_000, -500)).toBe(1_000)
  })

  it("adds zero at the low rng extreme", () => {
    expect(applyJitter(1_000, 5_000, () => 0)).toBe(1_000)
  })

  it("adds the full jitter at the high rng extreme", () => {
    expect(applyJitter(1_000, 5_000, () => 0.999999)).toBe(6_000)
  })

  it("adds a proportional offset for mid-range rng", () => {
    expect(applyJitter(1_000, 4_000, () => 0.5)).toBe(3_000)
  })

  it("never exceeds base + jitterMs", () => {
    for (const r of [0, 0.25, 0.5, 0.75, 0.999999]) {
      const armed = applyJitter(10_000, 250, () => r)
      expect(armed).toBeGreaterThanOrEqual(10_000)
      expect(armed).toBeLessThanOrEqual(10_250)
    }
  })
})

describe("isPastEndAt", () => {
  const now = new Date("2026-06-06T12:00:00Z")

  it("is false when endAt is unset", () => {
    expect(isPastEndAt(makeTask(), now)).toBe(false)
  })

  it("is false before endAt", () => {
    expect(isPastEndAt(makeTask({ endAt: new Date("2026-06-07T00:00:00Z") }), now)).toBe(false)
  })

  it("is true at exactly endAt", () => {
    expect(isPastEndAt(makeTask({ endAt: new Date(now) }), now)).toBe(true)
  })

  it("is true after endAt", () => {
    expect(isPastEndAt(makeTask({ endAt: new Date("2026-06-01T00:00:00Z") }), now)).toBe(true)
  })
})

describe("isAtMaxRuns", () => {
  it("is false when maxRuns is unset", () => {
    expect(isAtMaxRuns(makeTask({ runCount: 100 }))).toBe(false)
  })

  it("is false when maxRuns is zero or negative (treated as unlimited)", () => {
    expect(isAtMaxRuns(makeTask({ runCount: 5, config: { ...baseConfig, maxRuns: 0 } }))).toBe(
      false
    )
    expect(isAtMaxRuns(makeTask({ runCount: 5, config: { ...baseConfig, maxRuns: -1 } }))).toBe(
      false
    )
  })

  it("is false below the limit", () => {
    expect(isAtMaxRuns(makeTask({ runCount: 2, config: { ...baseConfig, maxRuns: 3 } }))).toBe(
      false
    )
  })

  it("is true at the limit", () => {
    expect(isAtMaxRuns(makeTask({ runCount: 3, config: { ...baseConfig, maxRuns: 3 } }))).toBe(true)
  })

  it("is true above the limit", () => {
    expect(isAtMaxRuns(makeTask({ runCount: 4, config: { ...baseConfig, maxRuns: 3 } }))).toBe(true)
  })
})

describe("isSlotOutsideCatchupWindow", () => {
  const now = new Date("2026-06-06T12:00:00Z").getTime()

  it("is false when the window is unset", () => {
    expect(isSlotOutsideCatchupWindow(new Date(now - 86_400_000), new Date(now), undefined)).toBe(
      false
    )
  })

  it("is false when the window is zero or negative (unlimited)", () => {
    expect(isSlotOutsideCatchupWindow(new Date(now - 86_400_000), new Date(now), 0)).toBe(false)
    expect(isSlotOutsideCatchupWindow(new Date(now - 86_400_000), new Date(now), -1)).toBe(false)
  })

  it("is false for a slot exactly at the window boundary", () => {
    expect(isSlotOutsideCatchupWindow(new Date(now - 60_000), new Date(now), 60_000)).toBe(false)
  })

  it("is true for a slot older than the window", () => {
    expect(isSlotOutsideCatchupWindow(new Date(now - 60_001), new Date(now), 60_000)).toBe(true)
  })

  it("measures lateness from the end of the allowed jitter", () => {
    const slot = new Date(now - 61_000)
    expect(isSlotOutsideCatchupWindow(slot, new Date(now), 60_000, 1000)).toBe(false)
    expect(isSlotOutsideCatchupWindow(slot, new Date(now + 1), 60_000, 1000)).toBe(true)
  })

  it("is false for a fresh slot", () => {
    expect(isSlotOutsideCatchupWindow(new Date(now - 1_000), new Date(now), 60_000)).toBe(false)
  })
})

describe("resolveMissedRunPolicy & normalizeMissedRunConfig", () => {
  it("falls back to runMissedOnStartup when missedRunPolicy is absent", () => {
    expect(resolveMissedRunPolicy({ runMissedOnStartup: false })).toBe("skip")
    expect(resolveMissedRunPolicy({ runMissedOnStartup: true })).toBe("bounded-all")
  })

  it("prefers explicit missedRunPolicy over legacy boolean", () => {
    expect(resolveMissedRunPolicy({ runMissedOnStartup: false, missedRunPolicy: "latest" })).toBe(
      "latest"
    )
    expect(resolveMissedRunPolicy({ runMissedOnStartup: true, missedRunPolicy: "skip" })).toBe(
      "skip"
    )
  })

  it("keeps missedRunPolicy and runMissedOnStartup aligned when normalizing overrides", () => {
    expect(
      normalizeMissedRunConfig(
        { runMissedOnStartup: true, missedRunPolicy: "latest" },
        { runMissedOnStartup: false }
      )
    ).toEqual({ missedRunPolicy: "skip", runMissedOnStartup: false })
    expect(
      normalizeMissedRunConfig(
        { runMissedOnStartup: false, missedRunPolicy: "skip" },
        { missedRunPolicy: "latest" }
      )
    ).toEqual({ missedRunPolicy: "latest", runMissedOnStartup: true })
  })
})

describe("planMissedRunSlots", () => {
  const intervalMs = 60_000
  const baseMs = new Date("2026-06-06T12:00:00Z").getTime()
  const nextAfter = (slot: Date) => new Date(slot.getTime() + intervalMs)

  it("coalesces fresh missed slots to the newest single slot under policy=latest", () => {
    const first = new Date(baseMs - 5 * intervalMs)
    const now = new Date(baseMs + 10_000)
    const plan = planMissedRunSlots({
      firstMissedSlot: first,
      now,
      policy: "latest",
      catchupWindowMs: 2.5 * intervalMs, // -5, -4, -3 expired; -2, -1, 0 fresh -> 0 wins
      maxMissedRuns: 1,
      nextSlotAfter: nextAfter,
      latestSlotAtOrBefore: (from, at) => {
        const steps = Math.floor((at.getTime() - from.getTime()) / intervalMs)
        return new Date(from.getTime() + steps * intervalMs)
      },
      jumpToCutoff: (from, cutoffMs) => {
        const steps = Math.ceil((cutoffMs - from.getTime()) / intervalMs)
        return new Date(from.getTime() + steps * intervalMs)
      },
      jumpPastNow: (from, at) => {
        const steps = Math.floor((at.getTime() - from.getTime()) / intervalMs) + 1
        return new Date(from.getTime() + steps * intervalMs)
      },
    })
    expect(plan.dueSlots.map((d) => d.getTime())).toEqual([baseMs])
    expect(plan.expiredSlots.map((d) => d.getTime())).toEqual([baseMs - 5 * intervalMs])
    expect(plan.coalescedSlots.map((d) => d.getTime())).toEqual([baseMs - 2 * intervalMs])
    expect(plan.nextFutureSlot?.getTime()).toBe(baseMs + intervalMs)
  })

  it("T030 resumes a capped forward scan before choosing the latest slot", () => {
    const now = new Date(baseMs + 12_345 * intervalMs)
    const planFrom = (firstMissedSlot: Date) =>
      planMissedRunSlots({ firstMissedSlot, now, policy: "latest", nextSlotAfter: nextAfter })

    const partial = planFrom(new Date(baseMs))
    expect(partial.dueSlots).toEqual([])
    expect(partial.nextFutureSlot).toEqual(new Date(baseMs + 10_000 * intervalMs))

    const resumed = planFrom(partial.nextFutureSlot!)
    expect(resumed.dueSlots).toEqual([now])
    expect(resumed.nextFutureSlot).toEqual(nextAfter(now))
  })

  it("drops all slots and advances past now under policy=skip", () => {
    const first = new Date(baseMs - 3 * intervalMs)
    const now = new Date(baseMs + 5_000)
    const plan = planMissedRunSlots({
      firstMissedSlot: first,
      now,
      policy: "skip",
      nextSlotAfter: nextAfter,
      jumpPastNow: (from, at) => {
        const steps = Math.floor((at.getTime() - from.getTime()) / intervalMs) + 1
        return new Date(from.getTime() + steps * intervalMs)
      },
    })
    expect(plan.dueSlots).toEqual([])
    expect(plan.skippedSlots.map((d) => d.getTime())).toEqual([first.getTime()])
    expect(plan.nextFutureSlot?.getTime()).toBe(baseMs + intervalMs)
  })
})

describe("excludedDates helpers", () => {
  it("validates, deduplicates, and sorts YYYY-MM-DD dates and rejects invalid calendar dates", () => {
    expect(validateExcludedDates(["2026-10-03", "2026-10-01", "2026-10-01"])).toEqual({
      valid: true,
      normalized: ["2026-10-01", "2026-10-03"],
    })
    expect(validateExcludedDates(["2026-02-30"])).toEqual({
      valid: false,
      invalidDate: "2026-02-30",
    })
    expect(validateExcludedDates(["10/01/2026"])).toEqual({
      valid: false,
      invalidDate: "10/01/2026",
    })
    expect(normalizeExcludedDates(["2026-12-25", "bad", "2026-01-01"])).toEqual([
      "2026-01-01",
      "2026-12-25",
    ])
  })

  it("evaluates date exclusion in the trigger timezone", () => {
    // 2026-09-30T17:00:00Z is 2026-10-01 01:00 in Asia/Shanghai, still 2026-09-30 in UTC.
    const instant = new Date("2026-09-30T17:00:00Z")
    expect(formatDateKeyInTimezone(instant, "UTC")).toBe("2026-09-30")
    expect(formatDateKeyInTimezone(instant, "Asia/Shanghai")).toBe("2026-10-01")
    expect(isExcludedDate(instant, ["2026-10-01"], "UTC")).toBe(false)
    expect(isExcludedDate(instant, ["2026-10-01"], "Asia/Shanghai")).toBe(true)
  })

  it("advances past consecutive excluded dates", () => {
    const start = new Date("2026-10-01T09:00:00Z")
    const landed = advancePastExcludedDates(
      start,
      (notBefore) => getNextCronTime("0 9 * * *", notBefore, "UTC") ?? undefined,
      ["2026-10-01", "2026-10-02", "2026-10-03"],
      "UTC"
    )
    expect(landed?.toISOString()).toBe("2026-10-04T09:00:00.000Z")
  })

  it("T066 finds representable adjacent dates and stops when the next date is outside Date", () => {
    const last = new Date(8_640_000_000_000_000)
    const hourBefore = new Date(+last - 3_600_000)
    expect(startOfNextDateInTimezone(hourBefore, "UTC")).toEqual(last)
    expect(startOfNextDateInTimezone(hourBefore, "America/New_York")).toBeUndefined()
    expect(startOfNextDateInTimezone(last, "UTC")).toBeUndefined()
  })

  it.each([1, -1] as const)(
    "T066 stops an exclusion at the Date limit in direction %d",
    (direction) => {
      const limit = new Date(direction * 8_640_000_000_000_000)
      const next = jest.fn()
      expect(
        advancePastExcludedDates(
          limit,
          next,
          [formatDateKeyInTimezone(limit, "UTC")],
          "UTC",
          direction
        )
      ).toBeUndefined()
      expect(next).not.toHaveBeenCalled()
    }
  )

  it("walks back to the final millisecond before excluded local dates", () => {
    expect(
      advancePastExcludedDates(
        new Date("2026-11-02T06:00:00Z"),
        (until) => until,
        ["2026-11-01", "2026-11-02"],
        "America/New_York",
        -1
      )
    ).toEqual(new Date("2026-11-01T03:59:59.999Z"))
  })

  it.each([
    ["UTC", "2026-06-02T10:00:00Z", "2026-06-03T00:00:00.000Z"],
    // Spring forward: the date is 23 hours long.
    ["America/New_York", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00.000Z"],
    // Fall back: 25 hours long, and midnight is not 24 hours after midnight.
    ["America/New_York", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00.000Z"],
    // Clocks jump over midnight, so the date starts at 01:00.
    ["Africa/Cairo", "2026-04-23T12:00:00Z", "2026-04-23T22:00:00.000Z"],
  ])("finds the start of the next date in %s from %s", (timezone, from, expected) => {
    expect(startOfNextDateInTimezone(new Date(from), timezone)?.toISOString()).toBe(expected)
  })
})

describe("isSlotMissed", () => {
  const slot = new Date("2026-10-22T12:00:00Z")
  const missed = (nowOffsetMs: number, over: Partial<Parameters<typeof isSlotMissed>[0]> = {}) =>
    isSlotMissed({
      slot,
      now: new Date(slot.getTime() + nowOffsetMs),
      clockStartedAtMs: slot.getTime() - 60_000,
      ...over,
    })

  it("separates timer lateness from an absent clock", () => {
    expect(missed(0)).toBe(false)
    expect(missed(TIMER_LATENESS_GRACE_MS)).toBe(false)
    expect(missed(TIMER_LATENESS_GRACE_MS + 1)).toBe(true)
    expect(missed(5_000, { clockStartedAtMs: slot.getTime() + 1 })).toBe(true)
    expect(missed(5_000, { clockStartedAtMs: slot.getTime() })).toBe(false)
  })

  it("counts lateness from the end of the jitter window", () => {
    const jittered = { jitterMs: 300_000, clockStartedAtMs: slot.getTime() + 60_000 }
    expect(missed(300_000, jittered)).toBe(false)
    expect(missed(300_000 + TIMER_LATENESS_GRACE_MS + 1, jittered)).toBe(true)
  })

  it("treats a slot whose successor has run out too as a backlog", () => {
    const nextSlot = new Date(slot.getTime() + 10_000)
    expect(missed(9_999, { nextSlot })).toBe(false)
    expect(missed(10_000, { nextSlot })).toBe(true)
    expect(missed(10_000, { nextSlot, jitterMs: 5_000 })).toBe(false)
  })
})

describe("condition monitoring helpers", () => {
  it("strips volatile timing/ID keys when computing output digest", () => {
    const first = computeOutputDigest({
      status: "ok",
      price: 42,
      timestamp: 1000,
      durationMs: 120,
      nested: { runId: "r1", count: 3 },
    })
    const second = computeOutputDigest({
      price: 42,
      status: "ok",
      timestamp: 9999,
      durationMs: 540,
      nested: { count: 3, runId: "r2" },
    })
    const changed = computeOutputDigest({ status: "ok", price: 43 })
    expect(first.digest).toBe(second.digest)
    expect(changed.digest).not.toBe(first.digest)
  })

  it("matches substring and /regex/flags stop condition patterns safely", () => {
    expect(matchesStopConditionPattern("Release v2.0 is READY", "ready")).toBe(true)
    expect(matchesStopConditionPattern("Price: $19.99", "/\\$1[0-9]\\./")).toBe(true)
    expect(matchesStopConditionPattern("Price: $29.99", "/\\$1[0-9]\\./")).toBe(false)
    expect(matchesStopConditionPattern("aaaa", "/(a+)+/")).toBe(false)
    // Malformed regex falls back gracefully instead of throwing
    expect(matchesStopConditionPattern("contains /[unclosed/", "/[unclosed/")).toBe(true)
  })

  it("suppresses unchanged completion alerts under notifyOnlyOnChange", () => {
    const task = makeTask({
      notification: {
        onStart: false,
        onComplete: true,
        onError: true,
        notifyOnlyOnChange: true,
      },
    })
    const first = evaluateMonitorOutcome({
      task,
      output: { summary: "In stock: 0", timestamp: 1 },
      now: new Date(1000),
    })
    expect(first.changed).toBe(true)
    expect(first.shouldNotify).toBe(true)

    const second = evaluateMonitorOutcome({
      task: { ...task, monitorState: first.nextMonitorState },
      output: { summary: "In stock: 0", timestamp: 2 },
      now: new Date(2000),
    })
    expect(second.changed).toBe(false)
    expect(second.shouldNotify).toBe(false)
    expect(second.nextMonitorState.lastChangedAt).toBe(1000)

    const third = evaluateMonitorOutcome({
      task: { ...task, monitorState: second.nextMonitorState },
      output: { summary: "In stock: 5", timestamp: 3 },
      now: new Date(3000),
    })
    expect(third.changed).toBe(true)
    expect(third.shouldNotify).toBe(true)
    expect(third.nextMonitorState.lastChangedAt).toBe(3000)
  })

  it("evaluates output-matches, output-changed, and on-success stop conditions with matchCount", () => {
    const matchTask = makeTask({
      notification: { onStart: false, onComplete: true, onError: true, notifyOnlyOnChange: true },
      config: {
        ...baseConfig,
        stopCondition: { mode: "output-matches", pattern: "/available/i", matchCount: 2 },
      },
    })
    const m1 = evaluateMonitorOutcome({ task: matchTask, output: { summary: "Available now" } })
    expect(m1.stopTriggered).toBe(false)
    expect(m1.nextMonitorState.stopConditionMatches).toBe(1)

    // Same output on 2nd run: unchanged, yet stopTriggered forces notification!
    const m2 = evaluateMonitorOutcome({
      task: { ...matchTask, monitorState: m1.nextMonitorState },
      output: { summary: "Available now" },
    })
    expect(m2.changed).toBe(false)
    expect(m2.stopTriggered).toBe(true)
    expect(m2.shouldNotify).toBe(true)

    // output-changed waits for a baseline first, then stops on the first real change
    const changeTask = makeTask({
      config: { ...baseConfig, stopCondition: { mode: "output-changed" } },
    })
    const c1 = evaluateMonitorOutcome({ task: changeTask, output: { value: "A" } })
    expect(c1.stopTriggered).toBe(false)
    const c2 = evaluateMonitorOutcome({
      task: { ...changeTask, monitorState: c1.nextMonitorState },
      output: { value: "B" },
    })
    expect(c2.stopTriggered).toBe(true)

    // on-success counts successful runs
    const successTask = makeTask({
      config: { ...baseConfig, stopCondition: { mode: "on-success", matchCount: 1 } },
    })
    expect(evaluateMonitorOutcome({ task: successTask, output: {} }).stopTriggered).toBe(true)
  })
})

it("T001 imports the definition without control over the source host", () => {
  const definition = { id: "task", name: "review", payload: { prompt: "keep me" } }
  const row = {
    ...definition,
    owner: "host",
    promotion: "timer",
    contactLease: "lease",
    provenance: "migration",
  }
  expect(withoutHostPlacement(row)).toEqual(definition)
  expect(row.owner).toBe("host")
})

describe("T005 T083 manual run recovery", () => {
  it("keeps the live peer's charge and releases only the expired admission once", () => {
    const live = new Set(["live"])
    const current = reconcileManualCharges(
      { runCount: 3, pendingManualCharges: ["live", "expired"] },
      live
    )
    expect(current).toEqual({ runCount: 2, pendingManualCharges: ["live"] })
    expect(reconcileManualCharges(current, live)).toEqual(current)
  })

  it.each([
    [1, ["held"], 0],
    [2, ["held", "held"], 1],
    [0, ["orphan"], 0],
    [3, undefined, 3],
  ] as const)(
    "releases only distinct holds on restore from %i",
    (runCount, pendingManualCharges, expected) => {
      expect(reconcileManualCharges({ runCount, pendingManualCharges })).toEqual({
        runCount: expected,
        pendingManualCharges: undefined,
      })
    }
  )
})

it.each(["run-now", "remote"] as const)(
  "T130 only a reviewed %s request may exceed its run limit",
  (source) => {
    const task = makeTask({ config: { ...baseConfig, maxRuns: 1 } })
    expect(startBudget({ task }, source, 0)).toBe("reserve")
    expect(startBudget({ task }, source, 1)).toBe("exhausted")
    expect(startBudget({ task, overLimitApproved: true }, source, 1)).toBe("reserve")
    expect(startBudget({ task, overLimitApproved: true }, "event", 1)).toBe("exhausted")
    expect(startBudget({ task, reserved: true }, "retry", 1)).toBe("uncharged")
  }
)
