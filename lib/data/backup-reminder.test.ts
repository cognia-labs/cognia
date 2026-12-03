import { BACKUP_REMINDER_NOTIFICATION_ID, rearmBackupReminder } from "./backup-reminder"

type Pending = { id: number; title: string; body: string; schedule?: object; extra?: object }

function plugin(pending: Pending[], scheduleImpl = jest.fn(async () => ({ notifications: [] }))) {
  const shape = {
    getPending: jest.fn(async () => ({ notifications: pending })),
    schedule: scheduleImpl,
  }
  return { shape, loader: async () => shape as never }
}

const saved: Pending = {
  id: BACKUP_REMINDER_NOTIFICATION_ID,
  title: "Auto backup",
  body: "Keep the desktop online",
  schedule: { every: "day", count: 3 },
  extra: { route: "/me/backup" },
}

describe("rearmBackupReminder", () => {
  it("schedules the saved Android reminder again from its own pending record", async () => {
    const { shape, loader } = plugin([{ id: 7, title: "other", body: "" }, saved])
    await expect(rearmBackupReminder({ loader, platform: () => "android" })).resolves.toBe(
      "rearmed"
    )
    expect(shape.schedule).toHaveBeenCalledTimes(1)
    const call = (
      shape.schedule.mock.calls[0] as unknown as [{ notifications: Array<Record<string, unknown>> }]
    )[0]
    expect(call.notifications).toEqual([
      expect.objectContaining({
        id: BACKUP_REMINDER_NOTIFICATION_ID,
        title: "Auto backup",
        body: "Keep the desktop online",
        schedule: { every: "day", count: 3 },
        extra: { route: "/me/backup" },
      }),
    ])
    // Other saved notifications are left alone.
    expect(call.notifications).toHaveLength(1)
  })

  it("does nothing when no reminder is saved", async () => {
    const { shape, loader } = plugin([{ id: 7, title: "other", body: "" }])
    await expect(rearmBackupReminder({ loader, platform: () => "android" })).resolves.toBe(
      "not-scheduled"
    )
    expect(shape.schedule).not.toHaveBeenCalled()
  })

  it("leaves iOS alone, whose pending list is already armed", async () => {
    const { shape, loader } = plugin([saved])
    await expect(rearmBackupReminder({ loader, platform: () => "ios" })).resolves.toBe(
      "unsupported"
    )
    expect(shape.getPending).not.toHaveBeenCalled()
  })

  it("reports a failed re-arm", async () => {
    const { loader } = plugin(
      [saved],
      jest.fn(async () => {
        throw new Error("notifications disabled")
      })
    )
    await expect(rearmBackupReminder({ loader, platform: () => "android" })).resolves.toBe("failed")
  })
})
