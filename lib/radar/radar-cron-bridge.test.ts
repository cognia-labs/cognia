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
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { RadarSettings } from "@cognia/plugin-contract/types/radar/index"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { validateCronExpression } from "@/lib/scheduler/cron-parser"
import { evaluateMonitorOutcome } from "@/lib/scheduler/runtime-policy"

const radarTask = {
  id: RADAR_REPORT_TASK_ID,
  type: "radar-report",
  createdAt: new Date(11),
  updatedAt: new Date(12),
  definitionRevision: "radar-v1",
} as const

const radarTarget = {
  expectedCreatedAt: radarTask.createdAt.toISOString(),
  expectedUpdatedAt: radarTask.updatedAt.toISOString(),
  expectedDefinitionRevision: radarTask.definitionRevision,
}

it("T033 does not report a stale deletion as completed", async () => {
  db.getTask.mockResolvedValue(radarTask as never)
  mockDeleteRadar.mockResolvedValueOnce(false)
  await expect(syncRadarCronToScheduler({ schedule: { mode: "off" } })).rejects.toMatchObject({
    code: "MAINTENANCE_IDENTITY_COLLISION",
  })
  expect(mockDeleteRadar).toHaveBeenCalledWith(RADAR_REPORT_TASK_ID, radarTarget)
})

it("removes an existing schedule when the master switch is disabled", async () => {
  db.getTask.mockResolvedValue(radarTask as never)
  expect((await syncRadarCronToScheduler({ schedule: { mode: "daily" } }, false)).action).toBe(
    "deleted"
  )
})

jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(), saveSettings: jest.fn() }))
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    pinned: jest.fn(),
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
  db.pinned.mockReturnValue(db)
  mockDeleteRadar.mockResolvedValue(true)
  mockResumeRadar.mockResolvedValue(true)
  mockArmRadar.mockResolvedValue({
    ...radarTask,
    updatedAt: new Date(14),
    definitionRevision: "radar-v2",
  })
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
      }),
      {}
    )
    expect(mockArmRadar).not.toHaveBeenCalled()
  })

  it("deletes on off when a row exists", async () => {
    db.getTask.mockResolvedValue(radarTask as never)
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
      ...radarTask,
      config: { missedRunPolicy: "skip" },
      notification: { onStart: false, onComplete: false, onError: false },
    } as never)
    const schedule = { mode: "weekly" as const, timezone: "Asia/Tokyo" }
    expect((await syncRadarCronToScheduler({ schedule })).action).toBe("updated")
    expect(mockArmRadar).toHaveBeenCalledWith(
      RADAR_REPORT_TASK_ID,
      expect.objectContaining({
        trigger: { type: "cron", cronExpression: "0 9 * * 1", timezone: "Asia/Tokyo" },
        payload: { schedule, stopWhenClear: false },
        config: { missedRunPolicy: "skip" },
        notification: { onStart: false, onComplete: false, onError: false },
      }),
      radarTarget
    )
  })
})

// G03: the scheduler pauses the task once a run answers that nothing is left open.
describe("stopping when nothing is left open", () => {
  const schedule = { mode: "daily" as const }
  const ours = { mode: "output-matches", pattern: '"reason":"all-clear"', matchCount: 1 }
  const theirs = { mode: "on-success" }
  const row = (over: object) => db.getTask.mockResolvedValue({ ...radarTask, ...over } as never)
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
    expect(saved().clearFields).toEqual(["config.stopCondition"])
    expect(saved().payload).toEqual({ schedule, stopWhenClear: false })
    row({ config: { timeout: 1, stopCondition: theirs } })
    await syncRadarCronToScheduler({ schedule })
    expect(saved().config).toEqual({ timeout: 1, stopCondition: theirs })
    expect(saved().clearFields).toBeUndefined()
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
    expect(mockResumeRadar).toHaveBeenCalledWith(
      RADAR_REPORT_TASK_ID,
      {
        ...radarTarget,
        expectedUpdatedAt: new Date(14).toISOString(),
        expectedDefinitionRevision: "radar-v2",
      },
      {}
    )
    mockResumeRadar.mockClear()
    row({ status: "paused", config: { stopCondition: ours } })
    await syncRadarCronToScheduler({ schedule, stopWhenClear: true })
    row({ ...stopped, config: { stopCondition: theirs } })
    await syncRadarCronToScheduler({ schedule, stopWhenClear: true })
    expect(mockResumeRadar).not.toHaveBeenCalled()
  })

  it("T033 reports when the reviewed updated task cannot be resumed", async () => {
    row({ status: "paused", lastTerminalReason: "condition-met", config: { stopCondition: ours } })
    mockResumeRadar.mockResolvedValueOnce(false)
    await expect(syncRadarCronToScheduler({ schedule, stopWhenClear: true })).rejects.toMatchObject(
      {
        code: "SCHEDULE_FAILED",
      }
    )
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
  /** What is stored; `saveSettings` works out the patch from it, as the real one does. */
  let storedRadar: RadarSettings | undefined
  beforeEach(() => {
    storedRadar = undefined
    jest.mocked(saveSettings).mockImplementation(async (input) => {
      const patch =
        typeof input === "function" ? input({ attentionRadar: storedRadar } as never) : input
      if (patch?.attentionRadar) storedRadar = patch.attentionRadar
      return {} as never
    })
  })

  // B03: a window that was open for a while wrote back all it showed.
  it("writes what was changed over what is stored now", async () => {
    storedRadar = { ...settings("daily"), externalSources: { gmail: false, lark: true } }
    db.getTask.mockResolvedValue(radarTask as never)
    const { settings: after } = await saveRadarSettings({ windowDays: 7 })
    expect(after).toEqual({ ...storedRadar, windowDays: 7 })
    expect(storedRadar.externalSources).toEqual({ gmail: false, lark: true })
    // The schedule follows what is stored, not what the window thought it was.
    expect(mockArmRadar).toHaveBeenCalledTimes(1)
  })

  // B04
  it("lets the task read as the person only when they save it themselves", async () => {
    db.getTask.mockResolvedValue(null)
    await saveRadarSettings(settings("daily"), undefined, { localAuthorization: LOCAL_PERSON_RUN })
    expect(mockCreateRadar).toHaveBeenLastCalledWith(expect.anything(), {
      localAuthorization: LOCAL_PERSON_RUN,
    })
    db.getTask.mockResolvedValue(radarTask as never)
    await saveRadarSettings({}, undefined, { localAuthorization: LOCAL_PERSON_RUN })
    expect(mockArmRadar).toHaveBeenLastCalledWith(
      radarTask.id,
      expect.anything(),
      expect.objectContaining({ localAuthorization: LOCAL_PERSON_RUN })
    )
  })

  it("takes saves one after the other", async () => {
    storedRadar = settings("daily")
    let running = 0
    db.getTask.mockImplementation(async () => {
      expect(++running).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running -= 1
      return radarTask as never
    })
    await Promise.all([
      saveRadarSettings({ externalSources: { gmail: true } }),
      saveRadarSettings({ externalSources: { lark: true } }),
    ])
    expect(storedRadar?.externalSources).toEqual({ gmail: true, lark: true })
  })

  // R11: the panel used to save first and sync only while it was still mounted.
  it("saves and brings the schedule in line as one operation", async () => {
    db.getTask.mockResolvedValue(null)
    expect((await saveRadarSettings(settings("daily"))).action).toBe("created")
    expect(saveSettings).toHaveBeenCalledWith(expect.any(Function), {
      scope: expect.objectContaining({ assertActive: expect.any(Function) }),
    })
    expect(storedRadar).toEqual(settings("daily"))
    expect(mockCreateRadar).toHaveBeenCalledTimes(1)

    db.getTask.mockResolvedValue(radarTask as never)
    expect((await saveRadarSettings(settings("off"))).action).toBe("deleted")
    expect(mockDeleteRadar).toHaveBeenCalledWith(RADAR_REPORT_TASK_ID, radarTarget)
  })

  it("saves nothing for a cron expression that cannot run", async () => {
    mockValidate.mockReturnValue({ valid: false })
    expect(
      await saveRadarSettings({
        enabled: true,
        windowDays: 14,
        schedule: { mode: "custom", customCron: " every day " },
      })
    ).toMatchObject({ action: "invalid", invalidExpression: "every day" })
    expect(storedRadar).toBeUndefined()
  })

  it("reports a scheduler that refuses, rather than calling it saved", async () => {
    db.getTask.mockResolvedValue(null)
    mockCreateRadar.mockRejectedValueOnce(new Error("scheduler refused"))
    await expect(saveRadarSettings(settings("daily"))).rejects.toThrow("scheduler refused")
  })
})

describe("reconcileRadarSchedule", () => {
  it("leaves the singleton untouched if a scheduler owner disappears during a task read", async () => {
    let current = true
    jest.mocked(getSettings).mockResolvedValue({
      attentionRadar: { enabled: true, schedule: { mode: "daily" } },
    } as never)
    db.getTask.mockImplementationOnce(async () => {
      current = false
      return null
    })
    db.getTask.mockResolvedValue(null)
    expect((await reconcileRadarSchedule(() => current)).action).toBe("skipped")
    expect(mockCreateRadar).not.toHaveBeenCalled()
  })

  const stored = (radar: ReturnType<typeof settings> | undefined, applied?: unknown) => {
    jest.mocked(getSettings).mockResolvedValue({ attentionRadar: radar } as never)
    db.getTask.mockResolvedValue(
      applied === undefined ? null : ({ ...radarTask, payload: { schedule: applied } } as never)
    )
  }

  it("T006 reconciles exactly the startup snapshot instead of rereading another definition", async () => {
    stored(settings("weekly"), { mode: "daily" })
    await expect(reconcileRadarSchedule()).resolves.toEqual({ action: "updated" })
    expect(db.getTask).toHaveBeenCalledTimes(1)
    expect(mockArmRadar).toHaveBeenCalledWith(radarTask.id, expect.any(Object), radarTarget)
  })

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
