/** @jest-environment jsdom */

import type { DBCore, DBCoreCursor } from "dexie"

import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  appendPluginAuditRows,
  countPluginAuditRows,
  deletePluginAuditRows,
  listPluginAuditFacets,
  loadPluginAuditRows,
  prunePluginAuditLog,
  queryPluginAuditRows,
  snapshotPluginAuditRows,
  type PluginAuditLogFilter,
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

  it("prunes by age", async () => {
    await expect(prunePluginAuditLog({ before: 2 })).resolves.toBe(1)
    expect((await queryPluginAuditRows({}, { limit: 10 })).map((entry) => entry.id)).toEqual([
      "a5",
      "a4",
      "a3",
      "a2",
    ])
    await expect(prunePluginAuditLog({ before: 0 })).resolves.toBe(0)
  })

  it("lists every stored plugin and permission once, sorted", async () => {
    await expect(listPluginAuditFacets()).resolves.toEqual({
      pluginIds: ["other", "p"],
      permissions: ["clipboard:read", "network:fetch"],
    })
    await getDb().pluginAuditLog.clear()
    await expect(listPluginAuditFacets()).resolves.toEqual({ pluginIds: [], permissions: [] })
  })

  it("deletes one plugin's rows", async () => {
    await expect(deletePluginAuditRows("p")).resolves.toBe(4)
    expect((await queryPluginAuditRows({}, { limit: 10 })).map((entry) => entry.id)).toEqual(["a4"])
  })
})

describe("row cap", () => {
  const stored = async () =>
    (await getDb().pluginAuditLog.orderBy("timestamp").primaryKeys()).join(" ")

  it("holds after every write, dropping the oldest", async () => {
    await appendPluginAuditRows([row("a1"), row("a2"), row("a3")], 3)
    await appendPluginAuditRows([row("a4"), row("a5")], 3)
    expect(await stored()).toBe("a3 a4 a5")
    // A row that waited longer than the ones already stored is the oldest.
    await appendPluginAuditRows([row("a2")], 3)
    expect(await stored()).toBe("a3 a4 a5")
  })

  it("trims a table that is already past the cap", async () => {
    await appendPluginAuditRows([row("a1"), row("a2"), row("a3"), row("a4")])
    await appendPluginAuditRows([row("a5")], 2)
    expect(await stored()).toBe("a4 a5")
  })

  it("counts rows other writers stored and rows deleted since", async () => {
    await Promise.all([
      appendPluginAuditRows([row("a1"), row("a2"), row("a3")], 4),
      appendPluginAuditRows([row("a4"), row("a5"), row("a6")], 4),
    ])
    expect(await stored()).toBe("a3 a4 a5 a6")
    await deletePluginAuditRows("p")
    await appendPluginAuditRows([row("a7"), row("a8"), row("a9")], 4)
    expect(await stored()).toBe("a7 a8 a9")
  })
})

describe("reading a large log", () => {
  const SIZE = 4_000
  const PERMISSIONS = ["clipboard:read", "network:fetch", "shell:execute", "clipboard:read"]
  // Four rows share each timestamp, and the ids do not follow the time order.
  const LARGE = Array.from({ length: SIZE }, (_, index) =>
    row(`r${(index * 1_337) % SIZE}`.padEnd(6, "x"), {
      timestamp: 1_000 + Math.floor(index / 4),
      pluginId: `p${index % 5}`,
      permission: index % 200 === 0 ? "rare" : PERMISSIONS[index % 4],
      action: index % 7 === 0 ? "deny" : "check",
      allowed: index % 7 !== 0,
    })
  )

  const matching = (filter: PluginAuditLogFilter) =>
    LARGE.filter(
      (entry) =>
        (filter.pluginId === undefined || entry.pluginId === filter.pluginId) &&
        (filter.permission === undefined || entry.permission === filter.permission) &&
        (filter.action === undefined || entry.action === filter.action) &&
        (filter.allowed === undefined || entry.allowed === filter.allowed) &&
        (filter.since === undefined || entry.timestamp >= filter.since) &&
        (filter.until === undefined || entry.timestamp < filter.until)
    )
      .sort((a, b) => b.timestamp - a.timestamp || (a.id < b.id ? 1 : -1))
      .map((entry) => entry.id)

  /** Ids of the rows whose values were loaded, below everything Dexie does. */
  const loaded: string[] = []
  const countLoads = {
    stack: "dbcore" as const,
    name: "CountAuditRowLoads",
    create: (down: DBCore): Partial<DBCore> => ({
      ...down,
      table: (name) => {
        const table = down.table(name)
        if (name !== "pluginAuditLog") return table
        const note = (rows: readonly (PluginAuditLogRow | undefined)[]) =>
          loaded.push(...rows.flatMap((entry) => (entry ? [entry.id] : [])))
        return {
          ...table,
          getMany: async (request) => {
            const rows = await table.getMany(request)
            note(rows)
            return rows
          },
          query: async (request) => {
            const response = await table.query(request)
            if (request.values) note(response.result)
            return response
          },
          openCursor: async (request) => {
            const cursor = await table.openCursor(request)
            if (!cursor || !request.values) return cursor
            return Object.create(cursor, {
              value: {
                get: () => {
                  note([cursor.value])
                  return cursor.value
                },
              },
              key: { get: () => cursor.key },
              primaryKey: { get: () => cursor.primaryKey },
              done: { get: () => cursor.done },
              continue: { value: (key?: unknown) => cursor.continue(key) },
              advance: { value: (count: number) => cursor.advance(count) },
              stop: { value: (value?: unknown) => cursor.stop(value) },
              start: { value: (step: () => void) => cursor.start(step) },
            }) as DBCoreCursor
          },
        }
      },
    }),
  }

  beforeAll(async () => {
    const db = getDb()
    db.close({ disableAutoOpen: false })
    db.use(countLoads)
    await db.open()
  })
  afterAll(async () => {
    const db = getDb()
    db.close({ disableAutoOpen: false })
    db.unuse(countLoads)
    await db.open()
  })
  beforeEach(async () => {
    await appendPluginAuditRows(LARGE)
    loaded.length = 0
  })

  const pageIds = async (filter: PluginAuditLogFilter, limit: number, offset?: number) =>
    (await queryPluginAuditRows(filter, { limit, offset })).map((entry) => entry.id)

  it.each<[string, PluginAuditLogFilter]>([
    ["permission", { permission: "network:fetch" }],
    ["a rare permission", { permission: "rare" }],
    ["permission and plugin", { permission: "clipboard:read", pluginId: "p3" }],
    ["permission and window", { permission: "shell:execute", since: 1_100, until: 1_700 }],
    ["permission, plugin and window", { permission: "rare", pluginId: "p0", since: 1_300 }],
  ])("pages and counts by %s loading only the page's rows", async (_name, filter) => {
    const expected = matching(filter)
    expect(expected.length).toBeGreaterThan(5)
    await expect(countPluginAuditRows(filter)).resolves.toBe(expected.length)
    expect(loaded).toEqual([])
    for (const offset of [0, 3, expected.length - 2, expected.length]) {
      loaded.length = 0
      expect(await pageIds(filter, 5, offset)).toEqual(expected.slice(offset, offset + 5))
      expect(loaded.length).toBe(Math.min(5, expected.length - offset))
    }
  })

  it("keeps the order of rows with one timestamp across pages, whatever the filter", async () => {
    for (const filter of [{}, { pluginId: "p1" }, { permission: "network:fetch" }]) {
      const paged: string[] = []
      for (let offset = 0; offset < 60; offset += 7)
        paged.push(...(await pageIds(filter, 7, offset)))
      expect(paged).toEqual(matching(filter).slice(0, 63))
    }
  })

  it.each<[string, PluginAuditLogFilter]>([
    ["action", { action: "deny" }],
    ["outcome and permission", { allowed: false, permission: "rare" }],
    ["action, plugin and window", { action: "deny", pluginId: "p2", since: 1_200, until: 1_900 }],
  ])("pages and counts by %s, which no index covers", async (_name, filter) => {
    const expected = matching(filter)
    await expect(countPluginAuditRows(filter)).resolves.toBe(expected.length)
    expect(await pageIds(filter, 10)).toEqual(expected.slice(0, 10))
    expect(await pageIds(filter, 10, expected.length - 4)).toEqual(expected.slice(-4))
  })

  it("stops loading once an unindexed filter's page is full", async () => {
    await pageIds({ action: "deny" }, 10)
    expect(loaded.length).toBeLessThan(200)
  })

  it("loads a snapshot in pieces while rows are written and deleted", async () => {
    const filter = { permission: "network:fetch" }
    const expected = matching(filter)
    const { ids, oldestStored } = await snapshotPluginAuditRows(filter)
    expect(ids).toEqual(expected)
    expect(oldestStored).toBe(1_000)

    const first = await loadPluginAuditRows(ids.slice(0, 500), filter)
    // Newest, mid-range and already-passed rows arrive; two unread rows go.
    await appendPluginAuditRows(
      [5_000, 1_500, 1_998].map((timestamp, index) =>
        row(`late${index}`, { timestamp, permission: "network:fetch" })
      )
    )
    await getDb().pluginAuditLog.bulkDelete(ids.slice(600, 602))
    const second = await loadPluginAuditRows(ids.slice(500), filter)
    expect([...first.rows, ...second.rows].map((entry) => entry.id)).toEqual([
      ...expected.slice(0, 600),
      ...expected.slice(602),
    ])
    expect([first.removed, second.removed]).toEqual([0, 2])
  })
})
