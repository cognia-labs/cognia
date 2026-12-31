/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { RadarScheduleStatus } from "./radar-schedule-status"

jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: { getTask: jest.fn(), getTaskExecutions: jest.fn() },
}))
const mockResume = jest.fn()
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({ resumeTask: mockResume }),
}))
const mockShowScheduleOf = jest.fn()
jest.mock("@/lib/scheduler/scheduler-host-target", () => ({
  showScheduleOf: (...args: unknown[]) => mockShowScheduleOf(...args),
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
const mockPaired = { getTask: jest.fn(), getTaskExecutions: jest.fn(), resumeTask: jest.fn() }
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({
  get pairedSchedulerDataSource() {
    return mockPaired
  },
}))
const mockTask = schedulerDb.getTask as jest.Mock
const mockRuns = schedulerDb.getTaskExecutions as jest.Mock

const AT = new Date(Date.UTC(2026, 11, 24, 1))
const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(AT)
const task = { status: "active", nextRunAt: AT }
const run = { status: "completed", startedAt: AT, completedAt: AT }

const show = async (row: unknown, runs: unknown[] = []) => {
  mockTask.mockResolvedValue(row)
  mockRuns.mockResolvedValue(runs)
  const view = render(<RadarScheduleStatus epoch={1} />)
  const text = (await screen.findByTestId("radar-schedule-status")).textContent
  view.unmount()
  return text
}

// R12, R15: what the scheduler will do, not what the form says.
it("shows the scheduler's own next run, or that there is none", async () => {
  expect(await show(null)).toBe("Nothing is scheduled. Reports are made only when you run one.")
  expect(await show(task)).toContain(`Next report: ${date}`)
  expect(await show({ ...task, status: "paused" })).toContain("paused in the scheduler")
  expect(await show({ status: "active" })).toContain("no next run")
})

it("shows how the last run ended, and why it made no report (R13)", async () => {
  expect(await show(task, [run])).toContain(`Last run ${date} made a report.`)
  expect(
    await show(task, [{ ...run, output: { skipped: true, reason: "recent-report" } }])
  ).toContain("made no report: a report had just been made.")
  expect(await show(task, [{ ...run, status: "failed", error: "no key" }])).toContain(
    `Last run ${date} failed: no key`
  )
  expect(await show(task, [{ status: "running", startedAt: AT }])).toContain("in progress")
})

// G03: a schedule that did what it was asked to is not one somebody paused.
it("says that it stopped because nothing was left, and turns on again", async () => {
  const done = { ...run, output: { skipped: true, reason: "all-clear", coverage: [] } }
  const text = await show({ ...task, status: "paused" }, [done])
  expect(text).toContain(`Stopped ${date}: nothing was left open.`)
  expect(text).not.toContain("paused in the scheduler")
  expect(text).not.toContain("Last run")

  render(<RadarScheduleStatus epoch={1} />)
  mockResume.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("runs elsewhere"))
  const button = await screen.findByRole("button", { name: "Turn on again" })
  await userEvent.click(button)
  expect(mockResume).toHaveBeenCalledWith("radar-report::singleton", undefined, {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  expect(toast.error).not.toHaveBeenCalled()
  await userEvent.click(button)
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("Could not turn the schedule on again: runs elsewhere")
  )
})

it("names what a run without a report could not read", async () => {
  const coverage = [{ source: "gmail", status: "unavailable", reason: "not-connected" }]
  const text = await show(task, [
    { ...run, output: { skipped: true, reason: "unchanged", coverage } },
  ])
  expect(text).toContain("nothing was new since the last report")
  const failed = { ...run, status: "failed", error: "gmail (sign-in)" }
  expect(
    await show(task, [{ ...failed, output: { skipped: true, reason: "sources-unavailable" } }])
  ).toContain("made no report: some sources could not be read in full")
  expect(text).toContain("Gmail could not be read: it is not connected")
})

// G01: a phone shows the Host's schedule, not the empty one of its own.
it("reads and resumes the paired Host's schedule", async () => {
  mockTask.mockClear()
  mockResume.mockClear()
  mockPaired.getTask.mockResolvedValueOnce({ ...task, status: "paused" }).mockResolvedValue(task)
  mockPaired.getTaskExecutions.mockResolvedValue([])
  render(<RadarScheduleStatus epoch={1} remote />)
  await userEvent.click(await screen.findByRole("button", { name: "Turn on again" }))
  expect(mockPaired.resumeTask).toHaveBeenCalledWith("radar-report::singleton")
  expect(await screen.findByText(`Next report: ${date}`)).toBeInTheDocument()
  expect(mockTask).not.toHaveBeenCalled()
  expect(mockResume).not.toHaveBeenCalled()
})

it("says that the Host could not be asked", async () => {
  mockPaired.getTask.mockRejectedValueOnce(new Error("offline"))
  render(<RadarScheduleStatus epoch={1} remote />)
  expect(await screen.findByText(/host.s schedule could not be read/)).toBeInTheDocument()
})

// D08
it.each([
  [false, "local"],
  [true, "paired"],
])("opens the schedule that holds it (of the Host: %s)", async (remote, target) => {
  mockTask.mockResolvedValue(task)
  mockRuns.mockResolvedValue([])
  mockPaired.getTask.mockResolvedValue(task)
  mockPaired.getTaskExecutions.mockResolvedValue([])
  render(<RadarScheduleStatus epoch={1} remote={remote} />)
  await userEvent.click(await screen.findByRole("link"))
  expect(mockShowScheduleOf).toHaveBeenLastCalledWith(target)
})
