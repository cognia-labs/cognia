/** @jest-environment jsdom */

import { createDbTestFixture } from "./test-fixture"
import {
  appendPluginAuditRows,
  countPluginAuditRows,
  deletePluginAuditRows,
  prunePluginAuditLog,
  queryPluginAuditRows,
  type PluginAuditLogRow,
} from "./plugin-audit-log"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function row(id: string, overrides: Partial<PluginAuditLogRow> = {}): PluginAuditLogRow {
  return {
    id,
    pluginId: "p",
    timestamp: Number(id.replace(/\D/g, "")),
    permission: "clipboard:read",
    action: "check",
    allowed: true,
    ...overrides,
  }
}

const ROWS = [
  row("a1"),
  row("a2", { allowed: false, action: "deny" }),
  row("a3", { permission: "network:fetch" }),
  row("a4", { pluginId: "other" }),
  row("a5", { context: "API call: read" }),
]

describe("plugin audit log table", () => {
  beforeEach(() => appendPluginAuditRows(ROWS))

  it("pages newest first", async () => {
    const ids = async (limit: number, offset?: number) =>
      (await queryPluginAuditRows({}, { limit, offset })).map((entry) => entry.id)
    expect(await ids(2)).toEqual(["a5", "a4"])
    expect(await ids(2, 2)).toEqual(["a3", "a2"])
    expect(await ids(0)).toEqual([])
    expect(await queryPluginAuditRows({}, { limit: 1 })).toEqual([ROWS[4]])
  })

  it("filters by plugin, permission, action, outcome and time window", async () => {
    const ids = async (filter: Parameters<typeof queryPluginAuditRows>[0]) =>
      (await queryPluginAuditRows(filter, { limit: 50 })).map((entry) => entry.id)
    expect(await ids({ pluginId: "p" })).toEqual(["a5", "a3", "a2", "a1"])
    expect(await ids({ permission: "network:fetch" })).toEqual(["a3"])
    expect(await ids({ action: "deny" })).toEqual(["a2"])
    expect(await ids({ allowed: false })).toEqual(["a2"])
    expect(await ids({ since: 2, until: 4 })).toEqual(["a3", "a2"])
    expect(await ids({ pluginId: "p", since: 2, until: 5 })).toEqual(["a3", "a2"])
    expect(await ids({ pluginId: "p", since: 3 })).toEqual(["a5", "a3"])
    expect(await ids({ pluginId: "p", allowed: true, since: 2 })).toEqual(["a5", "a3"])
  })

  it("counts matching rows", async () => {
    await expect(countPluginAuditRows({})).resolves.toBe(5)
    await expect(countPluginAuditRows({ pluginId: "p", allowed: true })).resolves.toBe(3)
    await expect(countPluginAuditRows({ until: 3 })).resolves.toBe(2)
  })

  it("prunes by age, then by row cap, oldest first", async () => {
    await expect(prunePluginAuditLog({ before: 2, maxRows: 3 })).resolves.toBe(2)
    expect((await queryPluginAuditRows({}, { limit: 10 })).map((entry) => entry.id)).toEqual([
      "a5",
      "a4",
      "a3",
    ])
    await expect(prunePluginAuditLog({ before: 0, maxRows: 10 })).resolves.toBe(0)
  })

  it("deletes one plugin's rows", async () => {
    await expect(deletePluginAuditRows("p")).resolves.toBe(4)
    expect((await queryPluginAuditRows({}, { limit: 10 })).map((entry) => entry.id)).toEqual(["a4"])
  })
})
