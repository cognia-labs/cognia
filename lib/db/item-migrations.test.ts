/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import {
  advanceItemMigration,
  claimItemMigration,
  getItemMigration,
  latestItemMigration,
  listHostItemMigrations,
  listItemMigrations,
  listUnfinishedItemMigrations,
  putItemMigration,
  type ItemMigrationRow,
} from "./item-migrations"
import { __resetDbForTesting, getDb } from "./schema"

function row(overrides: Partial<ItemMigrationRow> = {}): ItemMigrationRow {
  return {
    operationId: "op-1",
    direction: "move",
    itemKind: "scheduled-task",
    itemId: "task-1",
    itemLabel: "Morning digest",
    hostId: "mini",
    hostLabel: "Mac mini",
    localStatus: "active",
    state: "prepared",
    history: [{ state: "prepared", at: 1 }],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

beforeEach(async () => {
  __resetDbForTesting()
  await getDb().itemMigrations.clear()
}, 15_000)

describe("item migration journal", () => {
  it("records each step in order and remembers the host's id once known", async () => {
    await putItemMigration(row())
    await advanceItemMigration("op-1", { state: "created", remoteItemId: "task-1" }, 2)
    const next = await advanceItemMigration("op-1", { state: "fenced", detail: "placeholder" }, 3)
    expect(next).toMatchObject({ state: "fenced", remoteItemId: "task-1", updatedAt: 3 })
    expect(next.history).toEqual([
      { state: "prepared", at: 1 },
      { state: "created", at: 2 },
      { state: "fenced", at: 3, detail: "placeholder" },
    ])
    expect(await getItemMigration("op-1")).toEqual(next)
  })

  it("keeps a failure's resume point until the operation moves on", async () => {
    await putItemMigration(row())
    const failed = await advanceItemMigration("op-1", {
      state: "failed",
      resumeFrom: "created",
      error: "host did not answer",
    })
    expect(failed).toMatchObject({ resumeFrom: "created", error: "host did not answer" })
    const resumed = await advanceItemMigration("op-1", { state: "fenced" })
    expect(resumed.error).toBeUndefined()
    expect(resumed.resumeFrom).toBeUndefined()
  })

  it("refuses to advance an operation it never recorded", async () => {
    await expect(advanceItemMigration("op-missing", { state: "created" })).rejects.toThrow(
      /item_migration_missing/
    )
  })

  it("lists by item, by host and what is still unfinished", async () => {
    await putItemMigration(
      row({ operationId: "op-1", state: "completed", createdAt: 1, updatedAt: 5 })
    )
    await putItemMigration(
      row({
        operationId: "op-2",
        direction: "take-back",
        state: "awaiting-host",
        createdAt: 2,
        updatedAt: 6,
      })
    )
    await putItemMigration(
      row({
        operationId: "op-3",
        itemId: "task-2",
        hostId: "vps",
        state: "failed",
        createdAt: 3,
        updatedAt: 4,
      })
    )
    expect(
      (await listItemMigrations("scheduled-task", "task-1")).map((r) => r.operationId)
    ).toEqual(["op-1", "op-2"])
    expect((await latestItemMigration("scheduled-task", "task-1"))?.operationId).toBe("op-2")
    expect(await latestItemMigration("bot-installation", "task-1")).toBeUndefined()
    expect((await listHostItemMigrations("mini")).map((r) => r.operationId)).toEqual([
      "op-2",
      "op-1",
    ])
    expect((await listUnfinishedItemMigrations()).map((r) => r.operationId)).toEqual([
      "op-2",
      "op-3",
    ])
  })

  it("never regresses a completed migration to failed or an earlier step (W01)", async () => {
    await putItemMigration(
      row({ operationId: "op-mono", state: "fenced", history: [{ state: "fenced", at: 10 }] })
    )
    const done = await advanceItemMigration("op-mono", { state: "completed" }, 20)
    expect(done.state).toBe("completed")

    const afterLateFail = await advanceItemMigration(
      "op-mono",
      { state: "failed", resumeFrom: "fenced", error: "late timeout" },
      30
    )
    expect(afterLateFail.state).toBe("completed")
    expect(afterLateFail.history.map((h) => h.state)).toEqual(["fenced", "completed"])
  })

  it("resumes a prepared take-back only for the same host and remote item", async () => {
    const prepared = row({ direction: "take-back", remoteItemId: "remote-1" })
    await putItemMigration(prepared)
    const retry = { ...prepared, operationId: "retry", localStatus: "paused" }
    await expect(claimItemMigration(retry)).resolves.toEqual({ row: prepared, resumed: true })
    await expect(claimItemMigration({ ...retry, hostId: "vps" })).rejects.toThrow(
      /migration_conflict/
    )
    await expect(claimItemMigration({ ...retry, remoteItemId: "other" })).rejects.toThrow(
      /migration_conflict/
    )
    const recovered = await claimItemMigration({ ...retry, moveOperationId: "original" })
    expect(recovered.row.moveOperationId).toBe("original")
    expect((await getItemMigration(prepared.operationId))?.moveOperationId).toBe("original")
    await expect(claimItemMigration({ ...retry, moveOperationId: "different" })).rejects.toThrow(
      /migration_conflict/
    )
    expect(await getItemMigration("retry")).toBeUndefined()
  })

  it("atomically claims or rejects competing cross-host moves for the same item (W01)", async () => {
    const first = await claimItemMigration(row({ operationId: "op-a", hostId: "host-a" }))
    expect(first.resumed).toBe(false)
    const resumed = await claimItemMigration(row({ operationId: "op-a2", hostId: "host-a" }))
    expect(resumed.resumed).toBe(true)
    expect(resumed.row.operationId).toBe("op-a")

    await expect(
      claimItemMigration(row({ operationId: "op-b", hostId: "host-b" }))
    ).rejects.toThrow(/migration_conflict/)
  })
})

it("T066 retains the occurrence target and moved slot across a failed take-back", async () => {
  const runAt = new Date("2030-04-20T10:30:00.000Z")
  const replacesSlot = new Date("2030-04-20T11:00:00.000Z")
  const snapshot = {
    id: "task-1",
    status: "active",
    target: {
      expectedCreatedAt: "2030-04-20T10:00:00.000Z",
      expectedUpdatedAt: "2030-04-20T10:01:00.000Z",
      expectedDefinitionRevision: "new",
      expectedNextRunAt: runAt.toISOString(),
    },
    timing: {
      trigger: {
        type: "interval" as const,
        intervalMs: 3_600_000,
        nextRunOverride: { runAt, replacesSlot },
      },
      nextRunAt: runAt,
    },
    runStats: { runCount: 2, successCount: 1, failureCount: 1 },
  }
  await putItemMigration(row({ direction: "take-back" }))
  await advanceItemMigration("op-1", { state: "prepared", takeBackTasks: [snapshot] })
  await advanceItemMigration("op-1", {
    state: "failed",
    resumeFrom: "prepared",
    error: "write failed",
  })
  expect((await getItemMigration("op-1"))?.takeBackTasks).toEqual([snapshot])
})
