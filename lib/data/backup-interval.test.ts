import type { AppSettings } from "@cognia/agent-config-types"
import {
  applyBackupRetention,
  BackupIntervalChanged,
  readBackupInterval,
  type IntervalBackupPermit,
} from "./backup-interval"

const settingsState: { current: Partial<AppSettings> } = { current: {} }
jest.mock("@/lib/db/settings", () => ({
  getSettings: async () => settingsState.current,
}))

it("does not delete on an invalid retention setting or a policy change", async () => {
  const remove = jest.fn(async (_file: string, canRemove: IntervalBackupPermit) => {
    expect(canRemove(settingsState.current as AppSettings)).toBe(true)
    settingsState.current.backupAutoSchedule!.retainCount = 10
    expect(canRemove(settingsState.current as AppSettings)).toBe(false)
  })
  const schedule = { enabled: true, intervalDays: 1, retainCount: 0 }
  settingsState.current = { backupAutoSchedule: schedule }
  await applyBackupRetention(() => ["one", "two"], remove)
  expect(remove).not.toHaveBeenCalled()
  schedule.retainCount = 1
  await applyBackupRetention(() => ["one", "two"], remove)
  expect(remove.mock.calls).toEqual([["one", expect.any(Function)]])
})

it("rechecks the same interval before each deletion even when the limit is unchanged", async () => {
  const schedule = { enabled: true, intervalDays: 1, retainCount: 1 }
  settingsState.current = { backupAutoSchedule: schedule }
  const permit = (settings: AppSettings) => settings.backupAutoSchedule?.enabled === true
  const remove = jest.fn(async (_file: string, canRemove: IntervalBackupPermit) => {
    expect(canRemove(settingsState.current as AppSettings)).toBe(true)
    schedule.enabled = false
    expect(canRemove(settingsState.current as AppSettings)).toBe(false)
  })
  await expect(readBackupInterval(permit)).resolves.toBe(settingsState.current)
  await applyBackupRetention(() => ["one", "two"], remove, permit)
  expect(remove.mock.calls).toEqual([["one", expect.any(Function)]])
  await expect(readBackupInterval(permit)).rejects.toBeInstanceOf(BackupIntervalChanged)
})
