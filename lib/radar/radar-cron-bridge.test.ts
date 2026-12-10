import {
  syncRadarCronToScheduler,
  resolveRadarCron,
  RADAR_REPORT_TASK_ID,
} from "./radar-cron-bridge"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { validateCronExpression } from "@/lib/scheduler/cron-parser"

it("removes an existing schedule when the master switch is disabled", async () => {
  ;(schedulerDb.getTask as jest.Mock).mockResolvedValue({ id: RADAR_REPORT_TASK_ID })
  expect((await syncRadarCronToScheduler({ mode: "daily" }, false)).action).toBe("deleted")
})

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
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({
    updateTask: (...args: unknown[]) => mockArmRadar(...args),
    createTask: mockCreateRadar,
    deleteTask: mockDeleteRadar,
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
    const r = await syncRadarCronToScheduler({ mode: "daily" })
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
    expect((await syncRadarCronToScheduler({ mode: "off" })).action).toBe("deleted")
  })

  it("reports an invalid custom cron", async () => {
    db.getTask.mockResolvedValue(null)
    mockValidate.mockReturnValue({ valid: false })
    const r = await syncRadarCronToScheduler({ mode: "custom", customCron: "nope" })
    expect(r.action).toBe("invalid")
  })

  it("skips when off and no row", async () => {
    db.getTask.mockResolvedValue(null)
    expect((await syncRadarCronToScheduler(undefined)).action).toBe("skipped")
  })

  it("upgrades legacy default Radar tasks to enable runMissedOnStartup while preserving explicit user missedRunPolicy (Wave 7 #9a)", async () => {
    const legacyTask = {
      id: RADAR_REPORT_TASK_ID,
      type: "radar-report",
      config: {
        timeout: 180_000,
        maxRetries: 1,
        retryDelay: 60_000,
        runMissedOnStartup: false,
        allowConcurrent: false,
      },
      notification: { onStart: false, onComplete: false, onError: true },
      tags: ["radar", "insights"],
    }
    db.getTask.mockResolvedValueOnce(legacyTask as never)
    const res = await syncRadarCronToScheduler({ mode: "daily" })
    expect(res.action).toBe("updated")
    expect(mockArmRadar).toHaveBeenCalledWith(
      RADAR_REPORT_TASK_ID,
      expect.objectContaining({
        config: expect.objectContaining({
          runMissedOnStartup: true,
          missedRunPolicy: "latest",
          maxMissedRuns: 1,
        }),
      })
    )

    // Explicit user choice ("skip") must be preserved untouched.
    mockArmRadar.mockClear()
    const userCustomTask = {
      ...legacyTask,
      config: { ...legacyTask.config, runMissedOnStartup: false, missedRunPolicy: "skip" },
    }
    db.getTask.mockResolvedValueOnce(userCustomTask as never)
    await syncRadarCronToScheduler({ mode: "daily" })
    expect(mockArmRadar).toHaveBeenCalledWith(
      RADAR_REPORT_TASK_ID,
      expect.objectContaining({
        config: expect.objectContaining({
          runMissedOnStartup: false,
          missedRunPolicy: "skip",
        }),
      })
    )
  })
})
