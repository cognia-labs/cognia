/**
 * Regression coverage for scripts/clean-stale-turbopack-cache.mjs.
 *
 * The threshold/purge logic is exported, so we exercise it directly against
 * temp directories. Threshold is passed in bytes, so an "over threshold" case
 * needs only a tiny file + a tiny threshold — no multi-GB fixtures.
 *
 * Run with: node --test scripts/clean-stale-turbopack-cache.test.mjs
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import fs, { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  cleanAllNextCaches,
  prepareNextDev,
  dirSizeBytes,
  cleanStaleTurbopackCache,
  cleanTurbopackCacheForMode,
  parseArgs,
} from "./clean-stale-turbopack-cache.mjs"

test("parseArgs supports full cleanup and rejects unknown options", () => {
  assert.deepEqual(parseArgs([]), { all: false })
  assert.deepEqual(parseArgs(["--all"]), { all: true })
  assert.throws(() => parseArgs(["--unknown"]), /unknown option/i)
})

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), "turbo-cache-"))
}

test("dirSizeBytes sums nested files and returns 0 for a missing dir", () => {
  const root = tmpRoot()
  const cacheDir = join(root, "dev")
  mkdirSync(join(cacheDir, "cache", "turbopack"), { recursive: true })
  writeFileSync(join(cacheDir, "a.sst"), Buffer.alloc(100))
  writeFileSync(join(cacheDir, "cache", "turbopack", "b.sst"), Buffer.alloc(250))

  assert.equal(dirSizeBytes(cacheDir), 350)
  assert.equal(dirSizeBytes(join(root, "does-not-exist")), 0)
  rmSync(root, { recursive: true, force: true })
})

test("purges the cache dir when size exceeds the threshold", () => {
  const root = tmpRoot()
  const cacheDir = join(root, "dev")
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, "big.sst"), Buffer.alloc(500))

  const messages = []
  const result = cleanStaleTurbopackCache({
    cacheDir,
    thresholdBytes: 100,
    log: (m) => messages.push(m),
  })

  assert.equal(result.cleaned, true)
  assert.equal(result.sizeBytes, 500)
  assert.equal(existsSync(cacheDir), false)
  assert.match(messages[0], /purged/)
  rmSync(root, { recursive: true, force: true })
})

test("keeps the cache dir when size is under the threshold", () => {
  const root = tmpRoot()
  const cacheDir = join(root, "dev")
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, "small.sst"), Buffer.alloc(50))

  const messages = []
  const result = cleanStaleTurbopackCache({
    cacheDir,
    thresholdBytes: 1000,
    log: (m) => messages.push(m),
  })

  assert.equal(result.cleaned, false)
  assert.equal(result.sizeBytes, 50)
  assert.equal(existsSync(cacheDir), true)
  assert.match(messages[0], /kept/)
  rmSync(root, { recursive: true, force: true })
})

test("no-op and silent when the cache dir does not exist", () => {
  const root = tmpRoot()
  const messages = []
  const result = cleanStaleTurbopackCache({
    cacheDir: join(root, "dev"),
    thresholdBytes: 100,
    log: (m) => messages.push(m),
  })

  assert.equal(result.cleaned, false)
  assert.equal(result.sizeBytes, 0)
  assert.equal(messages.length, 0)
  rmSync(root, { recursive: true, force: true })
})

test("cache-off mode purges only the Turbopack directory regardless of size", () => {
  const root = tmpRoot()
  const turbopackDir = join(root, ".next", "dev", "cache", "turbopack")
  const siblingDir = join(root, ".next", "dev", "cache", "other")
  mkdirSync(turbopackDir, { recursive: true })
  mkdirSync(siblingDir, { recursive: true })
  writeFileSync(join(turbopackDir, "tiny.sst"), Buffer.alloc(1))
  writeFileSync(join(siblingDir, "keep.bin"), Buffer.alloc(1))

  const result = cleanTurbopackCacheForMode({
    cacheDir: turbopackDir,
    persistentCacheEnabled: false,
    thresholdBytes: 10_000,
    log: () => {},
  })

  assert.equal(result.cleaned, true)
  assert.equal(existsSync(turbopackDir), false)
  assert.equal(existsSync(siblingDir), true)
  rmSync(root, { recursive: true, force: true })
})

test("legacy Webpack dev output is rebuilt as one unit before Turbopack starts", async () => {
  const root = tmpRoot()
  const devDir = join(root, ".next", "dev")
  mkdirSync(join(devDir, "cache", "webpack"), { recursive: true })
  mkdirSync(join(devDir, "cache", "unrelated"), { recursive: true })
  mkdirSync(join(devDir, "static", "chunks"), { recursive: true })
  writeFileSync(join(devDir, "cache", "webpack", "index.pack"), Buffer.alloc(20))
  writeFileSync(join(devDir, "static", "chunks", "legacy.js"), Buffer.alloc(30))

  const result = await prepareNextDev({ root, env: {}, bundler: "turbopack", log: () => {} })

  assert.equal(result.skipped, false)
  assert.equal(existsSync(join(devDir, "cache", "webpack")), false)
  assert.equal(existsSync(join(devDir, "cache", "unrelated")), true)
  assert.equal(existsSync(join(devDir, "static", "chunks", "legacy.js")), false)
  rmSync(root, { recursive: true, force: true })
})

test("current Turbopack dev output is preserved when no Webpack marker exists", async () => {
  const root = tmpRoot()
  const devDir = join(root, ".next", "dev")
  mkdirSync(join(devDir, "static", "chunks"), { recursive: true })
  writeFileSync(join(devDir, "static", "chunks", "current.js"), Buffer.alloc(30))

  const result = await prepareNextDev({ root, env: {}, bundler: "turbopack", log: () => {} })

  assert.equal(result.skipped, false)
  assert.equal(existsSync(join(devDir, "static", "chunks", "current.js")), true)
  rmSync(root, { recursive: true, force: true })
})

test("explicit all-cache cleanup removes dev output and production Webpack cache", async () => {
  const root = tmpRoot()
  const nextDir = join(root, ".next")
  mkdirSync(join(nextDir, "dev"), { recursive: true })
  mkdirSync(join(nextDir, "cache", "webpack"), { recursive: true })
  mkdirSync(join(nextDir, "cache", "swc"), { recursive: true })
  writeFileSync(join(nextDir, "dev", "chunk.js"), Buffer.alloc(20))
  writeFileSync(join(nextDir, "cache", "webpack", "index.pack"), Buffer.alloc(30))
  writeFileSync(join(nextDir, "cache", "swc", "keep"), Buffer.alloc(10))

  const result = await cleanAllNextCaches({ nextDir, log: () => {} })

  assert.deepEqual(result, { cleaned: true, sizeBytes: 50 })
  assert.equal(existsSync(join(nextDir, "dev", "chunk.js")), false)
  assert.equal(existsSync(join(nextDir, "cache", "webpack")), false)
  assert.equal(existsSync(join(nextDir, "cache", "swc", "keep")), true)
  rmSync(root, { recursive: true, force: true })
})

test("a live Next lock protects both dev files and the lock itself", async (t) => {
  await (await import("next/dist/build/swc/index.js")).loadBindings()
  const { Lockfile } = await import("next/dist/build/lockfile.js")
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const devDir = join(root, ".next", "dev")
  const marker = join(devDir, "cache", "webpack", "index.pack.gz")
  mkdirSync(join(devDir, "cache", "webpack"), { recursive: true })
  writeFileSync(marker, "active")
  const retirement = join(devDir, "cache/cognia-retired-Aa0000")
  mkdirSync(retirement)
  writeFileSync(join(retirement, "keep"), "active")
  const lock = Lockfile.tryAcquire(join(devDir, "lock"))
  assert.ok(lock)
  try {
    assert.equal((await prepareNextDev({ root, env: {}, bundler: "turbopack" })).skipped, true)
    assert.equal((await cleanAllNextCaches({ nextDir: join(root, ".next") })).cleaned, false)
    assert.ok(existsSync(marker))
    assert.ok(existsSync(join(retirement, "keep")))
    assert.equal(Lockfile.tryAcquire(join(devDir, "lock")), undefined)
  } finally {
    lock.unlockSync()
  }
})

test("Turbopack reclaims abandoned Webpack retirements only in the selected dev tree", async (t) => {
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const target of [".next", ".next-mobile-dev"]) {
    const cache = join(root, target, "dev/cache")
    mkdirSync(join(cache, "cognia-retired-B3cd90/server"), { recursive: true })
    writeFileSync(join(cache, "cognia-retired-B3cd90/server/chunk.js"), "stale")
    mkdirSync(join(cache, "cognia-retired-unrelated"))
    mkdirSync(join(root, target, "static"))
    writeFileSync(join(root, target, "static/app.js"), "production")
  }
  await prepareNextDev({
    root,
    env: { COGNIA_NEXT_DIST_DIR: ".next-mobile-dev" },
    bundler: "turbopack",
  })
  assert.ok(!existsSync(join(root, ".next-mobile-dev/dev/cache/cognia-retired-B3cd90")))
  assert.ok(existsSync(join(root, ".next/dev/cache/cognia-retired-B3cd90/server/chunk.js")))
  assert.ok(existsSync(join(root, ".next-mobile-dev/static/app.js")))
  assert.ok(existsSync(join(root, ".next-mobile-dev/dev/cache/cognia-retired-unrelated")))
})

test("low-space Webpack startup finishes removing prior output before the next write", async (t) => {
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dev = join(root, ".next/dev")
  mkdirSync(join(dev, "cache/webpack"), { recursive: true })
  writeFileSync(join(dev, "cache/webpack/index.pack"), "warm")
  for (const part of ["server", "static"]) {
    mkdirSync(join(dev, part))
    writeFileSync(join(dev, part, "app.js"), "old")
  }
  t.mock.method(fs, "statfsSync", () => ({ bsize: 4096, bavail: 1 }))
  await prepareNextDev({ root, env: {}, bundler: "webpack" })
  assert.deepEqual(fs.readdirSync(join(dev, "cache")).sort(), ["cognia-session.json", "webpack"])
  assert.ok(existsSync(join(dev, "cache/webpack/index.pack")))
  assert.ok(!existsSync(join(dev, "static")))
  assert.ok(!existsSync(join(dev, "server")))
})

test("switching to Webpack respects cache opt-ins and drops disabled compiler caches", async (t) => {
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cache = join(root, ".next/dev/cache")
  for (const name of ["webpack", "turbopack", "other"]) {
    mkdirSync(join(cache, name), { recursive: true })
    writeFileSync(join(cache, name, "data"), "cache")
  }
  const start = (env) => prepareNextDev({ root, env, bundler: "webpack", log: () => {} })
  await start({ COGNIA_TURBOPACK_CACHE: "1" })
  assert.ok(existsSync(join(cache, "turbopack/data")))
  await start({})
  assert.ok(!existsSync(join(cache, "turbopack")))
  assert.ok(existsSync(join(cache, "webpack/data")))
  await start({ COGNIA_DISABLE_WEBPACK_CACHE: "1" })
  assert.ok(!existsSync(join(cache, "webpack")))
  assert.ok(existsSync(join(cache, "other/data")))
})

test("the recorded cache mode follows the active compiler and explicit Webpack disable", async (t) => {
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cache = join(root, ".next/dev/cache")
  const readMode = async (bundler, env) => {
    await prepareNextDev({ root, env, bundler, log: () => {} })
    return JSON.parse(fs.readFileSync(join(cache, "cognia-session.json"))).persistent
  }
  assert.equal(await readMode("rspack", {}), false)
  assert.equal(await readMode("webpack", {}), false)
  assert.equal(await readMode("webpack", { COGNIA_DEV_CACHE: "1" }), true)
  assert.equal(
    await readMode("webpack", { COGNIA_DEV_CACHE: "1", COGNIA_DISABLE_WEBPACK_CACHE: "1" }),
    false
  )
  mkdirSync(join(cache, "turbopack"))
  writeFileSync(join(cache, "turbopack/data"), "warm")
  assert.equal(await readMode("turbopack", { COGNIA_DEV_CACHE: "1" }), true)
  assert.ok(existsSync(join(cache, "turbopack/data")))
  assert.equal(await readMode("turbopack", { COGNIA_TURBOPACK_CACHE: "1" }), true)
  assert.equal(await readMode("turbopack", {}), false)
})

test("startup never follows a linked dev cache or retires a linked static directory", async (t) => {
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dev = join(root, ".next/dev")
  const external = join(root, "unrelated")
  mkdirSync(dev, { recursive: true })
  mkdirSync(join(external, "turbopack"), { recursive: true })
  writeFileSync(join(external, "turbopack/keep"), "keep")
  fs.symlinkSync(external, join(dev, "cache"), "junction")
  await assert.rejects(prepareNextDev({ root, env: {}, bundler: "turbopack" }), /symbolic link/)
  assert.ok(existsSync(join(external, "turbopack/keep")))
  assert.ok(!existsSync(join(external, "cognia-session.json")))
  fs.unlinkSync(join(dev, "cache"))
  fs.symlinkSync(external, join(dev, "static"), "junction")
  await prepareNextDev({ root, env: {}, bundler: "webpack" })
  assert.ok(fs.lstatSync(join(dev, "static")).isSymbolicLink())
  assert.equal(dirSizeBytes(dev), fs.statSync(join(dev, "cache/cognia-session.json")).size)
})

test("Webpack retires prior server output without discarding its cache, and explicit cleanup covers mobile", async (t) => {
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const nextDir = join(root, ".next-mobile-dev")
  const dev = join(nextDir, "dev")
  const index = join(dev, "cache/webpack/index.pack.gz")
  mkdirSync(join(dev, "cache/webpack"), { recursive: true })
  mkdirSync(join(dev, "server"), { recursive: true })
  writeFileSync(index, "warm")
  writeFileSync(join(dev, "server/old.js"), "obsolete")
  await prepareNextDev({ root, env: { COGNIA_NEXT_DIST_DIR: ".next-mobile-dev", NEXT_PUBLIC_PLATFORM: "mobile" }, bundler: "webpack" })
  assert.ok(existsSync(index))
  assert.ok(!existsSync(join(dev, "server/old.js")))
  assert.ok(!existsSync(join(root, ".next")))
  await cleanAllNextCaches({ nextDir })
  assert.ok(!existsSync(index))
})

test("only a small Rspack retirement with space for both generations can overlap startup", async (t) => {
  const root = tmpRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dev = join(root, ".next/dev")
  const cache = join(dev, "cache")
  const GiB = 1024 ** 3
  let free = 2 * GiB + 4096
  t.mock.method(fs, "statfsSync", () => ({ bsize: 4096, bavail: free / 4096 }))
  for (const size of [64, 8192, 64]) {
    const dir = join(dev, "static")
    mkdirSync(dir, { recursive: true })
    const asset = join(dir, "app.js")
    writeFileSync(asset, "ok")
    fs.truncateSync(asset, size)
    await prepareNextDev({ root, env: {}, bundler: "rspack" })
    assert.equal(existsSync(dir), false)
    const retired = fs.readdirSync(cache).some((name) => name.startsWith("cognia-retired-"))
    assert.equal(retired, free > size + 2 * GiB)
    if (retired) {
      for (let i = 0; i < 100 && fs.readdirSync(cache).length > 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.deepEqual(fs.readdirSync(cache), ["cognia-session.json"])
    }
    if (size > 4096) free = GiB
  }
})
