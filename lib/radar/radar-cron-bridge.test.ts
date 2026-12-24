/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import {
  reconcileRadarSchedule,
  resolveRadarCron,
  saveRadarSettings,
  syncRadarCronToScheduler,
  RADAR_REPORT_TASK_ID,
} from "./radar-cron-bridge"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { validateCronExpression } from "@/lib/scheduler/cron-parser"
import { evaluateMonitorOutcome } from "@/lib/scheduler/runtime-policy"

it("removes an existing schedule when the master switch is disabled", async () => {
  ;(schedulerDb.getTask as jest.Mock).mockResolvedValue({ id: RADAR_REPORT_TASK_ID })
  expect((await syncRadarCronToScheduler({ schedule: { mode: "daily" } }, false)).action).toBe(
    "deleted"
  )
})

jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(), saveSettings: jest.fn() }))
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getTask: jest.fn(),
    createTask: jest.fn(),
    updateTask: jest.fn(),
    deleteTask: jest.fn(),
  },
}))
jest.mock("@/lib/scheduler/cron-parser", () => ({ validateCronExpression: jest.fn() }))
const mockArmRadar = jest.fn()
const mockCreateRadar = jest.fn()
const mockDeleteRadar = jest.fn()
const mockResumeRadar = jest.fn()
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({
    updateTask: (...args: unknown[]) => mockArmRadar(...args),
    createTask: mockCreateRadar,
    deleteTask: mockDeleteRadar,
    resumeTask: mockResumeRadar,
  }),
}))

const db = schedulerDb as jest.Mocked<typeof schedulerDb>
const mockValidate = validateCronExpression as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockValidate.mockReturnValue({ valid: true })
})

describe("resolveRadarCron", () => {
  it("maps presets and validates custom", () => {
    expect(resolveRadarCron({ mode: "off" })).toBeNull()
    expect(resolveRadarCron({ mode: "daily" })).toBe("0 9 * * *")
    expect(resolveRadarCron({ mode: "weekly" })).toBe("0 9 * * 1")
    expect(resolveRadarCron({ mode: "custom", customCron: "0 8 * * *" })).toBe("0 8 * * *")
    mockValidate.mockReturnValue({ valid: false })
    expect(resolveRadarCron({ mode: "custom", customCron: "bad" })).toBeNull()
  })
})

describe("syncRadarCronToScheduler", () => {
  it("creates a daily task", async () => {
    db.getTask.mockResolvedValue(null)
    const r = await syncRadarCronToScheduler({ schedule: { mode: "daily" } })
    expect(r.action).toBe("created")
    expect(mockCreateRadar).toHaveBeenCalledWith(
      expect.objectContaining({
        id: RADAR_REPORT_TASK_ID,
        type: "radar-report",
        config: expect.objectContaining({
          runMissedOnStartup: true,
          missedRunPolicy: "latest",
          maxMissedRuns: 1,
        }),
      })
    )
    expect(mockArmRadar).not.toHaveBeenCalled()
  })

  it("deletes on off when a row exists", async () => {
    db.getTask.mockResolvedValue({ id: RADAR_REPORT_TASK_ID } as never)
    expect((await syncRadarCronToScheduler({ schedule: { mode: "off" } })).action).toBe("deleted")
  })

  it("reports an invalid custom cron", async () => {
    db.getTask.mockResolvedValue(null)
    mockValidate.mockReturnValue({ valid: false })
    const r = await syncRadarCronToScheduler({ schedule: { mode: "custom", customCron: "nope" } })
    expect(r.action).toBe("invalid")
  })

  it("skips when off and no row", async () => {
    db.getTask.mockResolvedValue(null)
    expect((await syncRadarCronToScheduler({})).action).toBe("skipped")
  })

  it("keeps what the person set on the task itself, and the time it runs from the settings", async () => {
    db.getTask.mockResolvedValue({
      id: RADAR_REPORT_TASK_ID,
      config: { missedRunPolicy: "skip" },
      notification: { onStart: false, onComplete: false, onError: false },
    } as never)
    const schedule = { mode: "weekly" as const, timezone: "Asia/Tokyo" }
    expect((await syncRadarCronToScheduler({ schedule })).action).toBe("updated")
    expect(mockArmRadar).toHaveBeenCalledWith(
      RADAR_REPORT_TASK_ID,
      expect.objectContaining({
        trigger: { type: "cron", cronExpression: "0 9 * * 1", timezone: "Asia/Tokyo" },
        payload: { schedule },
        config: { missedRunPolicy: "skip" },
        notification: { onStart: false, onComplete: false, onError: false },
      })
    )
  })
})

// G03: the scheduler pauses the task once a run answers that nothing is left open.
describe("stopping when nothing is left open", () => {
  const schedule = { mode: "daily" as const }
  const ours = { mode: "output-matches", pattern: '"reason":"all-clear"', matchCount: 1 }
  const theirs = { mode: "on-success" }
  const row = (over: object) =>
    db.getTask.mockResolvedValue({ id: RADAR_REPORT_TASK_ID, ...over } as never)
  const saved = () => mockArmRadar.mock.calls.at(-1)![1]

  it("is a stop condition of the task, taken off again without touching one set there", async () => {
    row({ config: { timeout: 1 } })
    await syncRadarCronToScheduler({ schedule, stopWhenClear: true })
    expect(saved()).toMatchObject({
      config: { timeout: 1, stopCondition: ours },
      payload: { schedule, stopWhenClear: true },
    })
    row({ config: { timeout: 1, stopCondition: ours } })
    await syncRadarCronToScheduler({ schedule })
    expect(saved().config).toEqual({ timeout: 1 })
    row({ config: { timeout: 1, stopCondition: theirs } })
    await syncRadarCronToScheduler({ schedule })
    expect(saved().config).toEqual({ timeout: 1, stopCondition: theirs })
  })

  it("matches the output of the run that stops it, and no other", () => {
    const run = (output: Record<string, unknown>) =>
      evaluateMonitorOutcome({
        task: { config: { stopCondition: ours }, notification: {} } as never,
        output,
      }).stopTriggered
    expect(run({ skipped: true, reason: "all-clear", coverage: [] })).toBe(true)
    expect(run({ skipped: true, reason: "unchanged" })).toBe(false)
    expect(run({ reportId: "r1", itemCount: 1 })).toBe(false)
  })

  it("starts again when the settings are saved, unless the person paused it", async () => {
    const stopped = { status: "paused", lastTerminalReason: "condition-met" }
    row({ ...stopped, config: { stopCondition: ours } })
    await syncRadarCronToScheduler({ schedule, stopWhenClear: true })
    expect(mockResumeRadar).toHaveBeenCalledWith(RADAR_REPORT_TASK_ID)
    mockResumeRadar.mockClear()
    row({ status: "paused", config: { stopCondition: ours } })
    await syncRadarCronToScheduler({ schedule, stopWhenClear: true })
    row({ ...stopped, config: { stopCondition: theirs } })
    await syncRadarCronToScheduler({ schedule, stopWhenClear: true })
    expect(mockResumeRadar).not.toHaveBeenCalled()
  })

  it("is applied at start when the last save did not get through", async () => {
    const radar = { enabled: true, windowDays: 14, schedule, stopWhenClear: true }
    jest.mocked(getSettings).mockResolvedValue({ attentionRadar: radar } as never)
    row({ payload: { schedule } })
    expect((await reconcileRadarSchedule()).action).toBe("updated")
    row({ payload: { schedule, stopWhenClear: true } })
    expect((await reconcileRadarSchedule()).action).toBe("skipped")
  })
})

const settings = (mode: "off" | "daily" | "weekly", enabled = true) => ({
  enabled,
  windowDays: 14,
  schedule: { mode },
})

describe("saveRadarSettings", () => {
  // R11: the panel used to save first and sync only while it was still mounted.
  it("saves and brings the schedule in line as one operation", async () => {
    db.getTask.mockResolvedValue(null)
    expect((await saveRadarSettings(settings("daily"))).action).toBe("created")
    expect(saveSettings).toHaveBeenCalledWith(
      { attentionRadar: settings("daily") },
      { scope: expect.objectContaining({ assertActive: expect.any(Function) }) }
    )
    expect(mockCreateRadar).toHaveBeenCalledTimes(1)

    db.getTask.mockResolvedValue({ id: RADAR_REPORT_TASK_ID } as never)
    expect((await saveRadarSettings(settings("off"))).action).toBe("deleted")
    expect(mockDeleteRadar).toHaveBeenCalledWith(RADAR_REPORT_TASK_ID)
  })

  it("saves nothing for a cron expression that cannot run", async () => {
    mockValidate.mockReturnValue({ valid: false })
    expect(
      await saveRadarSettings({
        enabled: true,
        windowDays: 14,
        schedule: { mode: "custom", customCron: " every day " },
      })
    ).toEqual({ action: "invalid", invalidExpression: "every day" })
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it("reports a scheduler that refuses, rather than calling it saved", async () => {
    db.getTask.mockResolvedValue(null)
    mockCreateRadar.mockRejectedValueOnce(new Error("scheduler refused"))
    await expect(saveRadarSettings(settings("daily"))).rejects.toThrow("scheduler refused")
  })
})

describe("reconcileRadarSchedule", () => {
  const stored = (radar: ReturnType<typeof settings> | undefined, applied?: unknown) => {
    jest.mocked(getSettings).mockResolvedValue({ attentionRadar: radar } as never)
    db.getTask.mockResolvedValue(
      applied === undefined
        ? null
        : ({ id: RADAR_REPORT_TASK_ID, payload: { schedule: applied } } as never)
    )
  }

  it("applies at start what the last save did not get through", async () => {
    stored(settings("daily"))
    expect((await reconcileRadarSchedule()).action).toBe("created")
    stored(settings("weekly"), { mode: "daily" })
    expect((await reconcileRadarSchedule()).action).toBe("updated")
    stored(settings("off"), { mode: "daily" })
    expect((await reconcileRadarSchedule()).action).toBe("deleted")
    stored(settings("daily", false), { mode: "daily" })
    expect((await reconcileRadarSchedule()).action).toBe("deleted")
  })

  it("leaves alone a task that was built from the present settings, or a radar never set up", async () => {
    stored(settings("daily"), { mode: "daily" })
    expect((await reconcileRadarSchedule()).action).toBe("skipped")
    stored(undefined)
    expect((await reconcileRadarSchedule()).action).toBe("skipped")
    expect(mockArmRadar).not.toHaveBeenCalled()
    expect(mockCreateRadar).not.toHaveBeenCalled()
    expect(mockDeleteRadar).not.toHaveBeenCalled()
  })
})
