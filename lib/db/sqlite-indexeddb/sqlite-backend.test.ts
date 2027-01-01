import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { binaryDir, writeBinarySync } from "./binary-store"
import { SqliteIDBKeyRange, encodeIdbKey } from "./key-codec"
import {
  compactSqliteIdbFile,
  SqliteDbEngine,
  SqliteIdbVerifyError,
  verifySqliteIdbFile,
} from "./sqlite-backend"
import { prepareValueForStorage } from "./value-codec"

describe("sqlite-indexeddb sqlite-backend", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-idb-eng-"))
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("keeps aged binaries in closed sibling databases while collecting genuine orphans", async () => {
    const filePath = path.join(root, "sqlite", "store.sqlite")
    const primary = new SqliteDbEngine({ mode: "disk", filePath, binaryRoot: root })
    try {
      const value = prepareValueForStorage(
        { id: "a", blob: new Blob([new Uint8Array(24 * 1024)]) },
        { binaryRoot: root }
      )
      const encoded = await value.encodeAsync(root)
      const tx = primary.beginWrite()
      const db = primary.ensureDatabaseRecord(tx, "TestDB", 1)
      const store = primary.createObjectStore(tx, db, "files", "id", false)
      primary.storeRecord(tx, store, value, encoded, undefined, false)
      primary.commitWrite()
    } finally {
      primary.close()
    }

    const orphan = writeBinarySync(root, new Uint8Array([1, 2, 3]))
    for (const name of fs.readdirSync(binaryDir(root))) {
      fs.utimesSync(path.join(binaryDir(root), name), 1, 1)
    }
    const auxiliary = new SqliteDbEngine({
      mode: "disk",
      filePath: path.join(root, "sqlite", "db-fusion.sqlite"),
      binaryRoot: root,
    })
    try {
      expect(auxiliary.maintain().prunedBinaries).toEqual([orphan])
      expect(verifySqliteIdbFile(filePath, root).binaryRefCount).toBe(1)
    } finally {
      auxiliary.close()
    }
  })

  it.each(["unreadable sibling", "disposable copy"])(
    "defers binary collection for a %s",
    (kind) => {
      const filePath = path.join(
        root,
        kind === "disposable copy" ? "tmp" : "sqlite",
        "store.sqlite"
      )
      const engine = new SqliteDbEngine({ mode: "disk", filePath, binaryRoot: root })
      try {
        if (kind === "unreadable sibling") {
          fs.writeFileSync(path.join(root, "sqlite", "db-broken.sqlite"), "invalid")
        }
        const ref = writeBinarySync(root, new Uint8Array([1, 2, 3]))
        fs.utimesSync(path.join(binaryDir(root), ref), 1, 1)
        expect(engine.maintain().prunedBinaries).toEqual([])
        expect(fs.existsSync(path.join(binaryDir(root), ref))).toBe(true)
      } finally {
        engine.close()
      }
    }
  )

  it("pins WAL MVCC snapshots immediately on beginRead before concurrent writer commits", () => {
    const filePath = path.join(root, "sqlite", "store.sqlite")
    const engine = new SqliteDbEngine({ mode: "disk", filePath, binaryRoot: root })
    try {
      const w1 = engine.beginWrite()
      const dbMeta = engine.ensureDatabaseRecord(w1, "TestDB", 1)
      const store = engine.createObjectStore(w1, dbMeta, "items", "id", false)
      const p1 = prepareValueForStorage({ id: "a", v: 1 })
      engine.storeRecord(w1, store, p1, p1.encodeSync(), undefined, false)
      engine.commitWrite()

      // Open readonly snapshot BEFORE writer commits row "b"
      const reader = engine.beginRead()
      try {
        const w2 = engine.beginWrite()
        const p2 = prepareValueForStorage({ id: "b", v: 2 })
        engine.storeRecord(w2, store, p2, p2.encodeSync(), undefined, false)
        engine.commitWrite()

        // Reader's FIRST query happens AFTER w2 committed, yet MUST NOT see "b"!
        expect(engine.countStore(reader, store, undefined)).toBe(1)
        expect(engine.getStoreValue(reader, store, SqliteIDBKeyRange.only("b"))).toBeUndefined()
      } finally {
        engine.endRead(reader)
      }

      // A new reader started after w2 DOES see "b"
      const reader2 = engine.beginRead()
      try {
        expect(engine.countStore(reader2, store, undefined)).toBe(2)
      } finally {
        engine.endRead(reader2)
      }
    } finally {
      engine.close()
    }
  })

  it("rolls back single failed unique-index writes via SAVEPOINT while keeping earlier writes", () => {
    const engine = new SqliteDbEngine({ mode: "memory" })
    try {
      const w = engine.beginWrite()
      const dbMeta = engine.ensureDatabaseRecord(w, "TestDB", 1)
      const store = engine.createObjectStore(w, dbMeta, "users", "id", true)
      const emailIdx = engine.createIndex(w, store, "email", "email", true, false)

      const p1 = prepareValueForStorage({ email: "a@x.com" })
      engine.savepoint(w)
      const k1 = engine.storeRecord(w, store, p1, p1.encodeSync(), undefined, true)
      engine.releaseSavepoint(w)
      expect(k1).toBe(1)

      // Duplicate email -> ConstraintError -> rollback savepoint restores records AND keyGenCurrent
      const p2 = prepareValueForStorage({ email: "a@x.com" })
      engine.savepoint(w)
      expect(() => engine.storeRecord(w, store, p2, p2.encodeSync(), undefined, true)).toThrow(
        /unique index/
      )
      engine.rollbackToSavepoint(w)

      // Next insert gets key 2 (not 3) and commits cleanly
      const p3 = prepareValueForStorage({ email: "b@x.com" })
      engine.savepoint(w)
      const k3 = engine.storeRecord(w, store, p3, p3.encodeSync(), undefined, true)
      engine.releaseSavepoint(w)
      expect(k3).toBe(2)

      engine.commitWrite()

      const r = engine.beginRead()
      try {
        expect(engine.countStore(r, store, undefined)).toBe(2)
        expect(engine.countIndex(r, emailIdx, undefined)).toBe(2)
      } finally {
        engine.endRead(r)
      }
    } finally {
      engine.close()
    }
  })

  it("executes nextunique and prevunique returning the LOWEST primary key per distinct index key", () => {
    const engine = new SqliteDbEngine({ mode: "memory" })
    try {
      const w = engine.beginWrite()
      const dbMeta = engine.ensureDatabaseRecord(w, "TestDB", 1)
      const store = engine.createObjectStore(w, dbMeta, "msgs", "id", false)
      const idx = engine.createIndex(w, store, "group", "group", false, false)

      for (const row of [
        { id: "k3", group: "A" },
        { id: "k1", group: "A" },
        { id: "k2", group: "A" },
        { id: "k9", group: "B" },
        { id: "k4", group: "B" },
      ]) {
        const p = prepareValueForStorage(row)
        engine.storeRecord(w, store, p, p.encodeSync(), undefined, false)
      }
      engine.commitWrite()

      const r = engine.beginRead()
      try {
        expect(engine.getAllIndexKeys(r, idx, undefined, undefined, "nextunique")).toEqual([
          "k1",
          "k4",
        ])
        expect(engine.getAllIndexKeys(r, idx, undefined, undefined, "prevunique")).toEqual([
          "k4",
          "k1",
        ])
        const seekPrev = engine.seekIndexCursor(
          r,
          idx,
          undefined,
          "prevunique",
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          10
        )
        expect(seekPrev.map((x) => [x.key, x.primaryKey])).toEqual([
          ["B", "k4"],
          ["A", "k1"],
        ])
        const seekAfterB = engine.seekIndexCursor(
          r,
          idx,
          undefined,
          "prevunique",
          encodeIdbKey("B"),
          undefined,
          undefined,
          undefined,
          false,
          10
        )
        expect(seekAfterB.map((x) => [x.key, x.primaryKey])).toEqual([["A", "k1"]])
      } finally {
        engine.endRead(r)
      }
    } finally {
      engine.close()
    }
  })

  it("supports :memory: serialize/deserialize snapshots and disk verify/compact", async () => {
    // 1. Memory serialize / deserialize
    const mem = new SqliteDbEngine({ mode: "memory" })
    try {
      const w = mem.beginWrite()
      const dbMeta = mem.ensureDatabaseRecord(w, "MemDB", 1)
      const store = mem.createObjectStore(w, dbMeta, "s", "id", false)
      const p1 = prepareValueForStorage({ id: "1", v: "initial" })
      mem.storeRecord(w, store, p1, p1.encodeSync(), undefined, false)
      mem.commitWrite()

      const snap = mem.serializeMemory()

      const w2 = mem.beginWrite()
      const p2 = prepareValueForStorage({ id: "2", v: "extra" })
      mem.storeRecord(w2, store, p2, p2.encodeSync(), undefined, false)
      mem.commitWrite()
      expect(mem.countStore(mem.beginRead(), store, undefined)).toBe(2)

      mem.deserializeMemory(snap)
      const restoredStore = mem.getDatabaseMeta("MemDB")!.stores.get("s")!
      expect(mem.countStore(mem.beginRead(), restoredStore, undefined)).toBe(1)
    } finally {
      mem.close()
    }

    // 2. Disk verify + compact with binary side-file
    const filePath = path.join(root, "sqlite", "store.sqlite")
    const disk = new SqliteDbEngine({ mode: "disk", filePath, binaryRoot: root })
    const blobBytes = new Uint8Array(24 * 1024).fill(0xab)
    const blob = new Blob([blobBytes], { type: "application/octet-stream" })
    const p = prepareValueForStorage({ id: "b1", blob }, { binaryRoot: root })
    const encoded = await p.encodeAsync(root)

    const w = disk.beginWrite()
    const dbMeta = disk.ensureDatabaseRecord(w, "DiskDB", 10)
    const store = disk.createObjectStore(w, dbMeta, "files", "id", false)
    disk.storeRecord(w, store, p, encoded, undefined, false)
    disk.commitWrite()
    disk.close()

    const verified = verifySqliteIdbFile(filePath, root)
    expect(verified.sequence).toBe(1)
    expect(verified.recordCount).toBe(1)
    expect(verified.binaryRefCount).toBe(1)
    expect(verified.databases).toEqual([{ name: "DiskDB", version: 10, storeCount: 1 }])

    const compacted = compactSqliteIdbFile(filePath, root)
    expect(compacted.bytesAfter).toBeGreaterThan(0)
  })

  it("checks the write guard before BEGIN and before COMMIT and stays usable afterwards", () => {
    let owned = true
    const filePath = path.join(root, "sqlite", "store.sqlite")
    const engine = new SqliteDbEngine({
      mode: "disk",
      filePath,
      binaryRoot: root,
      assertWritable: () => {
        if (!owned) throw new Error("not the owner")
      },
    })
    try {
      const setup = engine.beginWrite()
      const db = engine.ensureDatabaseRecord(setup, "TestDB", 1)
      const store = engine.createObjectStore(setup, db, "items", "id", false)
      engine.commitWrite()
      const sequence = engine.sequence()
      const row = prepareValueForStorage({ id: "a" })

      const open = engine.beginWrite()
      engine.storeRecord(open, store, row, row.encodeSync(), undefined, false)
      owned = false
      expect(() => engine.commitWrite()).toThrow("not the owner")
      engine.rollbackWrite()
      expect(() => engine.beginWrite()).toThrow("not the owner")
      expect(() => engine.deleteDatabaseRecord("TestDB")).toThrow("not the owner")
      expect(engine.maintain()).toEqual({
        busy: false,
        logFrames: 0,
        checkpointedFrames: 0,
        prunedBinaries: [],
      })
      expect(engine.sequence()).toBe(sequence)

      owned = true
      const reader = engine.beginRead()
      expect(engine.countStore(reader, store, undefined)).toBe(0)
      engine.endRead(reader)
      const again = engine.beginWrite()
      engine.storeRecord(again, store, row, row.encodeSync(), undefined, false)
      engine.commitWrite()
      expect(engine.sequence()).toBe(sequence + 1)
    } finally {
      engine.close()
    }
    expect(verifySqliteIdbFile(filePath, root).recordCount).toBe(1)
  })

  it("checkpoints what it can without waiting for a snapshot another process reads", () => {
    const filePath = path.join(root, "sqlite", "store.sqlite")
    const engine = new SqliteDbEngine({ mode: "disk", filePath, binaryRoot: root })
    // The Host backup copies the store from a transaction like this one.
    const backup = new DatabaseSync(filePath)
    const commit = (name: string) => {
      const tx = engine.beginWrite()
      engine.ensureDatabaseRecord(tx, name, 1)
      engine.commitWrite()
    }
    try {
      commit("before")
      backup.exec("BEGIN")
      backup.prepare("SELECT count(*) FROM idb_databases").get()
      commit("after")
      const started = performance.now()
      const held = engine.maintain()
      expect(performance.now() - started).toBeLessThan(1_000)
      expect(held.busy).toBe(true)
      expect(held.checkpointedFrames).toBeLessThan(held.logFrames)

      backup.exec("COMMIT")
      expect(engine.maintain()).toMatchObject({ busy: false, logFrames: 0 })
      expect(fs.statSync(`${filePath}-wal`).size).toBe(0)

      // Another writer is still waited for.
      const timeout = (engine as unknown as { writer: { db: DatabaseSync } }).writer.db
        .prepare("PRAGMA busy_timeout")
        .get()
      expect(timeout).toEqual({ timeout: 5_000 })
    } finally {
      backup.close()
      engine.close()
    }
  })

  describe("verifySqliteIdbFile", () => {
    let filePath: string

    beforeEach(async () => {
      filePath = path.join(root, "sqlite", "store.sqlite")
      const engine = new SqliteDbEngine({ mode: "disk", filePath, binaryRoot: root })
      try {
        const tx = engine.beginWrite()
        const db = engine.ensureDatabaseRecord(tx, "TestDB", 1)
        const store = engine.createObjectStore(tx, db, "messages", "id", false)
        engine.createIndex(tx, store, "session", "session", false, false)
        engine.createIndex(tx, store, "slug", "slug", true, false)
        engine.createIndex(tx, store, "tags", "tags", false, true)
        engine.createIndex(tx, store, "when", ["session", "at"], false, false)
        for (const value of [
          { id: "a", session: "s1", slug: "one", tags: ["x", "y", "x"], at: new Date(5) },
          { id: "b", session: "s1", tags: [{}, "x"], blob: new Blob([new Uint8Array(24 * 1024)]) },
          { id: "c", session: null, slug: true, tags: "single", at: 3 },
        ]) {
          const prepared = prepareValueForStorage(value, { binaryRoot: root })
          const encoded = await prepared.encodeAsync(root)
          engine.storeRecord(tx, store, prepared, encoded, undefined, false)
        }
        engine.commitWrite()
      } finally {
        engine.close()
      }
    })

    const failure = (sql?: string): SqliteIdbVerifyError => {
      if (sql) {
        const db = new DatabaseSync(filePath)
        db.exec("PRAGMA foreign_keys = OFF")
        db.exec(sql)
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
        db.close()
      }
      try {
        verifySqliteIdbFile(filePath, root)
      } catch (error) {
        return error as SqliteIdbVerifyError
      }
      throw new Error("verification passed")
    }

    it("accepts compound, unique, multi-entry and skipped index keys", () => {
      expect(verifySqliteIdbFile(filePath, root)).toMatchObject({
        recordCount: 3,
        binaryRefCount: 1,
      })
    })

    it.each([
      [
        "missing entries",
        "DELETE FROM idb_index_entries WHERE index_id = (SELECT id FROM idb_indexes WHERE name = 'session')",
        "TestDB.messages.session (2 missing, 0 unexpected)",
      ],
      [
        "a missing unique entry",
        "DELETE FROM idb_unique_index_entries",
        "TestDB.messages.slug (1 missing, 0 unexpected)",
      ],
      [
        "an entry that names another record",
        "UPDATE idb_index_entries SET primary_key = X'00' WHERE index_id = (SELECT id FROM idb_indexes WHERE name = 'when')",
        "TestDB.messages.when (1 missing, 1 unexpected)",
      ],
      [
        "an entry whose record is gone",
        "INSERT INTO idb_index_entries SELECT id, X'01', X'01', 999 FROM idb_indexes WHERE name = 'tags'",
        "TestDB.messages.tags (0 missing, 1 unexpected)",
      ],
    ])("reports %s although SQLite's own check passes", (_case, sql, message) => {
      const error = failure(sql)
      expect(error).toBeInstanceOf(SqliteIdbVerifyError)
      expect(error.check).toBe("indexes")
      expect(error.message).toContain(message)
    })

    it("tells damaged records and side files apart from derived data", () => {
      const [ref] = fs.readdirSync(binaryDir(root))
      const file = path.join(binaryDir(root), ref)
      const bytes = fs.readFileSync(file)
      fs.rmSync(file)
      expect(failure()).toMatchObject({
        check: "binaries",
        message: expect.stringContaining("is missing"),
      })
      fs.writeFileSync(file, bytes)
      expect(
        failure("DELETE FROM idb_index_entries; UPDATE idb_records SET value_codec = 99")
      ).toMatchObject({ check: "records", message: expect.stringMatching(/codec: 99/) })
      fs.writeFileSync(filePath, "not a database")
      expect(failure()).toMatchObject({ check: "physical" })
    })
  })
})
