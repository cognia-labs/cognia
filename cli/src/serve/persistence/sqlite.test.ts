import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import Dexie from "dexie"

import { installSqliteIndexedDb } from "@/lib/db/sqlite-indexeddb"
import { pluginDatabaseName } from "@/lib/runtime/plugin-database-name"
import { sqliteDir, sqliteFile } from "./backend"
import {
  compactSqlite,
  copyLiveSqliteFile,
  copyStableSqliteFiles,
  inspectSqliteStore,
} from "./sqlite"
import { DurabilityFault } from "./types"

describe("persistence sqlite helpers", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-sqlite-helper-"))
  })

  afterEach(() => {
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("inspects persisted rows and compacts reclaimed space offline", async () => {
    const factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: sqliteDir(root),
      binaryRoot: root,
      acquirePrimaryLease: true,
      rebindable: true,
      force: true,
    })
    const db = new Dexie("CogniaDB")
    db.version(1).stores({ items: "id" })
    await db.open()
    await db.table("items").put({ id: "big", payload: "x".repeat(2 * 1024 * 1024) })
    await db.table("items").put({ id: "keep", payload: "small" })
    await db.table("items").delete("big")
    db.close()
    factory.closeAll()

    const inspected = inspectSqliteStore(root)
    expect(inspected.dbs.CogniaDB.rows.items).toEqual([
      { key: "keep", value: { id: "keep", payload: "small" } },
    ])

    const result = compactSqlite(root)
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore)
    expect(fs.existsSync(sqliteFile(root))).toBe(true)
  })

  it("fails with sqlite-integrity-failure when no store exists", () => {
    expect(() => compactSqlite(root)).toThrow(DurabilityFault)
  })

  it("inspects and compacts auxiliary per-plugin db-*.sqlite databases alongside store.sqlite (Q5)", async () => {
    const factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: sqliteDir(root),
      binaryRoot: root,
      acquirePrimaryLease: true,
      rebindable: true,
      force: true,
    })
    const mainName = "cognia-account-acct_cli123-encrypted-v1"
    const pluginDbName = pluginDatabaseName(mainName, "cognia-meetings")

    const mainDb = new Dexie(mainName)
    mainDb.version(1).stores({ sessions: "id" })
    await mainDb.open()
    await mainDb.table("sessions").put({ id: "s1", title: "Main" })

    const pluginDb = new Dexie(pluginDbName)
    pluginDb.version(1).stores({ "cognia-meetings:sessions": "&id" })
    await pluginDb.open()
    await pluginDb
      .table("cognia-meetings:sessions")
      .put({ id: "big", transcript: "z".repeat(2 * 1024 * 1024) })
    await pluginDb.table("cognia-meetings:sessions").put({ id: "m1", transcript: "kept" })
    await pluginDb.table("cognia-meetings:sessions").delete("big")

    mainDb.close()
    pluginDb.close()
    factory.closeAll()

    const inspected = inspectSqliteStore(root)
    expect(inspected.dbs[mainName]?.rows.sessions).toEqual([
      { key: "s1", value: { id: "s1", title: "Main" } },
    ])
    expect(inspected.dbs[pluginDbName]?.rows["cognia-meetings:sessions"]).toEqual([
      { key: "m1", value: { id: "m1", transcript: "kept" } },
    ])

    const compacted = compactSqlite(root)
    expect(compacted.bytesAfter).toBeLessThan(compacted.bytesBefore)
  })

  describe("copyStableSqliteFiles", () => {
    const source = () => path.join(root, "live.sqlite")
    const destination = () => path.join(root, "copy.sqlite")
    afterEach(() => jest.restoreAllMocks())

    it("copies the main file with its WAL", () => {
      fs.writeFileSync(source(), "main")
      fs.writeFileSync(`${source()}-wal`, "wal")
      expect(copyStableSqliteFiles(source(), destination())).toBe(true)
      expect(fs.readFileSync(destination(), "utf8")).toBe("main")
      expect(fs.readFileSync(`${destination()}-wal`, "utf8")).toBe("wal")
    })

    it("retries a copy that overlapped a write and leaves nothing behind when all do", () => {
      fs.writeFileSync(source(), "main")
      const copy = fs.copyFileSync
      let writes = 1
      jest.spyOn(fs, "copyFileSync").mockImplementation((from, to) => {
        copy(from, to)
        if (writes-- > 0) fs.appendFileSync(`${source()}-wal`, "commit")
      })
      expect(copyStableSqliteFiles(source(), destination())).toBe(true)
      expect(fs.readFileSync(`${destination()}-wal`, "utf8")).toBe("commit")

      writes = Infinity
      expect(copyStableSqliteFiles(source(), destination())).toBe(false)
      expect(fs.existsSync(destination())).toBe(false)
      expect(fs.existsSync(`${destination()}-wal`)).toBe(false)
    })

    it("lets SQLite take the snapshot when the owner never stops writing", () => {
      const owner = new DatabaseSync(source())
      owner.exec("PRAGMA journal_mode = WAL; CREATE TABLE rows (id INTEGER)")
      const insert = owner.prepare("INSERT INTO rows VALUES (?)")
      const copy = fs.copyFileSync
      let commits = 0
      jest.spyOn(fs, "copyFileSync").mockImplementation((from, to) => {
        copy(from, to)
        insert.run((commits += 1))
      })
      try {
        copyLiveSqliteFile(source(), destination())
        const snapshot = new DatabaseSync(destination(), { readOnly: true })
        expect(snapshot.prepare("SELECT COUNT(*) AS total FROM rows").get()).toEqual({
          total: commits,
        })
        snapshot.close()
        expect(commits).toBeGreaterThan(0)
      } finally {
        owner.close()
      }
    })

    it("reports a source that does not exist", () => {
      expect(copyStableSqliteFiles(source(), destination())).toBe(false)
    })
  })
})
