import test from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { tmpRepo } from "./test-support.ts"
import { startWatcher, type WatchFs } from "./watcher.ts"

const ROOT = path.resolve("/repo")

/** Stands in for `fs.watch`; every watched directory's listener is the test's to call. */
function fakeFs({ limit = Infinity } = {}) {
  const watched = new Map<
    string,
    { emit: (event: string, name: string | null) => void; fail: () => void; closed: boolean }
  >()
  const fsImpl: WatchFs = {
    watch(dir, options, listener) {
      if (watched.size >= limit) throw Object.assign(new Error("no space"), { code: "ENOSPC" })
      assert.equal(options.persistent, false)
      let fail = () => {}
      const entry = { emit: listener, fail: () => fail(), closed: false }
      watched.set(dir, entry)
      return {
        on: (_event, listener) => {
          fail = () => listener(new Error("gone"))
        },
        close: () => {
          entry.closed = true
        },
      }
    },
  }
  return { fsImpl, watched }
}

function record() {
  const heard: string[] = []
  return {
    heard,
    onChange: (rel: string, event: string) => void heard.push(`${event} ${rel}`),
    onLost: (stopped: boolean) => void heard.push(stopped ? "stopped" : "lost"),
  }
}

test("one watch covers a tree where the system can do that", () => {
  const { fsImpl, watched } = fakeFs()
  const { heard, ...on } = record()
  const watcher = startWatcher(ROOT, { ...on, fsImpl, wholeTree: true })!
  assert.deepEqual(watcher.cover(["", "src", "src/deep"]), [])
  assert.deepEqual([...watched.keys()], [ROOT])
  watched.get(ROOT)!.emit("rename", path.join("src", "a.ts"))
  watched.get(ROOT)!.emit("change", "b.ts")
  assert.deepEqual(heard, ["rename src/a.ts", "change b.ts"])
  watcher.dispose()
  assert.equal(watched.get(ROOT)!.closed, true)
  watched.get(ROOT)!.emit("change", "b.ts")
  assert.equal(heard.length, 2, "nothing is heard after the end")
})

test("elsewhere each directory is watched, and one that comes back is watched anew", () => {
  const { fsImpl, watched } = fakeFs()
  const { heard, ...on } = record()
  const watcher = startWatcher(ROOT, { ...on, fsImpl, wholeTree: false })!
  assert.deepEqual(watcher.cover(["", "src", "src/deep"]), ["src", "src/deep"])
  assert.deepEqual(watcher.cover(["", "src", "src/deep"]), [])
  watched.get(path.join(ROOT, "src/deep"))!.emit("change", "a.ts")
  assert.deepEqual(heard, ["change src/deep/a.ts"])
  // A watch follows the directory, not its name.
  watched.get(ROOT)!.emit("rename", "src")
  assert.equal(watched.get(path.join(ROOT, "src/deep"))!.closed, true)
  assert.deepEqual(watcher.cover(["", "src", "src/deep"]), ["src", "src/deep"])
})

test("an event without a name, and an error, are reported as such", () => {
  const { fsImpl, watched } = fakeFs()
  const { heard, ...on } = record()
  startWatcher(ROOT, { ...on, fsImpl, wholeTree: true })
  watched.get(ROOT)!.emit("rename", null)
  watched.get(ROOT)!.fail()
  watched.get(ROOT)!.fail()
  assert.deepEqual(heard, ["lost", "stopped"])
})

test("when the system runs out of watches, all of them go", async (t) => {
  const root = await tmpRepo(t, { "a/x.ts": "", "b/x.ts": "" })
  const { fsImpl, watched } = fakeFs({ limit: 2 })
  const { heard, ...on } = record()
  const watcher = startWatcher(root, { ...on, fsImpl, wholeTree: false })!
  assert.deepEqual(watcher.cover(["", "a", "b"]), [])
  assert.deepEqual(heard, ["stopped"])
  assert.ok([...watched.values()].every((entry) => entry.closed))
  assert.deepEqual(watcher.cover(["", "a"]), [])
})

test("a directory that cannot be watched at all gives no watcher", () => {
  const { fsImpl } = fakeFs({ limit: 0 })
  assert.equal(startWatcher(ROOT, { ...record(), fsImpl }), null)
})

for (const wholeTree of [true, false])
  test(
    `real events arrive, ${wholeTree ? "tree" : "directory"} by ${wholeTree ? "tree" : "directory"}`,
    // Each system is asked only for what it is used for.
    { skip: wholeTree === (process.platform === "linux") },
    async (t) => {
      const root = await tmpRepo(t, { "src/a.ts": "1" })
      const changed = new Set<string>()
      const watcher = startWatcher(root, {
        onChange: (rel) => void changed.add(rel),
        onLost: () => assert.fail("nothing is lost here"),
        wholeTree,
      })!
      t.after(() => watcher.dispose())
      watcher.cover(["", "src"])
      const until = async (rel: string) => {
        for (let waited = 0; !changed.has(rel) && waited < 3_000; waited += 20) await delay(20)
        assert.ok(changed.has(rel), `no event for ${rel}; heard ${[...changed].join(", ")}`)
      }
      await delay(100)
      await fsp.writeFile(path.join(root, "src/a.ts"), "2")
      await until("src/a.ts")
      await fsp.mkdir(path.join(root, "new"))
      await until("new")
    }
  )
