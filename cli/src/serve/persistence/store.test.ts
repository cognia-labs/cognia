/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import Dexie from "dexie"

import { installSqliteIndexedDb } from "@/lib/db/sqlite-indexeddb"
import { durabilityRoot, sqliteFile } from "./backend"
import { openDurabilityStore } from "./store"
import { DurabilityFault } from "./types"

describe("openDurabilityStore (direct on-disk SqliteIDB)", () => {
  let home: string

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-store-"))
  })

  afterEach(() => {
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  })

  it("persists Dexie writes directly on disk and reopens cleanly across restarts", async () => {
    const makeSources = async () => {
      const db = new Dexie("CogniaDB")
      db.version(1).stores({ items: "id, tag", transientRuns: "id" })
      return [{ name: db.name, db: db as never, excludeTables: ["transientRuns"] }]
    }

    const first = await openDurabilityStore({
      home,
      accountId: "acct1",
      getSources: makeSources,
    })
    expect(first.sequence()).toBe(0)
    const db1 = first.sources[0].db as unknown as Dexie
    await db1.table("items").put({ id: "k1", tag: "alpha", payload: { n: 1 } })
    await db1.table("transientRuns").put({ id: "r1" })
    expect(first.sequence()).toBe(2)
    await first.close()

    expect(fs.existsSync(sqliteFile(durabilityRoot(home, "acct1")))).toBe(true)

    const second = await openDurabilityStore({
      home,
      accountId: "acct1",
      getSources: makeSources,
    })
    try {
      const db2 = second.sources[0].db as unknown as Dexie
      expect(await db2.table("items").get("k1")).toEqual({
        id: "k1",
        tag: "alpha",
        payload: { n: 1 },
      })
      // Excluded high-churn table is cleared on restart
      expect(await db2.table("transientRuns").count()).toBe(0)
    } finally {
      await second.close()
    }
  })

  it("refuses a concurrent second writer on the same account root", async () => {
    const makeSources = async () => {
      const db = new Dexie("CogniaDB")
      db.version(1).stores({ items: "id" })
      return [{ name: db.name, db: db as never }]
    }

    const first = await openDurabilityStore({
      home,
      accountId: "acct-busy",
      getSources: makeSources,
    })
    try {
      await expect(
        openDurabilityStore({ home, accountId: "acct-busy", getSources: makeSources })
      ).rejects.toMatchObject({ code: "writer-busy" })
    } finally {
      await first.close()
    }
  })

  it("refuses an already-open Dexie handle", async () => {
    const db = new Dexie("CogniaDB")
    db.version(1).stores({ items: "id" })
    await db.open()
    try {
      await expect(
        openDurabilityStore({
          home,
          accountId: "acct-open",
          getSources: async () => [{ name: db.name, db: db as never }],
        })
      ).rejects.toBeInstanceOf(DurabilityFault)
    } finally {
      db.close()
    }
  })
})
