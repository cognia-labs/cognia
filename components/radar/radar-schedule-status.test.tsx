/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { render, screen } from "@testing-library/react"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { RadarScheduleStatus } from "./radar-schedule-status"

jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: { getTask: jest.fn(), getTaskExecutions: jest.fn() },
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
