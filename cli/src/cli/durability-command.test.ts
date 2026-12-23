import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import Dexie from "dexie"

import { installSqliteIndexedDb, SqliteDbEngine } from "@/lib/db/sqlite-indexeddb"
import { sqliteDir, sqliteFile } from "../serve/persistence/backend"
import { parseArgv } from "./args"
import { durabilityCommand, DURABILITY_HELP } from "./durability-command"
import type { OutputSink } from "./output"

function sink(): OutputSink & { out: string[]; err: string[]; records: unknown[] } {
  const out: string[] = []
  const err: string[] = []
  const records: unknown[] = []
  return {
    out,
    err,
    records,
    write: (text) => out.push(text),
    error: (text) => err.push(text),
    json: (obj) => records.push(obj),
  }
}

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cognia-durcmd-"))
}

function accountRoot(home: string, accountId = "acct"): string {
  return path.join(home, "durability", accountId)
}

/** Seed a real on-disk `sqlite-idb-v1` store at `root` and close it cleanly. */
async function seed(
  root: string,
  rows: Array<{ id: string; [key: string]: unknown }> = [],
  opts: { sequence?: number } = {}
): Promise<string> {
  fs.mkdirSync(sqliteDir(root), { recursive: true })
  const factory = installSqliteIndexedDb({
    mode: "disk",
    sqliteDir: sqliteDir(root),
    binaryRoot: root,
    synchronous: "FULL",
    rebindable: true,
    force: true,
  })
  const db = new Dexie("CogniaDB")
  db.version(1).stores({ sessions: "id" })
  try {
    await db.open()
    for (const row of rows) {
      await db.table("sessions").put(row)
    }
    if (opts.sequence !== undefined) {
      factory.getEngine("CogniaDB")?.resetSequence(opts.sequence)
    }
  } finally {
    db.close()
    factory.closeAll()
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
  }
  return root
}

function treeBytes(root: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name)
        return [path.relative(root, file), fs.readFileSync(file).toString("hex")]
      })
  )
}

function run(argv: string[], out: OutputSink, home: string): Promise<number> {
  return durabilityCommand(parseArgv(["durability", ...argv, "--home", home]), {
    out,
    env: {},
  })
}

describe("durabilityCommand argument handling", () => {
  let home: string
  beforeEach(() => {
    home = tempHome()
  })
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  it("prints help and fails when no verb is given", async () => {
    const out = sink()
    expect(await run([], out, home)).toBe(2)
    expect(out.out.join("")).toBe(DURABILITY_HELP)
  })

  it("prints help and succeeds for the explicit help verb", async () => {
    const out = sink()
    expect(await run(["help"], out, home)).toBe(0)
    expect(out.out.join("")).toBe(DURABILITY_HELP)
  })

  it("lists only verify and compact in its help", () => {
    expect(DURABILITY_HELP).toContain("durability verify")
    expect(DURABILITY_HELP).toContain("durability compact")
    for (const verb of ["migrate", "recover", "rollback", "finalize"]) {
      expect(DURABILITY_HELP).not.toContain(`durability ${verb}`)
    }
  })

  it("requires --account", async () => {
    const out = sink()
    const code = await durabilityCommand(parseArgv(["durability", "verify"]), { out, env: {} })
    expect(code).toBe(2)
    expect(out.err.join("")).toContain("--account <id> is required")
  })

  it.each(["frobnicate", "migrate", "recover", "rollback", "finalize"])(
    "rejects the unknown verb %s",
    async (verb) => {
      const out = sink()
      expect(await run([verb, "--account", "acct"], out, home)).toBe(2)
      expect(out.err.join("")).toContain(`unknown subcommand "${verb}"`)
      expect(out.out.join("")).toBe(DURABILITY_HELP)
    }
  )

  it("refuses an explicit root for compact", async () => {
    const out = sink()
    expect(
      await durabilityCommand(
        parseArgv(["durability", "compact", "--root", home, "--account", "acct"]),
        { out }
      )
    ).toBe(2)
    expect(out.err.join("")).toContain("--root is only supported by verify")
  })

  it("refuses --root without a path", async () => {
    const out = sink()
    expect(await durabilityCommand(parseArgv(["durability", "verify", "--root"]), { out })).toBe(2)
    expect(out.err.join("")).toContain("requires <path>")
  })
})

describe("durability verify", () => {
  let home: string
  beforeEach(() => {
    home = tempHome()
  })
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  function verifyRoot(root: string, out = sink()) {
    return durabilityCommand(parseArgv(["durability", "verify", "--root", root, "--json"]), {
      out,
      env: { COGNIA_DATA_DIR: path.join(home, "unused") },
    }).then((code) => ({ code, out }))
  }

  it("verifies an explicit staged root without an account or the operator's home", async () => {
    const root = await seed(path.join(home, "staged"), [{ id: "a" }], { sequence: 1 })
    const before = treeBytes(root)
    const { code, out } = await verifyRoot(root)
    expect(code).toBe(0)
    expect(out.records).toEqual([
      {
        ok: true,
        root,
        backend: "sqlite-v5",
        sqlitePresent: true,
        sqliteSequence: 1,
        stores: [
          { file: "store.sqlite", sequence: 1, recordCount: 1, binaryRefCount: 0, fault: null },
        ],
        faults: [],
        unscanned: [],
      },
    ])
    expect(treeBytes(root)).toEqual(before)
    expect(fs.existsSync(path.join(home, "unused"))).toBe(false)
  })

  it("keeps every file byte-identical when verifying a good root with side files", async () => {
    const root = accountRoot(home)
    await seed(root, [{ id: "attachment", bytes: new Uint8Array(20000).fill(5) }], { sequence: 1 })
    const before = treeBytes(root)
    expect((await verifyRoot(root)).code).toBe(0)
    expect(treeBytes(root)).toEqual(before)
  })

  it("reads pending SQLite WAL without changing any source file", async () => {
    const root = accountRoot(home)
    const factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: sqliteDir(root),
      binaryRoot: root,
      acquirePrimaryLease: true,
      rebindable: true,
      force: true,
    })
    const db = new Dexie("CogniaDB")
    db.version(1).stores({ sessions: "id" })
    try {
      await db.open()
      factory.getEngine("CogniaDB")?.resetSequence(0)
      await db.table("sessions").put({ id: "pending" })
      const before = treeBytes(root)
      const { code, out } = await verifyRoot(root)
      expect(code).toBe(0)
      expect(out.records[0]).toMatchObject({ ok: true, sqliteSequence: 1 })
      expect(treeBytes(root)).toEqual(before)
    } finally {
      db.close()
      factory.closeAll()
      installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
    }
  })

  it("summarises a healthy account", async () => {
    const root = await seed(accountRoot(home), [{ id: "a" }], { sequence: 1 })
    const out = sink()
    expect(await run(["verify", "--account", "acct"], out, home)).toBe(0)
    expect(out.out.join("")).toBe(
      `root:            ${root}\n` +
        "backend:         sqlite-v5\n" +
        "sqlite:          present (sequence 1)\n"
    )
    expect(out.err).toEqual([])
  })

  it("fails verification for a nonexistent account", async () => {
    const out = sink()
    expect(await run(["verify", "--account", "brand-new"], out, home)).toBe(1)
    const text = out.out.join("")
    expect(text).toContain("backend:         sqlite-v5")
    expect(text).toContain("sqlite:          absent")
    expect(out.err.join("")).toMatch(/^fault store-corrupt: /)
    expect(fs.existsSync(accountRoot(home, "brand-new"))).toBe(false)
    const json = sink()
    expect(await run(["verify", "--account", "brand-new", "--json"], json, home)).toBe(1)
    expect(json.records[0]).toMatchObject({
      ok: false,
      sqlitePresent: false,
      sqliteSequence: null,
      faults: [expect.objectContaining({ code: "store-corrupt", sequence: null })],
    })
  })

  it("exits non-zero and prints the fault when the store is damaged", async () => {
    const root = await seed(accountRoot(home), [{ id: "a" }], { sequence: 1 })
    const db = new DatabaseSync(sqliteFile(root))
    db.prepare("UPDATE idb_records SET value_codec = 7").run()
    db.close()
    const out = sink()
    expect(await run(["verify", "--account", "acct"], out, home)).toBe(1)
    expect(out.out.join("")).toContain("sqlite:          present (sequence -)")
    expect(out.err.join("")).toContain("fault sqlite-integrity-failure: ")
    expect(out.err.join("")).toContain("7")

    const json = sink()
    expect(await run(["verify", "--account", "acct", "--json"], json, home)).toBe(1)
    expect(json.records).toHaveLength(1)
    expect(json.records[0]).toMatchObject({
      ok: false,
      faults: [expect.objectContaining({ code: "sqlite-integrity-failure" })],
    })
  })

  it("reports a missing side file", async () => {
    const root = accountRoot(home)
    await seed(root, [{ id: "a", bytes: new Uint8Array(65536).fill(1) }], { sequence: 1 })
    fs.rmSync(path.join(root, "binary"), { recursive: true })
    const out = sink()
    expect(await run(["verify", "--account", "acct"], out, home)).toBe(1)
    expect(out.err.join("")).toContain("is missing")
  })

  it("falls back to the real env when deps omit it", async () => {
    await seed(accountRoot(home), [], { sequence: 0 })
    const out = sink()
    const code = await durabilityCommand(
      parseArgv(["durability", "verify", "--account", "acct", "--home", home]),
      { out }
    )
    expect(code).toBe(0)
  })

  it("falls back to the default home when --home is omitted", async () => {
    await seed(accountRoot(path.join(home, ".cognia", "serve")), [], { sequence: 0 })
    const homedir = jest.spyOn(os, "homedir").mockReturnValue(home)
    const out = sink()
    try {
      const code = await durabilityCommand(
        parseArgv(["durability", "verify", "--account", "acct"]),
        { out, env: { COGNIA_HOME: path.join(home, "cli") } }
      )
      expect(code).toBe(0)
      expect(out.out.join("")).toContain(path.join(home, ".cognia", "serve", "durability", "acct"))
    } finally {
      homedir.mockRestore()
    }
  })

  it("uses the serve data directory ahead of COGNIA_HOME", async () => {
    const root = await seed(accountRoot(path.join(home, "data", "serve")), [], { sequence: 42 })
    const out = sink()
    expect(
      await durabilityCommand(parseArgv(["durability", "verify", "--account", "acct", "--json"]), {
        out,
        env: { COGNIA_HOME: path.join(home, "cli"), COGNIA_DATA_DIR: path.join(home, "data") },
      })
    ).toBe(0)
    expect(out.records[0]).toMatchObject({ ok: true, root, sqliteSequence: 42 })
  })
})

describe("durability compact", () => {
  let home: string
  beforeEach(() => {
    home = tempHome()
  })
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  it("VACUUMs SQLite and reports bytes before and after without changing rows", async () => {
    const root = accountRoot(home)
    const factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: sqliteDir(root),
      binaryRoot: root,
      acquirePrimaryLease: true,
      rebindable: true,
      force: true,
    })
    const db = new Dexie("CogniaDB")
    db.version(1).stores({ sessions: "id" })
    await db.open()
    factory.getEngine("CogniaDB")?.resetSequence(0)
    await db.table("sessions").put({ id: "large", text: "x".repeat(4 * 1024 * 1024) })
    factory.maintainAll()
    await db.table("sessions").delete("large")
    factory.maintainAll()
    db.close()
    factory.closeAll()
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })

    const out = sink()
    expect(await run(["compact", "--account", "acct", "--json"], out, home)).toBe(0)
    const result = out.records[0] as { ok: boolean; bytesBefore: number; bytesAfter: number }
    expect(result.ok).toBe(true)
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore)

    const engine = new SqliteDbEngine({
      mode: "disk",
      filePath: sqliteFile(root),
      binaryRoot: root,
    })
    try {
      expect(engine.sequence()).toBe(2)
    } finally {
      engine.close()
    }

    const human = sink()
    expect(await run(["compact", "--account", "acct"], human, home)).toBe(0)
    expect(human.out.join("")).toContain("bytes before:")
    expect(human.out.join("")).toContain("bytes after:")
  })

  it("refuses while a SQLite writer owns the store", async () => {
    const root = accountRoot(home)
    await seed(root, [{ id: "a" }], { sequence: 1 })
    const engine = new SqliteDbEngine({
      mode: "disk",
      filePath: sqliteFile(root),
      binaryRoot: root,
      acquireLease: true,
    })
    try {
      const out = sink()
      expect(await run(["compact", "--account", "acct", "--json"], out, home)).toBe(1)
      expect(out.records[0]).toMatchObject({
        ok: false,
        code: "writer-busy",
        message: expect.stringContaining("writer"),
      })
    } finally {
      engine.close()
    }
  })

  it("fails when the account has no store", async () => {
    const json = sink()
    expect(await run(["compact", "--account", "acct", "--json"], json, home)).toBe(1)
    expect(json.records[0]).toMatchObject({ ok: false, code: "sqlite-integrity-failure" })
    const human = sink()
    expect(await run(["compact", "--account", "acct"], human, home)).toBe(1)
    expect(human.err.join("")).toContain("durability: no SQLite store exists to compact")
  })
})
