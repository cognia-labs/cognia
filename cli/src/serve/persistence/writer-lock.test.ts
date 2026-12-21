import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { acquireWriterLease, hasLiveWriter } from "./writer-lock"

describe("writer leases", () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-lease-"))
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it.each(["sqlite", "binary", "backup", "eval-case.json"] as const)(
    "excludes a second %s owner until release",
    (store) => {
      const release = acquireWriterLease(root, store)
      expect(hasLiveWriter(root, store)).toBe(true)
      expect(() => acquireWriterLease(root, store)).toThrow(/live writer/)
      release()
      release()
      expect(hasLiveWriter(root, store)).toBe(false)
      acquireWriterLease(root, store)()
    }
  )

  it("keeps an operator excluded until every local SQLite connection closes", () => {
    const first = acquireWriterLease(root, "sqlite", { shared: true })
    const second = acquireWriterLease(root, "sqlite", { shared: true })
    first()
    expect(() => acquireWriterLease(root, "sqlite")).toThrow(/live writer/)
    second()
    acquireWriterLease(root, "sqlite")()
  })

  it("never reuses a cached shared holder after a failed close", () => {
    const release = acquireWriterLease(root, "sqlite", { shared: true })
    const close = DatabaseSync.prototype.close
    const failure = jest.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (
      this: DatabaseSync
    ) {
      close.call(this)
      throw new Error("injected close failure")
    })
    try {
      expect(release).toThrow("injected close failure")
    } finally {
      failure.mockRestore()
    }
    const next = acquireWriterLease(root, "sqlite", { shared: true })
    try {
      expect(() => acquireWriterLease(root, "sqlite")).toThrow(/live writer/)
    } finally {
      next()
    }
  })

  it("cannot steal a replacement owner at the old stale compare/unlink boundary", () => {
    const legacy = path.join(root, ".backup-writer.lock")
    fs.writeFileSync(legacy, JSON.stringify({ pid: process.pid }))
    const dead = jest.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("dead fixture owner"), { code: "ESRCH" })
    })
    const unlink = fs.unlinkSync.bind(fs)
    let reentered = false
    let replacement: (() => void) | undefined
    let release: (() => void) | undefined
    const race = jest.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (String(file) === legacy && !reentered) {
        reentered = true
        replacement = acquireWriterLease(root, "backup")
      }
      unlink(file)
    })
    try {
      release = acquireWriterLease(root, "backup")
      expect(() => acquireWriterLease(root, "backup")).toThrow(/live writer/)
      expect(replacement).toBeUndefined()
    } finally {
      release?.()
      replacement?.()
      race.mockRestore()
      dead.mockRestore()
    }
  })

  it.each(["", "{", JSON.stringify({ pid: process.pid })])(
    "ignores crash-left PID metadata %j",
    (payload) => {
      fs.writeFileSync(path.join(root, ".sqlite-writer.lock"), payload)
      acquireWriterLease(root, "sqlite")()
    }
  )

  it("grants one writer while another contender still holds the initial read lock", () => {
    const reader = new DatabaseSync(path.join(root, ".eval-run.json-writer.sqlite"))
    try {
      reader.exec("BEGIN; SELECT count(*) FROM sqlite_schema;")
      const release = acquireWriterLease(root, "eval-run.json")
      try {
        expect(() => acquireWriterLease(root, "eval-run.json")).toThrow(/live writer/)
      } finally {
        release()
      }
    } finally {
      reader.close()
    }
  })

  it("releases a real child process's lock after SIGKILL", async () => {
    const child = startOwner(root, "sqlite")
    try {
      expect(await nextLine(child)).toBe("ready")
      child.stdin!.write("go\n")
      expect(await nextLine(child)).toBe("held")
      expect(() => acquireWriterLease(root, "sqlite")).toThrow(/live writer/)
      await killOwner(child)
      acquireWriterLease(root, "sqlite")()
    } finally {
      await killOwner(child)
    }
  })

  it.each(["binary", "eval-run.json"] as const)(
    "allows only one of two concurrent %s child acquirers",
    async (store) => {
      const children = [startOwner(root, store), startOwner(root, store)]
      try {
        expect(await Promise.all(children.map(nextLine))).toEqual(["ready", "ready"])
        const outcomes = children.map(nextLine)
        for (const child of children) child.stdin!.write("go\n")
        expect((await Promise.all(outcomes)).sort()).toEqual(["busy", "held"])
      } finally {
        await Promise.all(children.map(killOwner))
      }
    }
  )

  it("a live child sqlite lease blocks offline compaction", async () => {
    const { compactSqlite, sqliteFile } = await import("./sqlite")
    const { SqliteDbEngine } = await import("@/lib/db/sqlite-indexeddb")
    new SqliteDbEngine({ mode: "disk", filePath: sqliteFile(root), binaryRoot: root }).close()
    const child = startOwner(root, "sqlite")
    try {
      expect(await nextLine(child)).toBe("ready")
      child.stdin!.write("go\n")
      expect(await nextLine(child)).toBe("held")
      expect(() => compactSqlite(root)).toThrow(/live writer/)
    } finally {
      await killOwner(child)
    }
    expect(compactSqlite(root).bytesAfter).toBeGreaterThan(0)
  })
})

function startOwner(root: string, store: Parameters<typeof acquireWriterLease>[1]): ChildProcess {
  const moduleUrl = pathToFileURL(path.join(__dirname, "writer-lock.ts")).href
  return spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
    const { acquireWriterLease } = (await import(${JSON.stringify(moduleUrl)})).default ?? await import(${JSON.stringify(moduleUrl)});
    process.stdin.once("data", () => {
      try { globalThis.release = acquireWriterLease(${JSON.stringify(root)}, ${JSON.stringify(store)}); console.log("held") }
      catch (error) { if (error.code !== "writer-busy") throw error; console.log("busy") }
    });
    process.stdin.resume();
    console.log("ready");
  `,
    ],
    { stdio: ["pipe", "pipe", "pipe"] }
  )
}

function nextLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const onExit = () =>
      reject(new Error(`lease child exited: ${child.stderr?.read()?.toString() ?? ""}`))
    child.once("exit", onExit)
    child.stdout!.once("data", (chunk) => {
      child.off("exit", onExit)
      resolve(String(chunk).trim())
    })
    child.once("error", reject)
  })
}

async function killOwner(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, "exit")
  child.kill("SIGKILL")
  await exited
}
