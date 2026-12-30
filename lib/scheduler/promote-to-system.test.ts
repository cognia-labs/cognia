/**
 * Tests for Promote-to-System utility
 */

// cognia-next uses the global jest setup, so we import nothing from
// `@jest/globals` (Cognia ships that as a dev dep; we don't).
import {
  buildPromotionWakeUrl,
  generatePromotionToken,
  matchesPromotionAction,
  sameMirrorIdentity,
  promoteToSystemTask,
  promotionRoundingMs,
  promotedAppTaskId,
  promotionTokenMatches,
  PROMOTED_TASK_TAG,
} from "./promote-to-system"
import { getNextCronTimes } from "./cron-parser"
import dialect from "@/test-fixtures/scheduler/cron-dialect.json"
import type { ScheduledTask } from "@/types/scheduler"

function createMockTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "test-task-1",
    name: "Test Task",
    type: "script",
    trigger: { type: "cron", cronExpression: "0 9 * * *" },
    config: {
      timeout: 300000,
      maxRetries: 3,
      retryDelay: 5000,
      runMissedOnStartup: false,
      allowConcurrent: false,
    },
    notification: { onStart: false, onComplete: true, onError: true },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

describe("promoteToSystemTask", () => {
  it.each(dialect.systemWeekdays)(
    "maps the app weekday field $field to the shared native days",
    ({ field, days }) => {
      const cronExpression = "0 9 * * " + field
      const task = createMockTask({ trigger: { type: "cron", cronExpression } })
      const dates = getNextCronTimes(cronExpression, 20, new Date(dialect.anchorUtc), "UTC")
      expect([...new Set(dates.map((date) => date.getUTCDay()))].sort()).toEqual(days)
      for (const platform of ["linux", "windows"] as const) {
        expect(promoteToSystemTask(task, platform).input?.trigger).toMatchObject({
          type: "cron",
          expression: cronExpression,
        })
      }
    }
  )

  it.each(["windows", "linux", "macos"] as const)(
    "anchors %s at the persisted first interval, even on a paused task",
    (platform) => {
      const nextRunAt = new Date("2027-01-01T09:00:00Z")
      const task = createMockTask({
        trigger: { type: "interval", intervalMs: 3600000 },
        createdAt: new Date("2027-01-01T08:00:00Z"),
        nextRunAt,
      })
      for (const status of ["active", "paused"] as const) {
        const input = promoteToSystemTask({ ...task, status }, platform).input
        expect(input?.trigger).toEqual({
          type: "interval",
          seconds: 3600,
          start_at: nextRunAt.toISOString(),
        })
        expect(input?.enabled).toBe(status === "active")
      }
    }
  )

  it("reports the same wake rounding as the platform adapters", () => {
    const start = new Date("2027-01-01T09:00:35.100Z")
    const task = createMockTask({
      nextRunAt: start,
      trigger: { type: "interval", intervalMs: 3600000 },
    })
    expect(promotionRoundingMs(task, "windows")).toBe(900)
    expect(promotionRoundingMs(task, "linux")).toBe(0)
    task.trigger = { type: "once", runAt: start }
    expect(promotionRoundingMs(task, "windows")).toBe(900)
    expect(promotionRoundingMs(task, "linux")).toBe(900)
    expect(promotionRoundingMs(task, "macos")).toBe(24900)
    task.trigger = { type: "cron", cronExpression: "0 9 * * *" }
    expect(promotionRoundingMs(task, "windows")).toBe(0)
  })

  it.each([
    ["macos", 59_900],
    ["windows", 900],
    ["linux", 900],
  ] as const)("T089 checks a one-shot window against %s wake precision", (platform, delay) => {
    const task = createMockTask({
      trigger: { type: "once", runAt: new Date("2027-01-01T09:00:00.100Z") },
    })
    task.config.catchupWindowMs = 500
    expect(promoteToSystemTask(task, platform)).toMatchObject({
      promotable: false,
      reason: expect.stringContaining(String(delay) + " ms"),
    })
    task.config.catchupWindowMs = delay
    expect(promoteToSystemTask(task, platform).promotable).toBe(true)
  })

  it("compares the native interval boundary with the exact catch-up window", () => {
    const task = createMockTask({
      nextRunAt: new Date("2027-01-01T09:00:00.100Z"),
      trigger: { type: "interval", intervalMs: 3_600_000 },
    })
    task.config.catchupWindowMs = 500
    const windows = promoteToSystemTask(task, "windows")
    expect(windows.promotable).toBe(false)
    expect(windows.reason).toMatch(/900 ms.*500 ms/)
    expect(promoteToSystemTask(task, "linux").input?.trigger).toMatchObject({
      type: "interval",
      seconds: 3600,
      start_at: "2027-01-01T09:00:00.100Z",
    })
    expect(promoteToSystemTask(task, "macos").promotable).toBe(false)
    task.config.catchupWindowMs = 900
    expect(promoteToSystemTask(task, "windows").promotable).toBe(true)
    task.config.catchupWindowMs = 0
    expect(promoteToSystemTask(task, "windows").promotable).toBe(true)
    task.config.catchupWindowMs = 1
    task.nextRunAt = new Date("2027-01-01T09:00:00Z")
    for (const platform of ["windows", "macos", "linux"] as const) {
      expect(promoteToSystemTask(task, platform).promotable).toBe(true)
    }
  })

  it("declines intervals that cannot be aligned on the platform calendar", () => {
    const task = createMockTask({
      trigger: { type: "interval", intervalMs: 420000 },
      nextRunAt: new Date("2027-01-01T09:07:00Z"),
    })
    expect(promoteToSystemTask(task, "windows").promotable).toBe(true)
    expect(promoteToSystemTask(task, "linux").promotable).toBe(false)
    expect(promoteToSystemTask(task, "macos").promotable).toBe(false)
    task.trigger.intervalMs = 3600000
    task.nextRunAt = new Date("2027-01-01T09:00:15Z")
    expect(promoteToSystemTask(task, "macos").promotable).toBe(false)
  })

  describe("promotable tasks (wake + delegate)", () => {
    it("promotes a script task with cron trigger into an open_url wake action", () => {
      const task = createMockTask({
        type: "script",
        payload: { language: "python", code: 'print("hello")' },
      })
      const result = promoteToSystemTask(task, "linux", { token: "tok-1" })

      expect(result.promotable).toBe(true)
      expect(result.token).toBe("tok-1")
      expect(result.input).toBeDefined()
      expect(result.input?.action).toEqual({
        type: "open_url",
        url: "cognia://scheduler/task/test-task-1?run=tok-1",
      })
      expect(result.input?.trigger.type).toBe("cron")
      expect(result.input?.name).toContain("Cognia:")
      expect(result.input?.run_level).toBe("user")
      expect(result.input?.tags).toContain(PROMOTED_TASK_TAG)
      expect(result.input?.tags).toContain("cognia-task:test-task-1")
    })

    it.each([
      "workflow",
      "backup",
      "agent",
      "chat",
      "test",
      "custom",
      "plugin",
      "im-push",
    ] as const)("promotes %s tasks with the same wake action (no per-type CLI mapping)", (type) => {
      const task = createMockTask({
        type,
        trigger: { type: "interval", intervalMs: 3600000 },
        payload: undefined,
      })
      const result = promoteToSystemTask(task, "linux", { token: "t" })
      expect(result.promotable).toBe(true)
      expect(result.input?.action.type).toBe("open_url")
      expect(result.input?.trigger).toEqual({
        type: "interval",
        seconds: 3600,
        start_at: new Date(task.createdAt.getTime() + 3600000).toISOString(),
      })
    })

    it("mints a fresh token per promotion when none is supplied", () => {
      const a = promoteToSystemTask(createMockTask(), "linux")
      const b = promoteToSystemTask(createMockTask(), "linux")
      expect(a.token).toBeDefined()
      expect(b.token).toBeDefined()
      expect(a.token).not.toBe(b.token)
      expect(a.input?.action.type === "open_url" && a.input.action.url).toBe(
        buildPromotionWakeUrl("test-task-1", a.token!)
      )
    })

    it("should map interval trigger correctly", () => {
      const task = createMockTask({
        trigger: { type: "interval", intervalMs: 3600000 },
      })
      const result = promoteToSystemTask(task, "linux", { token: "t" })

      expect(result.promotable).toBe(true)
      expect(result.input?.trigger.type).toBe("interval")
      if (result.input?.trigger.type === "interval") {
        expect(result.input.trigger.seconds).toBe(3600)
      }
    })

    it("should map once trigger correctly", () => {
      const runAt = new Date("2026-08-17T09:00:00Z")
      const task = createMockTask({ trigger: { type: "once", runAt } })
      const result = promoteToSystemTask(task, "linux", { token: "t" })

      expect(result.promotable).toBe(true)
      expect(result.input?.trigger).toEqual({ type: "once", run_at: runAt.toISOString() })
    })
  })

  it("installs a paused mirror disabled and retains its app identity independently of display name", () => {
    const task = createMockTask({ id: "t-1", name: "每日报告", status: "paused" })
    const input = promoteToSystemTask(task, "linux", { token: "t" }).input!
    expect(input.enabled).toBe(false)
    expect(promotedAppTaskId({ tags: input.tags! })).toBe("t-1")
    expect(promotedAppTaskId({ tags: ["cognia-task:t-1"] })).toBeUndefined()
    expect(promotedAppTaskId({ tags: [PROMOTED_TASK_TAG] })).toBeUndefined()
    expect(promoteToSystemTask({ ...task, status: "active" }, "linux").input?.enabled).toBe(true)
  })

  it("preserves Linux IANA timezone and refuses unsupported local-only translation", () => {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone
    const foreign = local === "America/New_York" ? "Asia/Tokyo" : "America/New_York"
    const at = (timezone: string) =>
      createMockTask({ trigger: { type: "cron", cronExpression: "0 9 * * *", timezone } })
    expect(promoteToSystemTask(at(foreign), "linux").input?.trigger).toMatchObject({
      timezone: foreign,
    })
    expect(promoteToSystemTask(at("bad-zone"), "linux").reason).toMatch(/timezone/i)
    for (const platform of ["macos", "windows"] as const) {
      expect(promoteToSystemTask(at(local), platform).promotable).toBe(true)
      expect(promoteToSystemTask(at(foreign), platform).reason).toMatch(/timezone/i)
    }
  })

  it("does not silently round intervals, drop jitter or change the hourly phase", () => {
    for (const platform of ["windows", "macos", "linux"] as const) {
      expect(
        promoteToSystemTask(
          createMockTask({ trigger: { type: "interval", intervalMs: 1500 } }),
          platform
        ).reason
      ).toMatch(/second/i)
      expect(
        promoteToSystemTask(
          createMockTask({
            trigger: { type: "cron", cronExpression: "0 9 * * *", jitterMs: 1000 },
          }),
          platform
        ).reason
      ).toMatch(/jitter/i)
    }
    expect(
      promoteToSystemTask(
        createMockTask({ trigger: { type: "interval", intervalMs: 90000 } }),
        "windows"
      ).reason
    ).toMatch(/minute/i)
    expect(
      promoteToSystemTask(
        createMockTask({ trigger: { type: "cron", cronExpression: "*/7 * * * *" } }),
        "windows"
      ).reason
    ).toMatch(/phase/i)
  })

  describe("wake-up token helpers", () => {
    it("generates a 43-char base64url token from 32 random bytes", () => {
      const token = generatePromotionToken((bytes) => bytes.fill(255))
      // 32 × 0xff → 42 "_" plus a final "8" (last sextet is 111100), no padding.
      expect(token).toBe(`${"_".repeat(42)}8`)
      expect(token).toHaveLength(43)
      expect(token).not.toMatch(/[+/=]/)
      const zero = generatePromotionToken((bytes) => bytes.fill(0))
      expect(zero).toBe("A".repeat(43))
    })

    it("compares tokens strictly", () => {
      expect(promotionTokenMatches("abc", "abc")).toBe(true)
      expect(promotionTokenMatches("abc", "abd")).toBe(false)
      expect(promotionTokenMatches("abc", "ab")).toBe(false)
      expect(promotionTokenMatches(undefined, "abc")).toBe(false)
      expect(promotionTokenMatches("abc", undefined)).toBe(false)
    })

    it("URL-encodes ids and tokens in the wake link", () => {
      expect(buildPromotionWakeUrl("a b", "x/y")).toBe("cognia://scheduler/task/a%20b?run=x%2Fy")
    })
  })

  describe("non-promotable tasks", () => {
    it("rejects deprecated task types", () => {
      for (const type of ["sync", "ai-generation"] as const) {
        const result = promoteToSystemTask(createMockTask({ type }), "linux")
        expect(result.promotable).toBe(false)
        expect(result.reason).toContain("deprecated")
      }
    })

    it("should reject event trigger type", () => {
      const task = createMockTask({
        type: "script",
        trigger: { type: "event", eventType: "backup:completed" },
      })
      const result = promoteToSystemTask(task, "linux")

      expect(result.promotable).toBe(false)
      expect(result.reason).toContain("event")
    })
  })

  describe("cron grammar guard", () => {
    it("promotes a fixed-value 5-field cron", () => {
      const task = createMockTask({
        trigger: { type: "cron", cronExpression: "0 9 * * 1" },
        payload: { language: "bash", code: "echo hi" },
      })
      expect(promoteToSystemTask(task).promotable).toBe(true)
    })

    it.each([
      ["*/15 * * * *", /step|\/15/i],
      ["0 9 * * 1-5", /range|1-5/i],
      ["0 9 * * 1,3,5", /list|1,3,5/i],
    ])("rejects cron syntax launchd cannot represent: %s", (cronExpression, reason) => {
      const task = createMockTask({ trigger: { type: "cron", cronExpression } })
      const result = promoteToSystemTask(task, "macos")

      expect(result.promotable).toBe(false)
      expect(result.reason).toMatch(reason)
    })

    it("keeps step, range, and list cron available to non-launchd backends", () => {
      for (const cronExpression of ["*/15 * * * *", "0 9 * * 1-5", "0 9 * * 1,3,5"]) {
        const task = createMockTask({ trigger: { type: "cron", cronExpression } })
        expect(promoteToSystemTask(task, "windows").promotable).toBe(true)
        expect(promoteToSystemTask(task, "linux").promotable).toBe(true)
      }
    })

    it("keeps named months distinct from last-day modifiers", () => {
      const task = createMockTask({ trigger: { type: "cron", cronExpression: "0 9 1 JUL *" } })
      expect(promoteToSystemTask(task, "linux").input?.trigger).toMatchObject({
        expression: "0 9 1 JUL *",
      })
      expect(promoteToSystemTask(task, "windows").input?.trigger).toMatchObject({
        expression: "0 9 1 JUL *",
      })
      expect(promoteToSystemTask(task, "macos").promotable).toBe(false)
    })

    it("checks the same Windows interval ceiling as the native scheduler", () => {
      const every = (days: number) =>
        promoteToSystemTask(
          createMockTask({ trigger: { type: "interval", intervalMs: days * 86400000 } }),
          "windows"
        )
      expect(every(31).promotable).toBe(true)
      expect(every(32).promotable).toBe(false)
    })

    it("rejects seconds-level (6-field) cron", () => {
      const task = createMockTask({
        trigger: { type: "cron", cronExpression: "*/30 0 9 * * *" },
      })
      const result = promoteToSystemTask(task)
      expect(result.promotable).toBe(false)
      expect(result.reason).toMatch(/6-field|seconds/i)
    })

    it("rejects the last-day (L) modifier", () => {
      const task = createMockTask({
        trigger: { type: "cron", cronExpression: "0 0 L * *" },
      })
      const result = promoteToSystemTask(task)
      expect(result.promotable).toBe(false)
      expect(result.reason).toMatch(/L |modifier/i)
    })

    it("rejects the nth-weekday (#) modifier", () => {
      const task = createMockTask({
        trigger: { type: "cron", cronExpression: "0 0 * * 5#2" },
      })
      const result = promoteToSystemTask(task)
      expect(result.promotable).toBe(false)
      expect(result.reason).toMatch(/#|modifier/i)
    })

    it("rejects predefined macros", () => {
      const task = createMockTask({
        trigger: { type: "cron", cronExpression: "@daily" },
      })
      const result = promoteToSystemTask(task)
      expect(result.promotable).toBe(false)
      expect(result.reason).toMatch(/macro/i)
    })

    it("rejects an invalid cron expression", () => {
      const task = createMockTask({
        trigger: { type: "cron", cronExpression: "99 99 * * *" },
      })
      const result = promoteToSystemTask(task)
      expect(result.promotable).toBe(false)
      expect(result.reason).toMatch(/invalid/i)
    })
  })

  describe("edge cases", () => {
    it("should handle missing payload", () => {
      const task = createMockTask({ payload: undefined })
      const result = promoteToSystemTask(task, "linux")

      expect(result.promotable).toBe(true)
      expect(result.input?.action.type).toBe("open_url")
    })

    it("should preserve task tags", () => {
      const task = createMockTask({ tags: ["important", "daily"] })
      const result = promoteToSystemTask(task, "linux")

      expect(result.input?.tags).toContain("important")
      expect(result.input?.tags).toContain("daily")
      expect(result.input?.tags).toContain("cognia-promoted")
    })
  })
})

it("T080 validates both the task and the wake token of each OS mirror action", () => {
  const url = buildPromotionWakeUrl("a task", "version")
  const command = { type: "run_command" as const, command: "open", args: [url] }
  expect(matchesPromotionAction("a task", "version", { type: "open_url", url })).toBe(true)
  expect(matchesPromotionAction("a task", "version", command)).toBe(true)
  expect(matchesPromotionAction("different", "version", command)).toBe(false)
  expect(matchesPromotionAction("a task", "expired", command)).toBe(false)
  expect(
    matchesPromotionAction("a task", "version", { type: "open_url", url: "https://example.org" })
  ).toBe(false)
})

it("T080 separates the native definition from a reusable OS name and wake action", () => {
  const first = { systemTaskId: "mirror", token: "url", registrationIdentity: "daily" }
  expect(sameMirrorIdentity(first, { ...first })).toBe(true)
  expect(sameMirrorIdentity(first, { ...first, registrationIdentity: "monthly" })).toBe(false)
  expect(sameMirrorIdentity(first, { systemTaskId: "mirror", token: "url" })).toBe(false)
  expect(sameMirrorIdentity(undefined, undefined)).toBe(true)
})
