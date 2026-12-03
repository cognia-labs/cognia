/**
 * Coverage for scripts/ci/report/bundle.mjs.
 *
 * The walk takes injected I/O, so the tree shapes below exercise recursion
 * and classification without writing a fake static export to disk. One test
 * measures a real temp directory to pin that the injected and real paths
 * agree.
 *
 * Run with: node --test scripts/ci/report/bundle.test.mjs
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  diffBundle,
  diffRoutes,
  formatBytes,
  initialAssets,
  measureBundle,
  routeOf,
  sameBuildKind,
  summarizeFiles,
  walk,
} from "./bundle.mjs"

/** Build injectable I/O from a `{ "a/b.js": 10 }` map. */
function fakeIo(tree) {
  const dirent = (name, isDir) => ({ name, isDirectory: () => isDir })
  return {
    readdir(dir) {
      const prefix = dir === "root" ? "" : `${dir.slice("root/".length)}/`
      const seen = new Map()
      for (const path of Object.keys(tree)) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        const [head, ...tail] = rest.split("/")
        if (!seen.has(head)) seen.set(head, dirent(head, tail.length > 0))
      }
      return [...seen.values()]
    },
    stat(full) {
      return { size: tree[full.slice("root/".length)] ?? 0 }
    },
  }
}

const TREE = {
  "index.html": 1000,
  "_next/static/chunks/main.js": 5000,
  "_next/static/chunks/vendor.js": 9000,
  "_next/static/css/app.css": 300,
  "_next/static/media/font.woff2": 700,
}

test("walk recurses and returns repo-relative posix paths, sorted", () => {
  const files = walk("root", fakeIo(TREE))
  assert.deepEqual(
    files.map((f) => f.path),
    [
      "_next/static/chunks/main.js",
      "_next/static/chunks/vendor.js",
      "_next/static/css/app.css",
      "_next/static/media/font.woff2",
      "index.html",
    ]
  )
})

test("summarizeFiles classifies by extension and totals everything", () => {
  const summary = summarizeFiles(walk("root", fakeIo(TREE)))
  assert.equal(summary.totalBytes, 16000)
  assert.equal(summary.fileCount, 5)
  assert.equal(summary.jsBytes, 14000)
  assert.equal(summary.cssBytes, 300)
  assert.equal(summary.htmlBytes, 1000)
})

test("summarizeFiles ranks the largest JS chunks first", () => {
  const summary = summarizeFiles(walk("root", fakeIo(TREE)))
  assert.deepEqual(
    summary.largestChunks.map((c) => c.path),
    ["_next/static/chunks/vendor.js", "_next/static/chunks/main.js"]
  )
  // Non-JS assets never appear in the chunk ranking.
  assert.ok(!summary.largestChunks.some((c) => c.path.endsWith(".css")))
})

test("summarizeFiles handles an empty export without dividing by zero", () => {
  const summary = summarizeFiles([])
  assert.equal(summary.totalBytes, 0)
  assert.equal(summary.fileCount, 0)
  assert.deepEqual(summary.largestChunks, [])
})

test("diffBundle reports deltas and percentages against a base", () => {
  const base = summarizeFiles([{ path: "a.js", bytes: 1000 }])
  const current = summarizeFiles([{ path: "a.js", bytes: 1500 }])
  const diff = diffBundle(current, base)

  assert.equal(diff.hasBase, true)
  const js = diff.metrics.find((m) => m.key === "jsBytes")
  assert.equal(js.from, 1000)
  assert.equal(js.to, 1500)
  assert.equal(js.delta, 500)
  assert.equal(js.percent, 50)
})

test("diffBundle says so when there is no baseline, instead of inventing one", () => {
  const diff = diffBundle(summarizeFiles([{ path: "a.js", bytes: 10 }]), null)
  assert.equal(diff.hasBase, false)
  assert.deepEqual(diff.metrics, [])
})

test("diffBundle leaves percent null when the baseline metric is zero", () => {
  const base = summarizeFiles([{ path: "a.js", bytes: 10 }])
  const current = summarizeFiles([
    { path: "a.js", bytes: 10 },
    { path: "b.css", bytes: 5 },
  ])
  const css = diffBundle(current, base).metrics.find((m) => m.key === "cssBytes")
  assert.equal(css.from, 0)
  assert.equal(css.delta, 5)
  assert.equal(css.percent, null)
})

test("formatBytes scales units and keeps the sign", () => {
  assert.equal(formatBytes(0), "0 B")
  assert.equal(formatBytes(512), "512 B")
  assert.equal(formatBytes(2048), "2.0 KB")
  assert.equal(formatBytes(-1536), "-1.5 KB")
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB")
})

test("measureBundle reads a real directory the same way as the injected walk", () => {
  const root = mkdtempSync(join(tmpdir(), "bundle-"))
  mkdirSync(join(root, "static"), { recursive: true })
  writeFileSync(join(root, "index.html"), "x".repeat(100))
  writeFileSync(join(root, "static", "app.js"), "y".repeat(250))

  const summary = measureBundle(root)
  assert.equal(summary.fileCount, 2)
  assert.equal(summary.totalBytes, 350)
  assert.equal(summary.jsBytes, 250)
  assert.equal(summary.htmlBytes, 100)
  assert.deepEqual(
    summary.largestChunks.map((c) => c.path),
    ["static/app.js"]
  )
})

/** An exported page that declares its build and loads the given assets. */
function exportedPage({ scripts = [], styles = [], identity = WEB_BUILD } = {}) {
  const meta = identity
    ? `<meta name="cognia-build" content="${JSON.stringify(identity).replace(/"/g, "&quot;")}"/>`
    : ""
  return (
    `<!DOCTYPE html><html><head>${meta}` +
    styles
      .map((href) => `<link rel="stylesheet" href="${href}" data-precedence="next"/>`)
      .join("") +
    `<script src="/_next/static/chunks/polyfills-1.js" noModule=""></script>` +
    scripts.map((src) => `<script src="${src}" async=""></script>`).join("") +
    `</head><body></body></html>`
  )
}

const WEB_BUILD = { version: "0.1.0", commit: "abc1234", builtAt: null, variant: "web", e2e: false }

/** Write a synthetic export; `files` maps paths to contents. */
function writeExport(files) {
  const root = mkdtempSync(join(tmpdir(), "bundle-export-"))
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true })
    writeFileSync(join(root, path), contents)
  }
  return root
}

test("routeOf maps exported HTML to the route it serves", () => {
  assert.equal(routeOf("index.html"), "/")
  assert.equal(routeOf("settings.html"), "/settings")
  assert.equal(routeOf("share/view.html"), "/share/view")
  assert.equal(routeOf("docs/index.html"), "/docs")
  assert.equal(routeOf("404.html"), "/404")
})

test("initialAssets lists the build output a modern browser loads first", () => {
  const html = exportedPage({
    scripts: [
      "/_next/static/chunks/a.js",
      "/_next/static/chunks/b.js",
      "/_next/static/chunks/a.js",
    ],
    styles: ["/_next/static/css/app.css"],
  })
  assert.deepEqual(initialAssets(html + '<script src="https://cdn.example/x.js"></script>'), {
    scripts: ["/_next/static/chunks/a.js", "/_next/static/chunks/b.js"],
    styles: ["/_next/static/css/app.css"],
  })
})

test("a real export reports each route's first load, the shared part, the precache and the build", () => {
  const root = writeExport({
    "index.html": exportedPage({
      scripts: ["/_next/static/chunks/shared.js", "/_next/static/chunks/home.js"],
      styles: ["/_next/static/css/app.css"],
    }),
    "status.html": exportedPage({ scripts: ["/_next/static/chunks/shared.js"] }),
    "_next/static/chunks/shared.js": "s".repeat(4000),
    "_next/static/chunks/home.js": "h".repeat(1000),
    "_next/static/css/app.css": "c".repeat(300),
    "offline.html": "offline",
    "sw.js":
      "precacheEntries:[{'revision':'a','url':'/offline.html'},{'revision':null,'url':'/gone.js'}]",
  })
  const measurement = measureBundle(root)
  assert.deepEqual(measurement.build, WEB_BUILD)
  assert.equal(measurement.routes["/"].scripts, 2)
  assert.equal(measurement.routes["/"].jsBytes, 5000)
  assert.equal(measurement.routes["/"].cssBytes, 300)
  assert.ok(measurement.routes["/"].jsGzipBytes > 0)
  assert.ok(measurement.routes["/"].jsGzipBytes < 5000)
  assert.deepEqual(measurement.routes["/"].missing, [])
  assert.equal(measurement.routes["/status"].jsBytes, 4000)
  assert.equal(measurement.shared.scripts, 1)
  assert.equal(measurement.shared.jsBytes, 4000)
  assert.deepEqual(measurement.precache, { present: true, entries: 2, totalBytes: 7, missing: 1 })
})

test("a one-route regression shows even when every total is unchanged", () => {
  // The audit's counterexample: the home page's direct JS grows from 9 KB to
  // 900 KB while file count, sizes and the largest chunks stay identical,
  // because the bytes only moved from a lazy chunk into the entry list.
  const files = {
    "_next/static/chunks/entry.js": "e".repeat(9_000),
    "_next/static/chunks/lazy.js": "l".repeat(891_000),
  }
  const before = measureBundle(
    writeExport({
      ...files,
      "index.html": exportedPage({ scripts: ["/_next/static/chunks/entry.js"] }),
    })
  )
  const after = measureBundle(
    writeExport({
      ...files,
      "index.html": exportedPage({
        scripts: ["/_next/static/chunks/entry.js", "/_next/static/chunks/lazy.js"],
      }),
    })
  )
  const diff = diffBundle(after, before)
  assert.equal(diff.hasBase, true)
  assert.ok(
    diff.metrics
      .filter((m) => m.key !== "htmlBytes" && m.key !== "totalBytes")
      .every((m) => m.delta === 0)
  )
  const home = diff.routes.find((row) => row.route === "/")
  assert.equal(home.status, "changed")
  assert.ok(home.jsGzipBytes.delta > 0)
  assert.equal(after.routes["/"].jsBytes - before.routes["/"].jsBytes, 891_000)
})

test("never diffs two different builds", () => {
  const web = { totalBytes: 1, build: WEB_BUILD, routes: {} }
  const mobile = { totalBytes: 1, build: { ...WEB_BUILD, variant: "mobile" }, routes: {} }
  const e2e = { totalBytes: 1, build: { ...WEB_BUILD, e2e: true }, routes: {} }
  const unnamed = { totalBytes: 1, build: null, routes: {} }
  assert.equal(sameBuildKind(web, { ...web, build: { ...WEB_BUILD, commit: "def5678" } }), true)
  for (const base of [mobile, e2e, unnamed, { totalBytes: 1 }]) {
    const diff = diffBundle(web, base)
    assert.equal(diff.hasBase, false)
    assert.equal(diff.reason, "build-mismatch")
    assert.deepEqual(diff.metrics, [])
  }
})

test("diffRoutes reports added and removed routes and skips unchanged ones", () => {
  const route = (js) => ({ jsGzipBytes: js, cssGzipBytes: 10 })
  const rows = diffRoutes(
    {
      routes: { "/": route(100), "/new": route(50), "/same": route(5) },
      shared: { jsGzipBytes: 80 },
    },
    {
      routes: { "/": route(90), "/gone": route(40), "/same": route(5) },
      shared: { jsGzipBytes: 80 },
    }
  )
  assert.deepEqual(
    rows.map((row) => [row.route, row.status]),
    [
      ["/new", "added"],
      ["/gone", "removed"],
      ["/", "changed"],
    ]
  )
})
