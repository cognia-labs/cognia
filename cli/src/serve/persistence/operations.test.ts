import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import Dexie from "dexie"

import { installSqliteIndexedDb } from "@/lib/db/sqlite-indexeddb"
import { sqliteDir, sqliteFile } from "./backend"
import { verifyDurability } from "./operations"

describe("persistence operations verifyDurability", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-ops-"))
  })

  afterEach(() => {
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("verifies healthy sqlite-idb-v1 stores including binary side files without mutating source files", async () => {
    const factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: sqliteDir(root),
      binaryRoot: root,
      rebindable: true,
      force: true,
    })
    const db = new Dexie("CogniaDB")
    db.version(1).stores({ files: "id" })
    await db.open()
    await db.table("files").put({
      id: "f1",
      blob: new Blob([new Uint8Array(24 * 1024).fill(7)], { type: "application/octet-stream" }),
    })
    db.close()
    factory.closeAll()

    const status = await verifyDurability(root)
    expect(status.faults).toEqual([])
    expect(status.sqlitePresent).toBe(true)
    expect(status.sqliteSequence).toBeGreaterThanOrEqual(1)

    // Corrupt a side file -> verify must catch it
    fs.rmSync(path.join(root, "binary"), { recursive: true, force: true })
    const bad = await verifyDurability(root)
    expect(bad.faults.length).toBeGreaterThan(0)
    expect(bad.faults[0].message).toMatch(/missing/)
  })

  it("reports missing store and unsupported value codecs", async () => {
    const empty = await verifyDurability(root)
    expect(empty.sqlitePresent).toBe(false)
    expect(empty.faults[0].code).toBe("store-corrupt")

    const factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: sqliteDir(root),
      binaryRoot: root,
      rebindable: true,
      force: true,
    })
    const db = new Dexie("CogniaDB")
    db.version(1).stores({ items: "id" })
    await db.open()
    await db.table("items").put({ id: "a", v: 1 })
    db.close()
    factory.closeAll()

    const raw = new DatabaseSync(sqliteFile(root))
    raw.exec("UPDATE idb_records SET value_codec = 99;")
    raw.close()

    const damaged = await verifyDurability(root)
    expect(damaged.faults).toHaveLength(1)
    expect(damaged.faults[0].code).toBe("sqlite-integrity-failure")
    expect(damaged.faults[0].message).toMatch(/unsupported.*codec.*99/i)
  })
})
