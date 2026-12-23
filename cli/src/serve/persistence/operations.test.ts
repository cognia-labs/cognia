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

  describe("auxiliary stores and derived data", () => {
    const auxiliaryName = "CogniaDB-router-fusion-v1"

    beforeEach(async () => {
      const factory = installSqliteIndexedDb({
        mode: "disk",
        sqliteDir: sqliteDir(root),
        binaryRoot: root,
        rebindable: true,
        force: true,
      })
      for (const name of ["CogniaDB", auxiliaryName]) {
        const db = new Dexie(name)
        db.version(1).stores({ runs: "id, session" })
        await db.open()
        await db.table("runs").put({ id: "r1", session: "s1" })
        db.close()
      }
      factory.closeAll()
    })

    const auxiliaryFile = () =>
      fs
        .readdirSync(sqliteDir(root))
        .find((name) => name.startsWith("db-") && name.endsWith(".sqlite"))!
    const damage = (file: string, sql: string) => {
      const raw = new DatabaseSync(path.join(sqliteDir(root), file))
      raw.exec(sql)
      raw.close()
    }

    it("verifies every store the account holds", async () => {
      const healthy = await verifyDurability(root)
      expect(healthy.faults).toEqual([])
      expect(healthy.stores).toEqual(
        ["store.sqlite", auxiliaryFile()].map((file) =>
          expect.objectContaining({ file, recordCount: 1, binaryRefCount: 0, fault: null })
        )
      )

      damage(auxiliaryFile(), "UPDATE idb_records SET value_codec = 99;")
      const damaged = await verifyDurability(root)
      expect(damaged.sqliteSequence).toBe(healthy.sqliteSequence)
      expect(damaged.faults).toEqual([
        {
          code: "sqlite-integrity-failure",
          message: expect.stringMatching(new RegExp(`^${auxiliaryFile()}: .*codec: 99`)),
          sequence: null,
        },
      ])
      expect(damaged.stores.map((store) => store.fault?.check ?? null)).toEqual([null, "records"])
    })

    it("reports an index that no longer matches its records as derived data", async () => {
      damage("store.sqlite", "DELETE FROM idb_index_entries;")
      const status = await verifyDurability(root)
      expect(status.faults).toEqual([
        {
          code: "index-inconsistent",
          message: expect.stringContaining("CogniaDB.runs.session (1 missing, 0 unexpected)"),
          sequence: null,
        },
      ])
      expect(status.stores[0].fault?.check).toBe("indexes")
    })
  })
})
