import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"

import {
  ABANDONED_AFTER_MS,
  RENEW_INTERVAL_MS,
  defineTempDirFamily,
  holdTempDir,
  removeTempDir,
  sweepAbandonedTempDirs,
  sweepTempDirs,
  type TempDirFamily,
} from "./temp-dirs.ts"

const HOUR = RENEW_INTERVAL_MS
const NAME = /^work-[0-9]+$/

function sandbox(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "temp-dirs-test-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function makeDir(root: string, name: string, ageMs = 0) {
  const dir = path.join(root, name)
  mkdirSync(dir)
  const time = new Date(Date.now() - ageMs)
  utimesSync(dir, time, time)
  return dir
}

const age = (dir: string) => Date.now() - statSync(dir).mtimeMs

/** The wall clock and the hourly timer, which a sleeping machine moves apart. */
function clock(t: TestContext) {
  let now = Date.now()
  t.mock.timers.enable({ apis: ["setInterval"] })
  t.mock.method(Date, "now", () => now)
  return {
    hour() {
      now += HOUR
      t.mock.timers.tick(HOUR)
    },
    sleep(ms: number) {
      now += ms
    },
  }
}

/** Renewal and sweep use the real file system, so they need real time to finish. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30))
async function until(done: () => boolean) {
  const deadline = performance.now() + 5_000
  while (!done() && performance.now() < deadline) await settle()
}

test("a sweep deletes only abandoned directories with exactly the family's name", async (t) => {
  const root = sandbox(t)
  const family: TempDirFamily = { tempDir: root, name: NAME }
  const abandoned = makeDir(root, "work-1", ABANDONED_AFTER_MS + 1_000)
  mkdirSync(path.join(abandoned, "nested"))
  utimesSync(abandoned, new Date(0), new Date(0))
  const renewed = makeDir(root, "work-2", ABANDONED_AFTER_MS - 60_000)
  const others = ["work-", "work-1x", "my-work-1", "work-1-backup"].map((name) =>
    makeDir(root, name, 30 * ABANDONED_AFTER_MS)
  )
  assert.equal(await sweepTempDirs(family), 1)
  assert.equal(existsSync(abandoned), false)
  for (const dir of [renewed, ...others]) assert.equal(existsSync(dir), true, dir)
})

test(
  "a sweep follows no link, neither to a directory nor for the family's own folder",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = sandbox(t)
    const elsewhere = sandbox(t)
    const target = makeDir(elsewhere, "work-1", 2 * ABANDONED_AFTER_MS)
    symlinkSync(target, path.join(root, "work-1"))
    symlinkSync(elsewhere, path.join(root, "folder"))
    assert.equal(await sweepTempDirs({ tempDir: root, name: NAME }), 0)
    assert.equal(await sweepTempDirs({ tempDir: root, folder: "folder", name: NAME }), 0)
    assert.equal(existsSync(target), true)

    // The temporary directory itself is often a link (`/tmp` on macOS).
    symlinkSync(elsewhere, path.join(root, "tmp"))
    assert.equal(await sweepTempDirs({ tempDir: path.join(root, "tmp"), name: NAME }), 1)
  }
)

test("a sweep of a missing or unreadable place reports nothing and does not throw", async (t) => {
  const root = sandbox(t)
  assert.equal(await sweepTempDirs({ tempDir: path.join(root, "gone"), name: NAME }), 0)
  assert.equal(await sweepTempDirs({ tempDir: root, folder: "gone", name: NAME }), 0)
})

test("two sweeps at once delete every abandoned directory and neither fails", async (t) => {
  const root = sandbox(t)
  const family: TempDirFamily = { tempDir: root, name: NAME }
  const dirs = Array.from({ length: 20 }, (_, i) =>
    makeDir(root, `work-${i}`, 2 * ABANDONED_AFTER_MS)
  )
  await Promise.all([sweepTempDirs(family), sweepTempDirs(family)])
  assert.deepEqual(dirs.filter(existsSync), [])
})

test("a leftover dated in the future starts to age instead of staying for good", async (t) => {
  const root = sandbox(t)
  const family: TempDirFamily = { tempDir: root, name: NAME }
  const dir = makeDir(root, "work-1", -400 * ABANDONED_AFTER_MS)
  assert.equal(await sweepTempDirs(family), 0)
  assert.ok(Math.abs(age(dir)) < 60_000)
  assert.equal(await sweepTempDirs(family, Date.now() + ABANDONED_AFTER_MS + 60_000), 1)
})

test("a held directory is renewed every hour, and another process's sweep leaves it", async (t) => {
  const root = sandbox(t)
  const family: TempDirFamily = { tempDir: root, name: NAME }
  const dir = makeDir(root, "work-1")
  const time = clock(t)
  holdTempDir(dir, family)
  for (let hour = 0; hour < 30; hour++) {
    time.hour()
    await settle()
  }
  assert.ok(age(dir) < HOUR, `the directory was renewed ${age(dir)} ms ago`)

  const script = `import { sweepTempDirs } from ${JSON.stringify(import.meta.resolve("./temp-dirs.ts"))}
    console.log(await sweepTempDirs({ tempDir: process.argv[1], name: ${NAME} }, Number(process.argv[2])))`
  const other = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, root, String(Date.now())],
    { encoding: "utf8" }
  )
  assert.equal(other.stdout.trim(), "0", other.stderr)
  assert.equal(existsSync(dir), true)

  await removeTempDir(dir)
  assert.equal(existsSync(dir), false)
})

test("after a long sleep the owner renews first, and leaves others an hour to do the same", async (t) => {
  const root = sandbox(t)
  const family: TempDirFamily = { tempDir: root, name: NAME }
  const own = makeDir(root, "work-1")
  const time = clock(t)
  holdTempDir(own, family)
  await settle()
  const sleeping = makeDir(root, "work-2")

  time.sleep(3 * ABANDONED_AFTER_MS)
  time.hour()
  await settle()
  assert.ok(age(own) < HOUR)
  assert.equal(existsSync(own), true)
  assert.equal(existsSync(sleeping), true, "its owner may only just have woken up as well")

  time.hour()
  await until(() => !existsSync(sleeping))
  assert.equal(existsSync(own), true)
  assert.equal(existsSync(sleeping), false, "nobody renewed it")
  await removeTempDir(own)
})

test("the first directory of a family sweeps what earlier processes left", async (t) => {
  const root = sandbox(t)
  const family: TempDirFamily = { tempDir: root, name: NAME }
  const leftover = makeDir(root, "work-1", 2 * ABANDONED_AFTER_MS)
  const own = makeDir(root, "work-2")
  holdTempDir(own, family)
  await until(() => !existsSync(leftover))
  assert.equal(existsSync(leftover), false)
  await removeTempDir(own)
})

test("a directory that vanished does not disturb its owner", async (t) => {
  const root = sandbox(t)
  const family: TempDirFamily = { tempDir: root, name: NAME }
  const dir = makeDir(root, "work-1")
  const time = clock(t)
  holdTempDir(dir, family)
  rmSync(dir, { recursive: true })
  time.hour()
  await settle()
  mkdirSync(dir)
  holdTempDir(dir, family)
  time.hour()
  await settle()
  assert.ok(age(dir) < HOUR)
  await removeTempDir(dir)
  await removeTempDir(dir)
})

test("the start of a process sweeps every family its modules defined", async (t) => {
  const root = sandbox(t)
  defineTempDirFamily({ tempDir: root, name: NAME })
  defineTempDirFamily({ tempDir: root, folder: "folder", name: NAME })
  mkdirSync(path.join(root, "folder"))
  const dirs = [
    makeDir(root, "work-1", 2 * ABANDONED_AFTER_MS),
    makeDir(path.join(root, "folder"), "work-1", 2 * ABANDONED_AFTER_MS),
  ]
  await sweepAbandonedTempDirs()
  assert.deepEqual(dirs.filter(existsSync), [])
})

test("held directories go when the process ends, and holding one does not keep it alive", (t) => {
  const root = sandbox(t)
  const script = `import { mkdirSync } from "node:fs"
    import { holdTempDir } from ${JSON.stringify(import.meta.resolve("./temp-dirs.ts"))}
    const [root, how] = process.argv.slice(1)
    const dir = root + "/work-" + (how === "exit" ? 1 : 2)
    mkdirSync(dir)
    mkdirSync(dir + "/nested")
    holdTempDir(dir, { tempDir: root, name: ${NAME} })
    if (how === "exit") process.exit(3)`
  for (const [how, status] of [
    ["exit", 3],
    ["idle", 0],
  ] as const) {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, root, how], {
      encoding: "utf8",
      timeout: 20_000,
    })
    assert.equal(child.status, status, child.stderr)
  }
  assert.equal(existsSync(path.join(root, "work-1")), false)
  assert.equal(existsSync(path.join(root, "work-2")), false)
})
