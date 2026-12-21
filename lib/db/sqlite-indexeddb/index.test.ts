/** @jest-environment jsdom */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import Dexie from "dexie"

import { CogniaDB } from "../schema"
import { getActiveSqliteIdbFactory, installSqliteIndexedDb, SqliteIDBDatabase } from "./index"

describe("sqlite-indexeddb full Dexie + CogniaDB v282 integration", () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-idb-cognia-"))
  })

  afterEach(() => {
    getActiveSqliteIdbFactory()?.closeAll()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("opens full CogniaDB v282 on disk, persists across restart, and drives liveQuery + spies", async () => {
    const sqliteDir = path.join(root, "sqlite")
    const factory1 = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir,
      binaryRoot: root,
      rebindable: true,
    })

    // Verify IDBDatabase.prototype spy works (required by auth-lifecycle tests)
    const txSpy = jest.spyOn(SqliteIDBDatabase.prototype, "transaction")

    const db1 = new CogniaDB("CogniaDB-full-test", "sqlite-idb-test")
    await db1.open()
    expect(db1.tables.length).toBeGreaterThanOrEqual(380)

    // Write session + messages + Blob attachment
    await db1.sessions.put({
      id: "sess-1",
      title: "SQLite IDB Session",
      createdAt: 1000,
      updatedAt: 2000,
    } as never)

    await db1.messages.bulkPut([
      {
        id: "m1",
        sessionId: "sess-1",
        role: "user",
        content: "hello",
        createdAt: 1001,
        updatedAt: 1001,
      },
      {
        id: "m2",
        sessionId: "sess-1",
        role: "assistant",
        content: "world",
        createdAt: 1002,
        updatedAt: 1002,
      },
    ] as never[])

    const blobBytes = new Uint8Array(20 * 1024).fill(0x33)
    await db1.petModelFiles.put({
      id: "pf-1",
      modelId: "m1",
      path: "tex.bin",
      mimeType: "application/octet-stream",
      size: blobBytes.byteLength,
      blob: new Blob([blobBytes], { type: "application/octet-stream" }),
      createdAt: 1003,
    } as never)

    expect(txSpy).toHaveBeenCalled()

    // Test Dexie liveQuery reactivity
    const observed: number[] = []
    const sub = Dexie.liveQuery(() =>
      db1.messages.where("sessionId").equals("sess-1").count()
    ).subscribe((count) => observed.push(count))
    await new Promise((r) => setTimeout(r, 40))
    await db1.messages.put({
      id: "m3",
      sessionId: "sess-1",
      role: "user",
      content: "third",
      createdAt: 1003,
      updatedAt: 1003,
    } as never)
    await new Promise((r) => setTimeout(r, 40))
    sub.unsubscribe()
    expect(observed).toContain(2)
    expect(observed).toContain(3)

    // Close DB and factory completely -> reopen from disk with brand-new factory!
    db1.close()
    txSpy.mockRestore()
    factory1.closeAll()

    const factory2 = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir,
      binaryRoot: root,
      rebindable: true,
    })
    const db2 = new CogniaDB("CogniaDB-full-test", "sqlite-idb-test-reopen")
    await db2.open()

    const top = await db2.messages
      .where("[sessionId+createdAt]")
      .between(["sess-1", 0], ["sess-1", Number.MAX_SAFE_INTEGER])
      .reverse()
      .limit(2)
      .toArray()
    expect(top.map((m) => m.id)).toEqual(["m3", "m2"])

    const pf = (await db2.petModelFiles.get("pf-1")) as { blob: Blob } | undefined
    expect(pf).toBeDefined()
    expect(new Uint8Array(await pf!.blob.arrayBuffer())).toEqual(blobBytes)

    // Verify dynamic schema bump (plugin table pattern) works cleanly
    const nextVerno = Math.round(db2.backendDB().version / 10) + 1
    db2.close()
    db2.version(nextVerno).stores({ "plugin-x:items": "id, name" })
    await db2.open()
    expect(db2.backendDB().objectStoreNames.contains("plugin-x:items")).toBe(true)
    await db2.table("plugin-x:items").put({ id: "p1", name: "hello" })
    expect(await db2.table("plugin-x:items").get("p1")).toEqual({ id: "p1", name: "hello" })

    db2.close()
    factory2.closeAll()
    expect(Dexie.dependencies.indexedDB).toBeDefined()
  })
})
