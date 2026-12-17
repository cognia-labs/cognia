#!/usr/bin/env node

import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Command, CommanderError } from "commander"
import { z } from "zod"

import { DEV_OUTPUT_WARNING_GIB, walkOutputFiles } from "../build/clean-stale-turbopack-cache.mjs"

// Match build:footprint's dev scopes, but walk only the requested compiler
// tree. An archived trace must never trigger a scan of its containing folder.
function measureDevOutput(tracePath) {
  const dev = path.dirname(tracePath)
  const next = path.dirname(dev)
  if (
    path.basename(tracePath) !== "trace" ||
    path.basename(dev) !== "dev" ||
    ![".next", ".next-mobile-dev"].includes(path.basename(next)) ||
    !fs.lstatSync(next, { throwIfNoEntry: false })?.isDirectory() ||
    !fs.lstatSync(dev, { throwIfNoEntry: false })?.isDirectory()
  )
    return null
  const scope = () => ({ files: 0, bytes: 0 })
  const result = {
    ...scope(),
    static: scope(),
    server: scope(),
    cache: scope(),
    javaScript: scope(),
    sourceMaps: scope(),
    rspack: scope(),
    webpack: scope(),
    turbopack: scope(),
  }
  function add(group, size) {
    group.files++
    group.bytes += size
  }
  walkOutputFiles(dev, (file, size) => {
    add(result, size)
    if (file.startsWith("cache/")) {
      add(result.cache, size)
      if (file.startsWith("cache/rspack/")) add(result.rspack, size)
      if (file.startsWith("cache/webpack/")) add(result.webpack, size)
      if (file.startsWith("cache/turbopack/")) add(result.turbopack, size)
      return
    }
    if (file.startsWith("static/")) add(result.static, size)
    if (file.startsWith("server/")) add(result.server, size)
    if (file.endsWith(".map")) add(result.sourceMaps, size)
    if (/\.[cm]?js$/.test(file)) add(result.javaScript, size)
  })
  return result
}

export function parseTraceText(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim())
  const events = []

  for (const [index, line] of lines.entries()) {
    try {
      const batch = JSON.parse(line)
      if (Array.isArray(batch)) events.push(...batch)
    } catch (error) {
      // Next appends a batch only after it is complete, but reading while the
      // dev server is writing can still catch a partial final line.
      if (index === lines.length - 1) continue
      throw new Error(`Invalid trace batch on line ${index + 1}`, { cause: error })
    }
  }

  return events
}

function recordDuration(table, name, ms) {
  const row = Object.hasOwn(table, name) ? table[name] : { count: 0, longestMs: 0 }
  row.count++
  row.longestMs = Math.max(row.longestMs, ms)
  Object.defineProperty(table, name, { value: row, enumerable: true, configurable: true })
}

function memoryBytes(value) {
  const bytes = typeof value === "string" && value.trim() ? Number(value) : value
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null
}

export function summarizeSessions(events) {
  const sessions = new Map()

  for (const event of events) {
    if (!event?.traceId || typeof event.name !== "string") continue
    let session = sessions.get(event.traceId)
    if (!session) {
      session = {
        traceId: event.traceId,
        startedAt: Number.POSITIVE_INFINITY,
        startupMs: null,
        cleanMs: null,
        bundler: null,
        webpack: {},
        routes: {},
        moduleBuilds: { rsc: 0, ssr: 0, browser: 0, importHelpers: 0 },
        compileDurationMs: null,
        rssSamples: 0,
        peakRssBytes: null,
        peakHeapBytes: null,
      }
      sessions.set(event.traceId, session)
    }

    if (event.name === "start-dev-server") {
      session.startedAt = Math.min(session.startedAt, event.startTime ?? session.startedAt)
    }
    // A browser module can also compile in SSR, then rebuild on a hot edit.
    // Count the actual compiler work in each layer, including repeated builds.
    // Rspack emits build-module. Webpack also appends the file extension.
    if (event.name === "build-module" || event.name.startsWith("build-module-")) {
      const { layer, name } = event.tags ?? {}
      if (layer === "ssr" || layer === "rsc") session.moduleBuilds[layer]++
      if (layer === "app-pages-browser") {
        session.moduleBuilds.browser++
        if (typeof name === "string" && name.includes("dev-import-loader.mjs?")) {
          session.moduleBuilds.importHelpers++
        }
      }
    }
    if (Number.isFinite(event.duration)) {
      const ms = event.duration / 1_000
      if (event.name === "start-dev-server") session.startupMs = ms
      if (event.name === "clean") session.cleanMs = Math.max(session.cleanMs ?? 0, ms)
      if (event.name === "webpack-compilation") {
        session.bundler = "webpack"
        recordDuration(session.webpack, event.tags?.name ?? "unknown", ms)
      }
      if (event.name === "compile-path") {
        const route = event.tags?.trigger ?? "unknown"
        recordDuration(session.routes, route, ms)
        if (route === "/") session.compileDurationMs = session.routes[route].longestMs
      }
    }
    if (event.name === "memory-usage") {
      const rss = memoryBytes(event.tags?.["memory.rss"])
      const heap = memoryBytes(event.tags?.["memory.heapUsed"])
      if (rss !== null) {
        session.rssSamples++
        session.peakRssBytes = Math.max(session.peakRssBytes ?? 0, rss)
      }
      if (heap !== null) {
        session.peakHeapBytes = Math.max(session.peakHeapBytes ?? 0, heap)
      }
    }
  }

  return [...sessions.values()]
    .filter((session) => Number.isFinite(session.startedAt))
    .sort((left, right) => left.startedAt - right.startedAt)
}

export function buildAnalysisReport({
  tracePath,
  events,
  devOutput = null,
  traceAvailable = true,
  cacheBytes = devOutput?.turbopack?.bytes ?? null,
  bootProfile = null,
  persistentCacheEnabled = null,
  sessionMetadata,
  webpackCacheBytes = devOutput?.webpack?.bytes ?? null,
  browserSnapshot = null,
}) {
  const sessions = summarizeSessions(events)
  const latest = sessions.at(-1)
  let rspackPersistent = null
  let webpackPersistent = null
  if (sessionMetadata && latest && latest.startedAt >= sessionMetadata.startedAt) {
    latest.bundler ??= sessionMetadata.bundler
    latest.target = sessionMetadata.target
    bootProfile = sessionMetadata.bootProfile
    if (latest.bundler === "webpack") webpackPersistent = sessionMetadata.persistent
    else if (latest.bundler === "rspack") rspackPersistent = sessionMetadata.persistent
    else if (latest.bundler === "turbopack") persistentCacheEnabled = sessionMetadata.persistent
  }
  const warnings = []
  if (!traceAvailable) warnings.push("Trace unavailable. Showing current disk usage only.")
  if (devOutput && devOutput.bytes > DEV_OUTPUT_WARNING_GIB * 1024 ** 3) {
    const emitted = devOutput.static.bytes + devOutput.server.bytes
    warnings.push(
      `Development output exceeds ${DEV_OUTPUT_WARNING_GIB} GiB. Static and server files occupy ${gibibytes(emitted)} GiB. Stop the dev server before cleaning its output.`
    )
  }
  return {
    tracePath,
    warnings,
    devOutput,
    rspackCache: { bytes: devOutput?.rspack?.bytes ?? null, persistent: rspackPersistent },
    webpackCache: { bytes: webpackCacheBytes, persistent: webpackPersistent },
    bootProfile,
    turbopackCache: {
      persistent: persistentCacheEnabled,
      bytes: cacheBytes,
    },
    sessions,
    browser: browserSnapshot,
  }
}

function seconds(value) {
  return value === null ? "—" : (value / 1_000).toFixed(1)
}

function gibibytes(value) {
  return value === null ? "—" : (value / 1024 ** 3).toFixed(2)
}

const cliSchema = z.object({
  browserSnapshot: z.string().trim().min(1).optional(),
  json: z.boolean().default(false),
  trace: z.string().trim().min(1).default(".next/dev/trace"),
})

function createProgram() {
  return new Command()
    .name("pnpm dev:analyze")
    .description("Analyze Next.js development output, trace, cache, and optional browser metrics.")
    .configureOutput({ writeErr: () => {} })
    .showHelpAfterError()
    .exitOverride()
    .argument("[trace]", "Next.js development trace path.", ".next/dev/trace")
    .option("--browser-snapshot <path>", "Browser metrics snapshot JSON.")
    .option("--json", "Print the analysis as JSON.")
}

export function parseArgs(argv) {
  const program = createProgram()
  try {
    program.parse(argv, { from: "user" })
  } catch (error) {
    if (error instanceof CommanderError && error.code === "commander.helpDisplayed") return null
    throw error
  }
  return cliSchema.parse({ ...program.opts(), trace: program.args[0] })
}

function main(argv) {
  const options = parseArgs(argv)
  if (!options) return
  const tracePath = path.resolve(options.trace)
  const browserSnapshotPath = options.browserSnapshot ? path.resolve(options.browserSnapshot) : null

  const devOutput = measureDevOutput(tracePath)
  const traceAvailable = fs.existsSync(tracePath)
  if (!traceAvailable && !devOutput?.files) {
    console.error(`Next dev trace not found: ${tracePath}`)
    console.error("Run pnpm dev, request the route you want to measure, then retry.")
    process.exitCode = 1
    return
  }

  if (browserSnapshotPath && !fs.existsSync(browserSnapshotPath)) {
    console.error(`Browser snapshot not found: ${browserSnapshotPath}`)
    process.exitCode = 1
    return
  }
  const browserSnapshot = browserSnapshotPath
    ? JSON.parse(fs.readFileSync(browserSnapshotPath, "utf8"))
    : null
  const cache = path.join(path.dirname(tracePath), "cache")
  const metadata = path.join(cache, "cognia-session.json")
  const hasMetadata =
    devOutput &&
    fs.lstatSync(cache, { throwIfNoEntry: false })?.isDirectory() &&
    fs.lstatSync(metadata, { throwIfNoEntry: false })?.isFile()
  const report = buildAnalysisReport({
    tracePath,
    devOutput,
    traceAvailable,
    events: traceAvailable ? parseTraceText(fs.readFileSync(tracePath, "utf8")) : [],
    sessionMetadata: hasMetadata ? JSON.parse(fs.readFileSync(metadata, "utf8")) : null,
    browserSnapshot,
  })
  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log(`Next dev trace: ${tracePath}`)
  for (const warning of report.warnings) console.warn(`[dev-analyze] ${warning}`)
  if (devOutput) {
    const size = ({ bytes, files }) => `${gibibytes(bytes)} GiB (${files} files)`
    console.log(
      `Current dev output ${size(devOutput)} | static ${size(devOutput.static)} | server ${size(devOutput.server)} | cache ${size(devOutput.cache)}`
    )
    console.log(
      `Within non-cache files: JS ${size(devOutput.javaScript)} | external source maps ${size(devOutput.sourceMaps)}. JS includes inline source maps.`
    )
  }
  console.log(
    `Latest boot ${report.bootProfile ?? "unknown"} | Current cache (GiB) Rspack ${gibibytes(report.rspackCache.bytes)}, Webpack ${gibibytes(report.webpackCache.bytes)}, Turbopack ${gibibytes(report.turbopackCache.bytes)}`
  )
  console.log("Trace samples can miss startup peaks. RSS includes native memory. Heap covers JS.")
  console.table(
    report.sessions.slice(-8).map((session) => ({
      trace: session.traceId.slice(0, 8),
      bundler: session.bundler ?? "unknown",
      "startup (s)": seconds(session.startupMs),
      "clean (s)": seconds(session.cleanMs),
      "server webpack (s)": seconds(session.webpack.server?.longestMs ?? null),
      "root compile (s)": seconds(session.compileDurationMs),
      "RSC builds": session.moduleBuilds.rsc,
      "SSR builds": session.moduleBuilds.ssr,
      "browser builds": session.moduleBuilds.browser,
      "of which import helpers": session.moduleBuilds.importHelpers,
      "RSS samples": session.rssSamples,
      "max sampled RSS (GiB)": gibibytes(session.peakRssBytes),
      "max sampled heap (GiB)": gibibytes(session.peakHeapBytes),
    }))
  )
  if (report.browser) {
    console.log(
      `Browser heap: ${gibibytes(report.browser.browserHeapBytes ?? null)} GiB; decoded JS: ${gibibytes(report.browser.decodedJsBytes ?? null)} GiB`
    )
    console.log(`Database versions: ${JSON.stringify(report.browser.databaseVersions ?? {})}`)
    console.log(`Boot capabilities: ${(report.browser.capabilities ?? []).join(", ") || "—"}`)
  } else {
    console.log(
      "Optional: pass --browser-snapshot <json> to include browser heap, decoded JS, database versions, and boot capabilities."
    )
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(`[dev-analyze] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
