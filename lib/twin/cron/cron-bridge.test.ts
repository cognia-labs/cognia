/** @jest-environment jsdom */
/**
 * Coverage for the M5 cron-bridge. Uses real Dexie (fake-indexeddb) so
 * the scheduler-db round-trip is exercised end-to-end.
 */

import "fake-indexeddb/auto"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import type { ScheduledTask } from "@/types/scheduler"
import { syncTwinCronToScheduler, CRON_PRESETS } from "./cron-bridge"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import {
  getTaskScheduler,
  initTaskScheduler,
  stopTaskScheduler,
} from "@/lib/scheduler/task-scheduler"
import { NodeTimingDriver } from "@/lib/scheduler/timing/node-driver"

let driver: NodeTimingDriver

beforeEach(async () => {
  await schedulerDb.clearAll()
  driver = new NodeTimingDriver()
  await initTaskScheduler(driver)
})

afterEach(() => stopTaskScheduler())

describe("syncTwinCronToScheduler", () => {
  it.each(["create", "delete"] as const)(
    "T006 T033 stops before the second %s when the first receipt crosses account epochs",
    async (action) => {
      const cron = { enabled: true, ingestSchedule: "0 * * * *", distillSchedule: "0 3 * * *" }
      if (action === "delete") await syncTwinCronToScheduler("stale", cron)
      const scheduler = getTaskScheduler()
      const reactivate = () => {
        activateAccountDatabase("other-twin-owner")
        clearAccountDatabaseSelection()
      }
      const operation =
        action === "delete"
          ? jest.spyOn(scheduler, "deleteTask").mockImplementationOnce(async () => {
              reactivate()
              return true
            })
          : jest.spyOn(scheduler, "createTask").mockImplementationOnce(async (task) => {
              reactivate()
              return task as ScheduledTask
            })
      try {
        await expect(
          syncTwinCronToScheduler("stale", action === "delete" ? undefined : cron)
        ).rejects.toMatchObject({ code: "database_scope_changed" })
        expect(operation).toHaveBeenCalledTimes(1)
      } finally {
        operation.mockRestore()
      }
    }
  )

  it.each(["update", "delete"] as const)(
    "T033 rejects a same-ID replacement before a managed %s",
    async (action) => {
      const cron = { enabled: true, ingestSchedule: "0 * * * *", distillSchedule: "" }
      await syncTwinCronToScheduler("edited", cron)
      const scheduler = getTaskScheduler()
      const id = "twin::edited::ingest"
      const replace = () => schedulerDb.mutateTask(id, () => ({ payload: { name: "new" } }))
      const update = scheduler.updateTask.bind(scheduler)
      const remove = scheduler.deleteTask.bind(scheduler)
      const operation =
        action === "delete"
          ? jest.spyOn(scheduler, "deleteTask").mockImplementationOnce(async (...args) => {
              await replace()
              return remove(...args)
            })
          : jest.spyOn(scheduler, "updateTask").mockImplementationOnce(async (...args) => {
              await replace()
              return update(...args)
            })
      try {
        await expect(
          syncTwinCronToScheduler("edited", action === "delete" ? undefined : cron)
        ).rejects.toMatchObject({ code: "MAINTENANCE_IDENTITY_COLLISION" })
        expect((await schedulerDb.getTask(id))?.payload).toEqual({ name: "new" })
      } finally {
        operation.mockRestore()
      }
    }
  )

  it("arms, retimes and disarms the live clock without restarting", async () => {
    const arm = jest.spyOn(driver, "arm")
    await syncTwinCronToScheduler("live", {
      enabled: true,
      ingestSchedule: "0 * * * *",
      distillSchedule: "",
      timezone: "UTC",
    })
    expect(getTaskScheduler().getStatus().scheduledCount).toBe(1)
    const previous = await schedulerDb.getTask("twin::live::ingest")
    expect(arm).toHaveBeenCalledWith(previous!.id, previous!.nextRunAt!.getTime())
    await syncTwinCronToScheduler("live", {
      enabled: true,
      ingestSchedule: "0 */6 * * *",
      distillSchedule: "",
      timezone: "UTC",
    })
    expect(getTaskScheduler().getStatus().scheduledCount).toBe(1)
    const next = await schedulerDb.getTask("twin::live::ingest")
    expect(arm).toHaveBeenCalledWith(next!.id, next!.nextRunAt!.getTime())
    expect(next!.nextRunAt!.getUTCHours() % 6).toBe(0)
    expect(arm.mock.calls.filter(([id]) => id === next!.id)).toHaveLength(2)
    await syncTwinCronToScheduler("live", {
      enabled: false,
      ingestSchedule: "",
      distillSchedule: "",
      timezone: "UTC",
    })
    expect(driver.armedCount).toBe(0)
  })
  it("creates both ingest + distill tasks when both schedules are set", async () => {
    const result = await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: CRON_PRESETS[0].value, // every hour
      distillSchedule: CRON_PRESETS[2].value, // daily 03:00
    })
    expect(result.ingest).toBe("created")
    expect(result.distill).toBe("created")
    expect(result.invalidExpressions).toEqual([])

    const ingest = await schedulerDb.getTask("twin::twin_a::ingest")
    const distill = await schedulerDb.getTask("twin::twin_a::distill")
    expect(ingest?.type).toBe("twin")
    expect(ingest?.trigger.cronExpression).toBe("0 * * * *")
    expect(distill?.trigger.cronExpression).toBe("0 3 * * *")
    expect(ingest?.payload).toMatchObject({ twinId: "twin_a", kind: "ingest" })
    expect(distill?.payload).toMatchObject({ twinId: "twin_a", kind: "distill" })
  })

  it("updates an existing row instead of duplicating it", async () => {
    await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: "0 * * * *",
      distillSchedule: "",
    })
    const result = await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: "0 */6 * * *",
      distillSchedule: "",
    })
    expect(result.ingest).toBe("updated")
    const ingest = await schedulerDb.getTask("twin::twin_a::ingest")
    expect(ingest?.trigger.cronExpression).toBe("0 */6 * * *")
  })

  it("deletes the matching task when its schedule is cleared", async () => {
    await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: "0 * * * *",
      distillSchedule: "0 3 * * *",
    })
    const result = await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: "",
      distillSchedule: "0 3 * * *",
    })
    expect(result.ingest).toBe("deleted")
    expect(result.distill).toBe("updated")
    expect(await schedulerDb.getTask("twin::twin_a::ingest")).toBeNull()
    expect(await schedulerDb.getTask("twin::twin_a::distill")).not.toBeNull()
  })

  it("deletes both tasks when enabled flips to false", async () => {
    await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: "0 * * * *",
      distillSchedule: "0 3 * * *",
    })
    const result = await syncTwinCronToScheduler("twin_a", {
      enabled: false,
      ingestSchedule: "0 * * * *",
      distillSchedule: "0 3 * * *",
    })
    expect(result.ingest).toBe("deleted")
    expect(result.distill).toBe("deleted")
  })

  it("does nothing for an undefined cron block when no prior rows exist", async () => {
    const result = await syncTwinCronToScheduler("twin_a", undefined)
    expect(result.ingest).toBe("skipped")
    expect(result.distill).toBe("skipped")
  })

  it("reports invalid cron expressions without writing rows", async () => {
    const result = await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: "not a cron",
      distillSchedule: "also bad",
    })
    expect(result.invalidExpressions).toEqual(["ingest: not a cron", "distill: also bad"])
    expect(await schedulerDb.getTask("twin::twin_a::ingest")).toBeNull()
    expect(await schedulerDb.getTask("twin::twin_a::distill")).toBeNull()
  })

  it("namespaces tasks per-twin so other twins are unaffected", async () => {
    await syncTwinCronToScheduler("twin_a", {
      enabled: true,
      ingestSchedule: "0 * * * *",
      distillSchedule: "",
    })
    await syncTwinCronToScheduler("twin_b", {
      enabled: true,
      ingestSchedule: "0 */6 * * *",
      distillSchedule: "",
    })
    expect((await schedulerDb.getTask("twin::twin_a::ingest"))?.trigger.cronExpression).toBe(
      "0 * * * *"
    )
    expect((await schedulerDb.getTask("twin::twin_b::ingest"))?.trigger.cronExpression).toBe(
      "0 */6 * * *"
    )
  })
})
