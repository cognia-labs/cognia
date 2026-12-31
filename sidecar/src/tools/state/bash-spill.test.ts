import { EventEmitter } from "node:events"
import { test } from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { checkBashSpillAccess, createBashSpillStore, isBashSpillPath } from "./bash-spill.ts"
import { sweepTempDirs } from "../../platform/fs/temp-dirs.ts"

async function tempRoot() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "cognia-spill-test-"))
}

test("creates private 0o700 session dir and exclusive 0o600 spill files", async () => {
  const root = await tempRoot()
  const store = createBashSpillStore({ sessionId: "sec-session", rootDir: root })
  try {
    let observedFlags: string | undefined
    let observedMode: number | undefined
    const writer = store.createSpillWriter({
      createStream(filePath, opts) {
        observedFlags = opts.flags
        observedMode = opts.mode
        // Delegate to real fs stream with the exact requested options.
        return store
          .createSpillWriter()
          .discard()
          .then(() => undefined) as never
      },
    })
    await writer.discard()
    assert.equal(observedFlags, "wx")
    assert.equal(observedMode, 0o600)

    const real = await store.writeSpillText("hello secure spill\n")
    assert.ok(real?.ok)
    assert.equal(store.ownsPath(real!.path), true)
    assert.equal(isBashSpillPath(real!.path, root), true)
    if (process.platform !== "win32") {
      const dirMode = (await fsp.stat(store.sessionDir)).mode & 0o777
      const fileMode = (await fsp.stat(real!.path)).mode & 0o777
      assert.equal(dirMode, 0o700)
      assert.equal(fileMode, 0o600)
    }
  } finally {
    await store.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("enforces single-file byte limit and records exact retained range", async () => {
  const root = await tempRoot()
  const store = createBashSpillStore({
    sessionId: "cap-session",
    rootDir: root,
    limits: { maxFileBytes: 256, maxSessionBytes: 4096, maxSessionFiles: 4 },
  })
  try {
    const payload = "A".repeat(200) + "B".repeat(200)
    const final = await store.writeSpillText(payload)
    assert.ok(final?.ok)
    assert.equal(final!.truncated, true)
    assert.equal(final!.retainedBytes, 256)
    assert.equal(final!.retainedChars, 256)
    assert.equal(final!.totalBytes, 400)
    assert.equal(final!.totalChars, 400)

    const onDisk = await fsp.readFile(final!.path, "utf-8")
    assert.ok(onDisk.startsWith("A".repeat(200) + "B".repeat(56)))
    assert.match(onDisk, /retained first 256 of 400 bytes/)
  } finally {
    await store.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("enforces per-session file count and byte quotas with FIFO eviction", async () => {
  const root = await tempRoot()
  const store = createBashSpillStore({
    sessionId: "quota-session",
    rootDir: root,
    limits: { maxFileBytes: 1024, maxSessionBytes: 600, maxSessionFiles: 2 },
  })
  try {
    const first = await store.writeSpillText("1".repeat(300))
    const second = await store.writeSpillText("2".repeat(300))
    const third = await store.writeSpillText("3".repeat(300))
    assert.ok(first?.ok && second?.ok && third?.ok)

    const retained = store.listFiles().map((entry) => entry.path)
    assert.equal(retained.length, 2)
    assert.deepEqual(retained, [second!.path, third!.path])
    await assert.rejects(fsp.stat(first!.path), { code: "ENOENT" })
    await fsp.stat(second!.path)
    await fsp.stat(third!.path)
  } finally {
    await store.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("another process's old output goes with the first write, and every live store stays", async () => {
  const root = await tempRoot()
  // The last one is not a name this program gives.
  const names = ["chat-4242-0123456789ab", "chat-4242-ba9876543210", "stale-old-session"]
  const past = new Date(Date.now() - 25 * 60 * 60 * 1000)
  for (const name of names) {
    await fsp.mkdir(path.join(root, name))
    await fsp.writeFile(path.join(root, name, "old.log"), "old\n")
    if (name !== names[1]) await fsp.utimes(path.join(root, name), past, past)
  }
  const store = createBashSpillStore({ sessionId: "active session!", rootDir: root })
  try {
    const active = await store.writeSpillText("alive\n")
    assert.ok(active?.ok)
    // This process never sweeps what it holds, however old it looks.
    await fsp.utimes(store.sessionDir, past, past)
    const place = { tempDir: path.dirname(root), folder: path.basename(root) }
    await sweepTempDirs({ ...place, name: /^[A-Za-z0-9_-]{1,48}-\d+-[0-9a-f]{12}$/ })
    const left = await fsp.readdir(root)
    assert.deepEqual(left.sort(), [names[1], names[2], path.basename(store.sessionDir)].sort())
    assert.equal(await fsp.readFile(active!.path, "utf-8"), "alive\n")
  } finally {
    await store.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a store whose directory was swept while the machine slept starts over", async () => {
  const root = await tempRoot()
  const store = createBashSpillStore({
    sessionId: "swept-session",
    rootDir: root,
    limits: { maxSessionFiles: 2 },
  })
  try {
    const lost = [await store.writeSpillText("1"), await store.writeSpillText("2")]
    await fsp.rm(store.sessionDir, { recursive: true })
    const kept = [await store.writeSpillText("3"), await store.writeSpillText("4")]
    assert.ok(lost.every((entry) => entry?.ok) && kept.every((entry) => entry?.ok))
    assert.deepEqual(
      store.listFiles().map((entry) => entry.path),
      kept.map((entry) => entry!.path)
    )
    for (const entry of kept) await fsp.stat(entry!.path)
  } finally {
    await store.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("a store that cannot create its directory reports a failed write instead of throwing", async () => {
  const root = await tempRoot()
  const blocked = path.join(root, "not-a-directory")
  await fsp.writeFile(blocked, "")
  const store = createBashSpillStore({ sessionId: "blocked", rootDir: blocked })
  try {
    assert.equal(await store.writeSpillText("lost\n"), null)
    assert.deepEqual(store.listFiles(), [])
  } finally {
    await store.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("checkBashSpillAccess denies the spill root itself and other sessions while allowing owner dir/files", async () => {
  const root = await tempRoot()
  const storeA = createBashSpillStore({ sessionId: "owner-a", rootDir: root })
  const storeB = createBashSpillStore({ sessionId: "owner-b", rootDir: root })
  try {
    const logA = await storeA.writeSpillText("secret-a\n")
    assert.ok(logA?.ok)
    assert.equal(isBashSpillPath(root, root), true)
    assert.equal(checkBashSpillAccess(root, storeA).allowed, false)
    assert.equal(checkBashSpillAccess(root, storeB).allowed, false)
    assert.equal(checkBashSpillAccess(storeA.sessionDir, storeA).allowed, true)
    assert.equal(checkBashSpillAccess(storeA.sessionDir, storeB).allowed, false)
    assert.equal(checkBashSpillAccess(logA!.path, storeA).allowed, true)
    assert.equal(checkBashSpillAccess(logA!.path, storeB).allowed, false)
  } finally {
    await storeA.dispose()
    await storeB.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("onceDrain cleans up error and drain listeners across repeated backpressure cycles", async () => {
  const root = await tempRoot()
  const store = createBashSpillStore({ sessionId: "drain-cleanup", rootDir: root })
  const events = new EventEmitter()
  let removedDrains = 0
  try {
    const writer = store.createSpillWriter({
      createStream: () => ({
        destroyed: false,
        write: () => false,
        end: (cb?: () => void) => cb?.(),
        destroy: () => {},
        on: (event, listener) => events.on(event, listener),
        once: (event, listener) => events.once(event, listener),
        removeListener: (event, listener) => {
          if (event === "drain") removedDrains++
          events.removeListener(event, listener)
        },
      }),
    })
    let drainCalls = 0
    for (let i = 0; i < 5; i++) {
      assert.equal(writer.write("chunk"), false)
      writer.onceDrain(() => {
        drainCalls++
      })
      events.emit("drain")
    }
    assert.equal(drainCalls, 5)
    assert.equal(events.listenerCount("drain"), 0)

    // Register one pending drain, then fail the stream: callback runs once and drain is detached.
    let errorWokeDrain = 0
    assert.equal(writer.write("more"), false)
    writer.onceDrain(() => {
      errorWokeDrain++
    })
    events.emit("error", new Error("ENOSPC"))
    assert.equal(errorWokeDrain, 1)
    assert.equal(drainCalls, 5, "already-settled drain listeners must not re-fire on later error")
    assert.equal(events.listenerCount("drain"), 0)
    assert.ok(removedDrains >= 1)
    await writer.discard()
  } finally {
    await store.dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})
