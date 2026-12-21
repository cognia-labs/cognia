/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { __resetDbForTesting, CogniaDB, CURRENT_SCHEMA_VERSION } from "@/lib/db/schema"
import { installSqliteIndexedDb, writeBinarySync } from "@/lib/db/sqlite-indexeddb"
import { ensureNodeWindowShim } from "@/lib/headless/node-indexeddb"
import { sqliteDir, sqliteFile } from "./backend"
import {
  decodeLegacyCanonicalKey,
  detectStoreFormat,
  LEGACY_V5_ROWS_TABLE,
  migrateLegacySqliteV5Store,
  readSqliteIdbMetadata,
} from "./legacy-sqlite-v5-migration"
import { verifyDurability } from "./operations"

jest.setTimeout(30_000)

function createLegacySqliteV5(
  root: string,
  dbName: string,
  version: number,
  tables: string[],
  rows: Array<{ table: string; key: string; value: unknown }>,
  sequence = 7
): void {
  const dir = sqliteDir(root)
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(sqliteFile(root))
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE durability_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE durability_schema (database TEXT PRIMARY KEY, version INTEGER NOT NULL, tables TEXT NOT NULL) STRICT;
      CREATE TABLE ${LEGACY_V5_ROWS_TABLE} (
        database TEXT NOT NULL REFERENCES durability_schema(database) ON DELETE CASCADE,
        table_name TEXT NOT NULL,
        row_key TEXT NOT NULL,
        value TEXT NOT NULL,
        value_codec INTEGER NOT NULL,
        PRIMARY KEY (database, table_name, row_key)
      ) STRICT, WITHOUT ROWID;
    `)
    db.prepare("INSERT INTO durability_meta (key, value) VALUES ('sequence', ?)").run(
      String(sequence)
    )
    db.prepare("INSERT INTO durability_schema (database, version, tables) VALUES (?, ?, ?)").run(
      dbName,
      version,
      JSON.stringify(tables)
    )
    const ins = db.prepare(
      `INSERT INTO ${LEGACY_V5_ROWS_TABLE} (database, table_name, row_key, value, value_codec) VALUES (?, ?, ?, ?, 1)`
    )
    for (const r of rows) {
      ins.run(dbName, r.table, r.key, JSON.stringify(r.value))
    }
  } finally {
    db.close()
  }
}

describe("legacy sqlite-v5 lossless streaming migration", () => {
  let root: string

  beforeEach(() => {
    ensureNodeWindowShim()
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-v5-mig-"))
    __resetDbForTesting()
  })

  afterEach(() => {
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
    __resetDbForTesting()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("decodes legacy canonical keys across numbers, strings, dates, arrays, and binaries", () => {
    expect(decodeLegacyCanonicalKey("s:hello")).toBe("hello")
    expect(decodeLegacyCanonicalKey("n:+00000000000000000042")).toBe(42)
    expect(decodeLegacyCanonicalKey("d:+00000001700000000000")).toEqual(new Date(1700000000000))
    expect(decodeLegacyCanonicalKey("a:2:s%3Afoo,n%3A%2B00000000000000000003")).toEqual(["foo", 3])
    expect(decodeLegacyCanonicalKey("a:0:")).toEqual([])
  })

  it("fails closed on pre-codec-1 durability_rows stores", () => {
    const dir = sqliteDir(root)
    fs.mkdirSync(dir, { recursive: true })
    const db = new DatabaseSync(sqliteFile(root))
    db.exec(
      "CREATE TABLE durability_rows (id TEXT PRIMARY KEY); INSERT INTO durability_rows VALUES ('old');"
    )
    db.close()
    expect(detectStoreFormat(sqliteFile(root))).toBe("legacy-pre-codec-1")
  })

  it("refuses to publish a migration missing a persisted plugin schema", async () => {
    const dbName = "CogniaDB-mig-test"
    createLegacySqliteV5(
      root,
      dbName,
      CURRENT_SCHEMA_VERSION,
      ["missing:notes"],
      [{ table: "missing:notes", key: "s:original", value: { id: "original" } }]
    )
    await expect(
      migrateLegacySqliteV5Store({
        root,
        getSources: async () => [{ name: dbName, db: new CogniaDB(dbName, "mig-test") as never }],
      })
    ).rejects.toThrow(/missing:notes/)
    expect(detectStoreFormat(sqliteFile(root))).toBe("legacy-sqlite-v5")
    expect(fs.existsSync(path.join(sqliteDir(root), "store.sqlite.migrating"))).toBe(false)
  })

  it("streams legacy sqlite-v5 rows + binary side files into sqlite-idb-v1 without triggering accountSyncOutbox", async () => {
    const dbName = "CogniaDB-mig-test"
    const blobBytes = new Uint8Array(24 * 1024).fill(0x4f)
    const fileRef = writeBinarySync(root, blobBytes)

    createLegacySqliteV5(
      root,
      dbName,
      CURRENT_SCHEMA_VERSION,
      ["accountSyncState", "sessions", "messages", "petModelFiles"],
      [
        // Armed accountSyncState restored alphabetically BEFORE sessions/messages!
        {
          table: "accountSyncState",
          key: "s:capture",
          value: {
            id: "capture",
            accountId: "acct-1",
            deviceId: "dev-1",
            deviceClock: 5,
            enrolledAt: 1000,
          },
        },
        {
          table: "sessions",
          key: "s:sess-legacy-1",
          value: {
            id: "sess-legacy-1",
            title: "Legacy Session",
            createdAt: 1000,
            updatedAt: 2000,
          },
        },
        {
          table: "messages",
          key: "s:msg-legacy-1",
          value: {
            id: "msg-legacy-1",
            sessionId: "sess-legacy-1",
            role: "user",
            content: "migrated hello",
            createdAt: 1500,
            updatedAt: 1500,
          },
        },
        {
          table: "petModelFiles",
          key: "s:file-legacy-1",
          value: {
            id: "file-legacy-1",
            modelId: "m1",
            path: "mesh.bin",
            mimeType: "application/octet-stream",
            size: blobBytes.byteLength,
            blob: {
              $cogniaSnapshotValue: {
                version: 1,
                type: "blob",
                mediaType: "application/octet-stream",
                fileRef,
                byteLength: blobBytes.byteLength,
              },
            },
            createdAt: 1600,
          },
        },
      ],
      19
    )

    expect(detectStoreFormat(sqliteFile(root))).toBe("legacy-sqlite-v5")

    const migrated = await migrateLegacySqliteV5Store({
      root,
      getSources: async () => {
        const db = new CogniaDB(dbName, "mig-test")
        return [{ name: db.name, db: db as never }]
      },
    })

    expect(migrated.migratedRows).toBe(4)
    expect(migrated.sequence).toBe(19)
    expect(detectStoreFormat(sqliteFile(root))).toBe("sqlite-idb-v1")
    expect(fs.existsSync(path.join(sqliteDir(root), "store.sqlite.v5.bak"))).toBe(true)

    const meta = readSqliteIdbMetadata(sqliteFile(root))
    expect(meta?.sequence).toBe(19)
    expect(meta?.versions[dbName]).toBe(CURRENT_SCHEMA_VERSION)

    // Verify migrated DB passes streaming durability verify
    const status = await verifyDurability(root)
    expect(status.faults).toEqual([])
    expect(status.sqliteSequence).toBe(19)

    // Reopen cleanly with CogniaDB and verify every migrated row, Blob, sessionList, and ZERO bogus outbox rows!
    const factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: sqliteDir(root),
      binaryRoot: root,
      isPrimaryDatabase: (n) => n === dbName,
      rebindable: true,
      force: true,
    })
    const db = new CogniaDB(dbName, "mig-verify")
    try {
      await db.open()
      expect(await db.sessions.get("sess-legacy-1")).toMatchObject({ title: "Legacy Session" })
      expect(await db.messages.get("msg-legacy-1")).toMatchObject({ content: "migrated hello" })
      expect(await db.sessionList.get("sess-legacy-1")).toBeDefined()
      expect(await db.accountSyncOutbox.count()).toBe(0)

      const fileRow = (await db.petModelFiles.get("file-legacy-1")) as { blob: Blob } | undefined
      expect(fileRow).toBeDefined()
      expect(new Uint8Array(await fileRow!.blob.arrayBuffer())).toEqual(blobBytes)
    } finally {
      db.close()
      factory.closeAll()
    }
  })
})
