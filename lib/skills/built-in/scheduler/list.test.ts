/** @jest-environment jsdom */
/**
 * `schedule.list`. The tool every other skill in the family depends on, since
 * they all take a task id and there was previously no way to obtain one.
 */

const getFilteredTasks = jest.fn()
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    pinned: () => ({ getFilteredTasks: (...args: unknown[]) => getFilteredTasks(...args) }),
  },
}))

const authorizeTaskWrite = jest.fn()
const loadSchedulerPolicy = jest.fn(async () => ({ agentToolsEnabled: true }))
jest.mock("@/lib/scheduler/write-authority", () => ({
  assertAgentMayRead: () =>
    jest.requireActual("@/lib/scheduler/write-authority").assertAgentMayRead({
      loadPolicy: loadSchedulerPolicy,
    }),
  authorizeTaskWrite: (...args: unknown[]) => authorizeTaskWrite(...(args as [])),
  verdictNeedsConfirmation: (v: { allowed?: boolean; requiresConfirmation?: boolean }) =>
    Boolean(v?.allowed && v?.requiresConfirmation),
}))

import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkill, BuiltInSkillContext } from "../types"
import "./index"

const registry = getSharedBuiltInSkillRegistry()
const ctx = { sessionId: "sess-1" } as BuiltInSkillContext

function skill(id: string): BuiltInSkill {
  const found = registry.list().find((entry) => entry.id === id)
  if (!found) throw new Error(`skill not registered: ${id}`)
  return found
}

function run(id: string, args: unknown): Promise<unknown> {
  return skill(id).execute(args as never, ctx)
}

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    name: "Morning digest",
    type: "chat",
    status: "active",
    trigger: { type: "cron", cronExpression: "0 9 * * *" },
    runCount: 3,
    successCount: 2,
    failureCount: 1,
    createdBy: { kind: "agent", sessionId: "sess-1" },
    createdAt: new Date("2026-09-01T00:00:00Z"),
    updatedAt: new Date("2026-09-01T00:00:00Z"),
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  authorizeTaskWrite.mockResolvedValue({ allowed: true })
  getFilteredTasks.mockResolvedValue([])
})

describe("schedule.list", () => {
  it("withholds a result cancelled while tasks were loading", async () => {
    const controller = new AbortController()
    getFilteredTasks.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled"))
      return [task()]
    })
    await expect(
      skill("schedule.list").execute({ limit: 25 } as never, { ...ctx, signal: controller.signal })
    ).rejects.toThrow("cancelled")
  })

  it("T066 ranks visible runs before paused or exhausted cursors before applying the limit", async () => {
    const nextRunAt = new Date("2030-04-20T08:00:00Z")
    getFilteredTasks.mockResolvedValue([
      task({ id: "paused", status: "paused", nextRunAt }),
      task({ id: "spent", config: { maxRuns: 3 }, nextRunAt }),
      task({ id: "ended", endAt: nextRunAt, nextRunAt }),
      task({ id: "active", nextRunAt: new Date("2030-04-20T09:00:00Z") }),
    ])
    expect(await run("schedule.list", { limit: 1 })).toMatchObject({
      total: 4,
      tasks: [{ id: "active", nextRunAt: "2030-04-20T09:00:00.000Z" }],
    })
  })

  it("T066 keeps a distant one-off ahead of stale and excluded cursors", async () => {
    const runAt = new Date(Date.now() + 800 * 86_400_000)
    const blocked = new Date(Date.now() + 86_400_000)
    getFilteredTasks.mockResolvedValue([
      task({ id: "old", nextRunAt: new Date(1) }),
      task({
        id: "excluded",
        nextRunAt: blocked,
        trigger: {
          type: "interval",
          intervalMs: 60_000,
          timezone: "UTC",
          excludedDates: [blocked.toISOString().slice(0, 10)],
        },
      }),
      task({ id: "far", nextRunAt: runAt, trigger: { type: "once", runAt } }),
    ])
    expect(await run("schedule.list", { limit: 1 })).toMatchObject({
      tasks: [{ id: "far", nextRunAt: runAt.toISOString() }],
    })
  })

  it("orders by soonest next run, putting unscheduled ones last", async () => {
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-01T00:00:00Z"))
    try {
      getFilteredTasks.mockResolvedValue([
        task({ id: "later", nextRunAt: new Date("2026-09-05T00:00:00Z") }),
        task({ id: "never" }),
        task({ id: "sooner", nextRunAt: new Date("2026-09-02T00:00:00Z") }),
      ])
      const result = (await run("schedule.list", { limit: 25 })) as { tasks: Array<{ id: string }> }
      expect(result.tasks.map((t) => t.id)).toEqual(["sooner", "later", "never"])
    } finally {
      clock.mockRestore()
    }
  })

  it("leaves the filters to the indexed read instead of reading every task", async () => {
    getFilteredTasks.mockResolvedValue([task({ id: "a" })])
    await expect(
      run("schedule.list", { status: "paused", type: "chat", search: " dig ", limit: 25 })
    ).resolves.toMatchObject({ total: 1, tasks: [{ id: "a" }] })
    await run("schedule.list", { limit: 25 })
    expect(getFilteredTasks.mock.calls).toEqual([
      [{ statuses: ["paused"], types: ["chat"], search: "dig" }],
      [{ search: undefined }],
    ])
  })

  it("pages through 101 tasks of one name without a gap or a repeat", async () => {
    const start = Date.parse("2026-09-01T00:00:00Z")
    const clock = jest.spyOn(Date, "now").mockReturnValue(start)
    // Three tasks share each time, and every fourth one has no next run.
    const tasks = Array.from({ length: 101 }, (_, i) =>
      task({
        id: `task:${i}`,
        ...(i % 4 && { nextRunAt: new Date(start + 60_000 * (1 + Math.floor(i / 3))) }),
      })
    )
    // The order of the rows is not the database's promise.
    getFilteredTasks.mockImplementation(async () => [...tasks.reverse()])
    type Page = { total: number; tasks: Array<{ id: string }>; nextCursor?: string }
    const list = (args: object) => run("schedule.list", args) as Promise<Page>
    try {
      const whole = [
        ...(await list({ limit: 100 })).tasks,
        ...(await list({ limit: 100, cursor: (await list({ limit: 100 })).nextCursor })).tasks,
      ].map((row) => row.id)
      expect(new Set(whole).size).toBe(101)

      const seen: string[] = []
      let cursor: string | undefined
      do {
        const page = await list({ limit: 7, cursor })
        expect(page.total).toBe(101)
        seen.push(...page.tasks.map((row) => row.id))
        cursor = page.nextCursor
        // Slots pass while the pages are read.
        clock.mockReturnValue(Date.now() + 90_000)
      } while (cursor)
      expect(seen).toEqual(whole)
    } finally {
      clock.mockRestore()
    }
  })

  it("gives no cursor with the last page, and refuses one it never gave", async () => {
    getFilteredTasks.mockResolvedValue([task({ id: "a" }), task({ id: "b" })])
    expect(await run("schedule.list", { limit: 2 })).not.toHaveProperty("nextCursor")
    await expect(run("schedule.list", { limit: 2, cursor: "2" })).rejects.toThrow(/Unknown cursor/)
  })

  it("reports the true total alongside the truncated page", async () => {
    getFilteredTasks.mockResolvedValue(Array.from({ length: 5 }, (_, i) => task({ id: `t${i}` })))
    const result = (await run("schedule.list", { limit: 2 })) as {
      total: number
      returned: number
    }
    expect(result).toMatchObject({ total: 5, returned: 2 })
  })

  it("is a read, so it never touches the policy gate", async () => {
    await run("schedule.list", { limit: 25 })
    expect(authorizeTaskWrite).not.toHaveBeenCalled()
  })
})

describe("schedule.list · agent access", () => {
  it("refuses to read the schedule once agents may not manage it", async () => {
    loadSchedulerPolicy.mockResolvedValueOnce({ agentToolsEnabled: false })
    await expect(
      getSharedBuiltInSkillRegistry()
        .list()
        .find((entry) => entry.id === "schedule.list")!
        .execute({ limit: 20 } as never, { sessionId: "sess-1" } as BuiltInSkillContext)
    ).rejects.toThrow(/not allowed to manage your schedule/)
    expect(getFilteredTasks).not.toHaveBeenCalled()
  })
})
