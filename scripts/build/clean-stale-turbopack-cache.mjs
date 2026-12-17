#!/usr/bin/env node
// The compiler and cleanup must contend for the very same native lock.
// A stale lock *file* after an unclean shutdown does not imply a live owner.
import { rm } from "node:fs/promises"
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { resolve, join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { Command, CommanderError } from "commander"
import { z } from "zod"

const BYTES_PER_GB = 1024 ** 3
export const DEV_OUTPUT_WARNING_GIB = 8

const stat = (file) => lstatSync(file, { throwIfNoEntry: false })

function rejectLinks(...paths) {
  for (const file of paths) {
    if (stat(file)?.isSymbolicLink()) throw new Error(`Refusing Next output symbolic link: ${file}`)
  }
}

// Trace analysis can race HMR or a previous generation being unlinked. Do not
// follow directory links, and skip files which vanished during the walk.
export function walkOutputFiles(directory, visit, prefix = "") {
  if (!stat(directory)?.isDirectory()) return
  let names
  try {
    names = readdirSync(directory)
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return
    throw error
  }
  for (const name of names) {
    const file = join(directory, name)
    const info = stat(file)
    if (info?.isDirectory()) walkOutputFiles(file, visit, prefix + name + "/")
    else if (info?.isFile()) visit(prefix + name, info.size)
  }
}

/** Recursively sum the byte size of every file under `dir`. Missing dir → 0. */
export function dirSizeBytes(dir) {
  let total = 0
  walkOutputFiles(dir, (_, size) => {
    total += size
  })
  return total
}

/**
 * Purge `cacheDir` when its on-disk size exceeds `thresholdBytes`.
 * Returns `{ cleaned, sizeBytes }`; never throws on a missing directory.
 */
export function cleanStaleTurbopackCache({
  cacheDir,
  thresholdBytes,
  log = console.log,
  label = ".next/dev",
}) {
  const sizeBytes = dirSizeBytes(cacheDir)
  const gb = (sizeBytes / BYTES_PER_GB).toFixed(1)
  const thresholdGb = (thresholdBytes / BYTES_PER_GB).toFixed(1)
  if (sizeBytes > thresholdBytes) {
    rmSync(cacheDir, { recursive: true, force: true })
    log(`[clean-cache] ${label} was ${gb} GB (> ${thresholdGb} GB threshold) — purged.`)
    return { cleaned: true, sizeBytes }
  }
  if (sizeBytes > 0) {
    log(`[clean-cache] ${label} is ${gb} GB (under ${thresholdGb} GB threshold) — kept.`)
  }
  return { cleaned: false, sizeBytes }
}

/** Apply the cache cleanup policy for either default cache-off or opt-in cached mode. */
export function cleanTurbopackCacheForMode({
  cacheDir,
  persistentCacheEnabled,
  thresholdBytes,
  log = console.log,
}) {
  if (persistentCacheEnabled) {
    return cleanStaleTurbopackCache({
      cacheDir,
      thresholdBytes,
      log,
      label: ".next/dev/cache/turbopack",
    })
  }

  const sizeBytes = dirSizeBytes(cacheDir)
  if (stat(cacheDir)?.isDirectory()) {
    rmSync(cacheDir, { recursive: true, force: true })
    log("[clean-cache] persistent Turbopack cache is disabled — purged .next/dev/cache/turbopack.")
    return { cleaned: true, sizeBytes }
  }
  return { cleaned: false, sizeBytes }
}

async function withNextLock(dir, operation, log) {
  rejectLinks(dir, join(dir, "lock"))
  const { loadBindings } = await import("next/dist/build/swc/index.js")
  const { Lockfile } = await import("next/dist/build/lockfile.js")
  const bindings = await loadBindings()
  const lock = !bindings.isWasm && Lockfile.tryAcquire(join(dir, "lock"))
  if (!lock) {
    log(`[clean-cache] Skipping ${dir} because the Next lock is unavailable.`)
    return { cleaned: false, sizeBytes: 0, skipped: true }
  }
  try {
    return operation()
  } finally {
    lock.unlockSync()
  }
}

function removeOutputs(dir, keep, log) {
  let sizeBytes = 0
  let cleaned = false
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (keep.has(entry.name) || entry.isSymbolicLink()) continue
    const item = join(dir, entry.name)
    sizeBytes += entry.isDirectory() ? dirSizeBytes(item) : (stat(item)?.size ?? 0)
    rmSync(item, { recursive: true, force: true })
    cleaned = true
  }
  if (cleaned) log(`[clean-cache] Removed ${sizeBytes} bytes under ${dir}.`)
  return { cleaned, sizeBytes }
}

// Webpack and Rspack discard these outputs. Avoid a second recursive size scan
// on startup. On a tight volume reclaim the space before another compile.
function retireDevOutputs(devDir, cache, bundler) {
  const old = ["static", "server"].filter((name) => stat(join(devDir, name))?.isDirectory())
  if (!old.length) return
  const { bavail, bsize } = fs.statfsSync(devDir)
  const retired = mkdtempSync(join(cache, "cognia-retired-"))
  for (const name of old) renameSync(join(devDir, name), join(retired, name))
  const free = bavail * bsize
  // A small browser rebuild can overlap cleanup even below the diagnostic
  // warning threshold. Require room for another copy plus 2 GiB headroom.
  // Measure the old tree only when it can change the decision.
  const overlap =
    free >= DEV_OUTPUT_WARNING_GIB * BYTES_PER_GB ||
    (bundler === "rspack" && free > 2 * BYTES_PER_GB && free - 2 * BYTES_PER_GB > dirSizeBytes(retired))
  if (!overlap) {
    rmSync(retired, { recursive: true, force: true })
  } else {
    void rm(retired, { recursive: true, force: true }).catch((error) => console.warn(error.message))
  }
}

export async function prepareNextDev({ root, env, bundler, log = console.log }) {
  const turbo = bundler === "turbopack"
  const output = env.COGNIA_NEXT_DIST_DIR ?? ".next"
  if (![".next", ".next-mobile-dev"].includes(output)) throw new Error("Invalid Next dev directory")
  const nextDir = join(root, output)
  const devDir = join(nextDir, "dev")
  const cache = join(devDir, "cache")
  const session = join(cache, "cognia-session.json")
  rejectLinks(nextDir, devDir)
  mkdirSync(devDir, { recursive: true })
  return withNextLock(devDir, () => {
    rejectLinks(cache, session)
    mkdirSync(cache, { recursive: true })
    // Next preserves cache/ even after an interrupted background deletion.
    // Drain any previous generation before starting another one, in either mode.
    for (const entry of readdirSync(cache, { withFileTypes: true })) {
      if (entry.isDirectory() && /^cognia-retired-[a-zA-Z0-9]{6}$/.test(entry.name)) {
        rmSync(join(cache, entry.name), { recursive: true, force: true })
      }
    }
    const webpackCache = join(cache, "webpack")
    const hasWebpackCache = stat(webpackCache)?.isDirectory()
    const webpackDisabled = env.COGNIA_DISABLE_WEBPACK_CACHE === "1"
    const cacheRequested = env.COGNIA_DEV_CACHE === "1"
    const persistentTurbo = env.COGNIA_TURBOPACK_CACHE === "1" || (turbo && cacheRequested)
    if (!turbo || hasWebpackCache) retireDevOutputs(devDir, cache, bundler)
    if (hasWebpackCache && (turbo || webpackDisabled)) {
      rmSync(webpackCache, { recursive: true, force: true })
    }
    cleanTurbopackCacheForMode({
      cacheDir: join(cache, "turbopack"),
      persistentCacheEnabled: persistentTurbo,
      thresholdBytes: Number(env.TURBOPACK_CACHE_MAX_GB ?? 10) * BYTES_PER_GB,
      log,
    })
    writeFileSync(
      session,
      JSON.stringify({
        startedAt: Date.now(),
        bundler,
        target:
          env.NEXT_PUBLIC_PLATFORM === "mobile" ? "mobile" : env.TAURI_ENV_PLATFORM ? "desktop" : "web",
        bootProfile: env.NEXT_PUBLIC_COGNIA_BOOT_PROFILE === "eager" ? "eager" : "main",
        persistent: turbo ? persistentTurbo : bundler === "webpack" && cacheRequested && !webpackDisabled,
      })
    )
    return { skipped: false }
  }, log)
}

export async function cleanAllNextCaches({ nextDir, log = console.log }) {
  const dev = join(nextDir, "dev")
  const prod = join(nextDir, "cache", "webpack")
  rejectLinks(nextDir, dev, join(nextDir, "cache"), prod)
  const result = existsSync(dev)
    ? await withNextLock(dev, () => removeOutputs(dev, new Set(["lock"]), log), log)
    : { cleaned: false, sizeBytes: 0 }
  if (!existsSync(prod)) return result
  const production = await withNextLock(nextDir, () => {
    const sizeBytes = dirSizeBytes(prod)
    rmSync(prod, { recursive: true, force: true })
    return { cleaned: true, sizeBytes }
  }, log)
  return {
    cleaned: result.cleaned || production.cleaned,
    sizeBytes: result.sizeBytes + production.sizeBytes,
  }
}

const __filename = fileURLToPath(import.meta.url)
const isDirectRun = process.argv[1] && resolve(process.argv[1]) === __filename

const cliSchema = z.object({ all: z.boolean().default(false) })

function createProgram() {
  return new Command()
    .name("pnpm clean:cache")
    .description("Apply Cognia's bounded Next.js cache cleanup policy.")
    .configureOutput({ writeErr: () => {} })
    .showHelpAfterError()
    .exitOverride()
    .option("--all", "Remove all development output and the production Webpack cache.")
}

export function parseArgs(argv) {
  const program = createProgram()
  try {
    program.parse(argv, { from: "user" })
  } catch (error) {
    if (error instanceof CommanderError && error.code === "commander.helpDisplayed") return null
    throw error
  }
  return cliSchema.parse(program.opts())
}

if (isDirectRun) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (!options) process.exit(0)
    const repoRoot = resolve(dirname(__filename), "..", "..")
    if (options.all) {
      for (const output of [".next", ".next-mobile-dev"]) {
        await cleanAllNextCaches({ nextDir: join(repoRoot, output) })
      }
    } else {
      await prepareNextDev({ root: repoRoot, env: process.env, bundler: "turbopack" })
    }
  } catch (error) {
    console.error(`[clean-cache] ${error.message}`)
    process.exitCode = 1
  }
}
