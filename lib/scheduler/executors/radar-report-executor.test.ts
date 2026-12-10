import { executeRadarReportTask } from "./radar-report-executor"
import { captureDatabaseScope } from "@/lib/db/schema"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { notify as centerNotify } from "@/lib/notifications/runtime"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: jest.fn(() => ({ isActive: () => true })),
}))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: jest.fn(
    async () => (key: string, values?: Record<string, unknown>) =>
      values?.count !== undefined ? `${key}:${String(values.count)}` : key
  ),
}))
jest.mock("@/lib/notifications/runtime", () => ({
  notify: jest.fn(async () => undefined),
}))
jest.mock("@/lib/radar/radar-runner", () => {
  class NoRadarModelError extends Error {}
  return { runRadarReport: jest.fn(), NoRadarModelError }
})
jest.mock("@cognia/logging", () => ({
  loggers: { scheduler: { info: jest.fn(), error: jest.fn() } },
}))

const mockRun = runRadarReport as jest.Mock
const mockCenterNotify = centerNotify as jest.Mock
const mockCaptureScope = captureDatabaseScope as jest.Mock
const task = { id: "t1" } as ScheduledTask
const execution = { id: "e1", triggerSource: "schedule" } as TaskExecution
const signal = new AbortController().signal

beforeEach(() => {
  jest.clearAllMocks()
  mockCaptureScope.mockReturnValue({ isActive: () => true })
})

describe("executeRadarReportTask", () => {
  it("returns report metadata on success and passes force for run-now triggers (B7)", async () => {
    mockRun.mockResolvedValue({ id: "r1", itemCount: 7 })
    const r = await executeRadarReportTask(task, execution, signal)
    expect(r.success).toBe(true)
    expect(r.output).toEqual({ itemCount: 7, reportId: "r1" })
    expect(mockRun).toHaveBeenCalledWith({ signal, scheduled: true })

    await executeRadarReportTask(
      task,
      { id: "e-now", triggerSource: "run-now" } as TaskExecution,
      signal
    )
    expect(mockRun).toHaveBeenLastCalledWith({ signal, force: true })
  })

  it("reports skipped when the runner returns null", async () => {
    mockRun.mockResolvedValue(null)
    const r = await executeRadarReportTask(task, execution, signal)
    expect(r.success).toBe(true)
    expect(r.output).toEqual({ skipped: true })
  })

  it("maps NoRadarModelError to a friendly message", async () => {
    mockRun.mockRejectedValue(new NoRadarModelError())
    const r = await executeRadarReportTask(task, execution, signal)
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/API key/i)
  })

  it("fails immediately without invoking runRadarReport when already aborted (F22)", async () => {
    const controller = new AbortController()
    controller.abort("cancelled")
    const r = await executeRadarReportTask(task, execution, controller.signal)
    expect(r.success).toBe(false)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it("sends a content-free localized fixed-notice to /inbox/needs-me only when actionable and scope remains active (F6, A4, B8)", async () => {
    mockRun.mockResolvedValueOnce({ id: "r-empty", itemCount: 6, actions: [] })
    await executeRadarReportTask(task, execution, signal)
    expect(mockCenterNotify).not.toHaveBeenCalled()

    mockRun.mockResolvedValueOnce({
      id: "r-actionable",
      itemCount: 8,
      verdict: "CONFIDENTIAL VERDICT MUST NOT LEAVE FIXED NOTICE",
      actions: ["Secret action 1", "Secret action 2"],
    })
    const res = await executeRadarReportTask(task, execution, signal)
    expect(res.success).toBe(true)
    expect(getRuntimeTranslator).toHaveBeenCalledWith("radar")
    expect(mockCenterNotify).toHaveBeenCalledTimes(1)
    expect(mockCenterNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "scheduler",
        directed: true,
        title: "notify.briefingTitle:2",
        body: "notify.briefingBody",
        href: "/inbox/needs-me",
        sourceRef: { kind: "radar-report", id: "r-actionable" },
        dedupeKey: "radar-report:actionable:r-actionable",
      }),
      expect.any(Object)
    )
    const sentBody = mockCenterNotify.mock.calls[0][0].body as string
    expect(sentBody).not.toContain("CONFIDENTIAL")
    expect(sentBody).not.toContain("Secret action")

    // Cross-account scope fence: if account switched before notify, skip centerNotify cleanly.
    mockCaptureScope.mockReturnValueOnce({ isActive: () => false })
    mockRun.mockResolvedValueOnce({
      id: "r-switched",
      itemCount: 3,
      verdict: "Old account",
      actions: ["Old account action"],
    })
    await executeRadarReportTask(task, execution, signal)
    expect(mockCenterNotify).toHaveBeenCalledTimes(1)
  })
})
