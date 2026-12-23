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

    /** Give every row in the auxiliary store an attachment of its own; returns the side files. */
    async function storeAttachments(count: number): Promise<string[]> {
      const factory = installSqliteIndexedDb({
        mode: "disk",
        sqliteDir: sqliteDir(root),
        binaryRoot: root,
        rebindable: true,
        force: true,
      })
      const db = new Dexie(auxiliaryName)
      db.version(1).stores({ runs: "id, session" })
      await db.table("runs").bulkPut(
        Array.from({ length: count }, (_, i) => ({
          id: `file-${i}`,
          session: "s1",
          bytes: new Uint8Array(20_000).fill(i + 1),
        }))
      )
      db.close()
      factory.closeAll()
      return fs.readdirSync(path.join(root, "binary")).sort()
    }

    it("names the database and every side file an auxiliary store lost", async () => {
      const [missing, damaged, intact] = await storeAttachments(3)
      fs.rmSync(path.join(root, "binary", missing))
      fs.truncateSync(path.join(root, "binary", damaged), 10)

      const status = await verifyDurability(root)
      expect(status.stores.map((store) => store.fault?.check ?? null)).toEqual([null, "binaries"])
      expect(status.faults).toHaveLength(1)
      const [{ message }] = status.faults
      expect(message).toMatch(new RegExp(`^${auxiliaryFile()}: `))
      expect(message).toContain(`${auxiliaryName}.runs: durability binary ${missing} is missing`)
      expect(message).toContain(`${auxiliaryName}.runs: durability binary ${damaged}`)
      expect(message).not.toContain(intact)
    })

    it("does not report a side file its Host removed with the row during the check", async () => {
      const [ref] = await storeAttachments(1)
      const file = path.join(root, "binary", ref)
      const stat = fs.statSync
      const spy = jest.spyOn(fs, "statSync").mockImplementation(((...args: [string]) => {
        if (args[0] === file && fs.existsSync(file)) {
          damage(auxiliaryFile(), "PRAGMA foreign_keys = ON; DELETE FROM idb_records;")
          fs.rmSync(file)
        }
        return stat(...args)
      }) as typeof fs.statSync)
      try {
        const status = await verifyDurability(root)
        expect(status.faults).toEqual([])
        expect(status.stores[1]).toMatchObject({ recordCount: 0, binaryRefCount: 0 })
      } finally {
        spy.mockRestore()
      }
    })

    it("reports a database file it cannot read and names what it did not check", async () => {
      const foreign = new DatabaseSync(path.join(sqliteDir(root), "restored.sqlite"))
      foreign.exec("CREATE TABLE notes (id INTEGER)")
      foreign.close()
      fs.writeFileSync(path.join(sqliteDir(root), "store.sqlite.migrating"), "partial")

      const status = await verifyDurability(root)
      expect(status.stores.map((store) => store.file)).toEqual([
        "store.sqlite",
        auxiliaryFile(),
        "restored.sqlite",
      ])
      expect(status.faults).toEqual([
        expect.objectContaining({
          code: "sqlite-integrity-failure",
          message: expect.stringMatching(/^restored\.sqlite: .*no readable IndexedDB/),
        }),
      ])
      expect(status.unscanned).toEqual([
        { file: "store.sqlite.migrating", reason: expect.stringContaining("upgrade") },
      ])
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
