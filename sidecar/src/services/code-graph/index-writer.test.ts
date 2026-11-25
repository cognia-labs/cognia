// The writer and its lease: one writer per index file at a time, across
// processes (stood in for here by a second connection to the same file).

import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { createIndexWriter, MAX_FILE_BYTES, WRITE_LEASE_TTL_MS } from "./index-writer.ts"
import type { BunHashRuntime } from "./index-writer.ts"
import { createStore } from "./store.ts"

async function tmpRepo(files: Record<string, string>): Promise<{ root: string; db: string }> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-writer-"))
  for (const [rel, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fsp.writeFile(path.join(root, rel), text)
  }
  await fsp.mkdir(path.join(root, ".cognia"), { recursive: true })
  return { root, db: path.join(root, ".cognia", "codegraph.db") }
}

const repoFiles = {
  "a.ts": "export function target() { return 1 }\n",
  "b.ts": "import { target } from './a'\nexport function caller() { return target() }\n",
}

test("a sync writes the files, links them, and gives the lease back", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  const writer = createIndexWriter({ root, dbPath: db })
  try {
    assert.deepEqual(await writer.sync("all"), { changed: 2, oversized: [], waitedForLease: false })
    const store = createStore({ dbPath: db, reader: true })
    try {
      assert.equal(store.fileCount(), 2)
      assert.equal(store.resolutionCurrent(), true)
      const target = store.nodesByName("target")[0]!
      assert.deepEqual(
        store.edgesTo(target.id, "calls").map((e) => e.source),
        [store.nodesByName("caller")[0]!.id]
      )
      assert.equal(store.writeLease(), null, "the lease is released after the sync")
    } finally {
      store.close()
    }
    assert.equal((await writer.sync("all")).changed, 0, "an unchanged repository writes nothing")
  } finally {
    writer.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a writer waits while another one's lease is live, then writes", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  const other = createStore({ dbPath: db })
  const writer = createIndexWriter({ root, dbPath: db, leasePollMs: 5 })
  try {
    assert.equal(other.acquireWriteLease("other-process", Date.now(), WRITE_LEASE_TTL_MS), true)
    let settled = false
    const sync = writer.sync("all").finally(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(settled, false, "no write while the other writer holds the lease")
    assert.equal(other.fileCount(), 0)
    other.releaseWriteLease("other-process")
    const report = await sync
    assert.equal(report.waitedForLease, true)
    assert.equal(report.changed, 2)
  } finally {
    writer.dispose()
    other.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a lease its writer stopped renewing is taken over once it expires", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  const other = createStore({ dbPath: db })
  let clock = 1_000_000
  const writer = createIndexWriter({ root, dbPath: db, now: () => clock, leasePollMs: 5 })
  try {
    other.acquireWriteLease("dead-process", clock, WRITE_LEASE_TTL_MS)
    const sync = writer.sync("all")
    await new Promise((resolve) => setTimeout(resolve, 30))
    clock += WRITE_LEASE_TTL_MS
    const report = await sync
    assert.equal(report.waitedForLease, true)
    assert.equal(report.changed, 2)
  } finally {
    writer.dispose()
    other.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a writer that lost its lease while stalled stops writing", async () => {
  const { root, db } = await tmpRepo({
    "a.ts": "export function one() {}\n",
    "b.ts": "export function two() {}\n",
  })
  const other = createStore({ dbPath: db })
  let clock = 1_000_000
  let reads = 0
  // Reading the second file stands in for a stall past the lease's lifetime,
  // during which another process took the lease over.
  const bunRuntime: BunHashRuntime = {
    file: (abs) => ({
      bytes: async () => {
        reads += 1
        if (reads === 2) {
          clock += WRITE_LEASE_TTL_MS + 1
          assert.equal(other.acquireWriteLease("other-process", clock, WRITE_LEASE_TTL_MS), true)
        }
        return new Uint8Array(await fsp.readFile(abs))
      },
    }),
    CryptoHasher: class {
      private readonly hash = crypto.createHash("sha1")
      update(bytes: Uint8Array) {
        this.hash.update(bytes)
        return this
      }
      digest(encoding: "hex") {
        return this.hash.digest(encoding)
      }
    } as unknown as BunHashRuntime["CryptoHasher"],
  }
  const writer = createIndexWriter({
    root,
    dbPath: db,
    now: () => clock,
    bunRuntime,
    fileOrder: "lexical",
  })
  try {
    await assert.rejects(writer.sync("all"), /lost its write lease/)
    assert.equal(other.fileCount(), 1, "the file read before the stall is all it wrote")
    assert.equal(
      other.writeLease()?.owner,
      "other-process",
      "it leaves the new owner's lease alone"
    )
  } finally {
    writer.dispose()
    other.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a relink-only sync walks no file and links what another writer left dirty", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  const first = createIndexWriter({ root, dbPath: db })
  await first.sync("all")
  first.dispose()
  // Another writer's write, not yet relinked.
  const other = createStore({ dbPath: db })
  const caller = other.nodesByName("caller")[0]!
  other.insertNodes([{ ...other.nodesByName("target")[0]!, id: "a.ts::target::9", start_line: 9 }])
  assert.equal(other.resolutionCurrent(), false)
  await fsp.writeFile(path.join(root, "c.ts"), "export function unseen() {}\n")
  const writer = createIndexWriter({ root, dbPath: db })
  try {
    assert.deepEqual(await writer.sync("none"), {
      changed: 0,
      oversized: [],
      waitedForLease: false,
    })
    assert.equal(other.resolutionCurrent(), true)
    assert.equal(other.getFile("c.ts"), null, "no file was walked")
    assert.equal(other.edgesFrom(caller.id, "calls").length, 1)
  } finally {
    writer.dispose()
    other.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a watcher's paths sync only those files, and oversized files are reported", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  const writer = createIndexWriter({ root, dbPath: db })
  try {
    await writer.sync("all")
    await fsp.writeFile(path.join(root, "a.ts"), "export function target() { return 2 }\n")
    await fsp.writeFile(path.join(root, "b.ts"), "export function unchangedOnPurpose() {}\n")
    await fsp.writeFile(path.join(root, "big.ts"), "x".repeat(MAX_FILE_BYTES + 1))
    const report = await writer.sync(["a.ts", "big.ts", "gone.ts"])
    assert.equal(report.changed, 1, "only a.ts: b.ts was not named")
    assert.deepEqual(report.oversized, ["big.ts"])
  } finally {
    writer.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("dispose gives the lease back and refuses later syncs", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  const writer = createIndexWriter({ root, dbPath: db, leasePollMs: 5 })
  const other = createStore({ dbPath: db })
  try {
    other.acquireWriteLease("other-process", Date.now(), WRITE_LEASE_TTL_MS)
    const waiting = writer.sync("all")
    await new Promise((resolve) => setTimeout(resolve, 20))
    writer.dispose()
    await assert.rejects(waiting, /disposed/)
    await assert.rejects(writer.sync("all"), /disposed/)
    assert.equal(other.writeLease()?.owner, "other-process")
  } finally {
    other.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("an open another connection holds busy is waited out, never failed or deleted", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  let attempts = 0
  const writer = createIndexWriter({
    root,
    dbPath: db,
    openStore: (dbPath) => {
      attempts += 1
      // What a concurrent switch to WAL answers: busy, at once.
      if (attempts <= 3)
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
      return createStore({ dbPath })
    },
  })
  try {
    assert.equal((await writer.sync("all")).changed, 2)
    assert.equal(attempts, 4)
  } finally {
    writer.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("an open that fails for another reason is not retried", async () => {
  const { root, db } = await tmpRepo(repoFiles)
  let attempts = 0
  const writer = createIndexWriter({
    root,
    dbPath: db,
    openStore: () => {
      attempts += 1
      throw Object.assign(new Error("file is not a database"), { code: "SQLITE_NOTADB" })
    },
  })
  try {
    await assert.rejects(writer.sync("all"), /not a database/)
    assert.equal(attempts, 1)
  } finally {
    writer.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})
