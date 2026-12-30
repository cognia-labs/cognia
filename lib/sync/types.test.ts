import type { SyncOutcome, SyncableTable, SyncTombstoneRow } from "./types"

it("can read both legacy project markers and a settled contents decision", () => {
  const previous: SyncTombstoneRow = { table: "projects", id: "w", deletedAt: 100 }
  const detached: SyncTombstoneRow = { ...previous, projectRemovalMode: "detach" }
  expect(previous.projectRemovalMode).toBeUndefined()
  expect(detached.projectRemovalMode).toBe("detach")
})

function appliedRows(outcome: SyncOutcome): number {
  return outcome.ok ? outcome.result.applied : 0
}

it("keeps successful and failed sync outcomes safely discriminated", () => {
  const table = "templateDefinitions" satisfies SyncableTable
  const success = {
    ok: true,
    result: { table, applied: 3, nextSince: 42, nextCursor: "page-3" },
  } satisfies SyncOutcome
  const failure = {
    ok: false,
    failure: {
      table,
      reason: "transport",
      message: "offline",
      progress: { table, applied: 2, nextSince: 41, nextCursor: "page-2" },
    },
  } satisfies SyncOutcome

  expect(appliedRows(success)).toBe(3)
  expect(appliedRows(failure)).toBe(0)
})

it("keeps cancellation local to a cursor without changing durable fields", () => {
  const cursor: import("./types").SyncCursor = {
    since: 9,
    cursor: "opaque",
    assertCurrent: () => {},
  }
  expect(JSON.parse(JSON.stringify(cursor))).toEqual({ since: 9, cursor: "opaque" })
})

it("keeps removed plugin IDs in target-local sync metadata outside outbound data and backups", async () => {
  const { ACCOUNT_SYNC_TABLES, COMPANION_SYNC_TABLES, PORTABLE_BACKUP_TABLES, policyForTable } =
    await import("@/lib/data-governance/table-catalog")
  expect(policyForTable("hostSyncCursors")?.accountScope).toBe("runtime-target")
  expect(ACCOUNT_SYNC_TABLES.has("hostSyncCursors")).toBe(false)
  expect(COMPANION_SYNC_TABLES.has("hostSyncCursors")).toBe(false)
  expect(PORTABLE_BACKUP_TABLES.has("hostSyncCursors")).toBe(false)
})

it("requests a paged baseline for tables with a revision cursor", async () => {
  const { PAGED_SYNC_TABLES } = await import("./types")
  expect(PAGED_SYNC_TABLES).toEqual(
    expect.arrayContaining([
      "characters",
      "sessions",
      "projects",
      "skills",
      "chatTemplates",
      "sessionFolders",
    ])
  )
})
