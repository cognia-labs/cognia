/** @jest-environment jsdom */

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { estimateValueBytes } from "@/lib/plugin/dexie/data-snapshots"
import { estimatePluginStorage } from "./storage-estimate"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("estimatePluginStorage", () => {
  it("lists host rows about the plugin even when it declared no tables", async () => {
    const db = getDb()
    const telemetry = {
      id: "p|0|tool|run",
      pluginId: "p",
      hourStart: 0,
      channel: "tool" as const,
      name: "run",
      calls: 1,
      failures: 0,
      totalMs: 1,
      latencyBuckets: [1],
      updatedAt: 1,
    }
    await db.pluginTelemetry.bulkPut([telemetry, { ...telemetry, id: "other", pluginId: "q" }])
    await db.pluginAuditLog.bulkPut([
      {
        id: "a1",
        pluginId: "p",
        timestamp: 1,
        permission: "clipboard:read",
        action: "check",
        allowed: true,
      },
      {
        id: "a2",
        pluginId: "p",
        timestamp: 2,
        permission: "clipboard:read",
        action: "check",
        allowed: false,
      },
    ])

    const estimate = await estimatePluginStorage("p", db)

    expect(estimate.unavailableTables).toEqual([])
    expect(estimate.tables.map((entry) => entry.table).sort()).toEqual([
      "pluginAnalytics",
      "pluginAuditLog",
      "pluginDataSnapshotRows",
      "pluginDataSnapshots",
      "pluginStorage",
      "pluginTelemetry",
    ])
    const byTable = Object.fromEntries(estimate.tables.map((entry) => [entry.table, entry]))
    expect(byTable.pluginTelemetry).toEqual({
      table: "pluginTelemetry",
      kind: "host",
      rows: 1,
      estimatedBytes: estimateValueBytes(telemetry),
    })
    expect(byTable.pluginAuditLog.rows).toBe(2)
    expect(byTable.pluginAnalytics).toMatchObject({ rows: 0, estimatedBytes: 0 })
    expect(estimate.totalRows).toBe(3)
    expect(estimate.totalBytes).toBe(
      byTable.pluginTelemetry.estimatedBytes + byTable.pluginAuditLog.estimatedBytes
    )
    // Largest first.
    expect(estimate.tables[0].estimatedBytes).toBeGreaterThanOrEqual(
      estimate.tables[1].estimatedBytes
    )
  })

  it("estimates declared plugin tables and skips a recorded one that is not on disk", async () => {
    const db = getDb()
    await db.pluginDexieMeta.put({
      pluginId: "p",
      tableNames: ["p:notes", "p:retired"],
      dexieVersion: 1,
      appliedAt: 1,
    })
    db.close()
    db.version(db.verno + 1).stores({ "p:notes": "++id" })
    await db.open()
    await db.table("p:notes").bulkAdd([{ text: "a" }, { text: "b" }])

    const estimate = await estimatePluginStorage("p", db)

    expect(estimate.tables.find((entry) => entry.table === "p:notes")).toEqual({
      table: "p:notes",
      kind: "plugin",
      rows: 2,
      estimatedBytes: estimateValueBytes({ id: 1, text: "a" }) * 2,
    })
    // Never declared in this schema and not on disk: neither listed nor unavailable.
    expect(estimate.tables.some((entry) => entry.table === "p:retired")).toBe(false)
    expect(estimate.unavailableTables).toEqual([])
  })

  it("counts the rows of the plugin's data snapshots", async () => {
    const db = getDb()
    await db.pluginDataSnapshots.put({
      kind: "captured",
      id: "s1",
      pluginId: "p",
      dataVersion: 1,
      migratedTo: 2,
      createdAt: 1,
      tables: [],
      rows: 1,
      bytes: 1,
    })
    await db.pluginDataSnapshotRows.put({
      snapshotId: "s1",
      table: "p:notes",
      chunk: 0,
      values: [{ id: 1 }],
    })

    const estimate = await estimatePluginStorage("p", db)
    const byTable = Object.fromEntries(estimate.tables.map((entry) => [entry.table, entry]))
    expect(byTable.pluginDataSnapshots.rows).toBe(1)
    expect(byTable.pluginDataSnapshotRows.rows).toBe(1)
    expect(byTable.pluginDataSnapshotRows.estimatedBytes).toBeGreaterThan(0)
  })

  it("lists a declared table on disk that the live schema cannot address as unavailable", async () => {
    await getDb().pluginDexieMeta.put({
      pluginId: "p",
      tableNames: ["p:retired"],
      dexieVersion: 1,
      appliedAt: 1,
    })
    const empty = {
      count: async () => 0,
      limit: () => ({ toArray: async () => [] }),
      toArray: async () => [],
    }
    const fakeDb = {
      isOpen: () => true,
      tables: [],
      backendDB: () => ({ objectStoreNames: ["p:retired"] }),
      table: () => ({ where: () => ({ equals: () => empty, anyOf: () => empty }) }),
    }

    const estimate = await estimatePluginStorage("p", fakeDb as never)

    expect(estimate.unavailableTables).toEqual(["p:retired"])
    expect(estimate.tables.every((entry) => entry.kind === "host")).toBe(true)
    expect(estimate.totalRows).toBe(0)
  })
})
