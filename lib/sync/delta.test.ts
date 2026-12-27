/**
 * @jest-environment jsdom
 */
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import {
  cutWirePage,
  DELTA_PAGE_BYTES,
  excludeLiveIds,
  readTableDelta,
  readTableSnapshot,
  type TableDeltaReader,
} from "./delta"

interface Row {
  id: string
  updatedAt: number
  body?: string
  mirrored?: boolean
}

describe("a paged table (S09)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(dbFixture.restore)
  afterAll(dbFixture.dispose)

  const put = (rows: Row[]) => getDb().table("issues").bulkPut(rows)
  const remove = async (id: string, deletedAt: number) => {
    await getDb().table("issues").delete(id)
    await getDb().syncTombstones.put({ table: "issues", id, deletedAt })
  }
  const reader = (over: Partial<TableDeltaReader<Row>> = {}) => ({
    read: (since: number) => (db: ReturnType<typeof getDb>, limit: number) =>
      db.table<Row>("issues").where("updatedAt").above(since).limit(limit).toArray(),
    options: { pageRows: 3, ...over },
  })

  /** Pull the way a client does: to the last page, each from where the last ended. */
  async function drain(over: Partial<TableDeltaReader<Row>> = {}, from = 0) {
    const { read, options } = reader(over)
    const pages = []
    for (let since = from; ;) {
      const page = await readTableDelta<Row>("issues", since, { read: read(since), ...options })
      pages.push(page)
      if (!page.has_more) return pages
      expect(page.next_since).toBeGreaterThan(since)
      since = page.next_since
    }
  }
  const idsOf = (pages: Array<{ rows: Row[] }>) =>
    pages.map((page) => page.rows.map((row) => row.id).sort())

  it("sends every row once, a page at a time", async () => {
    await put(Array.from({ length: 7 }, (_, i) => ({ id: `r${i}`, updatedAt: i + 1 })))
    expect(idsOf(await drain())).toEqual([["r0", "r1", "r2"], ["r3", "r4", "r5"], ["r6"]])
  })

  it("never cuts a page inside one instant", async () => {
    await put([
      { id: "a", updatedAt: 1 },
      { id: "b", updatedAt: 2 },
      { id: "tie-1", updatedAt: 3 },
      { id: "tie-2", updatedAt: 3 },
      { id: "z", updatedAt: 4 },
    ])
    expect(idsOf(await drain())).toEqual([
      ["a", "b"],
      ["tie-1", "tie-2", "z"],
    ])
  })

  it("sends an instant over the limit whole", async () => {
    await put([
      ...Array.from({ length: 9 }, (_, i) => ({ id: `tie-${i}`, updatedAt: 5 })),
      { id: "after", updatedAt: 6 },
    ])
    const pages = await drain()
    expect(pages.map((page) => page.rows.length)).toEqual([9, 1])
  })

  it("bounds a page by the bytes its rows take on the wire", async () => {
    const body = "\u4e2d".repeat(100) // 300 bytes encoded
    await put(Array.from({ length: 4 }, (_, i) => ({ id: `r${i}`, updatedAt: i + 1, body })))
    expect(idsOf(await drain({ pageRows: 100, pageBytes: 700 }))).toEqual([
      ["r0", "r1"],
      ["r2", "r3"],
    ])
    // What a projection drops does not count.
    const slim = await drain({
      pageRows: 100,
      pageBytes: 700,
      wire: ({ body: _body, ...row }) => row,
    })
    expect(slim).toHaveLength(1)
    // A row over the limit by itself still crosses.
    expect(idsOf(await drain({ pageRows: 100, pageBytes: 10 }))).toHaveLength(4)
  })

  it("reads past rows it does not serve", async () => {
    await put([
      ...Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, updatedAt: i + 1, mirrored: true })),
      { id: "own", updatedAt: 20 },
    ])
    expect(idsOf(await drain({ serves: (row) => !row.mirrored }))).toEqual([["own"]])
  })

  it("holds back a deletion newer than the page it sends", async () => {
    await put(Array.from({ length: 5 }, (_, i) => ({ id: `r${i}`, updatedAt: (i + 1) * 10 })))
    await remove("gone-early", 15)
    await remove("gone-late", 45)
    const pages = await drain()
    expect(pages.map((page) => page.deleted_ids)).toEqual([["gone-early"], ["gone-late"]])
    expect(pages.map((page) => page.next_since)).toEqual([30, 50])
  })

  it("sends a key deleted and made again as a row, wherever its own page is", async () => {
    await put([
      { id: "back", updatedAt: 1 },
      { id: "x", updatedAt: 20 },
    ])
    await getDb().syncTombstones.put({ table: "issues", id: "back", deletedAt: 10 })
    // The client already passed the row's own time; only its tombstone is new.
    const { read, options } = reader()
    const page = await readTableSnapshot<Row>("issues", 5, { read: read(5), ...options })
    expect(page.rows.map((row) => row.id).sort()).toEqual(["back", "x"])
    expect(page.deletedIds).toEqual([])
  })

  it("compares tombstones with the table's own key, which is not always its id", async () => {
    await getDb()
      .table("templateDefinitions")
      .put({ id: "def-1", storageKey: "pkg/def-1@2", updatedAt: 20 })
    await getDb().syncTombstones.bulkPut([
      { table: "templateDefinitions", id: "pkg/def-1@2", deletedAt: 10 },
      { table: "templateDefinitions", id: "def-1", deletedAt: 10 },
    ])
    const page = await readTableSnapshot<Row>("templateDefinitions", 0, {
      read: (db) => db.table<Row>("templateDefinitions").toArray(),
    })
    expect(page.deletedIds).toEqual(["def-1"])
  })
})

describe("cutWirePage (P01)", () => {
  const half = "x".repeat(DELTA_PAGE_BYTES / 2)
  const rows = (count: number, body = "") =>
    Array.from({ length: count }, (_, i) => ({ id: `r${i}`, body }))

  it("keeps every row when they fit, and says when more were read", async () => {
    expect(await cutWirePage(rows(2), 2)).toEqual({ rows: rows(2), wire: rows(2), hasMore: false })
    expect(await cutWirePage(rows(3), 2)).toMatchObject({ rows: rows(2), hasMore: true })
    expect(await cutWirePage([], 2)).toEqual({ rows: [], wire: [], hasMore: false })
  })

  it("measures the rows as they cross, not only as they are stored", async () => {
    const page = await cutWirePage(rows(5), 5, (stored) =>
      stored.map((row) => ({ ...row, body: half }))
    )
    expect(page.rows.map((row) => row.id)).toEqual(["r0"])
    expect(page.wire).toHaveLength(1)
    expect(page.hasMore).toBe(true)
  })

  it("projects only what may fit", async () => {
    const project = jest.fn((stored: Array<{ id: string; body: string }>) => stored)
    await cutWirePage(rows(50, half), 50, project)
    expect(project.mock.calls[0][0]).toHaveLength(1)
  })

  it("sends a row over the budget alone", async () => {
    const page = await cutWirePage(rows(2, half + half), 2)
    expect(page).toMatchObject({ rows: [{ id: "r0" }], hasMore: true })
  })

  it("refuses a projection that would misplace the cursor", async () => {
    await expect(cutWirePage(rows(2), 2, (stored) => stored.slice(1))).rejects.toThrow("row count")
  })
})

describe("excludeLiveIds", () => {
  it("drops tombstoned ids whose row is in the same delta", () => {
    expect(excludeLiveIds([{ id: "back" }, { id: "fresh" }], ["back", "gone"])).toEqual(["gone"])
    expect(excludeLiveIds([], ["a", "b"])).toEqual(["a", "b"])
    expect(excludeLiveIds([{ id: "s1" }], [])).toEqual([])
  })
})
