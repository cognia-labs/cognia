/** @jest-environment jsdom */

const scheduler = {
  getAllTasks: jest.fn(),
  getTask: jest.fn(),
  getTaskExecutions: jest.fn(),
  createTask: jest.fn(),
  updateTask: jest.fn(),
  deleteTask: jest.fn(),
  pauseTask: jest.fn(),
  resumeTask: jest.fn(),
  runTaskNow: jest.fn(),
}
jest.mock("@/lib/scheduler/task-scheduler", () => ({ getTaskScheduler: () => scheduler }))

const mockGetSettings = jest.fn(() => ({ settings: { language: "en" } }))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => mockGetSettings() },
}))

const authorizeTaskWrite = jest.fn()
const loadSchedulerPolicy = jest.fn(async () => ({ agentToolsEnabled: true }))
jest.mock("@/lib/scheduler/write-authority", () => ({
  loadSchedulerPolicy: () => loadSchedulerPolicy(),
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
  mockGetSettings.mockReturnValue({ settings: { language: "en" } })
  authorizeTaskWrite.mockResolvedValue({ allowed: true })
  scheduler.getTask.mockResolvedValue(task())
  scheduler.getAllTasks.mockResolvedValue([])
  scheduler.getTaskExecutions.mockResolvedValue([])
})

describe("schedule.run_now", () => {
  it.each(["run_now", "create", "update", "set_status", "cancel_run", "stop_process", "delete"])(
    "T130 keeps two concurrent schedule.%s requests independent at the same millisecond",
    (method) => {
      const now = jest.spyOn(Date, "now").mockReturnValue(1_935_118_800_000)
      try {
        const card = skill("schedule." + method).hitlSurface!
        const args = {
          taskId: "same",
          name: "Digest",
          type: "chat",
          payload: { prompt: "local" },
          trigger: { type: "interval", intervalMs: 60_000 },
          status: "paused",
          runId: "run",
          kind: "job",
          processId: "job",
        }
        const first = card(args)
        const second = card(args)
        expect(first.rootId).not.toEqual(second.rootId)
        expect(first.components[first.rootId]).toBeDefined()
        expect(second.components[second.rootId]).toBeDefined()
      } finally {
        now.mockRestore()
      }
    }
  )

  it("explains the run limit in both tool descriptions", () => {
    const description = skill("schedule.run_now").description
    expect(description.en).toMatch(/counts toward the total, even if it fails/i)
    expect(description.en).toMatch(/last allowed run.*expires/i)
    expect(description.en).toMatch(/does not restart automatic scheduling/i)
    expect(description["zh-CN"]).toContain("失败也计入")
    expect(description["zh-CN"]).toMatch(/最后一次.*过期/)
    expect(description["zh-CN"]).toContain("不会恢复自动调度")
  })

  it("names the target and explains the effect before confirming a single manual run", () => {
    const surface = skill("schedule.run_now").hitlSurface!({ taskId: "daily-digest" })
    expect(surface.components.summary).toMatchObject({
      text: expect.stringMatching(/daily-digest.*counts toward the total, even if it fails/i),
    })
    expect(surface.dataModel).toMatchObject({
      summary: expect.stringMatching(
        /last allowed run.*expires.*does not restart automatic scheduling.*set a new run time/i
      ),
    })
    expect(surface.components.btn_confirm).toMatchObject({ text: "Run once", action: "approve" })
    expect(scheduler.getTask).not.toHaveBeenCalled()
    expect(mockGetSettings).not.toHaveBeenCalled()
  })

  it("delegates to the scheduler with the reviewed revision and manual trigger source", async () => {
    scheduler.runTaskNow.mockResolvedValue({
      id: "run-9",
      status: "completed",
      startedAt: new Date("2026-09-03T10:00:00Z"),
      retryAttempt: 0,
      logs: [],
    })
    const result = (await run("schedule.run_now", { taskId: "task-1" })) as { runId: string }
    // The trigger source is what lets the history distinguish a manual run
    // from one the clock started, which is the whole point of running it here.
    expect(scheduler.runTaskNow).toHaveBeenCalledWith("task-1", {
      triggerSource: "run-now",
      expectedManualException: null,
      expectedNextRunAt: null,
      expectedUpdatedAt: task().updatedAt.toISOString(),
      expectedCreatedAt: task().createdAt.toISOString(),
      expectedDefinitionRevision: null,
    })
    expect(scheduler.updateTask).not.toHaveBeenCalled()
    expect(result.runId).toBe("run-9")
  })

  it("asks the policy first, because it causes the task's effects", async () => {
    authorizeTaskWrite.mockResolvedValue({
      allowed: false,
      reason: "quota-exceeded",
      message: "limit reached",
    })
    await expect(run("schedule.run_now", { taskId: "task-1" })).rejects.toThrow("limit reached")
    expect(scheduler.runTaskNow).not.toHaveBeenCalled()
  })

  it("carries the terminal reason back when the run fails", async () => {
    scheduler.runTaskNow.mockResolvedValue({
      id: "run-9",
      status: "failed",
      startedAt: new Date("2026-09-03T10:00:00Z"),
      terminalReason: "unsupported-on-host",
      error: "needs the desktop shell",
      retryAttempt: 0,
      logs: [],
    })
    const result = (await run("schedule.run_now", { taskId: "task-1" })) as {
      terminalReason?: string
    }
    expect(result.terminalReason).toBe("unsupported-on-host")
  })

  it("says so when the scheduler did not start it at all", async () => {
    scheduler.runTaskNow.mockResolvedValue(null)
    await expect(run("schedule.run_now", { taskId: "task-1" })).rejects.toThrow(/task-1/)
  })
})

describe("schedule.run_now · preflight", () => {
  const runNow = () =>
    getSharedBuiltInSkillRegistry()
      .list()
      .find((entry) => entry.id === "schedule.run_now")!

  const args = { taskId: "task-1" }
  const reviewCtx = { ...ctx, humanConfirmed: true }
  const imCtx: BuiltInSkillContext = {
    ...reviewCtx,
    imBinding: { adapterId: "lark-1", platform: "lark", conversationKey: "lark:lark-1:oc_x" },
  }

  it("T130 binds a manual approval to the selected next occurrence", async () => {
    scheduler.getTask
      .mockResolvedValueOnce(task({ nextRunAt: new Date("2030-04-01T09:00:00Z") }))
      .mockResolvedValueOnce(task({ nextRunAt: new Date("2030-04-02T09:00:00Z") }))
    const review = await runNow().preflight!(args, reviewCtx)
    await expect(
      runNow().execute(args, { ...reviewCtx, confirmationTarget: review?.confirmationTarget })
    ).rejects.toThrow(/new confirmation/)
    expect(scheduler.runTaskNow).not.toHaveBeenCalled()
  })
  it.each(["deadline", "once", "during policy evaluation"])(
    "refuses an ordinary confirmation after the task expires (%s)",
    async (condition) => {
      const end = new Date("2026-09-03T10:00:00Z")
      const clock = jest.spyOn(Date, "now").mockReturnValue(end.getTime() - 1)
      try {
        scheduler.getTask.mockResolvedValue(
          task(condition === "once" ? { trigger: { type: "once", runAt: end } } : { endAt: end })
        )
        scheduler.runTaskNow.mockResolvedValue({ id: "late", status: "completed", startedAt: end })
        const review = await runNow().preflight!(args, reviewCtx)
        expect(review?.confirmationTarget).toBeTruthy()
        if (condition === "during policy evaluation") {
          authorizeTaskWrite.mockImplementationOnce(async () => {
            clock.mockReturnValue(end.getTime())
            return { allowed: true }
          })
        } else clock.mockReturnValue(end.getTime())
        await expect(
          runNow().execute(args, { ...reviewCtx, confirmationTarget: review?.confirmationTarget })
        ).rejects.toThrow(/new confirmation/)
        expect(scheduler.runTaskNow).not.toHaveBeenCalled()
      } finally {
        clock.mockRestore()
      }
    }
  )

  it.each([
    {
      language: "zh-CN",
      title: "立即运行",
      effect: /目标任务为 task-1。.*失败也计入.*最后一次.*过期/,
      confirmLabel: "仅执行一次",
      cancelLabel: "取消",
    },
    {
      language: "en",
      title: "Run Now",
      effect: /Task task-1\..*counts toward the total, even if it fails.*last allowed run.*expires/,
      confirmLabel: "Run once",
      cancelLabel: "Cancel",
    },
  ])(
    "T130 localizes an ordinary $language IM confirmation without exposing task data",
    async ({ language, title, effect, confirmLabel, cancelLabel }) => {
      mockGetSettings.mockReturnValue({ settings: { language } })
      const review = await runNow().preflight!(args, imCtx)
      const surface = review?.hitlSurface?.()
      expect(surface?.dataModel).toMatchObject({
        title,
        summary: expect.stringMatching(effect),
        confirmLabel,
        cancelLabel,
      })
      expect(JSON.stringify(surface)).not.toContain("Morning digest")
      expect(JSON.stringify(surface)).not.toContain(review?.confirmationTarget)
      mockGetSettings.mockClear()
      const confirmed = {
        ...imCtx,
        hitlBypass: true,
        confirmationTarget: review?.confirmationTarget,
      }
      await expect(runNow().preflight!(args, confirmed)).resolves.toEqual({
        confirmationTarget: review?.confirmationTarget,
      })
      expect(mockGetSettings).not.toHaveBeenCalled()
    }
  )

  it("T130 keeps the IM deadline precise when the app language differs from the host", async () => {
    mockGetSettings.mockReturnValue({ settings: { language: "zh-CN" } })
    scheduler.getTask.mockResolvedValue(task({ endAt: new Date("2021-11-07T06:30:00.123Z") }))
    const review = await runNow().preflight!(args, imCtx)
    expect(review?.hitlSurface?.().dataModel).toMatchObject({
      summary: expect.stringContaining("截止时间为 2021-11-07 06:30:00.123 UTC。"),
      confirmLabel: "仅执行一次",
      cancelLabel: "取消",
    })
  })

  it("explains each exhausted condition on the IM card without exporting private task fields", async () => {
    const end = new Date("2021-11-05T02:00:00Z")
    scheduler.getTask.mockResolvedValue(
      task({
        status: "expired",
        trigger: { type: "once", runAt: end },
        config: { maxRuns: 3 },
        endAt: end,
        payload: { prompt: "private context" },
      })
    )
    scheduler.runTaskNow.mockResolvedValue({ id: "manual", status: "completed", startedAt: end })
    const review = await runNow().preflight!(args, imCtx)
    const surface = review?.hitlSurface?.()
    expect(surface?.dataModel).toMatchObject({
      summary: expect.stringMatching(
        /task-1.*limit.*deadline.*one-time.*counts.*does not restart/i
      ),
    })
    const card = JSON.stringify(surface)
    expect(card).not.toContain("Morning digest")
    expect(card).not.toContain("private context")
    expect(card).not.toContain(review?.confirmationTarget)
    const confirmed = { ...imCtx, hitlBypass: true, confirmationTarget: review?.confirmationTarget }
    await expect(runNow().preflight!(args, confirmed)).resolves.toEqual({
      confirmationTarget: review?.confirmationTarget,
    })
    await expect(runNow().execute(args, confirmed)).resolves.toMatchObject({ runId: "manual" })
    expect(scheduler.runTaskNow).toHaveBeenCalledTimes(1)
  })

  it("requires review of an exception when the channel skips ordinary write prompts", async () => {
    scheduler.getTask.mockResolvedValue(task({ config: { maxRuns: 3 } }))
    await expect(runNow().preflight!(args, { ...imCtx, humanConfirmed: false })).rejects.toThrow(
      /confirmation/
    )
    expect(scheduler.runTaskNow).not.toHaveBeenCalled()
  })

  it("names an unknown task before any confirmation is asked for", async () => {
    scheduler.getTask.mockResolvedValue(null)
    await expect(runNow().preflight!({ taskId: "ghost" } as never, ctx)).rejects.toThrow(/ghost/)
  })

  it("surfaces a policy refusal before the dialog", async () => {
    authorizeTaskWrite.mockResolvedValue({
      allowed: false,
      reason: "agent-tools-disabled",
      message: "Agents are not allowed to manage your schedule.",
    })
    await expect(runNow().preflight!({ taskId: "task-1" } as never, ctx)).rejects.toThrow(
      /not allowed to manage/
    )
  })
})

it("answers at once for a task that speaks in this conversation, which waits for this turn", async () => {
  scheduler.getTask.mockResolvedValue(task({ payload: { prompt: "hi", sessionId: "sess-1" } }))
  const started = { id: "run-1", status: "running", startedAt: new Date(0), logs: [] }
  scheduler.runTaskNow.mockImplementation((_id, opts) => {
    opts.onAccepted(started)
    return new Promise(() => undefined)
  })
  await expect(run("schedule.run_now", { taskId: "task-1" })).resolves.toMatchObject({
    status: "running",
    runId: "run-1",
    note: expect.stringContaining("once this turn has ended"),
  })
})

it("waits for a task that speaks elsewhere", async () => {
  scheduler.getTask.mockResolvedValue(task({ payload: { prompt: "hi", sessionId: "other" } }))
  scheduler.runTaskNow.mockResolvedValue({
    id: "run-1",
    status: "completed",
    startedAt: new Date(0),
  })
  const result = await run("schedule.run_now", { taskId: "task-1" })
  expect(result).toMatchObject({ status: "completed" })
  expect(result).not.toHaveProperty("note")
  expect(scheduler.runTaskNow.mock.calls.at(-1)![1]).not.toHaveProperty("onAccepted")
})
