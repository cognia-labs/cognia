import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { buildAnalysisReport, parseArgs } from "./analyze-next-trace.mjs"

test("parseArgs uses documented defaults and validates options", () => {
  assert.deepEqual(parseArgs([]), {
    json: false,
    trace: ".next/dev/trace",
  })
  assert.deepEqual(parseArgs(["trace.ndjson", "--browser-snapshot", "browser.json", "--json"]), {
    browserSnapshot: "browser.json",
    json: true,
    trace: "trace.ndjson",
  })
  assert.throws(() => parseArgs(["--unknown"]), /unknown option/i)
})

test("counts build events by layer, including repeated rebuilds and browser import helpers", () => {
  const events = [
    { name: "start-dev-server", startTime: 1 },
    { name: "build-module", tags: { layer: "rsc" } },
    { name: "build-module", tags: { layer: "ssr" } },
    { name: "build-module", tags: { layer: "ssr" } },
    { name: "build-module", tags: { layer: "app-pages-browser", name: "page.tsx" } },
    {
      name: "build-module",
      tags: { layer: "app-pages-browser", name: "dev-import-loader.mjs?abc!entry.ts" },
    },
    { name: "build-module", tags: { layer: "pages-dir-browser" } },
  ].map((event) => ({ ...event, traceId: "dev" }))
  const report = buildAnalysisReport({ tracePath: "trace", events })
  assert.deepEqual(report.sessions[0].moduleBuilds, {
    rsc: 1,
    ssr: 2,
    browser: 2,
    importHelpers: 1,
  })
})

test("counts Webpack extension-specific builds and reports how sparse the RSS samples are", () => {
  const events = [
    { name: "start-dev-server", startTime: 1 },
    { name: "build-module-ts", tags: { layer: "rsc" } },
    { name: "build-module-tsx", tags: { layer: "ssr" } },
    { name: "build-module-mjs", tags: { layer: "app-pages-browser" } },
    { name: "build-module-js", tags: { layer: "app-pages-browser" } },
    { name: "rebuild-module-js", tags: { layer: "app-pages-browser" } },
    { name: "memory-usage", tags: { "memory.rss": "8192" } },
    { name: "memory-usage", tags: { "memory.heapUsed": "2048" } },
    { name: "memory-usage", tags: { "memory.rss": "4096" } },
  ].map((event) => ({ ...event, traceId: "desktop" }))
  const [session] = buildAnalysisReport({ tracePath: "trace", events }).sessions
  assert.deepEqual(session.moduleBuilds, { rsc: 1, ssr: 1, browser: 2, importHelpers: 0 })
  assert.equal(session.rssSamples, 2)
  assert.equal(session.peakRssBytes, 8192)
})

test("ignores malformed event names and missing measurements in archived traces", () => {
  const events = [
    { name: "start-dev-server", startTime: 1 },
    { name: 7 },
    ...[null, "", " ", false, -1].map((value) => ({
      name: "memory-usage",
      tags: { "memory.rss": value, "memory.heapUsed": value },
    })),
  ].map((event) => ({ ...event, traceId: "archived" }))
  const [session] = buildAnalysisReport({ tracePath: "trace", events }).sessions
  assert.equal(session.rssSamples, 0)
  assert.equal(session.peakRssBytes, null)
  assert.equal(session.peakHeapBytes, null)
})

test("buildAnalysisReport combines compiler, cache, browser, database, and boot metrics", () => {
  const report = buildAnalysisReport({
    tracePath: "/repo/.next/dev/trace",
    cacheBytes: 1024,
    bootProfile: "main",
    persistentCacheEnabled: false,
    events: [
      { traceId: "trace-1", name: "start-dev-server", startTime: 1 },
      {
        traceId: "trace-1",
        name: "memory-usage",
        tags: { "memory.rss": "2048", "memory.heapUsed": "512" },
      },
    ],
    browserSnapshot: {
      browserHeapBytes: 256,
      decodedJsBytes: 128,
      databaseVersions: { cognia: 144 },
      capabilities: ["core-chat"],
    },
  })

  assert.equal(report.bootProfile, "main")
  assert.equal(report.turbopackCache.persistent, false)
  assert.equal(report.turbopackCache.bytes, 1024)
  assert.equal(report.sessions[0].peakRssBytes, 2048)
  assert.deepEqual(report.browser?.databaseVersions, { cognia: 144 })
  assert.deepEqual(report.browser?.capabilities, ["core-chat"])
})

test("Webpack clean, compiler and route durations are distinct from root compilation", () => {
  const events = [
    { name: "start-dev-server", startTime: 400, duration: 95_087_159 },
    { name: "clean", duration: 93_071_669 },
    { name: "webpack-compilation", duration: 69_582_000, tags: { name: "server" } },
    { name: "webpack-compilation", duration: 1000, tags: { name: "server" } },
    { name: "compile-path", duration: 2000, tags: { trigger: "/settings" } },
  ].map((e) => ({ ...e, traceId: "mobile" }))
  const {
    sessions: [session],
  } = buildAnalysisReport({ events, tracePath: ".next-mobile-dev/dev/trace" })
  assert.equal(session.startupMs, 95087.159)
  assert.equal(session.cleanMs, 93071.669)
  assert.equal(session.bundler, "webpack")
  assert.deepEqual(session.webpack.server, { count: 2, longestMs: 69582 })
  assert.equal(session.routes["/settings"].longestMs, 2)
  assert.equal(session.peakRssBytes, null)
  assert.equal(session.rssSamples, 0)
  assert.equal(session.compileDurationMs, null)
})

const analyzer = fileURLToPath(new URL("./analyze-next-trace.mjs", import.meta.url))

test("dev:analyze reports only the selected development tree, even before trace flush", (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "next-analysis-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dev = path.join(root, ".next-mobile-dev/dev")
  const write = (relative, text) => {
    const file = path.join(dev, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  write("../static/prod.js", "production")
  write("../../.next/dev/static/web.js", "web")
  write("static/chunks/client.js", "123")
  write("static/chunks/client.js.map", "4567")
  write("server/chunks/ssr/server.mjs", "ab")
  write("server/chunks/ssr/server.mjs.map", "cde")
  write("cache/webpack/index.pack", "abcde")
  write("cache/turbopack/data.sst", "123456")
  write("cache/rspack/index", "1234")
  write("cache/misc.js", "7")
  fs.symlinkSync(path.join(root, ".next"), path.join(dev, "static/link"), "junction")
  const trace = path.join(dev, "trace")
  const run = (...args) =>
    spawnSync(process.execPath, [analyzer, trace, ...args], { encoding: "utf8" })
  const initial = run("--json")
  assert.equal(initial.status, 0, initial.stderr)
  const report = JSON.parse(initial.stdout)
  assert.deepEqual(report.sessions, [])
  assert.match(report.warnings.join(" "), /trace/i)
  assert.equal(report.devOutput.bytes, 28)
  assert.equal(report.devOutput.files, 8)
  assert.equal(report.devOutput.static.bytes, 7)
  assert.equal(report.devOutput.server.bytes, 5)
  assert.equal(report.devOutput.javaScript.bytes, 5)
  assert.equal(report.devOutput.sourceMaps.bytes, 7)
  assert.equal(report.devOutput.cache.bytes, 16)
  assert.equal(report.turbopackCache.bytes, 6)
  assert.equal(report.webpackCache.bytes, 5)
  assert.equal(report.rspackCache.bytes, 4)
  write("trace", "[]")
  const text = run()
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /static.*server/i)
  assert.match(text.stdout, /JS.*source maps/i)
  assert.match(text.stdout, /JS includes inline source maps/i)
  assert.equal(JSON.parse(run("--json").stdout).devOutput.bytes, 30)
})

test("disk warning catches large emitted output with zero persistent cache", () => {
  const limit = 8 * 1024 ** 3
  const report = (bytes) =>
    buildAnalysisReport({
      tracePath: ".next/dev/trace",
      events: [],
      cacheBytes: 0,
      webpackCacheBytes: 0,
      devOutput: { bytes, static: { bytes: bytes / 2 }, server: { bytes: bytes / 2 } },
    })
  assert.deepEqual(report(limit).warnings, [])
  assert.match(report(limit + 1).warnings.join(" "), /8 GiB/)
})

test("cached Webpack metadata is associated with the compiler that produced the trace", () => {
  const report = buildAnalysisReport({
    tracePath: ".next/dev/trace",
    events: [{ traceId: "web", name: "start-dev-server", startTime: 20 }],
    sessionMetadata: { bundler: "webpack", persistent: true, startedAt: 10 },
  })
  assert.equal(report.webpackCache.persistent, true)
  assert.equal(report.turbopackCache.persistent, null)
})

test("an Rspack launch reports only its own persistent cache policy", () => {
  const report = buildAnalysisReport({
    events: [{ traceId: "web", name: "start-dev-server", startTime: 20 }],
    sessionMetadata: { bundler: "rspack", persistent: false, startedAt: 10 },
    devOutput: { rspack: { bytes: 12 } },
  })
  assert.equal(report.sessions[0].bundler, "rspack")
  assert.deepEqual(report.rspackCache, { bytes: 12, persistent: false })
  assert.equal(report.webpackCache.persistent, null)
  assert.equal(report.turbopackCache.persistent, null)
})

test("an archived trace does not trigger a crawl of an unrelated checkout", (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "next-archive-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const trace = path.join(root, "example.ndjson")
  fs.writeFileSync(trace, "[]")
  fs.mkdirSync(path.join(root, "static"))
  fs.writeFileSync(path.join(root, "static/logo.js"), "unrelated")
  const result = spawnSync(process.execPath, [analyzer, trace, "--json"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).devOutput, null)
})
