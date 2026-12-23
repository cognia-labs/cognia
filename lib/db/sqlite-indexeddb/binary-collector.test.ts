import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { StatementSync } from "node:sqlite"

import { BinaryCollector } from "./binary-collector"
import { binaryDir, holdBinaries, writeBinarySync } from "./binary-store"
import { SqliteIDBFactory } from "./idb-factory"
import { verifySqliteIdbFile } from "./sqlite-backend"

const MAIN = "CogniaDB"
const FUSION = "CogniaDB-router-fusion-v1"

describe("sqlite-indexeddb binary-collector", () => {
  let root: string
  let factory: SqliteIDBFactory

  const storeFile = () => path.join(root, "sqlite", "store.sqlite")
  const sideFiles = () => fs.readdirSync(binaryDir(root)).sort()
  const age = (...names: string[]) => {
    for (const name of names) fs.utimesSync(path.join(binaryDir(root), name), 1, 1)
  }
  const bytes = (fill: number) => new Uint8Array(24 * 1024).fill(fill)
  const task = () => new Promise<void>((resolve) => setImmediate(resolve))
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 2_000 && !condition(); i += 1) await task()
    expect(condition()).toBe(true)
  }
  /** Every look at the clock ends a slice, so a sweep pauses wherever it can. */
  const pauseEverywhere = () => {
    let now = 0
    jest.spyOn(performance, "now").mockImplementation(() => (now += 1_000))
  }
  const makeFactory = (checkpointEveryCommits = 0) =>
    new SqliteIDBFactory({
      mode: "disk",
      sqliteDir: path.join(root, "sqlite"),
      binaryRoot: root,
      synchronous: "NORMAL",
      checkpointEveryCommits,
    })
  const open = (name = MAIN, target = factory) =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = target.open(name, 1)
      request.onupgradeneeded = () => request.result.createObjectStore("files", { keyPath: "id" })
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  const run = <T>(
    db: IDBDatabase,
    mode: IDBTransactionMode,
    act: (store: IDBObjectStore) => IDBRequest<T>
  ) =>
    new Promise<T>((resolve, reject) => {
      const tx = db.transaction("files", mode)
      const request = act(tx.objectStore("files"))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error)
    })
  const put = (db: IDBDatabase, id: string, fill?: number) =>
    run(db, "readwrite", (store) =>
      store.put({ id, ...(fill === undefined ? {} : { blob: new Blob([bytes(fill)]) }) })
    )
  const prune = () => factory.maintainAll().flatMap((result) => result.prunedBinaries)

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-idb-gc-"))
    factory = makeFactory()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    factory.closeAll()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("lets the commit that triggers a sweep return before anything is read or removed", async () => {
    factory = makeFactory(1)
    const db = await open()
    const orphan = writeBinarySync(root, new Uint8Array([1]))
    age(orphan)
    const engine = factory.getEngine(MAIN)!
    const read = jest.spyOn(StatementSync.prototype, "iterate")

    engine.beginWrite()
    engine.commitWrite()
    expect(read).not.toHaveBeenCalled()
    expect(sideFiles()).toEqual([orphan])

    await until(() => sideFiles().length === 0)
    db.close()
  })

  it("sweeps after a background maintenance call without reporting what it will remove", async () => {
    await open()
    const orphan = writeBinarySync(root, new Uint8Array([1]))
    age(orphan)
    const results = factory.maintainAll("background")
    expect(results.flatMap((result) => result.prunedBinaries)).toEqual([])
    expect(sideFiles()).toEqual([orphan])
    await until(() => sideFiles().length === 0)
  })

  it("keeps a file that is stored again while the sweep is looking for references", async () => {
    const db = await open()
    for (let i = 0; i < 50; i += 1) await put(db, `row-${i}`)
    await put(db, "a", 7)
    await run(db, "readwrite", (store) => store.delete("a"))
    const other = writeBinarySync(root, new Uint8Array([1]))
    const [reused] = sideFiles().filter((name) => name !== other)
    age(reused, other)

    pauseEverywhere()
    const read = jest.spyOn(StatementSync.prototype, "iterate")
    factory.maintainAll("background")
    // Two rows in: the row stored now gets a higher id than any still to be read.
    await until(() => read.mock.calls.length >= 2)
    await put(db, "again", 7)

    await until(() => !sideFiles().includes(other))
    expect(sideFiles()).toEqual([reused])
    db.close()
    factory.closeAll()
    expect(verifySqliteIdbFile(storeFile(), root).binaryRefCount).toBe(1)
  })

  it("keeps staged files for as long as their transaction is open", async () => {
    const db = await open()
    const fusion = await open(FUSION)
    const pending = db.transaction("files", "readwrite")
    const done = new Promise<void>((resolve, reject) => {
      pending.oncomplete = () => resolve()
      pending.onabort = () => reject(pending.error)
    })
    const pruned: string[] = []
    await new Promise<void>((resolve) => {
      const files = pending.objectStore("files")
      files.put({ id: "a", blob: new Blob([bytes(9)]) }).onsuccess = () => {
        // The computer slept for hours between the staging and the commit.
        age(...sideFiles())
        pruned.push(...prune())
        files.put({ id: "b" })
        resolve()
      }
    })
    await done
    expect(pruned).toEqual([])
    db.close()
    fusion.close()
    factory.closeAll()
    expect(verifySqliteIdbFile(storeFile(), root).binaryRefCount).toBe(1)
  })

  it("answers a maintenance call that meets an open write transaction", async () => {
    await open()
    const engine = factory.getEngine(MAIN)!
    engine.beginWrite()
    expect(factory.maintainAll()).toEqual([expect.objectContaining({ busy: true })])
    engine.rollbackWrite()
    expect(factory.maintainAll()).toEqual([expect.objectContaining({ busy: false })])
  })

  it("confirms known references without reading the stores again", async () => {
    const db = await open()
    const fusion = await open(FUSION)
    await put(db, "a", 1)
    await put(fusion, "b", 2)
    age(...sideFiles())
    expect(prune()).toEqual([])

    const read = jest.spyOn(StatementSync.prototype, "iterate")
    expect(prune()).toEqual([])
    expect(read).not.toHaveBeenCalled()

    // A remembered row only counts while it still refers to the file.
    const before = sideFiles()
    await run(fusion, "readwrite", (store) => store.delete("b"))
    const removed = prune()
    expect(removed).toHaveLength(1)
    expect(sideFiles()).toEqual(before.filter((name) => name !== removed[0]))
  })

  it("finds the other row when the remembered one is gone", async () => {
    const db = await open()
    const fusion = await open(FUSION)
    await put(db, "a", 1)
    await put(fusion, "a", 1)
    age(...sideFiles())
    expect(prune()).toEqual([])
    await run(db, "readwrite", (store) => store.delete("a"))
    expect(prune()).toEqual([])
    await run(fusion, "readwrite", (store) => store.delete("a"))
    expect(prune()).toHaveLength(1)
  })

  it.each(["a follower's copy", "an unfinished store upgrade", "a clock set back"])(
    "removes nothing because of %s",
    async (reason) => {
      await open()
      const orphan = writeBinarySync(root, new Uint8Array([1]))
      age(orphan)
      let undo = () => {}
      if (reason === "a follower's copy") {
        undo = holdBinaries(root)
      } else if (reason === "an unfinished store upgrade") {
        const staged = path.join(root, "sqlite", "store.sqlite.migrating")
        fs.writeFileSync(staged, "")
        undo = () => fs.rmSync(staged)
      } else {
        let now = 10_000_000_000
        const clock = jest.spyOn(Date, "now").mockImplementation(() => (now -= 1_000))
        undo = () => clock.mockRestore()
      }
      expect(prune()).toEqual([])
      undo()
      expect(prune()).toEqual([orphan])
    }
  )

  it("closes the stores of an abandoned sweep and removes nothing", async () => {
    const db = await open()
    for (let i = 0; i < 20; i += 1) await put(db, `row-${i}`)
    const orphan = writeBinarySync(root, new Uint8Array([1]))
    age(orphan)
    pauseEverywhere()
    const read = jest.spyOn(StatementSync.prototype, "iterate")
    factory.maintainAll("background")
    await until(() => read.mock.calls.length >= 2)
    factory.closeAll()
    const calls = read.mock.calls.length
    for (let i = 0; i < 30; i += 1) await task()
    expect(read.mock.calls.length).toBe(calls)
    expect(sideFiles()).toEqual([orphan])
    // The last connection takes the WAL files with it.
    expect(fs.readdirSync(path.join(root, "sqlite"))).toEqual(["store.sqlite"])
  })

  it("waits for a reader instead of dropping a scheduled sweep", async () => {
    await open()
    const orphan = writeBinarySync(root, new Uint8Array([1]))
    age(orphan)
    let idle = false
    const collector = new BinaryCollector({ root, mayRemove: () => idle })
    expect(collector.collect(storeFile())).toEqual([])
    collector.schedule(storeFile())
    for (let i = 0; i < 10; i += 1) await task()
    expect(sideFiles()).toEqual([orphan])
    idle = true
    await new Promise((resolve) => setTimeout(resolve, 80))
    await until(() => sideFiles().length === 0)
  })
})
