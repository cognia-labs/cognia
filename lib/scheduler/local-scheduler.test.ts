import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { withLocalScheduler } from "./local-scheduler"
import { schedulerDb } from "./scheduler-db"

jest.mock("./task-scheduler", () => ({
  getTaskScheduler: () => ({ getStatus: () => ({ running: true }) }),
}))

afterEach(() => clearAccountDatabaseSelection())

it("T005 T006 rejects a write after leaving and returning to the same database", async () => {
  const home = schedulerDb.pinned()
  const write = jest.fn()
  activateAccountDatabase("scheduler-other")
  clearAccountDatabaseSelection()
  await expect(withLocalScheduler(write, home)).rejects.toThrow("account changed")
  expect(write).not.toHaveBeenCalled()
})

it("T033 checks account ownership after the last synchronous dispatch callback", async () => {
  const write = jest.fn()
  await expect(
    withLocalScheduler(write, undefined, () => activateAccountDatabase("scheduler-other"))
  ).rejects.toThrow("account changed")
  expect(write).not.toHaveBeenCalled()
})

it("returns the result of the active scheduler and preserves caller cancellation", async () => {
  await expect(withLocalScheduler(async (scheduler) => scheduler.getStatus())).resolves.toEqual({
    running: true,
  })
  const stop = new DOMException("stop", "AbortError")
  const write = jest.fn()
  await expect(
    withLocalScheduler(write, undefined, () => {
      throw stop
    })
  ).rejects.toBe(stop)
  expect(write).not.toHaveBeenCalled()
})
