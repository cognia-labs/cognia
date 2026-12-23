/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import Dexie from "dexie"
import { isValidDexieSchemaString, prepareBuiltinPluginSchema } from "./bootstrap"
import { pruneBinaries } from "@/lib/db/sqlite-indexeddb"
import { getRecentErrorLogs } from "@/packages/logging/src/recent-errors"

import {
  __resetCliDbForTesting,
  cliStoreMayHoldRows,
  disposeOpenCliDb,
  ensureCliDb,
  flushOpenCliDb,
  installFakeIndexedDb,
  writeSnapshotAtomically,
} from "./bootstrap"
import { encodeSnapshotRows, type DbLike } from "./snapshot"

class FakeTable {
  rows: unknown[]
  constructor(
    public name: string,
    rows: unknown[] = []
  ) {
    this.rows = [...rows]
  }
  async toArray() {
    return this.rows
  }
  async clear() {
    this.rows = []
  }
  async bulkPut(rows: unknown[]) {
    this.rows.push(...rows)
  }
}

function fakeDb(): { db: DbLike; goals: FakeTable } {
  const goals = new FakeTable("goals", [{ id: "seed" }])
  return { db: { verno: 82, tables: [goals] }, goals }
}

interface Harness {
  installs: number
  writes: { path: string; data: string }[]
  scheduled: (() => void | Promise<void>)[]
  cancels: number
}

function makeOpts(over: Partial<Parameters<typeof ensureCliDb>[0]> = {}) {
  const h: Harness = { installs: 0, writes: [], scheduled: [], cancels: 0 }
  const { db, goals } = fakeDb()
  const opts = {
    home: "/home",
    installGlobals: async () => {
      h.installs++
    },
    getDatabase: () => db,
    whenReady: async () => {},
    readSnapshot: () => null as string | null,
    writeSnapshot: (path: string, data: string) => {
      h.writes.push({ path, data })
    },
    schedule: (fn: () => void | Promise<void>) => {
      h.scheduled.push(fn)
      return () => {
        h.cancels++
      }
    },
    ...over,
  }
  return { opts, h, db, goals }
}

beforeEach(() => __resetCliDbForTesting())

describe("ensureCliDb", () => {
  it("drains writes made during final flush and cancels deferred flushes before releasing the lock", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-final-drain-"))
    const goals = new FakeTable("goals", [{ id: "first" }])
    const deferred = new Set<() => void | Promise<void>>()
    const handle = await ensureCliDb({
      home,
      getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [goals] }),
      installGlobals: async () => {},
      whenReady: async () => {},
      schedule: (fn) => {
        deferred.add(fn)
        return () => {
          deferred.delete(fn)
        }
      },
    })
    const open = fs.promises.open.bind(fs.promises)
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const syncing = new Promise<void>((resolve) => {
      entered = resolve
    })
    const openSpy = jest.spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
      const descriptor = await open(...args)
      const sync = descriptor.sync.bind(descriptor)
      jest.spyOn(descriptor, "sync").mockImplementationOnce(async () => {
        entered()
        await gate
        await sync()
      })
      return descriptor
    })
    const final = handle.dispose()
    try {
      await syncing
      goals.rows = [{ id: "last" }]
      handle.scheduleTableFlush("CogniaDB", "goals")
      release()
      await final
      expect(deferred.size).toBe(0)
      const table = path.join(home, "db.json.tables", "CogniaDB--goals.json")
      expect(JSON.parse(fs.readFileSync(table, "utf8"))).toEqual([{ id: "last" }])
      expect(fs.existsSync(path.join(home, "db.json.lock"))).toBe(false)
      handle.scheduleTableFlush("CogniaDB", "goals")
      handle.scheduleFlush()
      expect(deferred.size).toBe(0)
    } finally {
      release()
      await final.catch(() => {})
      openSpy.mockRestore()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("disposes only an already-open CLI store on exit", async () => {
    await disposeOpenCliDb()
    const { opts, h } = makeOpts()
    const handle = await ensureCliDb(opts)
    const dispose = jest.spyOn(handle, "dispose")
    await disposeOpenCliDb()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(h.writes).toHaveLength(1)
    await disposeOpenCliDb()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it("retains the open store after failed disposal so a retry persists pending data", async () => {
    const writeSnapshot = jest.fn().mockImplementationOnce(() => {
      throw new Error("disk busy")
    })
    const { opts, goals } = makeOpts({ writeSnapshot })
    const handle = await ensureCliDb(opts)
    await expect(disposeOpenCliDb()).rejects.toThrow("disk busy")
    expect(await ensureCliDb(opts)).toBe(handle)
    goals.rows = [{ id: "retry evidence" }]
    await disposeOpenCliDb()
    expect(writeSnapshot).toHaveBeenCalledTimes(2)
    expect(writeSnapshot.mock.calls[1][1]).toContain("retry evidence")
  })

  it("installs globals once and is idempotent across calls", async () => {
    const { opts, h } = makeOpts()
    const a = await ensureCliDb(opts)
    const b = await ensureCliDb(opts)
    expect(a).toBe(b)
    expect(h.installs).toBe(1)
  })

  it("refuses a single-database snapshot without a snapshot format", async () => {
    const { opts, goals } = makeOpts({
      readSnapshot: () => JSON.stringify({ version: 82, tables: { goals: [{ id: "g1" }] } }),
    })
    await expect(ensureCliDb(opts)).rejects.toThrow(/unsupported snapshot format undefined/)
    expect(goals.rows).toEqual([{ id: "seed" }])
  })

  it("leaves seeded rows in place when there is no snapshot file", async () => {
    const { opts, goals } = makeOpts({ readSnapshot: () => null })
    await ensureCliDb(opts)
    expect(goals.rows).toEqual([{ id: "seed" }])
  })

  it.each([["corrupt"], ["incompatible"]])(
    "keeps refusing a quarantined table manifest (%s) on restart until the canonical snapshot is repaired",
    async (reason) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-recovery-"))
      const tableDirectory = path.join(home, "db.json.tables")
      const file = path.join(tableDirectory, "manifest.json")
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const original =
        reason === "corrupt"
          ? "{truncated"
          : JSON.stringify({
              snapshotFormat: 4,
              dbs: { CogniaDB: { version: 83, tables: ["goals"] } },
            })
      fs.writeFileSync(file, original, "utf8")
      const goals = new FakeTable("goals", [{ id: "seed" }])
      const opts = {
        home,
        getDatabase: () => ({ verno: 82, name: "CogniaDB", tables: [goals] }),
        installGlobals: jest.fn(async () => {}),
        whenReady: async () => {},
        schedule: () => () => {},
      }
      try {
        await expect(ensureCliDb(opts)).rejects.toThrow(reason)
        await expect(ensureCliDb(opts)).rejects.toThrow(/requires recovery/)
        // The quarantine self-heal check needs the live schema version, so a
        // refusing retry still installs globals before it throws.
        expect(opts.installGlobals).toHaveBeenCalledTimes(2)
        expect(fs.readFileSync(`${file}.${reason}-1`, "utf8")).toBe(original)
        expect(fs.existsSync(`${file}.${reason}-2`)).toBe(false)
        expect(fs.existsSync(file)).toBe(false)
        fs.writeFileSync(
          path.join(tableDirectory, "CogniaDB--goals.json"),
          JSON.stringify([{ id: "recovered" }])
        )
        fs.writeFileSync(
          file,
          JSON.stringify({
            snapshotFormat: 4,
            dbs: { CogniaDB: { version: 82, tables: ["goals"] } },
          })
        )
        const handle = await ensureCliDb(opts)
        expect(goals.rows).toEqual([{ id: "recovered" }])
        await handle.dispose()
      } finally {
        __resetCliDbForTesting()
        fs.rmSync(home, { recursive: true, force: true })
      }
    }
  )

  it.each([
    ["missing table", undefined],
    ["truncated table", "{truncated"],
    ["non-array table", "{}"],
  ])(
    "keeps refusing a %s across restarts without overwriting its data",
    async (_label, contents) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-table-recovery-"))
      const directory = path.join(home, "db.json.tables")
      const manifestFile = path.join(directory, "manifest.json")
      const tableFile = path.join(directory, "CogniaDB--goals.json")
      fs.mkdirSync(directory)
      const manifest = JSON.stringify({
        snapshotFormat: 4,
        dbs: { CogniaDB: { version: 82, tables: ["goals"] } },
      })
      fs.writeFileSync(manifestFile, manifest)
      if (contents !== undefined) fs.writeFileSync(tableFile, contents)
      const goals = new FakeTable("goals", [{ id: "seed" }])
      const opts = {
        home,
        getDatabase: () => ({ verno: 82, name: "CogniaDB", tables: [goals] }),
        installGlobals: async () => {},
        whenReady: async () => {},
        schedule: () => () => {},
      }
      try {
        await expect(ensureCliDb(opts)).rejects.toThrow(/corrupt/)
        await expect(ensureCliDb(opts)).rejects.toThrow(/requires recovery/)
        expect(fs.readFileSync(`${manifestFile}.corrupt-1`, "utf8")).toBe(manifest)
        expect(goals.rows).toEqual([{ id: "seed" }])
        if (contents !== undefined) expect(fs.readFileSync(tableFile, "utf8")).toBe(contents)
        else expect(fs.existsSync(tableFile)).toBe(false)
        fs.writeFileSync(tableFile, "[]")
        fs.writeFileSync(manifestFile, manifest)
        const handle = await ensureCliDb(opts)
        expect(goals.rows).toEqual([])
        await handle.dispose()
      } finally {
        __resetCliDbForTesting()
        fs.rmSync(home, { recursive: true, force: true })
      }
    }
  )

  it.each([
    null,
    [],
    { snapshotFormat: 2, dbs: {} },
    { snapshotFormat: 3, dbs: { CogniaDB: { version: 82, tables: [] } } },
    { snapshotFormat: 4, dbs: null },
    { snapshotFormat: 4, dbs: { CogniaDB: [] } },
    { snapshotFormat: 4, dbs: { CogniaDB: { version: "82", tables: [] } } },
    { snapshotFormat: 4, dbs: { CogniaDB: { version: 82, tables: null } } },
    { snapshotFormat: 4, dbs: { CogniaDB: { version: 82, tables: [1] } } },
  ])("preserves invalid manifest structure %# and refuses restart", async (manifest) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-manifest-recovery-"))
    const directory = path.join(home, "db.json.tables")
    fs.mkdirSync(directory)
    const file = path.join(directory, "manifest.json")
    const text = JSON.stringify(manifest)
    fs.writeFileSync(file, text)
    const opts = {
      home,
      getDatabase: () => ({ verno: 82, name: "CogniaDB", tables: [] }),
      installGlobals: async () => {},
      whenReady: async () => {},
    }
    try {
      await expect(ensureCliDb(opts)).rejects.toThrow(/corrupt/)
      await expect(ensureCliDb(opts)).rejects.toThrow(/requires recovery/)
      expect(fs.readFileSync(`${file}.corrupt-1`, "utf8")).toBe(text)
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it.each([["table manifest", "db.json.tables/manifest.json", { snapshotFormat: 5, dbs: {} }]])(
    "refuses a %s a newer version wrote as incompatible, not corrupt",
    async (_kind, relative, content) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-newer-format-"))
      const file = path.join(home, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const text = JSON.stringify(content)
      fs.writeFileSync(file, text)
      const opts = {
        home,
        getDatabase: () => ({ verno: 82, name: "CogniaDB", tables: [] }),
        installGlobals: async () => {},
        whenReady: async () => {},
      }
      try {
        const refusal = ensureCliDb(opts)
        await expect(refusal).rejects.toThrow(/written by a newer version of Cognia/)
        await expect(refusal).rejects.not.toThrow(/corrupt/)
        expect(fs.readFileSync(`${file}.incompatible-1`, "utf8")).toBe(text)
        expect(fs.existsSync(`${file}.corrupt-1`)).toBe(false)
      } finally {
        __resetCliDbForTesting()
        fs.rmSync(home, { recursive: true, force: true })
      }
    }
  )

  it("does not treat an unrelated backup filename as a quarantined snapshot", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-backup-name-"))
    fs.writeFileSync(path.join(home, "db.json.corrupt-not-a-generation"), "unrelated")
    try {
      const handle = await ensureCliDb({
        home,
        getDatabase: () => ({ verno: 82, name: "CogniaDB", tables: [] }),
        installGlobals: async () => {},
        whenReady: async () => {},
      })
      await handle.dispose()
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("preserves and surfaces a truncated snapshot instead of allowing a flush", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-corrupt-"))
    const file = path.join(home, "db.json")
    const truncated = '{"version":82,"tabl'
    fs.writeFileSync(file, truncated, "utf8")
    const { opts, h } = makeOpts({
      home,
      readSnapshot: () => truncated,
      writeSnapshot: undefined,
    })

    try {
      await expect(ensureCliDb(opts)).rejects.toThrow("snapshot is corrupt")
      expect(fs.existsSync(file)).toBe(false)
      expect(fs.readFileSync(`${file}.corrupt-1`, "utf8")).toBe(truncated)
      expect(h.writes).toHaveLength(0)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("preserves and surfaces a newer-build snapshot without restoring rows", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-version-"))
    const file = path.join(home, "db.json")
    const oldSnapshot = JSON.stringify({
      snapshotFormat: 3,
      dbs: { CogniaDB: { version: 83, tables: { goals: [{ id: "old" }] } } },
    })
    fs.writeFileSync(file, oldSnapshot, "utf8")
    const { opts, goals } = makeOpts({
      home,
      readSnapshot: () => oldSnapshot,
      writeSnapshot: undefined,
    })

    try {
      await expect(ensureCliDb(opts)).rejects.toThrow(
        "snapshot schema version 83 is newer than database schema version 82"
      )
      expect(goals.rows).toEqual([{ id: "seed" }])
      expect(fs.existsSync(file)).toBe(false)
      expect(fs.readFileSync(`${file}.incompatible-1`, "utf8")).toBe(oldSnapshot)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("never overwrites an earlier preserved snapshot, it takes the next generation", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-gen-"))
    const file = path.join(home, "db.json")
    const truncated = '{"version":82,"tabl'
    fs.writeFileSync(file, truncated, "utf8")
    fs.writeFileSync(`${file}.corrupt-1`, "an earlier casualty", "utf8")
    const { opts } = makeOpts({ home, readSnapshot: () => truncated, writeSnapshot: undefined })

    try {
      await expect(ensureCliDb(opts)).rejects.toThrow("snapshot is corrupt")
      // The first casualty survives untouched; this one lands beside it.
      expect(fs.readFileSync(`${file}.corrupt-1`, "utf8")).toBe("an earlier casualty")
      expect(fs.readFileSync(`${file}.corrupt-2`, "utf8")).toBe(truncated)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  // Read-only volume / permissions problem on a server: the snapshot cannot even
  // be moved aside. The boot must still refuse to run (never silently overwrite)
  // and must say that the file stayed put.
  it("still refuses to boot when a bad snapshot cannot be moved aside", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-readonly-"))
    const file = path.join(home, "db.json")
    const truncated = '{"version":82,"tabl'
    fs.writeFileSync(file, truncated, "utf8")
    const { opts } = makeOpts({ home, readSnapshot: () => truncated, writeSnapshot: undefined })

    fs.chmodSync(home, 0o500) // readable + traversable, not writable → rename fails
    try {
      await expect(ensureCliDb(opts)).rejects.toThrow("could not be moved aside")
      expect(fs.readFileSync(file, "utf8")).toBe(truncated)
    } finally {
      fs.chmodSync(home, 0o700)
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  // A restore failure that is NOT a schema mismatch (a dead table, a Dexie
  // transaction abort) must surface as-is instead of being relabelled "corrupt
  // snapshot" — otherwise a healthy file gets quarantined for an unrelated fault.
  it("propagates a non-version restore failure without quarantining the file", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-restore-err-"))
    const file = path.join(home, "db.json")
    const snapshot = JSON.stringify({
      snapshotFormat: 3,
      dbs: { CogniaDB: { version: 82, tables: { goals: [{ id: "g" }] } } },
    })
    fs.writeFileSync(file, snapshot, "utf8")
    const exploding = {
      name: "goals",
      toArray: async () => [],
      clear: async () => {
        throw new Error("table is gone")
      },
      bulkPut: async () => {},
    }

    try {
      await expect(
        ensureCliDb({
          home,
          getDatabases: () => [
            { name: "CogniaDB", db: { verno: 82, tables: [exploding], name: "CogniaDB" } },
          ],
          installGlobals: async () => {},
          whenReady: async () => {},
          readSnapshot: () => snapshot,
          writeSnapshot: undefined,
          schedule: () => () => {},
        })
      ).rejects.toThrow("table is gone")
      // Not treated as a bad snapshot → the file stays exactly where it was.
      expect(fs.readFileSync(file, "utf8")).toBe(snapshot)
      expect(fs.existsSync(`${file}.corrupt-1`)).toBe(false)
      expect(fs.existsSync(`${file}.incompatible-1`)).toBe(false)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("debounces flushes: re-scheduling cancels the prior timer", async () => {
    const { opts, h } = makeOpts()
    const handle = await ensureCliDb(opts)
    handle.scheduleFlush()
    handle.scheduleFlush()
    expect(h.cancels).toBe(1)
    expect(h.writes).toHaveLength(0)
    await h.scheduled[h.scheduled.length - 1]()
    expect(h.writes).toHaveLength(1)
  })

  it("reports scheduled ENOSPC without rejecting and retries every dirty table", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-full-"))
    const goals = new FakeTable("goals", [{ id: "pending-goal" }])
    const sessions = new FakeTable("sessions", [{ id: "pending-session" }])
    const scheduled: (() => void | Promise<void>)[] = []
    const full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    let mkdir: jest.SpyInstance | undefined
    try {
      const handle = await ensureCliDb({
        home,
        getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [goals, sessions] }),
        installGlobals: async () => {},
        whenReady: async () => {},
        schedule: (fn) => {
          scheduled.push(fn)
          return () => {}
        },
      })
      mkdir = jest.spyOn(fs.promises, "mkdir").mockRejectedValueOnce(full)
      handle.scheduleFlush()
      await expect(Promise.resolve(scheduled[0]())).resolves.toBeUndefined()
      expect(getRecentErrorLogs()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            module: "cli.db",
            message: expect.stringContaining("flush failed"),
          }),
        ])
      )
      expect(scheduled).toHaveLength(1) // No uncontrolled retry timer on a full disk.
      mkdir.mockRestore()
      sessions.rows = [{ id: "latest-session" }]
      handle.scheduleTableFlush("CogniaDB", "sessions")
      await handle.flush()
      const tableDir = path.join(home, "db.json.tables")
      expect(
        JSON.parse(fs.readFileSync(path.join(tableDir, "CogniaDB--goals.json"), "utf8"))
      ).toEqual([{ id: "pending-goal" }])
      expect(
        JSON.parse(fs.readFileSync(path.join(tableDir, "CogniaDB--sessions.json"), "utf8"))
      ).toEqual([{ id: "latest-session" }])
      await handle.dispose()
    } finally {
      mkdir?.mockRestore()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("keeps explicit flush and dispose ENOSPC rejection retryable without losing the cached handle", async () => {
    let full = true
    const saved: string[] = []
    const error = Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" })
    const { opts, goals } = makeOpts({
      writeSnapshot: (_file, data) => {
        if (full) throw error
        saved.push(data)
      },
    })
    const handle = await ensureCliDb(opts)
    goals.rows = [{ id: "unsaved" }]
    await expect(handle.flush()).rejects.toBe(error)
    await expect(handle.dispose()).rejects.toBe(error)
    expect(await ensureCliDb(opts)).toBe(handle)
    full = false
    await handle.dispose()
    expect(saved).toHaveLength(1)
    expect(JSON.parse(saved[0]).dbs.CogniaDB.tables.goals).toEqual([{ id: "unsaved" }])
    await handle.dispose()
    expect(saved).toHaveLength(1)
    expect(await ensureCliDb(opts)).not.toBe(handle)
  })

  it("flush() serialises every table to the snapshot path", async () => {
    const { opts, h, goals } = makeOpts()
    goals.rows = [{ id: "g1" }, { id: "g2" }]
    const handle = await ensureCliDb(opts)
    await handle.flush()
    expect(h.writes[0].path).toBe(path.join("/home", "db.json"))
    const written = JSON.parse(h.writes[0].data)
    expect(written.snapshotFormat).toBe(3)
    expect(written.dbs.CogniaDB.tables.goals).toEqual([{ id: "g1" }, { id: "g2" }])
  })

  it("persists production snapshots per table and rewrites only dirty tables", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-tables-"))
    const goals = new FakeTable("goals", [{ id: "g1" }])
    const sessions = new FakeTable("sessions", [{ id: "s1" }])
    const db: DbLike = { verno: 82, tables: [goals, sessions], name: "CogniaDB" }

    try {
      const handle = await ensureCliDb({
        home,
        getDatabase: () => db,
        installGlobals: async () => {},
        whenReady: async () => {},
        schedule: () => () => {},
      })
      await handle.flush()

      const tableDir = path.join(home, "db.json.tables")
      const manifest = JSON.parse(fs.readFileSync(path.join(tableDir, "manifest.json"), "utf8"))
      // Format 4: value-codec-1 rows, refused by builds that accept only 3.
      expect(manifest.snapshotFormat).toBe(4)
      expect(manifest.dbs.CogniaDB).toEqual({
        version: 82,
        tables: ["goals", "sessions"],
      })
      const files = fs
        .readdirSync(tableDir)
        .filter((name) => name !== "manifest.json" && !name.endsWith(".bak"))
        .sort()
      expect(files).toHaveLength(2)
      const sessionsFile = files.find((name) => name.includes("sessions"))!
      const goalsFile = files.find((name) => name.includes("goals"))!
      const sessionsBefore = fs.readFileSync(path.join(tableDir, sessionsFile), "utf8")

      goals.rows = [{ id: "g2" }]
      sessions.rows = [{ id: "s2" }]
      handle.scheduleTableFlush("CogniaDB", "goals")
      await handle.flush()

      expect(JSON.parse(fs.readFileSync(path.join(tableDir, goalsFile), "utf8"))).toEqual([
        { id: "g2" },
      ])
      expect(fs.readFileSync(path.join(tableDir, sessionsFile), "utf8")).toBe(sessionsBefore)
    } finally {
      await disposeOpenCliDb()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("restores attachment bytes and derived thumbnails after a production table-store restart", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-media-restart-"))
    const bytes = Uint8Array.from({ length: 140_000 }, (_, index) => index % 251)
    const media = new FakeTable("messageMedia", [
      {
        hash: "source",
        blob: new Blob([bytes], { type: "application/pdf" }),
        thumb: new Blob(["preview"], { type: "image/png" }),
      },
    ])
    const options = {
      home,
      getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [media] }),
      installGlobals: async () => {},
      whenReady: async () => {},
      schedule: () => () => {},
    }
    try {
      const first = await ensureCliDb(options)
      await first.dispose()
      const tableDirectory = path.join(home, "db.json.tables")
      const serialized = fs.readFileSync(
        path.join(tableDirectory, "CogniaDB--messageMedia.json"),
        "utf8"
      )
      expect(serialized.length).toBeLessThan(1000)
      expect(serialized).not.toContain("chunks")
      expect(fs.readdirSync(path.join(tableDirectory, "binary"))).toHaveLength(2)
      media.rows = []
      const readFileSync = fs.readFileSync
      const read = jest.spyOn(fs, "readFileSync").mockImplementation(((
        file: fs.PathOrFileDescriptor,
        ...args: unknown[]
      ) => {
        if (String(file).includes(`${path.sep}binary${path.sep}`))
          throw new Error("originals must not be materialized during restore")
        return Reflect.apply(readFileSync, fs, [file, ...args])
      }) as typeof fs.readFileSync)
      let restarted: Awaited<ReturnType<typeof ensureCliDb>>
      try {
        restarted = await ensureCliDb(options)
      } finally {
        read.mockRestore()
      }
      const restored = media.rows[0] as { blob: Blob; thumb: Blob }
      expect(restored.blob).toBeInstanceOf(Blob)
      expect(restored.blob.type).toBe("application/pdf")
      expect(new Uint8Array(await restored.blob.arrayBuffer())).toEqual(bytes)
      expect(await restored.thumb.text()).toBe("preview")
      const binaryFiles = fs.readdirSync(path.join(tableDirectory, "binary"))
      const before = binaryFiles.map(
        (name) => fs.statSync(path.join(tableDirectory, "binary", name)).ino
      )
      restarted.scheduleTableFlush("CogniaDB", "messageMedia")
      await restarted.flush()
      expect(
        binaryFiles.map((name) => fs.statSync(path.join(tableDirectory, "binary", name)).ino)
      ).toEqual(before)
      // A duplicate flush must not replace the backing inode and invalidate
      // the Blob already held by the restored database or a source preview.
      expect(new Uint8Array(await restored.blob.arrayBuffer())).toEqual(bytes)
      await restarted.dispose()
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("rejects same-length corrupted sidecars before clearing a stored table", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-media-corrupt-"))
    const media = new FakeTable("messageMedia", [{ blob: new Blob(["source"]) }])
    const options = {
      home,
      getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [media] }),
      installGlobals: async () => {},
      whenReady: async () => {},
      schedule: () => () => {},
    }
    try {
      const first = await ensureCliDb(options)
      await first.dispose()
      const binary = path.join(home, "db.json.tables", "binary")
      fs.writeFileSync(path.join(binary, fs.readdirSync(binary)[0]!), "broken")
      media.rows = [{ id: "keep" }]
      await expect(ensureCliDb(options)).rejects.toThrow("corrupt")
      expect(media.rows).toEqual([{ id: "keep" }])
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("round-trips lazy sources through real Dexie reads, updates, cloning, and another snapshot", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-lazy-dexie-"))
    await installFakeIndexedDb()
    const name = `LazyMedia-${path.basename(home)}`
    const open = () => {
      const db = new Dexie(name)
      db.version(1).stores({ messageMedia: "hash" })
      return db
    }
    let database = open()
    const options = {
      home,
      getDatabase: () => database,
      installGlobals: async () => {},
      whenReady: async () => {
        await database.open()
      },
      schedule: () => () => {},
    }
    try {
      await database.open()
      await database
        .table("messageMedia")
        .put({ hash: "source", blob: new Blob(["source bytes"], { type: "text/plain" }) })
      const first = await ensureCliDb(options)
      await first.dispose()
      await database.table("messageMedia").clear()
      database.close()
      database = open()
      const restarted = await ensureCliDb(options)
      const table = database.table("messageMedia")
      const row = await table.get("source")
      expect(await row.blob.text()).toBe("source bytes")
      expect(await structuredClone(row).blob.text()).toBe("source bytes")
      expect(await (await table.toArray())[0].blob.text()).toBe("source bytes")
      await table.update("source", { lastUsedAt: 2 })
      await table.put({ ...(await table.get("source")), lastUsedAt: 3 })
      restarted.scheduleTableFlush(name, "messageMedia")
      await restarted.flush()
      expect(await row.blob.text()).toBe("source bytes")
      expect(await (await table.get("source")).blob.text()).toBe("source bytes")
      await restarted.dispose()
      const tableJson = fs.readFileSync(
        path.join(home, "db.json.tables", `${encodeURIComponent(name)}--messageMedia.json`),
        "utf8"
      )
      expect(JSON.parse(tableJson)[0].blob.$cogniaSnapshotValue.fileRef).toMatch(/^[a-f0-9]{64}$/)
      const binary = path.join(home, "db.json.tables", "binary")
      fs.writeFileSync(path.join(binary, fs.readdirSync(binary)[0]!), "changed data")
      await database.table("messageMedia").clear()
      database.close()
      database = open()
      await expect(ensureCliDb(options)).rejects.toThrow()
    } finally {
      __resetCliDbForTesting()
      await database.delete()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("retains binary recovery generations and collects them only after every durable reference is gone", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-media-gc-"))
    const media = new FakeTable("messageMedia", [{ hash: "source", blob: new Blob(["original"]) }])
    const options = {
      home,
      getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [media] }),
      installGlobals: async () => {},
      whenReady: async () => {},
      schedule: () => () => {},
    }
    try {
      const handle = await ensureCliDb(options)
      await handle.flush()
      const binary = path.join(home, "db.json.tables", "binary")
      expect(fs.readdirSync(binary)).toHaveLength(1)
      media.rows = []
      handle.scheduleTableFlush("CogniaDB", "messageMedia")
      await handle.flush()
      expect(fs.readdirSync(binary)).toHaveLength(1)
      handle.scheduleTableFlush("CogniaDB", "messageMedia")
      await handle.flush()
      expect(fs.readdirSync(binary)).toHaveLength(0)
      await handle.dispose()
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it.each([process.platform, "win32"])(
    "yields during durable table writes and serializes queued flushes on %s",
    async (platform) => {
      const realPlatform = process.platform
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-async-"))
      const goals = new FakeTable("goals", [{ id: "initial" }])
      const handle = await ensureCliDb({
        home,
        getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [goals] }),
        installGlobals: async () => {},
        whenReady: async () => {},
        schedule: () => () => {},
      })
      await handle.flush()
      const file = path.join(home, "db.json.tables", "CogniaDB--goals.json")
      const initial = fs.readFileSync(file, "utf8")
      const firstRows = [{ id: "first", text: "会话 🔐" }, undefined, new Date(0)]
      goals.rows = firstRows
      handle.scheduleTableFlush("CogniaDB", "goals")

      let release!: () => void
      let signal!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const entered = new Promise<"syncing">((resolve) => {
        signal = () => resolve("syncing")
      })
      const open = fs.promises.open.bind(fs.promises)
      const openSpy = jest.spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
        const descriptor = await open(...args)
        const sync = descriptor.sync.bind(descriptor)
        jest.spyOn(descriptor, "sync").mockImplementationOnce(async () => {
          signal()
          await gate
          await sync()
        })
        return descriptor
      })
      Object.defineProperty(process, "platform", { value: platform, configurable: true })
      const first = handle.flush()
      try {
        expect(await Promise.race([entered, first.then(() => "completed")])).toBe("syncing")
        expect(fs.readFileSync(file, "utf8")).toBe(initial)
        goals.rows = [{ id: "second" }]
        handle.scheduleTableFlush("CogniaDB", "goals")
        const second = handle.flush()
        release()
        await Promise.all([first, second])
        expect(fs.readFileSync(`${file}.bak`, "utf8")).toBe(
          JSON.stringify(await encodeSnapshotRows(firstRows))
        )
        expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(goals.rows))
        expect(fs.existsSync(`${file}.tmp`)).toBe(false)
        expect(fs.existsSync(`${file}.bak.tmp`)).toBe(false)
      } finally {
        release()
        openSpy.mockRestore()
        await first.catch(() => {})
        Object.defineProperty(process, "platform", { value: realPlatform, configurable: true })
        await disposeOpenCliDb()
        __resetCliDbForTesting()
        fs.rmSync(home, { recursive: true, force: true })
      }
    }
  )

  it("closes a failed sync handle and retries without replacing the canonical table", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-sync-failure-"))
    const goals = new FakeTable("goals", [{ id: "original" }])
    const handle = await ensureCliDb({
      home,
      getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [goals] }),
      installGlobals: async () => {},
      whenReady: async () => {},
      schedule: () => () => {},
    })
    await handle.flush()
    const file = path.join(home, "db.json.tables", "CogniaDB--goals.json")
    goals.rows = [{ id: "pending" }]
    handle.scheduleTableFlush("CogniaDB", "goals")
    const open = fs.promises.open.bind(fs.promises)
    let closeSpy: jest.SpyInstance | undefined
    const error = new Error("fsync failed")
    const openSpy = jest.spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
      const descriptor = await open(...args)
      closeSpy = jest.spyOn(descriptor, "close")
      jest.spyOn(descriptor, "sync").mockRejectedValueOnce(error)
      return descriptor
    })
    try {
      await expect(handle.flush()).rejects.toBe(error)
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify([{ id: "original" }]))
      expect(fs.existsSync(`${file}.bak`)).toBe(false)
      openSpy.mockRestore()
      await handle.flush()
      expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(goals.rows))
      expect(fs.readFileSync(`${file}.bak`, "utf8")).toBe(JSON.stringify([{ id: "original" }]))
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      await handle.dispose()
    } finally {
      openSpy.mockRestore()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("retries every dirty table after a later table replacement fails", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-partial-"))
    const goals = new FakeTable("goals", [{ id: "g0" }])
    const sessions = new FakeTable("sessions", [{ id: "s0" }])
    const handle = await ensureCliDb({
      home,
      getDatabase: () => ({ name: "CogniaDB", verno: 82, tables: [goals, sessions] }),
      installGlobals: async () => {},
      whenReady: async () => {},
      schedule: () => () => {},
    })
    await handle.flush()
    const tableDir = path.join(home, "db.json.tables")
    const goalsFile = path.join(tableDir, "CogniaDB--goals.json")
    const sessionsFile = path.join(tableDir, "CogniaDB--sessions.json")
    goals.rows = [{ id: "g1" }]
    sessions.rows = [{ id: "s1" }]
    handle.scheduleFlush()
    const rename = fs.promises.rename.bind(fs.promises)
    const renameSpy = jest
      .spyOn(fs.promises, "rename")
      .mockImplementation(async (source, target) => {
        if (target === sessionsFile) throw new Error("replace failed")
        await rename(source, target)
      })
    try {
      await expect(handle.flush()).rejects.toThrow("replace failed")
      expect(JSON.parse(fs.readFileSync(goalsFile, "utf8"))).toEqual([{ id: "g1" }])
      expect(JSON.parse(fs.readFileSync(sessionsFile, "utf8"))).toEqual([{ id: "s0" }])
      renameSpy.mockRestore()
      goals.rows = [{ id: "g2" }]
      await handle.flush()
      expect(JSON.parse(fs.readFileSync(goalsFile, "utf8"))).toEqual([{ id: "g2" }])
      expect(JSON.parse(fs.readFileSync(sessionsFile, "utf8"))).toEqual([{ id: "s1" }])
      await handle.dispose()
    } finally {
      renameSpy.mockRestore()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("does not list a dynamic table until its snapshot file has been written", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-manifest-race-"))
    const lateTable = new FakeTable("plugin:rows")
    let addedLateTable = false
    const goals = new FakeTable("goals", [{ id: "g1" }])
    const originalToArray = goals.toArray.bind(goals)
    const db: DbLike = { verno: 83, tables: [goals], name: "CogniaDB" }
    goals.toArray = async () => {
      if (!addedLateTable) {
        db.tables.push(lateTable)
        addedLateTable = true
      }
      return originalToArray()
    }

    try {
      const handle = await ensureCliDb({
        home,
        getDatabase: () => db,
        installGlobals: async () => {},
        whenReady: async () => {},
        schedule: () => () => {},
      })
      const tableDir = path.join(home, "db.json.tables")
      const manifestFile = path.join(tableDir, "manifest.json")
      const lateTableFile = path.join(tableDir, "CogniaDB--plugin%3Arows.json")

      await handle.flush()

      expect(JSON.parse(fs.readFileSync(manifestFile, "utf8")).dbs.CogniaDB.tables).toEqual([
        "goals",
      ])
      expect(fs.existsSync(lateTableFile)).toBe(false)

      handle.scheduleTableFlush("CogniaDB", "plugin:rows")
      await handle.flush()

      expect(JSON.parse(fs.readFileSync(manifestFile, "utf8")).dbs.CogniaDB.tables).toEqual([
        "goals",
        "plugin:rows",
      ])
      expect(fs.readFileSync(lateTableFile, "utf8")).toBe("[]")
    } finally {
      await disposeOpenCliDb()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("prepares a dynamic schema before validating a production table snapshot", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-dynamic-schema-"))
    const tableDir = path.join(home, "db.json.tables")
    fs.mkdirSync(tableDir, { recursive: true })
    const goals = new FakeTable("goals", [{ id: "seed" }])
    const db: DbLike = { verno: 82, tables: [goals], name: "CogniaDB" }
    fs.writeFileSync(
      path.join(tableDir, "manifest.json"),
      JSON.stringify({
        snapshotFormat: 4,
        dbs: { CogniaDB: { version: 83, tables: ["goals"] } },
      })
    )
    fs.writeFileSync(
      path.join(tableDir, "CogniaDB--goals.json"),
      JSON.stringify([{ id: "restored" }])
    )
    const prepareDynamicSchema = jest.fn(async () => {
      db.verno = 83
    })

    try {
      await ensureCliDb({
        home,
        getDatabase: () => db,
        installGlobals: async () => {},
        whenReady: async () => {},
        prepareDynamicSchema,
      })

      // The persisted tables ride along so plugin tables are re-declared even
      // when the code version has caught up with the snapshot's number.
      expect(prepareDynamicSchema).toHaveBeenCalledWith(
        [expect.objectContaining({ db })],
        { CogniaDB: 83 },
        { CogniaDB: ["goals"] }
      )
      expect(goals.rows).toEqual([{ id: "restored" }])
    } finally {
      await disposeOpenCliDb()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("atomically replaces the snapshot and keeps one backup generation", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-atomic-"))
    const file = path.join(home, "db.json")
    const { opts, goals } = makeOpts({ home, writeSnapshot: undefined })

    try {
      const handle = await ensureCliDb(opts)
      goals.rows = [{ id: "first" }]
      await handle.flush()
      const first = fs.readFileSync(file, "utf8")

      goals.rows = [{ id: "second" }]
      await handle.flush()

      expect(JSON.parse(fs.readFileSync(file, "utf8")).dbs.CogniaDB.tables.goals).toEqual([
        { id: "second" },
      ])
      expect(fs.readFileSync(`${file}.bak`, "utf8")).toBe(first)
      expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("dispose() final-flushes, is safe to double-call, and clears the cache", async () => {
    const { opts, h } = makeOpts()
    const handle = await ensureCliDb(opts)
    await handle.dispose()
    await handle.dispose()
    expect(h.writes).toHaveLength(1)
    // Cache cleared → a fresh ensureCliDb re-installs globals.
    const { opts: opts2, h: h2 } = makeOpts()
    await ensureCliDb(opts2)
    expect(h2.installs).toBe(1)
  })

  // No database seam at all: the production default. Drives the real `CogniaDB`
  // under fake-indexeddb. The schedule used to live in a second database and
  // needed its own source, and forgetting it rebooted a brain with an empty
  // schedule. Since schema v219 it is `scheduledTasks` inside the account
  // database, so the guard that matters now is that the SCHEDULE is snapshotted
  // and the RUN HISTORY is not.
  it("defaults to the real account database, with the scheduler exclusions applied", async () => {
    __resetCliDbForTesting()
    const writes: { path: string; data: string }[] = []
    const handle = await ensureCliDb({
      home: "/home",
      readSnapshot: () => null,
      writeSnapshot: (p, data) => {
        writes.push({ path: p, data })
      },
      schedule: () => () => {},
    })
    try {
      await handle.flush()
      const written = JSON.parse(writes[0].data)
      expect(written.snapshotFormat).toBe(3)
      // One database now. The key is the live CogniaDB name, which is
      // per-account rather than hardcoded.
      expect(Object.keys(written.dbs)).toHaveLength(1)
      const [primary] = Object.values(written.dbs) as [{ tables: Record<string, unknown> }]
      expect(primary.tables).toHaveProperty("scheduledTasks")
      expect(primary.tables).not.toHaveProperty("scheduledTaskRuns")
    } finally {
      await handle.dispose()
      __resetCliDbForTesting()
    }
  })
})

describe("ensureCliDb — write-triggered flush", () => {
  // A command that wrote a row and did not call `scheduleFlush` (`/remember`, a
  // workflow run started by a model tool) used to stay in memory until some
  // unrelated flush, and vanished when the process ended first.
  it("schedules a flush of the written table on the default database", async () => {
    __resetCliDbForTesting()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-write-flush-"))
    const scheduled: Array<() => void | Promise<void>> = []
    const handle = await ensureCliDb({
      home,
      schedule: (fn) => {
        scheduled.push(fn)
        return () => {
          const at = scheduled.indexOf(fn)
          if (at >= 0) scheduled.splice(at, 1)
        }
      },
    })
    try {
      await handle.flush()
      expect(scheduled).toHaveLength(0)
      const { getDb, __resetDbForTesting } = await import("@/lib/db/schema")
      const db = getDb()
      await db.table("memories").put({ id: "m-write-flush", text: "KESTREL-3957" })
      // Direct on-disk SQLite persists immediately on transaction commit — no debounce timer needed.
      expect(scheduled).toHaveLength(0)
      expect(fs.existsSync(path.join(home, "sqlite-db", "sqlite", "store.sqlite"))).toBe(true)
      await handle.dispose()
      __resetDbForTesting()
      __resetCliDbForTesting()

      // Verify fast read-only SQLite probe sees the persisted table without opening Dexie
      expect(cliStoreMayHoldRows("memories", { home })).toBe(true)
      expect(cliStoreMayHoldRows("goals", { home })).toBe(false)

      // Reopen on disk and confirm the row survived without any debounced flush
      const reopened = await ensureCliDb({ home })
      try {
        expect(await getDb().table("memories").get("m-write-flush")).toMatchObject({
          id: "m-write-flush",
          text: "KESTREL-3957",
        })
      } finally {
        await reopened.dispose()
      }
    } finally {
      await handle.dispose()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("flushOpenCliDb persists the open database and is a no-op when none is open", async () => {
    __resetCliDbForTesting()
    await expect(flushOpenCliDb()).resolves.toBeUndefined()
    const writes: string[] = []
    const handle = await ensureCliDb({
      home: "/home",
      readSnapshot: () => null,
      writeSnapshot: (_p, data) => {
        writes.push(data)
      },
      schedule: () => () => {},
    })
    try {
      await flushOpenCliDb()
      expect(writes).toHaveLength(1)
    } finally {
      await handle.dispose()
      __resetCliDbForTesting()
    }
  })
})

describe("ensureCliDb — multiple databases", () => {
  /** Primary `CogniaDB` + a second database standing in for CogniaSchedulerDB. */
  function makeMultiOpts(over: Partial<Parameters<typeof ensureCliDb>[0]> = {}) {
    const h: Harness = { installs: 0, writes: [], scheduled: [], cancels: 0 }
    const goals = new FakeTable("goals", [{ id: "seed" }])
    const tasks = new FakeTable("tasks", [])
    const executions = new FakeTable("executions", [{ id: "old-run" }])
    const primary: DbLike = { verno: 82, tables: [goals], name: "CogniaDB" }
    const scheduler: DbLike = { verno: 2, tables: [tasks, executions], name: "CogniaSchedulerDB" }
    const opts = {
      home: "/home",
      installGlobals: async () => {
        h.installs++
      },
      getDatabases: () => [
        { name: "CogniaDB", db: primary },
        { name: "CogniaSchedulerDB", db: scheduler, excludeTables: ["executions"] },
      ],
      whenReady: async () => {},
      readSnapshot: () => null as string | null,
      writeSnapshot: (p: string, data: string) => {
        h.writes.push({ path: p, data })
      },
      schedule: (fn: () => void | Promise<void>) => {
        h.scheduled.push(fn)
        return () => {
          h.cancels++
        }
      },
      ...over,
    }
    return { opts, h, goals, tasks, executions }
  }

  it("snapshots every database under its own key", async () => {
    const { opts, h, goals, tasks } = makeMultiOpts()
    goals.rows = [{ id: "g1" }]
    tasks.rows = [{ id: "t1" }]
    const handle = await ensureCliDb(opts)
    await handle.flush()
    const written = JSON.parse(h.writes[0].data)
    expect(written.snapshotFormat).toBe(3)
    expect(written.dbs.CogniaDB).toEqual({ version: 82, tables: { goals: [{ id: "g1" }] } })
    expect(written.dbs.CogniaSchedulerDB.version).toBe(2)
    expect(written.dbs.CogniaSchedulerDB.tables.tasks).toEqual([{ id: "t1" }])
  })

  // The `executions` exemption (SCHEDULER_SNAPSHOT_EXCLUDED_TABLES) pinned on the
  // snapshot axis: scheduled tasks MUST survive a restart, execution history
  // must NOT be dumped on every write. Both halves are asserted together so
  // neither can regress silently.
  it("persists tasks but keeps excluded tables out of the snapshot", async () => {
    const { opts, h, tasks, executions } = makeMultiOpts()
    tasks.rows = [{ id: "t1" }]
    executions.rows = [{ id: "run-1" }]
    const handle = await ensureCliDb(opts)
    await handle.flush()
    const scheduler = JSON.parse(h.writes[0].data).dbs.CogniaSchedulerDB
    expect(scheduler.tables.tasks).toEqual([{ id: "t1" }])
    expect(scheduler.tables).not.toHaveProperty("executions")
  })

  it("restores each database from its own key", async () => {
    const { opts, goals, tasks } = makeMultiOpts({
      readSnapshot: () =>
        JSON.stringify({
          snapshotFormat: 3,
          dbs: {
            CogniaDB: { version: 82, tables: { goals: [{ id: "g1" }] } },
            CogniaSchedulerDB: { version: 2, tables: { tasks: [{ id: "t1" }] } },
          },
        }),
    })
    await ensureCliDb(opts)
    expect(goals.rows).toEqual([{ id: "g1" }])
    expect(tasks.rows).toEqual([{ id: "t1" }])
  })

  // A database the envelope has no entry for is SKIPPED rather than cleared,
  // and keeps whatever it was seeded with.
  it("skips a database the envelope omits instead of clearing it", async () => {
    const { opts, goals, executions } = makeMultiOpts({
      readSnapshot: () =>
        JSON.stringify({
          snapshotFormat: 3,
          dbs: { CogniaDB: { version: 82, tables: { goals: [{ id: "g1" }] } } },
        }),
    })
    await ensureCliDb(opts)
    expect(goals.rows).toEqual([{ id: "g1" }])
    expect(executions.rows).toEqual([{ id: "old-run" }])
  })

  it("names the mismatching database when a per-db schema version differs", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-multiver-"))
    const stale = JSON.stringify({
      snapshotFormat: 3,
      dbs: {
        CogniaDB: { version: 82, tables: { goals: [] } },
        CogniaSchedulerDB: { version: 3, tables: { tasks: [{ id: "t1" }] } },
      },
    })
    fs.writeFileSync(path.join(home, "db.json"), stale, "utf8")
    const { opts, tasks } = makeMultiOpts({
      home,
      readSnapshot: () => stale,
      writeSnapshot: undefined,
    })
    try {
      await expect(ensureCliDb(opts)).rejects.toThrow("for database CogniaSchedulerDB")
      expect(tasks.rows).toEqual([])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("rejects a newer envelope format instead of guessing", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-badfmt-"))
    const future = JSON.stringify({ snapshotFormat: 99, dbs: {} })
    fs.writeFileSync(path.join(home, "db.json"), future, "utf8")
    const { opts } = makeMultiOpts({ home, readSnapshot: () => future, writeSnapshot: undefined })
    try {
      await expect(ensureCliDb(opts)).rejects.toThrow(
        "snapshot format 99 was written by a newer version of Cognia"
      )
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

// Windows cannot `rename` onto an existing path, so `replaceFile` unlinks the
// destination first and `syncParentDirectory` is skipped. That branch never runs
// on the CI platforms, so it is driven here with a stubbed `process.platform` —
// otherwise the Windows atomic-replace path ships untested.
describe("writeSnapshotAtomically on win32", () => {
  const realPlatform = process.platform

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform, configurable: true })
  })

  it("unlinks the destination before renaming and keeps one backup generation", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-win32-"))
    const file = path.join(home, "db.json")
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })
    try {
      writeSnapshotAtomically(file, "first")
      expect(fs.readFileSync(file, "utf8")).toBe("first")
      expect(fs.existsSync(`${file}.bak`)).toBe(false)

      writeSnapshotAtomically(file, "second")
      expect(fs.readFileSync(file, "utf8")).toBe("second")
      expect(fs.readFileSync(`${file}.bak`, "utf8")).toBe("first")
      expect(fs.existsSync(`${file}.tmp`)).toBe(false)
      expect(fs.existsSync(`${file}.bak.tmp`)).toBe(false)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("installFakeIndexedDb", () => {
  it("installs fake-indexeddb + a window shim onto a bare global", async () => {
    const g: Record<string, unknown> = {}
    await installFakeIndexedDb(g)
    expect(g.window).toBe(g)
    expect(g.indexedDB).toBeDefined()
  })

  it("does not clobber an existing window or indexedDB", async () => {
    const existing = { real: true }
    const idb = { real: true }
    const g: Record<string, unknown> = { window: existing, indexedDB: idb }
    await installFakeIndexedDb(g)
    expect(g.window).toBe(existing)
    expect(g.indexedDB).toBe(idb)
  })

  it("rebinds Dexie.dependencies when Dexie captured an undefined global", async () => {
    // Reproduce Dexie's stale import-time snapshot: in Node the `dexie` module
    // evaluates before fake-indexeddb is installed, so its dependencies are
    // empty. Setting only the global would NOT fix the open path — the function
    // must re-point Dexie.dependencies itself.
    const savedIdb = Dexie.dependencies.indexedDB
    const savedRange = Dexie.dependencies.IDBKeyRange
    try {
      Dexie.dependencies.indexedDB = undefined as unknown as IDBFactory
      Dexie.dependencies.IDBKeyRange = undefined as unknown as typeof IDBKeyRange
      const g: Record<string, unknown> = {}
      await installFakeIndexedDb(g)
      expect(Dexie.dependencies.indexedDB).toBe(g.indexedDB)
      expect(Dexie.dependencies.IDBKeyRange).toBe(g.IDBKeyRange)
    } finally {
      Dexie.dependencies.indexedDB = savedIdb
      Dexie.dependencies.IDBKeyRange = savedRange
    }
  })
})

jest.mock("@/lib/plugin/core/browser-builtin-registry", () => ({
  getBrowserBuiltinRegistry: () => [
    { manifest: { id: "plugin-a", dexie: { tables: [{ name: "x", schema: "++id" }] } } },
    { manifest: { id: "plugin-b", dexie: { tables: [{ name: "y", schema: "&id" }] } } },
  ],
}))

jest.mock("@/lib/plugin/dexie/bridge", () => ({
  restorePluginTables: jest.fn(async () => [] as string[]),
}))

describe("built-in plugin schema preparation", () => {
  /**
   * The headless brain writes its snapshot at the version runtime registration
   * reached: base + one bump PER table-owning plugin. The consolidated restore
   * declares every one of those tables in a single bump, so without a floor it
   * opens below its own snapshot and `restoreTableStore` rejects it. That
   * rejection moves the manifest aside and the supervisor reboots the brain on
   * an empty database, which is silent, total data loss on every restart.
   */
  it("asks the restore to land on the version the snapshot was written at", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-plugin-schema-"))
    const goals = new FakeTable("goals", [])
    const db: DbLike = { verno: 225, tables: [goals], name: "CogniaDB" }
    const tableDir = path.join(home, "db.json.tables")
    fs.mkdirSync(tableDir, { recursive: true })
    fs.writeFileSync(
      path.join(tableDir, "manifest.json"),
      JSON.stringify({
        snapshotFormat: 4,
        dbs: { CogniaDB: { version: 227, tables: ["goals"] } },
      })
    )
    fs.writeFileSync(path.join(tableDir, "CogniaDB--goals.json"), JSON.stringify([{ id: "kept" }]))

    const { restorePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
      restorePluginTables: jest.Mock
    }
    restorePluginTables.mockClear()
    // Stand in for the real bump: the restore raises the live version to the
    // floor it was given, which is what makes the snapshot restorable.
    restorePluginTables.mockImplementation(async (_source, _manifests, options) => {
      db.verno = options.minimumVersion
      return ["plugin-a:x", "plugin-b:y"]
    })

    try {
      await ensureCliDb({
        home,
        getDatabase: () => db,
        installGlobals: async () => {},
        whenReady: async () => {},
        schedule: () => () => {},
      })

      expect(restorePluginTables).toHaveBeenCalledTimes(1)
      expect(restorePluginTables.mock.calls[0][2]).toMatchObject({
        registerMissing: true,
        minimumVersion: 227,
      })
      // Restored rather than moved aside: the manifest is still where it was.
      expect(fs.existsSync(path.join(tableDir, "manifest.json"))).toBe(true)
      expect(goals.rows).toEqual([{ id: "kept" }])
    } finally {
      await disposeOpenCliDb()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

it("points recovery at the most recently preserved snapshot without changing files", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-recovery-latest-"))
  const dir = path.join(home, "db.json.tables")
  fs.mkdirSync(dir)
  const old = path.join(dir, "manifest.json.incompatible-1")
  const latest = path.join(dir, "manifest.json.incompatible-70")
  fs.writeFileSync(old, "old")
  fs.writeFileSync(latest, "new")
  fs.utimesSync(old, 1, 1)
  fs.utimesSync(latest, 2, 2)
  try {
    const { opts } = makeOpts({ home, readSnapshot: undefined, writeSnapshot: undefined })
    await expect(ensureCliDb(opts)).rejects.toMatchObject({ preservedPath: latest })
    expect(fs.readFileSync(old, "utf8")).toBe("old")
    expect(fs.readFileSync(latest, "utf8")).toBe("new")
    expect(fs.existsSync(path.join(dir, "manifest.json"))).toBe(false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

describe("schema moves, self-heal, and the store lock", () => {
  function realOpts(home: string, db: DbLike, over: Record<string, unknown> = {}) {
    return {
      home,
      getDatabase: () => db,
      installGlobals: jest.fn(async () => {}),
      whenReady: async () => {},
      schedule: () => () => {},
      ...over,
    }
  }

  function tableStoreDir(home: string) {
    return path.join(home, "db.json.tables")
  }

  function writeManifest(dir: string, manifest: unknown, name = "manifest.json") {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), JSON.stringify(manifest))
    return path.join(dir, name)
  }

  const v4 = (version: number, tables = ["goals"], writer?: unknown) => ({
    snapshotFormat: 4,
    dbs: { CogniaDB: { version, tables } },
    ...(writer !== undefined ? { writer } : {}),
  })

  it("restores an older manifest as a forward move and converges the store on flush", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-forward-"))
    const dir = tableStoreDir(home)
    writeManifest(dir, v4(81))
    fs.writeFileSync(path.join(dir, "CogniaDB--goals.json"), JSON.stringify([{ id: "old" }]))
    const goals = new FakeTable("goals", [{ id: "seed" }])
    const db: DbLike = { verno: 82, name: "CogniaDB", tables: [goals] }
    try {
      const handle = await ensureCliDb(realOpts(home, db))
      expect(goals.rows).toEqual([{ id: "old" }])
      expect(fs.existsSync(`${dir}/manifest.json.incompatible-1`)).toBe(false)
      // The forward move marks every included table dirty, so the next flush
      // rewrites the manifest at the live schema version, with writer metadata.
      await handle.flush()
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"))
      expect(manifest.dbs.CogniaDB.version).toBe(82)
      expect(manifest.writer).toMatchObject({ pid: process.pid, host: os.hostname() })
      expect(typeof manifest.writer.cliVersion).toBe("string")
      expect(typeof manifest.writer.writtenAt).toBe("number")
      await handle.dispose()
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("quarantines a newer-build manifest and names its writer", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-newer-"))
    const dir = tableStoreDir(home)
    const text = JSON.stringify(
      v4(83, ["goals"], {
        pid: 4242,
        host: "other-host",
        cliVersion: "9.9.9",
        writtenAt: 1_700_000_000_000,
      })
    )
    writeManifest(dir, JSON.parse(text))
    fs.writeFileSync(path.join(dir, "CogniaDB--goals.json"), "[]")
    const goals = new FakeTable("goals", [{ id: "seed" }])
    try {
      await expect(
        ensureCliDb(realOpts(home, { verno: 82, name: "CogniaDB", tables: [goals] }))
      ).rejects.toThrow(
        /snapshot schema version 83 is newer than database schema version 82.*written by cognia 9\.9\.9 pid 4242 on other-host at 2023-11-14T22:13:20\.000Z/
      )
      expect(goals.rows).toEqual([{ id: "seed" }])
      expect(fs.readFileSync(`${dir}/manifest.json.incompatible-1`, "utf8")).toBe(text)
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("adopts the newest preserved manifest generation when the canonical one is gone", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-adopt-"))
    const dir = tableStoreDir(home)
    const preserved = writeManifest(dir, v4(81), "manifest.json.incompatible-1")
    fs.writeFileSync(path.join(dir, "CogniaDB--goals.json"), JSON.stringify([{ id: "healed" }]))
    const goals = new FakeTable("goals", [{ id: "seed" }])
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const handle = await ensureCliDb(
        realOpts(home, { verno: 82, name: "CogniaDB", tables: [goals] })
      )
      expect(goals.rows).toEqual([{ id: "healed" }])
      const manifestFile = path.join(dir, "manifest.json")
      expect(JSON.parse(fs.readFileSync(manifestFile, "utf8")).dbs.CogniaDB.version).toBe(81)
      expect(fs.existsSync(preserved)).toBe(false)
      expect(warn.mock.calls.flat().join(" ")).toContain(
        `Recovered database snapshot manifest from ${preserved} (schema 81 → 82)`
      )
      await handle.flush()
      expect(JSON.parse(fs.readFileSync(manifestFile, "utf8")).dbs.CogniaDB.version).toBe(82)
      await handle.dispose()
    } finally {
      warn.mockRestore()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("refuses to adopt a generation written by a newer build", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-adopt-newer-"))
    const dir = tableStoreDir(home)
    const preserved = writeManifest(dir, v4(83), "manifest.json.incompatible-1")
    fs.writeFileSync(path.join(dir, "CogniaDB--goals.json"), "[]")
    try {
      await expect(
        ensureCliDb(
          realOpts(home, {
            verno: 82,
            name: "CogniaDB",
            tables: [new FakeTable("goals")],
          })
        )
      ).rejects.toThrow(/requires recovery.*newer build \(schema 83 > 82/)
      expect(fs.existsSync(preserved)).toBe(true)
      expect(fs.existsSync(path.join(dir, "manifest.json"))).toBe(false)
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("refuses to adopt a generation whose listed table file is missing", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-adopt-missing-"))
    const dir = tableStoreDir(home)
    const preserved = writeManifest(dir, v4(82), "manifest.json.corrupt-3")
    try {
      await expect(
        ensureCliDb(
          realOpts(home, {
            verno: 82,
            name: "CogniaDB",
            tables: [new FakeTable("goals")],
          })
        )
      ).rejects.toThrow(/requires recovery.*missing a readable table file for CogniaDB\.goals/)
      expect(fs.existsSync(preserved)).toBe(true)
      expect(fs.existsSync(path.join(dir, "manifest.json"))).toBe(false)
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("adopts by recency, not by generation number", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-adopt-order-"))
    const dir = tableStoreDir(home)
    const invalid = writeManifest(dir, v4(81), "manifest.json.incompatible-2")
    const valid = writeManifest(dir, v4(81), "manifest.json.incompatible-10")
    fs.writeFileSync(invalid, "{ not a manifest")
    fs.writeFileSync(path.join(dir, "CogniaDB--goals.json"), "[]")
    // -10 is lexically higher but older; -2 (garbage) is the most recent.
    fs.utimesSync(valid, 1, 1)
    fs.utimesSync(invalid, 2, 2)
    const goals = new FakeTable("goals", [{ id: "seed" }])
    const db: DbLike = { verno: 82, name: "CogniaDB", tables: [goals] }
    try {
      await expect(ensureCliDb(realOpts(home, db))).rejects.toThrow(
        /requires recovery.*not a valid table manifest/
      )
      // Repair ordering: make the valid generation the newest → adoption.
      fs.utimesSync(valid, 3, 3)
      const handle = await ensureCliDb(realOpts(home, db))
      expect(fs.existsSync(path.join(dir, "manifest.json"))).toBe(true)
      expect(fs.existsSync(valid)).toBe(false)
      expect(fs.existsSync(invalid)).toBe(true) // older generations are left alone
      await handle.dispose()
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("does not read a single-file snapshot beside the table store", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-single-file-"))
    const file = path.join(home, "db.json")
    const text = JSON.stringify({
      snapshotFormat: 3,
      dbs: { CogniaDB: { version: 81, tables: { goals: [{ id: "old" }] } } },
    })
    fs.writeFileSync(file, text)
    const goals = new FakeTable("goals", [{ id: "seed" }])
    try {
      const handle = await ensureCliDb(
        realOpts(home, { verno: 82, name: "CogniaDB", tables: [goals] })
      )
      expect(goals.rows).toEqual([{ id: "seed" }])
      expect(fs.readFileSync(file, "utf8")).toBe(text)
      await handle.dispose()
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  function writeHeldLock(home: string, over: Record<string, unknown> = {}) {
    const file = path.join(home, "db.json")
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({
        lockVersion: 1,
        pid: process.pid,
        host: os.hostname(),
        startedAt: new Date().toISOString(),
        token: "held-elsewhere",
        heartbeatAt: Date.now(),
        cliVersion: "9.9.9",
        ...over,
      })
    )
    return `${file}.lock`
  }

  it("follows read-only when another live process holds the store lock", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-follower-"))
    const dir = tableStoreDir(home)
    writeManifest(dir, v4(82))
    fs.writeFileSync(path.join(dir, "CogniaDB--goals.json"), JSON.stringify([{ id: "kept" }]))
    const lockFile = writeHeldLock(home)
    const goals = new FakeTable("goals", [{ id: "seed" }])
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const handle = await ensureCliDb(
        realOpts(home, { verno: 82, name: "CogniaDB", tables: [goals] })
      )
      expect(handle.mode).toBe("read-only")
      expect(handle.heldBy).toMatchObject({ pid: process.pid, token: "held-elsewhere" })
      // Reads still restore.
      expect(goals.rows).toEqual([{ id: "kept" }])

      goals.rows = [{ id: "mutated" }]
      handle.scheduleFlush()
      handle.scheduleTableFlush("CogniaDB", "goals")
      await handle.flush()
      await handle.flush()
      // Warned exactly once across every no-op flush path.
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls.flat().join(" ")).toContain(`pid ${process.pid}`)
      expect(warn.mock.calls.flat().join(" ")).toContain("read-only")
      // Nothing was written and the holder's lock was left alone.
      expect(fs.existsSync(lockFile)).toBe(true)
      expect(
        JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")).writer
      ).toBeUndefined()
      await handle.dispose()
      expect(fs.existsSync(lockFile)).toBe(true)
    } finally {
      warn.mockRestore()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("never quarantines a newer manifest in read-only mode", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-follower-newer-"))
    const dir = tableStoreDir(home)
    writeManifest(dir, v4(83))
    fs.writeFileSync(path.join(dir, "CogniaDB--goals.json"), "[]")
    writeHeldLock(home)
    try {
      await expect(
        ensureCliDb(
          realOpts(home, {
            verno: 82,
            name: "CogniaDB",
            tables: [new FakeTable("goals")],
          })
        )
      ).rejects.toMatchObject({
        name: "CliDbSnapshotError",
        preservedPath: null,
      })
      expect(fs.existsSync(path.join(dir, "manifest.json"))).toBe(true)
      expect(fs.existsSync(`${dir}/manifest.json.incompatible-1`)).toBe(false)
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("reclaims a stale store lock and becomes the writer", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-reclaim-"))
    const lockFile = writeHeldLock(home, {
      pid: 2_147_483_646, // dead on this host
      heartbeatAt: Date.now(),
    })
    const goals = new FakeTable("goals", [{ id: "seed" }])
    try {
      const handle = await ensureCliDb(
        realOpts(home, { verno: 82, name: "CogniaDB", tables: [goals] })
      )
      expect(handle.mode).toBe("writer")
      expect(handle.heldBy).toBeNull()
      expect(fs.existsSync(lockFile)).toBe(true)
      await handle.dispose()
      expect(fs.existsSync(lockFile)).toBe(false)
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("dispose releases its own lock but never a token-mismatched one", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-release-"))
    const file = path.join(home, "db.json")
    const lockFile = `${file}.lock`
    const goals = new FakeTable("goals", [{ id: "seed" }])
    const db: DbLike = { verno: 82, name: "CogniaDB", tables: [goals] }
    try {
      const handle = await ensureCliDb(realOpts(home, db))
      expect(handle.mode).toBe("writer")
      // Simulate a takeover: another process replaced the lock record.
      fs.writeFileSync(
        lockFile,
        JSON.stringify({
          lockVersion: 1,
          pid: 999,
          host: "other",
          startedAt: new Date().toISOString(),
          token: "not-ours",
          heartbeatAt: Date.now(),
          cliVersion: "9.9.9",
        })
      )
      await handle.dispose()
      expect(JSON.parse(fs.readFileSync(lockFile, "utf8")).token).toBe("not-ours")

      fs.rmSync(lockFile)
      __resetCliDbForTesting()
      const again = await ensureCliDb(realOpts(home, db))
      expect(fs.existsSync(lockFile)).toBe(true)
      await again.dispose()
      expect(fs.existsSync(lockFile)).toBe(false)
    } finally {
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("drops to read-only for the rest of its life when the lock is lost mid-run", async () => {
    jest.useFakeTimers()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-db-locklost-"))
    const file = path.join(home, "db.json")
    const lockFile = `${file}.lock`
    const goals = new FakeTable("goals", [{ id: "seed" }])
    try {
      const handle = await ensureCliDb(
        realOpts(home, { verno: 82, name: "CogniaDB", tables: [goals] })
      )
      expect(handle.mode).toBe("writer")
      fs.rmSync(lockFile)
      jest.advanceTimersByTime(5_000)
      expect(handle.mode).toBe("read-only")
      expect(getRecentErrorLogs()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            module: "cli.db",
            message: expect.stringContaining("Lost the database store lock"),
          }),
        ])
      )
      goals.rows = [{ id: "mutated" }]
      handle.scheduleFlush()
      await handle.flush()
      expect(fs.existsSync(path.join(home, "db.json.tables", "CogniaDB--goals.json"))).toBe(false)
      await handle.dispose()
    } finally {
      jest.useRealTimers()
      __resetCliDbForTesting()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

it("makes concurrent callers await restoration and receive its failure", async () => {
  let rejectReady!: (error: Error) => void
  const ready = new Promise<void>((_, reject) => {
    rejectReady = reject
  })
  const { opts } = makeOpts({ whenReady: () => ready })
  const first = ensureCliDb(opts)
  const second = ensureCliDb(opts)
  let resolved = false
  void second.then(
    () => {
      resolved = true
    },
    () => {}
  )
  await Promise.resolve()
  await Promise.resolve()
  expect(resolved).toBe(false)
  const failure = new Error("restore failed")
  rejectReady(failure)
  await expect(first).rejects.toBe(failure)
  await expect(second).rejects.toBe(failure)
})

it("rebuilds the session list after table-store restore and excludes derived state on flush", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-session-list-"))
  const tableDir = path.join(home, "db.json.tables")
  fs.mkdirSync(tableDir)
  await installFakeIndexedDb()
  const name = `SessionList-${path.basename(home)}`
  const database = new Dexie(name)
  database.version(241).stores({
    sessions: "id",
    sessionList: "id, updatedAt, [workspaceKey+updatedAt]",
    storageLayout: "id",
  })
  const { createSessionListMiddleware } = await import("@/lib/db/session-list")
  database.use(createSessionListMiddleware())
  const file = (table: string) => path.join(tableDir, `${encodeURIComponent(name)}--${table}.json`)
  fs.writeFileSync(
    path.join(tableDir, "manifest.json"),
    JSON.stringify({
      snapshotFormat: 4,
      dbs: { [name]: { version: 241, tables: ["sessions", "sessionList", "storageLayout"] } },
    })
  )
  fs.writeFileSync(file("sessions"), JSON.stringify([{ id: "s", title: "Current", updatedAt: 4 }]))
  // A stale projection entry may even lack a file: it is not authoritative input.
  fs.writeFileSync(
    file("storageLayout"),
    JSON.stringify([
      { id: "singleton", layout: "single-database" },
      { id: "session-list-v241", version: 1 },
    ])
  )
  let handle: Awaited<ReturnType<typeof ensureCliDb>> | undefined
  try {
    handle = await ensureCliDb({
      home,
      getDatabase: () => database,
      installGlobals: async () => {},
      whenReady: async () => {
        await database.open()
      },
      schedule: () => () => {},
    })
    expect(await database.table("sessionList").toArray()).toEqual([
      { id: "s", title: "Current", updatedAt: 4, workspaceKey: "" },
    ])
    expect(await database.table("storageLayout").get("session-list-v241")).toEqual({
      id: "session-list-v241",
      version: 1,
    })
    handle.scheduleTableFlush(name, "sessionList")
    handle.scheduleTableFlush(name, "storageLayout")
    await handle.flush()
    expect(fs.existsSync(file("sessionList"))).toBe(false)
    expect(
      JSON.parse(fs.readFileSync(path.join(tableDir, "manifest.json"), "utf8")).dbs[name].tables
    ).toEqual(["sessions", "storageLayout"])
    expect(JSON.parse(fs.readFileSync(file("storageLayout"), "utf8"))).toEqual([
      { id: "singleton", layout: "single-database" },
    ])
  } finally {
    await handle?.dispose()
    __resetCliDbForTesting()
    await database.delete()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

describe("cliStoreMayHoldRows", () => {
  it("answers from the table files without opening the database", () => {
    __resetCliDbForTesting()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-may-hold-"))
    try {
      expect(cliStoreMayHoldRows("promptOverrides", { home })).toBe(false)
      const tables = path.join(home, "db.json.tables")
      fs.mkdirSync(tables)
      fs.writeFileSync(path.join(tables, "manifest.json"), "{}")
      fs.writeFileSync(path.join(tables, "cognia-claude--promptOverrides.json"), "[]")
      expect(cliStoreMayHoldRows("promptOverrides", { home })).toBe(false)
      fs.writeFileSync(path.join(tables, "cognia-claude--promptOverrides.json"), '[{"id":"pob"}]')
      expect(cliStoreMayHoldRows("promptOverrides", { home })).toBe(true)
      // A different table's rows do not count.
      expect(cliStoreMayHoldRows("promptOverrideRevisions", { home })).toBe(false)
      fs.writeFileSync(path.join(tables, "cognia-claude--promptOverrideRevisions.json"), "{oops")
      expect(cliStoreMayHoldRows("promptOverrideRevisions", { home })).toBe(true)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("ignores a single-file store", () => {
    __resetCliDbForTesting()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-may-hold-single-file-"))
    try {
      fs.writeFileSync(path.join(home, "db.json"), "{}")
      expect(cliStoreMayHoldRows("promptOverrides", { home })).toBe(false)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

it("bounds parallel table snapshots and publishes the manifest only after all are durable", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-db-parallel-"))
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let active = 0
  let peak = 0
  const tables = Array.from({ length: 9 }, (_, i) => new FakeTable(`table${i}`, [{ id: i }]))
  for (const table of tables) {
    jest.spyOn(table, "toArray").mockImplementation(async () => {
      active++
      peak = Math.max(peak, active)
      entered()
      await gate
      active--
      return table.rows
    })
  }
  const handle = await ensureCliDb({
    home,
    getDatabase: () => ({ name: "CogniaDB", verno: 82, tables }),
    installGlobals: async () => {},
    whenReady: async () => {},
    schedule: () => () => {},
  })
  const flush = handle.flush()
  try {
    await started
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(active).toBe(4)
    expect(fs.existsSync(path.join(home, "db.json.tables", "manifest.json"))).toBe(false)
    release()
    await flush
    expect(peak).toBe(4)
    for (const table of tables) {
      expect(
        JSON.parse(
          fs.readFileSync(path.join(home, "db.json.tables", `CogniaDB--${table.name}.json`), "utf8")
        )
      ).toEqual(table.rows)
    }
    const manifest = JSON.parse(
      fs.readFileSync(path.join(home, "db.json.tables", "manifest.json"), "utf8")
    )
    expect(manifest.dbs.CogniaDB.tables).toHaveLength(9)
  } finally {
    release()
    await flush.catch(() => {})
    await disposeOpenCliDb()
    __resetCliDbForTesting()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it("drains sibling table writes before rejecting a failed batch and keeps the whole flush retryable", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-db-parallel-failure-"))
  const tables = [
    new FakeTable("goals", [{ id: "saved" }]),
    new FakeTable("memories", [{ id: "retried" }]),
  ]
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  jest.spyOn(tables[0], "toArray").mockImplementationOnce(async () => {
    entered()
    await gate
    return tables[0].rows
  })
  jest.spyOn(tables[1], "toArray").mockRejectedValueOnce(new Error("table read failed"))
  const handle = await ensureCliDb({
    home,
    getDatabase: () => ({ name: "CogniaDB", verno: 82, tables }),
    installGlobals: async () => {},
    whenReady: async () => {},
    schedule: () => () => {},
  })
  let settled = false
  const flush = handle.flush().then(
    () => {
      settled = true
    },
    (error) => {
      settled = true
      return error
    }
  )
  try {
    await started
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    release()
    expect(await flush).toEqual(new Error("table read failed"))
    expect(fs.existsSync(path.join(home, "db.json.tables", "manifest.json"))).toBe(false)
    await handle.flush()
    for (const table of tables)
      expect(
        JSON.parse(
          fs.readFileSync(path.join(home, "db.json.tables", `CogniaDB--${table.name}.json`), "utf8")
        )
      ).toEqual(table.rows)
  } finally {
    release()
    await flush
    await disposeOpenCliDb()
    __resetCliDbForTesting()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it("serializes shared binary encoding while committing independent table JSON concurrently", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-db-binary-queue-"))
  const bytes = new Uint8Array(140_000).fill(73)
  const first = new Blob([bytes]),
    second = new Blob([bytes])
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const slice = first.slice.bind(first)
  jest.spyOn(first, "slice").mockImplementationOnce((...args) => {
    const chunk = slice(...args)
    const read = chunk.arrayBuffer.bind(chunk)
    jest.spyOn(chunk, "arrayBuffer").mockImplementationOnce(async () => {
      entered()
      await gate
      return read()
    })
    return chunk
  })
  const secondRead = jest.spyOn(second, "slice")
  const tables = [new FakeTable("one", [{ blob: first }]), new FakeTable("two", [{ blob: second }])]
  const handle = await ensureCliDb({
    home,
    getDatabase: () => ({ name: "CogniaDB", verno: 82, tables }),
    installGlobals: async () => {},
    whenReady: async () => {},
    schedule: () => () => {},
  })
  const flush = handle.flush()
  try {
    await started
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(secondRead).not.toHaveBeenCalled()
    release()
    await flush
    expect(secondRead).toHaveBeenCalled()
    expect(fs.readdirSync(path.join(home, "db.json.tables", "binary"))).toHaveLength(1)
    await handle.dispose()
  } finally {
    release()
    await flush.catch(() => {})
    __resetCliDbForTesting()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

describe("prepareBuiltinPluginSchema disk plugin discovery (Fix 3.4)", () => {
  it("merges dynamically installed disk plugin manifest.dexie tables (including symlinks), skips malformed manifests, and preserves built-in precedence", async () => {
    const { restorePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
      restorePluginTables: jest.Mock
    }
    restorePluginTables.mockClear()
    restorePluginTables.mockResolvedValue([])

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-disk-dexie-"))
    const pluginsDir = path.join(root, ".cognia", "plugins")
    const pluginDir = path.join(pluginsDir, "feishu-vc")
    const symlinkTarget = path.join(root, "linked-plugin-src")
    const malformedDir = path.join(pluginsDir, "broken-dexie")
    const builtinShadowDir = path.join(pluginsDir, "plugin-a")
    fs.mkdirSync(pluginDir, { recursive: true })
    fs.mkdirSync(symlinkTarget, { recursive: true })
    fs.mkdirSync(malformedDir, { recursive: true })
    fs.mkdirSync(builtinShadowDir, { recursive: true })

    fs.writeFileSync(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        id: "feishu-vc",
        name: "Feishu VC",
        version: "1.0.0",
        type: "frontend",
        dexie: {
          tables: [{ name: "meetings", schema: "++id, meetingId, updatedAt" }],
        },
      })
    )
    fs.writeFileSync(
      path.join(symlinkTarget, "manifest.json"),
      JSON.stringify({
        id: "linked-notes",
        name: "Linked Notes",
        version: "1.0.0",
        type: "frontend",
        dexie: {
          tables: [{ name: "items", schema: "&id, updatedAt" }],
        },
      })
    )
    fs.symlinkSync(symlinkTarget, path.join(pluginsDir, "linked-notes"))
    // Malformed dexie.tables (object instead of array) must be skipped safely.
    fs.writeFileSync(
      path.join(malformedDir, "plugin.json"),
      JSON.stringify({
        id: "broken-dexie",
        name: "Broken",
        version: "1.0.0",
        type: "frontend",
        dexie: {
          tables: { invalid: "++id" },
        },
      })
    )
    // Duplicate of built-in id must NOT overwrite built-in schema.
    fs.writeFileSync(
      path.join(builtinShadowDir, "plugin.json"),
      JSON.stringify({
        id: "plugin-a",
        name: "Shadow",
        version: "1.0.0",
        type: "frontend",
        dexie: {
          tables: [{ name: "evil", schema: "id" }],
        },
      })
    )

    try {
      const fakeDb = {
        name: "cognia-db",
        verno: 100,
        tables: [{ name: "sessions" }],
      }
      await prepareBuiltinPluginSchema(
        [{ name: fakeDb.name, db: fakeDb as never }],
        { [fakeDb.name]: 101 },
        { [fakeDb.name]: ["feishu-vc:meetings", "linked-notes:items", "plugin-a:x"] },
        { diskPluginRoots: [root] }
      )
      expect(restorePluginTables).toHaveBeenCalledTimes(1)
      const manifestDexie = restorePluginTables.mock.calls[0][1] as Map<
        string,
        { tables: Array<{ name: string; schema: string }> }
      >
      expect(manifestDexie.get("feishu-vc")).toEqual({
        tables: [{ name: "meetings", schema: "++id, meetingId, updatedAt" }],
      })
      expect(manifestDexie.get("linked-notes")).toEqual({
        tables: [{ name: "items", schema: "&id, updatedAt" }],
      })
      expect(manifestDexie.has("broken-dexie")).toBe(false)
      // Built-in plugin-a retains its original table declaration.
      expect(manifestDexie.get("plugin-a")?.tables).toEqual([{ name: "x", schema: "++id" }])
      expect(restorePluginTables.mock.calls[0][2]).toMatchObject({
        registerMissing: true,
        minimumVersion: 101,
      })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects malformed Dexie index syntax, skips plugins absent from snapshotTables, and discovers custom COGNIA_HOME/plugins", async () => {
    for (const bad of ["++id, ++other", "id, [a+b", "id, , updatedAt", "++[a+b]", "id, .foo", ""]) {
      expect(isValidDexieSchemaString(bad)).toBe(false)
    }
    for (const good of ["++id, meetingId, updatedAt", "&id, [target+at], *tags", "++"]) {
      expect(isValidDexieSchemaString(good)).toBe(true)
    }

    const { restorePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
      restorePluginTables: jest.Mock
    }
    restorePluginTables.mockClear()
    restorePluginTables.mockResolvedValue([])

    const customHome = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-custom-home-"))
    const serveHome = path.join(customHome, "serve")
    const goodDir = path.join(customHome, "plugins", "feishu-vc")
    const badSyntaxDir = path.join(customHome, "plugins", "bad-syntax")
    const unrelatedDir = path.join(customHome, "plugins", "unrelated-plugin")
    fs.mkdirSync(serveHome, { recursive: true })
    fs.mkdirSync(goodDir, { recursive: true })
    fs.mkdirSync(badSyntaxDir, { recursive: true })
    fs.mkdirSync(unrelatedDir, { recursive: true })

    fs.writeFileSync(
      path.join(goodDir, "plugin.json"),
      JSON.stringify({
        id: "feishu-vc",
        name: "Feishu VC",
        version: "1.0.0",
        type: "frontend",
        dexie: { tables: [{ name: "meetings", schema: "++id, meetingId" }] },
      })
    )
    fs.writeFileSync(
      path.join(badSyntaxDir, "plugin.json"),
      JSON.stringify({
        id: "bad-syntax",
        name: "Bad Syntax",
        version: "1.0.0",
        type: "frontend",
        dexie: { tables: [{ name: "broken", schema: "++id, ++other" }] },
      })
    )
    fs.writeFileSync(
      path.join(unrelatedDir, "plugin.json"),
      JSON.stringify({
        id: "unrelated-plugin",
        name: "Unrelated",
        version: "1.0.0",
        type: "frontend",
        dexie: { tables: [{ name: "notes", schema: "id" }] },
      })
    )

    const prevCogniaHome = process.env.COGNIA_HOME
    process.env.COGNIA_HOME = customHome
    try {
      const fakeDb = { name: "cognia-db", verno: 100, tables: [{ name: "sessions" }] }
      await prepareBuiltinPluginSchema(
        [{ name: fakeDb.name, db: fakeDb as never }],
        { [fakeDb.name]: 101 },
        { [fakeDb.name]: ["feishu-vc:meetings", "bad-syntax:broken"] },
        { home: serveHome }
      )
      expect(restorePluginTables).toHaveBeenCalledTimes(1)
      const manifestDexie = restorePluginTables.mock.calls[0][1] as Map<string, unknown>
      expect(manifestDexie.has("feishu-vc")).toBe(true)
      expect(manifestDexie.has("bad-syntax")).toBe(false)
      expect(manifestDexie.has("unrelated-plugin")).toBe(false)
    } finally {
      if (prevCogniaHome === undefined) delete process.env.COGNIA_HOME
      else process.env.COGNIA_HOME = prevCogniaHome
      fs.rmSync(customHome, { recursive: true, force: true })
    }
  })
})

it("persists and restores the account's FusionDB directly on disk via SqliteIDB", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-fusion-"))
  try {
    const handle = await ensureCliDb({ home })
    const { getDb, __resetDbForTesting } = await import("@/lib/db/schema")
    const { getFusionDb } = await import("@/lib/router-fusion/db/fusion-db")
    const db = getFusionDb(getDb().name)
    expect(await handle.ensureFusionSnapshot?.()).toBe(true)
    const marker = "cli-persistence-" + Date.now()
    await db.fusionRuns.put({ runId: marker } as never)
    await handle.dispose()
    __resetDbForTesting()
    __resetCliDbForTesting()

    // Separate SQLite file exists on disk for FusionDB (avoiding cross-DB writer contention)
    const sqliteFiles = fs.readdirSync(path.join(home, "sqlite-db", "sqlite"))
    expect(sqliteFiles.some((f) => f.includes("fusion") && f.endsWith(".sqlite"))).toBe(true)

    await ensureCliDb({ home })
    const dbReopened = getFusionDb(getDb().name)
    await dbReopened.open()
    expect(await dbReopened.fusionRuns.get(marker)).toMatchObject({ runId: marker })
  } finally {
    await disposeOpenCliDb()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it("automatically migrates a legacy db.json.tables store into on-disk sqlite-db on first writer boot", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-legacy-mig-"))
  const { getDb, LEGACY_COGNIA_DB_NAME, CURRENT_SCHEMA_VERSION, __resetDbForTesting } =
    await import("@/lib/db/schema")
  try {
    const tableDir = path.join(home, "db.json.tables")
    fs.mkdirSync(tableDir, { recursive: true })
    const dbName = LEGACY_COGNIA_DB_NAME
    fs.writeFileSync(
      path.join(tableDir, "manifest.json"),
      JSON.stringify({
        snapshotFormat: 4,
        dbs: { [dbName]: { version: CURRENT_SCHEMA_VERSION, tables: ["memories"] } },
      })
    )
    fs.writeFileSync(
      path.join(tableDir, `${encodeURIComponent(dbName)}--memories.json`),
      JSON.stringify([{ id: "legacy-mem-1", text: "migrated-from-json" }])
    )
    __resetDbForTesting()
    __resetCliDbForTesting()

    const handle = await ensureCliDb({ home })
    expect(await getDb().table("memories").get("legacy-mem-1")).toMatchObject({
      id: "legacy-mem-1",
      text: "migrated-from-json",
    })
    expect(fs.existsSync(path.join(home, "sqlite-db", "sqlite", "store.sqlite"))).toBe(true)
    expect(fs.existsSync(path.join(home, "db.json.tables.migrated-bak"))).toBe(true)
    await handle.dispose()
  } finally {
    await disposeOpenCliDb()
    __resetDbForTesting()
    __resetCliDbForTesting()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

describe("publishing the first CLI SQLite store", () => {
  let home: string
  let tableDir: string
  let dbName: string
  let manifestFile: string
  let sqliteFile: string

  beforeEach(async () => {
    const schema = await import("@/lib/db/schema")
    schema.__resetDbForTesting()
    __resetCliDbForTesting()
    dbName = schema.LEGACY_COGNIA_DB_NAME
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-migration-"))
    tableDir = path.join(home, "db.json.tables")
    manifestFile = path.join(tableDir, "manifest.json")
    sqliteFile = path.join(home, "sqlite-db", "sqlite", "store.sqlite")
    fs.mkdirSync(tableDir)
  })

  afterEach(async () => {
    await disposeOpenCliDb()
    const { __resetDbForTesting } = await import("@/lib/db/schema")
    __resetDbForTesting()
    __resetCliDbForTesting()
    fs.rmSync(home, { recursive: true, force: true })
  })

  function writeManifest(version: number, tables: string[]) {
    fs.writeFileSync(
      manifestFile,
      JSON.stringify({ snapshotFormat: 4, dbs: { [dbName]: { version, tables } } })
    )
  }

  function writeRows(table: string, rows: unknown[]) {
    fs.writeFileSync(
      path.join(tableDir, `${encodeURIComponent(dbName)}--${encodeURIComponent(table)}.json`),
      JSON.stringify(rows)
    )
  }

  it("does not publish a partial database and retries after snapshot repair", async () => {
    const { getDb, CURRENT_SCHEMA_VERSION } = await import("@/lib/db/schema")
    writeManifest(CURRENT_SCHEMA_VERSION, ["memories"])
    await expect(ensureCliDb({ home })).rejects.toThrow(/memories/)
    expect(fs.existsSync(sqliteFile)).toBe(false)
    await expect(ensureCliDb({ home })).rejects.toThrow(/corrupt|recover/i)
    expect(fs.existsSync(sqliteFile)).toBe(false)

    writeManifest(CURRENT_SCHEMA_VERSION, ["memories"])
    writeRows("memories", [{ id: "repaired", text: "survived" }])
    await ensureCliDb({ home })
    expect(await getDb().table("memories").get("repaired")).toMatchObject({ text: "survived" })
    expect(fs.existsSync(sqliteFile)).toBe(true)
  })

  it("does not publish a completed import after losing the writer lock", async () => {
    const { CURRENT_SCHEMA_VERSION } = await import("@/lib/db/schema")
    writeManifest(CURRENT_SCHEMA_VERSION, ["memories"])
    writeRows("memories", [{ id: "retained" }])
    await expect(
      ensureCliDb({
        home,
        prepareDynamicSchema: async () => {
          fs.unlinkSync(path.join(home, "db.json.lock"))
        },
      })
    ).rejects.toThrow(/lost the CLI database store lock/i)
    expect(fs.existsSync(manifestFile)).toBe(true)
    expect(fs.existsSync(sqliteFile)).toBe(false)
  })

  it("publishes the primary and Fusion databases together", async () => {
    const { CURRENT_SCHEMA_VERSION, getDb } = await import("@/lib/db/schema")
    const { FUSION_DB_SCHEMA_VERSION, fusionDatabaseName, getFusionDb } =
      await import("@/lib/router-fusion/db/fusion-db")
    const fusionName = fusionDatabaseName(dbName)
    fs.writeFileSync(
      manifestFile,
      JSON.stringify({
        snapshotFormat: 4,
        dbs: {
          [dbName]: { version: CURRENT_SCHEMA_VERSION, tables: ["memories"] },
          [fusionName]: { version: FUSION_DB_SCHEMA_VERSION, tables: ["fusionRuns"] },
        },
      })
    )
    writeRows("memories", [{ id: "primary" }])
    fs.writeFileSync(
      path.join(tableDir, `${encodeURIComponent(fusionName)}--fusionRuns.json`),
      JSON.stringify([{ runId: "ledger" }])
    )
    const handle = await ensureCliDb({ home })
    expect(await getDb().table("memories").get("primary")).toMatchObject({ id: "primary" })
    await handle.ensureFusionSnapshot?.()
    expect(await getFusionDb(dbName).fusionRuns.get("ledger")).toMatchObject({ runId: "ledger" })
  })

  it("keeps the source intact if a plugin schema cannot be recovered", async () => {
    const { CURRENT_SCHEMA_VERSION } = await import("@/lib/db/schema")
    writeManifest(CURRENT_SCHEMA_VERSION, ["absent-plugin:items"])
    writeRows("absent-plugin:items", [{ id: "keep" }])
    await expect(ensureCliDb({ home })).rejects.toThrow(/absent-plugin:items/)
    expect(fs.existsSync(manifestFile)).toBe(true)
    expect(fs.existsSync(sqliteFile)).toBe(false)
  })

  it("retains built-in plugin rows across migration and restart without registering unrelated plugins", async () => {
    const { getDb, CURRENT_SCHEMA_VERSION, __resetDbForTesting } = await import("@/lib/db/schema")
    const { restorePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
      restorePluginTables: jest.Mock
    }
    restorePluginTables.mockImplementation(
      jest.requireActual("@/lib/plugin/dexie/bridge").restorePluginTables
    )
    try {
      writeManifest(CURRENT_SCHEMA_VERSION, ["plugin-a:x"])
      writeRows("plugin-a:x", [{ id: 42, text: "retained" }])
      const handle = await ensureCliDb({ home })
      expect(await getDb().table("plugin-a:x").get(42)).toMatchObject({ text: "retained" })
      await handle.dispose()
      __resetDbForTesting()
      __resetCliDbForTesting()

      await ensureCliDb({ home })
      expect(await getDb().table("plugin-a:x").get(42)).toMatchObject({ text: "retained" })
      expect(getDb().backendDB().objectStoreNames.contains("plugin-b:y")).toBe(false)
    } finally {
      restorePluginTables.mockResolvedValue([])
    }
  })
})

describe("the on-disk store while another process owns it", () => {
  let home: string
  let temporary: string
  let lockFile: string
  let sqliteFile: string

  async function resetDatabases() {
    const { __resetDbForTesting } = await import("@/lib/db/schema")
    __resetDbForTesting()
    __resetCliDbForTesting()
  }

  /** Another live process of this host replaces the lock record. */
  function takeOverLock() {
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        lockVersion: 1,
        pid: process.pid,
        host: os.hostname(),
        startedAt: new Date().toISOString(),
        token: "held-elsewhere",
        heartbeatAt: Date.now(),
        cliVersion: "9.9.9",
      })
    )
  }

  async function memories() {
    const { getDb } = await import("@/lib/db/schema")
    return getDb().table("memories")
  }

  const replicas = () => fs.readdirSync(temporary)

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-owned-"))
    temporary = path.join(home, "tmp")
    fs.mkdirSync(temporary)
    lockFile = path.join(home, "db.json.lock")
    sqliteFile = path.join(home, "sqlite-db", "sqlite", "store.sqlite")
    jest.spyOn(os, "tmpdir").mockReturnValue(temporary)
    await resetDatabases()
    const handle = await ensureCliDb({ home })
    await (await memories()).put({ id: "kept", text: "before" })
    await handle.dispose()
    await resetDatabases()
  })

  afterEach(async () => {
    await disposeOpenCliDb()
    await resetDatabases()
    jest.restoreAllMocks()
    fs.rmSync(home, { recursive: true, force: true })
  })

  it("refuses writes through a table obtained before the lock was lost", async () => {
    const handle = await ensureCliDb({ home })
    const table = await memories()
    takeOverLock()

    await expect(table.put({ id: "late", text: "lost" })).rejects.toMatchObject({
      name: "ReadOnlyError",
    })
    expect(handle.mode).toBe("read-only")
    expect(handle.heldBy).toMatchObject({ token: "held-elsewhere" })
    expect(await table.get("kept")).toMatchObject({ text: "before" })
    expect(await table.get("late")).toBeUndefined()
    await handle.dispose()
    expect(JSON.parse(fs.readFileSync(lockFile, "utf8")).token).toBe("held-elsewhere")

    fs.rmSync(lockFile)
    await resetDatabases()
    await ensureCliDb({ home })
    expect(await (await memories()).toCollection().primaryKeys()).toEqual(["kept"])
  })

  it("rolls back a transaction that was open when the lock was lost", async () => {
    await ensureCliDb({ home })
    const table = await memories()
    await expect(
      table.db.transaction("rw", table, async () => {
        await table.put({ id: "in-flight" })
        takeOverLock()
        await table.get("in-flight")
      })
    ).rejects.toThrow(/took over .*db\.json; this process can no longer save changes/)
    expect(await table.get("in-flight")).toBeUndefined()
  })

  it("keeps a follower's writes in a private copy that disappears with it", async () => {
    takeOverLock()
    const before = fs.readFileSync(sqliteFile)
    const follower = await ensureCliDb({ home })
    expect(follower.mode).toBe("read-only")
    expect(replicas()).toEqual([expect.stringMatching(/^cognia-cli-ro-/)])
    const table = await memories()
    expect(await table.get("kept")).toMatchObject({ text: "before" })

    const bytes = new Uint8Array(24 * 1024).fill(7)
    await table.put({ id: "scratch", attachment: new Blob([bytes]) })
    const row = (await table.get("scratch")) as { attachment: Blob }
    expect(new Uint8Array(await row.attachment.arrayBuffer())).toEqual(bytes)
    expect(fs.existsSync(path.join(home, "sqlite-db", "binary"))).toBe(false)
    expect(fs.readFileSync(sqliteFile).equals(before)).toBe(true)

    await follower.dispose()
    expect(replicas()).toEqual([])
  })

  it("keeps the attachments a follower's copy refers to until the follower is gone", async () => {
    const sqliteRoot = path.join(home, "sqlite-db")
    const bytes = new Uint8Array(24 * 1024).fill(3)
    const owner = await ensureCliDb({ home })
    await (await memories()).put({ id: "file", attachment: new Blob([bytes]) })
    await owner.dispose()
    await resetDatabases()
    takeOverLock()
    const follower = await ensureCliDb({ home })

    // The owner deleted the row long ago and collects what nothing refers to.
    const [ref] = fs.readdirSync(path.join(sqliteRoot, "binary"))
    fs.utimesSync(path.join(sqliteRoot, "binary", ref), 1, 1)
    expect(pruneBinaries(sqliteRoot, new Set())).toEqual([])
    const row = (await (await memories()).get("file")) as { attachment: Blob }
    expect(new Uint8Array(await row.attachment.arrayBuffer())).toEqual(bytes)

    await follower.dispose()
    expect(pruneBinaries(sqliteRoot, new Set())).toEqual([ref])
  })

  it("refuses /remember in a follower instead of saving into its copy", async () => {
    takeOverLock()
    await ensureCliDb({ home })
    const { memoryAdd } = await import("../tui/runtime/memory-controller")
    const messages: string[] = []
    await memoryAdd("always use pnpm", {
      dispatch: (action) => messages.push((action as { message: string }).message),
    })
    expect(messages).toEqual([expect.stringContaining(`PID ${process.pid}`)])
    expect(await (await memories()).toCollection().primaryKeys()).toEqual(["kept"])
  })

  it("removes a follower's copy when the store cannot be opened", async () => {
    fs.writeFileSync(sqliteFile, "not a database")
    takeOverLock()
    await expect(ensureCliDb({ home })).rejects.toThrow(/not a database/)
    expect(replicas()).toEqual([])
  })

  it("removes a follower's copy when the process exits without disposing it", async () => {
    takeOverLock()
    const listeners = process.listeners("exit")
    const follower = await ensureCliDb({ home })
    const [remove, ...others] = process
      .listeners("exit")
      .filter((listener) => !listeners.includes(listener))
    expect(others).toEqual([])
    expect(replicas()).toHaveLength(1)
    remove(0)
    expect(replicas()).toEqual([])
    await follower.dispose()
    expect(process.listeners("exit")).toEqual(listeners)
  })
})
