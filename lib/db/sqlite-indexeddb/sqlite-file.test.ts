import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { SqliteDbEngine } from "./sqlite-backend"
import { openReadOnlySqlite, readDatabaseInfo } from "./sqlite-file"

describe("sqlite-indexeddb sqlite-file", () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-file #1? %20-"))
    file = path.join(dir, "store.sqlite")
  })

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function createStore(): SqliteDbEngine {
    const engine = new SqliteDbEngine({ mode: "disk", filePath: file })
    engine.ensureDatabaseRecord(engine.beginWrite(), "CogniaDB", 10)
    engine.commitWrite()
    return engine
  }

  it("reads a closed store without creating files beside it", () => {
    createStore().close()
    expect(readDatabaseInfo(file)).toEqual([{ name: "CogniaDB", version: 10 }])
    expect(fs.readdirSync(dir)).toEqual(["store.sqlite"])
  })

  it("sees commits that are still in the write-ahead log", () => {
    const engine = createStore()
    try {
      expect(fs.statSync(`${file}-wal`).size).toBeGreaterThan(0)
      expect(readDatabaseInfo(file)).toEqual([{ name: "CogniaDB", version: 10 }])
      const db = openReadOnlySqlite(file)
      expect(db.prepare("SELECT COUNT(*) AS total FROM idb_databases").get()).toEqual({ total: 1 })
      db.close()
    } finally {
      engine.close()
    }
  })

  it("lists nothing for another SQLite database and refuses anything else", () => {
    const other = new DatabaseSync(file)
    other.exec("CREATE TABLE notes (id INTEGER)")
    other.close()
    expect(readDatabaseInfo(file)).toEqual([])
    fs.writeFileSync(file, "not a database".repeat(100))
    expect(() => readDatabaseInfo(file)).toThrow(/not a database/)
  })
})
