import { executeRadarReportTask, resendRadarNotice } from "./radar-report-executor"
import { sendAllClearNotice, sendBriefingNotice } from "@/lib/radar/briefing-notice"
import { runRadarReport, NoRadarModelError } from "@/lib/radar/radar-runner"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

jest.mock("@/lib/radar/briefing-notice", () => ({
  sendAllClearNotice: jest.fn(),
  sendBriefingNotice: jest.fn(),
}))
jest.mock("@/lib/radar/radar-runner", () => {
  class NoRadarModelError extends Error {
    constructor(refusal = "not-configured") {
      super(`no model: ${refusal}`)
    }
  }
  return { runRadarReport: jest.fn(), NoRadarModelError }
})
const mockRunAs = jest.fn()
jest.mock("@/lib/scheduler/execution-run", () => ({
  runAsScheduledRun: (...args: unknown[]) => mockRunAs(...args),
}))
jest.mock("@cognia/logging", () => ({
  loggers: { scheduler: { info: jest.fn(), error: jest.fn() } },
}))

const mockRun = runRadarReport as jest.Mock
const mockNotice = sendBriefingNotice as jest.Mock
const mockAllClear = sendAllClearNotice as jest.Mock
const task = { id: "t1" } as ScheduledTask
const execution = { id: "e1", triggerSource: "schedule" } as TaskExecution
const signal = new AbortController().signal
const delivery = { status: "delivered", eventType: "complete", updatedAt: 1, channels: [] }

beforeEach(() => {
  jest.clearAllMocks()
  mockNotice.mockResolvedValue(delivery)
  mockAllClear.mockResolvedValue(delivery)
  mockRunAs.mockImplementation((_task, execution, _signal, work) => work(`run:${execution.id}`))
})

describe("executeRadarReportTask", () => {
  it("runs as the schedule, or as the person when they press run now", async () => {
    mockRun.mockResolvedValue({ status: "saved", report: { id: "r1", itemCount: 7 } })
    const result = await executeRadarReportTask(task, execution, signal)
    expect(result).toEqual({
      success: true,
      output: { reportId: "r1", itemCount: 7 },
      delivery,
    })
    expect(mockNotice).toHaveBeenCalledWith("r1", "t1")
    // B04: the person's calendars are read as this run, which knows who approved the task.
    expect(mockRunAs).toHaveBeenCalledWith(task, execution, signal, expect.any(Function))
    expect(mockRun).toHaveBeenCalledWith({
      trigger: "schedule",
      credentialContext: { executionRunId: "run:e1" },
      signal,
    })

    await executeRadarReportTask(
      task,
      { id: "e-now", triggerSource: "run-now" } as TaskExecution,
      signal
    )
    expect(mockRun).toHaveBeenLastCalledWith(expect.objectContaining({ trigger: "manual" }))
  })

  // R13: every reason used to be the same `skipped`.
  it("keeps why there is no report", async () => {
    mockRun.mockResolvedValue({ status: "skipped", reason: "unchanged", coverage: [] })
    expect(await executeRadarReportTask(task, execution, signal)).toEqual({
      success: true,
      output: { skipped: true, reason: "unchanged", coverage: [] },
    })
    expect(mockNotice).not.toHaveBeenCalled()
  })

  // B09: a source that stayed silent used to count as a run that went well.
  it("fails when the sources could not be read, and tries again only where that may help", async () => {
    const unread = async (reason: string) => {
      const coverage = [
        { source: "obligation", status: "ok" },
        { source: "gmail", status: "unavailable", reason },
      ]
      mockRun.mockResolvedValue({ status: "skipped", reason: "sources-unavailable", coverage })
      return executeRadarReportTask(task, execution, signal)
    }
    expect(await unread("timeout")).toEqual({
      success: false,
      error: "Not every source could be read: gmail (timeout)",
      retryable: true,
      output: {
        skipped: true,
        reason: "sources-unavailable",
        coverage: expect.arrayContaining([expect.objectContaining({ source: "gmail" })]),
      },
    })
    expect((await unread("sign-in")).retryable).toBe(false)
    expect(mockNotice).not.toHaveBeenCalled()
  })

  // G03: the scheduler stops the task on this output, and says nothing itself.
  it("says that nothing is left open, now and when the notice is sent again", async () => {
    mockRun.mockResolvedValue({ status: "skipped", reason: "all-clear" })
    const result = await executeRadarReportTask(task, execution, signal)
    expect(result).toEqual({
      success: true,
      output: { skipped: true, reason: "all-clear" },
      delivery,
    })
    expect(mockAllClear).toHaveBeenCalledWith("e1", "t1")
    await resendRadarNotice({ id: "e1", taskId: "t1", output: result.output } as TaskExecution)
    expect(mockAllClear).toHaveBeenCalledTimes(2)
    expect(mockNotice).not.toHaveBeenCalled()
  })

  it("says why no model can write it, and does not try again", async () => {
    mockRun.mockRejectedValue(new NoRadarModelError())
    const r = await executeRadarReportTask(task, execution, signal)
    expect(r).toMatchObject({
      success: false,
      retryable: false,
      error: "no model: not-configured",
    })
    // C12
    mockRun.mockRejectedValue(new NoRadarModelError("data-policy"))
    expect((await executeRadarReportTask(task, execution, signal)).error).toBe(
      "no model: data-policy"
    )
  })

  it("fails immediately without invoking runRadarReport when already aborted (F22)", async () => {
    const controller = new AbortController()
    controller.abort("cancelled")
    const r = await executeRadarReportTask(task, execution, controller.signal)
    expect(r.success).toBe(false)
    expect(mockRun).not.toHaveBeenCalled()
  })
})

it("forwards retry channels to the stored report and all-clear notices", async () => {
  await resendRadarNotice({ id: "e1", taskId: "t1", output: { reportId: "r1" } }, ["desktop"])
  expect(mockNotice).toHaveBeenCalledWith("r1", "t1", ["desktop"])
  await resendRadarNotice({ id: "e2", taskId: "t1", output: { reason: "all-clear" } }, ["toast"])
  expect(mockAllClear).toHaveBeenCalledWith("e2", "t1", ["toast"])
})

it("sends the notice of the report a run made again, and nothing for a run that made none", async () => {
  await expect(
    resendRadarNotice({ taskId: "t1", output: { reportId: "r1" } } as unknown as TaskExecution)
  ).resolves.toBe(delivery)
  expect(mockNotice).toHaveBeenCalledWith("r1", "t1")
  mockNotice.mockClear()
  await expect(
    resendRadarNotice({ taskId: "t1", output: { skipped: true } } as unknown as TaskExecution)
  ).resolves.toBeNull()
  expect(mockNotice).not.toHaveBeenCalled()
})
