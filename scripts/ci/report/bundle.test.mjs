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
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import {
  calibrateBudgets,
  checkBudgets,
  DEFAULT_BUDGETS_FILE,
  diffBundle,
  diffRoutes,
  formatBytes,
  initialAssets,
  inlineFlightBytes,
  measureBundle,
  parseBudgets,
  parseCliArgs,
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

test("plugin CommonJS belongs to export JS and is attributable separately", () => {
  const plugin = { path: "_cognia/builtin-plugins/code/main.cjs", bytes: 45 }
  const summary = summarizeFiles([plugin, { path: "app.js", bytes: 12 }])
  assert.equal(summary.jsBytes, 57)
  assert.equal(summary.pluginJsBytes, 45)
  assert.deepEqual(summary.largestChunks[0], plugin)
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
  assert.deepEqual(measurement.precache, {
    present: true,
    entries: 2,
    totalBytes: 7,
    missing: 1,
    invalid: 5,
  })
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
  const composeWeb = { totalBytes: 1, build: { ...WEB_BUILD, sameOriginHost: true }, routes: {} }
  const unnamed = { totalBytes: 1, build: null, routes: {} }
  assert.equal(sameBuildKind(web, { ...web, build: { ...WEB_BUILD, commit: "def5678" } }), true)
  for (const base of [mobile, e2e, composeWeb, unnamed, { totalBytes: 1 }]) {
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

/** A Flight push as Next writes it: JSON with `<`, `>` and `&` escaped. */
function flightPush(entry) {
  const json = JSON.stringify(entry)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
  return `<script>self.__next_f.push(${json})</script>`
}

test("inlineFlightBytes decodes every data and binary chunk, nothing else", () => {
  const data = 'a:I["chunks/x.js"],"])</b>&é' // brackets, parens, a tag, multibyte text
  const binary = Buffer.from([0, 1, 2, 250, 251])
  const html =
    `<script>(self.__next_f=self.__next_f||[]).push([0]);self.__next_f.push([2,"form"])</script>` +
    flightPush([1, data]) +
    flightPush([3, binary.toString("base64")]) +
    flightPush([1, "b"])
  assert.equal(inlineFlightBytes(html), Buffer.byteLength(data, "utf8") + binary.length + 1)
})

test("inlineFlightBytes is zero for a page with no inline payload or a malformed one", () => {
  assert.equal(inlineFlightBytes("<html><body>static</body></html>"), 0)
  assert.equal(inlineFlightBytes('<script>self.__next_f.push([1,"unterminated</script>'), 0)
})

test("a real export records each route's inline Flight payload", () => {
  const root = writeExport({
    "share/view.html": exportedPage({ scripts: ["/_next/static/chunks/shared.js"] }).replace(
      "</body>",
      `${flightPush([1, "x".repeat(120)])}</body>`
    ),
    "_next/static/chunks/shared.js": "s".repeat(10),
  })
  assert.equal(measureBundle(root).routes["/share/view"].inlineFlightBytes, 120)
})

const BUDGETS = {
  mode: "warn",
  build: { variant: "web", e2e: false },
  routes: {
    "/share/view": { jsGzipBytes: 1000, inlineFlightBytes: null },
    "/status": { jsGzipBytes: 500 },
    "/gone": { cssGzipBytes: 10 },
  },
  precache: { entries: 3, totalBytes: null },
}

const MEASURED = {
  build: WEB_BUILD,
  routes: {
    "/share/view": { jsGzipBytes: 900, inlineFlightBytes: 4000 },
    "/status": { jsGzipBytes: 800 },
    "/settings": { jsGzipBytes: 9_000_000 },
  },
  precache: { present: true, entries: 4, totalBytes: 100 },
}

test("checkBudgets judges each budgeted metric and never an uncalibrated one", () => {
  const result = checkBudgets(MEASURED, parseBudgets(BUDGETS))
  const status = Object.fromEntries(result.rows.map((row) => [`${row.scope} ${row.metric}`, row]))
  assert.equal(status["/share/view jsGzipBytes"].status, "ok")
  assert.deepEqual(status["/share/view inlineFlightBytes"], {
    scope: "/share/view",
    metric: "inlineFlightBytes",
    limit: null,
    actual: 4000,
    status: "uncalibrated",
  })
  assert.equal(status["/status jsGzipBytes"].status, "over")
  assert.equal(status["/status jsGzipBytes"].actual, 800)
  // A budgeted route the export no longer has is a breach, so the budget
  // cannot go stale quietly.
  assert.deepEqual(status["/gone null"], {
    scope: "/gone",
    metric: null,
    limit: null,
    actual: null,
    status: "missing",
  })
  assert.equal(status["precache entries"].status, "over")
  assert.equal(status["precache totalBytes"].status, "uncalibrated")
  // Routes the budgets do not name are measured, not judged.
  assert.equal(
    result.rows.some((row) => row.scope === "/settings"),
    false
  )
  assert.equal(result.breaches, 3)
  assert.equal(result.uncalibrated, 2)
  assert.equal(result.mode, "warn")
})

test("checkBudgets checks nothing on another kind of build", () => {
  for (const build of [{ ...WEB_BUILD, variant: "mobile" }, { ...WEB_BUILD, e2e: true }, null]) {
    const result = checkBudgets({ ...MEASURED, build }, parseBudgets(BUDGETS))
    assert.equal(result.skipped, "build-mismatch")
    assert.deepEqual(result.rows, [])
    assert.equal(result.breaches, 0)
  }
})

test("checkBudgets reports a budgeted precache the export does not have", () => {
  const result = checkBudgets(
    { ...MEASURED, precache: { present: false } },
    parseBudgets({ ...BUDGETS, routes: {} })
  )
  assert.deepEqual(
    result.rows.map((row) => [row.scope, row.status]),
    [["precache", "missing"]]
  )
  assert.equal(result.breaches, 1)
})

test("parseBudgets refuses what would silently disable a budget", () => {
  const composeBudgets = parseBudgets({
    ...BUDGETS,
    build: { variant: "web", e2e: false, sameOriginHost: true },
  })
  assert.equal(composeBudgets.build.sameOriginHost, true)
  const composeChecked = checkBudgets(
    { ...MEASURED, build: { ...WEB_BUILD, sameOriginHost: true } },
    composeBudgets
  )
  assert.equal(composeChecked.skipped, undefined)

  const bad = [
    [{ ...BUDGETS, mode: "strict" }, /mode/],
    [{ ...BUDGETS, build: { variant: "web" } }, /build/],
    [
      { ...BUDGETS, build: { variant: "web", e2e: false, sameOriginHost: "yes" } },
      /sameOriginHost/,
    ],
    [{ ...BUDGETS, routes: { "/x": { jsGzip: 1 } } }, /unknown metric "jsGzip"/],
    [{ ...BUDGETS, routes: { "/x": { jsGzipBytes: -1 } } }, /non-negative integer or null/],
    [{ ...BUDGETS, routes: { "/x": { jsGzipBytes: 1.5 } } }, /non-negative integer or null/],
    [{ ...BUDGETS, routes: { x: {} } }, /must start with/],
    [{ ...BUDGETS, precache: { bytes: 1 } }, /unknown metric "bytes"/],
  ]
  for (const [raw, message] of bad) assert.throws(() => parseBudgets(raw), message)
})

test("parseCliArgs keeps the positional root and output and takes --budgets anywhere", () => {
  assert.deepEqual(parseCliArgs([]), {
    root: "out",
    outFile: "bundle-size.json",
    budgets: DEFAULT_BUDGETS_FILE,
  })
  assert.deepEqual(parseCliArgs(["--budgets", "b.json", "dist", "m.json"]), {
    root: "dist",
    outFile: "m.json",
    budgets: "b.json",
  })
})

test("the committed budgets cover the build CI measures and every public route", () => {
  const budgets = parseBudgets(JSON.parse(readFileSync(DEFAULT_BUDGETS_FILE, "utf8")))
  // CI measures `pnpm build` (.github/workflows/test.yml), the web build.
  assert.deepEqual(budgets.build, { variant: "web", e2e: false, sameOriginHost: false })
  assert.ok(budgets.mode === "warn" || budgets.mode === "enforce")
  const repo = join(DEFAULT_BUDGETS_FILE, "..", "..", "..", "..")
  const publicRoot = join(repo, "app", "(public)")
  const pages = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(dir, entry.name))
      else if (entry.name === "page.tsx") pages.push(dir)
    }
  }
  visit(publicRoot)
  assert.ok(pages.length >= 4)
  for (const dir of pages) {
    const route = `/${relative(publicRoot, dir).split("\\").join("/")}`
    assert.ok(budgets.routes[route], `public route ${route} has no budget`)
  }
})

test("missing assets and missing measurements cannot pass as zero-byte savings", () => {
  const result = checkBudgets(
    {
      ...MEASURED,
      routes: { "/status": { jsGzipBytes: 0, missing: ["gone.js"] }, "/share/view": {} },
      precache: { ...MEASURED.precache, missing: 1 },
    },
    parseBudgets(BUDGETS)
  )
  assert.ok(result.rows.every((row) => row.status === "missing"))
  assert.equal(result.breaches, 4)
})

test("both shipping web builds evaluate all 23 numeric budgets", () => {
  const raw = JSON.parse(readFileSync(DEFAULT_BUDGETS_FILE, "utf8"))
  for (const sameOriginHost of [true, false]) {
    const build = { ...WEB_BUILD, sameOriginHost }
    const limits = parseBudgets(raw, build)
    const report = checkBudgets(
      {
        build,
        routes: hydratedRoutes(limits.routes),
        precache: { present: true, ...limits.precache },
      },
      limits
    )
    assert.equal(report.rows.length, 23)
    assert.ok(report.rows.every((row) => row.status === "ok" && Number.isInteger(row.limit)))
  }
})

function hydratedRoutes(routes) {
  return Object.fromEntries(
    Object.entries(routes).map(([route, metrics]) => [
      route,
      { ...metrics, scripts: 1, jsBytes: 100 },
    ])
  )
}

test("a CSS-only or empty-script export cannot pass a hydrated route budget", () => {
  const raw = JSON.parse(readFileSync(DEFAULT_BUDGETS_FILE, "utf8"))
  const budgets = parseBudgets(raw)
  for (const scripts of [[], ["/_next/static/chunks/empty.js"]]) {
    const page = exportedPage({ scripts, styles: ["/_next/static/chunks/site.css"] })
    const root = writeExport({
      ...Object.fromEntries(
        Object.keys(budgets.routes).map((r) => [
          r === "/" ? "index.html" : r.slice(1) + ".html",
          page,
        ])
      ),
      "_next/static/chunks/site.css": "body{}",
      "_next/static/chunks/empty.js": "",
    })
    const measurement = { ...measureBundle(root), precache: { present: true, ...raw.precache } }
    const report = checkBudgets(measurement, budgets)
    assert.equal(report.rows.filter((r) => r.status === "missing").length, 7)
    assert.equal(
      checkBudgets(measurement, parseBudgets({ ...raw, hydratedRoutes: [] })).breaches,
      0
    )
  }
})

test("broken assets outside the size sample still fail export integrity", () => {
  const root = writeExport({
    "index.html": exportedPage({ scripts: ["/_next/static/chunks/app/%28public%29/a.js?v=2"] }),
    "_next/static/chunks/app/(public)/a.js": "ok",
    "other.html": exportedPage({ scripts: ["/_next/static/chunks/gone.js"] }),
  })
  const result = checkBudgets(
    measureBundle(root),
    parseBudgets({
      mode: "warn",
      build: WEB_BUILD,
      routes: { "/": { jsGzipBytes: 1024 } },
    })
  )
  assert.deepEqual(
    result.rows.map((r) => [r.scope, r.status]),
    [
      ["/", "ok"],
      ["/other", "missing"],
    ]
  )
  assert.equal(result.breaches, 1)
})

test("calibration uses same-commit production artifacts and keeps the shell file count fixed", () => {
  const raw = JSON.parse(readFileSync(DEFAULT_BUDGETS_FILE, "utf8"))
  const web = {
    build: { ...WEB_BUILD, sameOriginHost: false },
    routes: hydratedRoutes(raw.routes),
    precache: { present: true, missing: 0, invalid: 0, ...raw.precache },
  }
  const compose = structuredClone(web)
  compose.build.sameOriginHost = true
  compose.routes["/"].jsGzipBytes = 111
  compose.precache.totalBytes = 200
  const proposal = calibrateBudgets(raw, web, compose)
  assert.deepEqual(proposal.hydratedRoutes, Object.keys(raw.routes))
  assert.equal(proposal.mode, "warn")
  assert.equal(proposal.calibration.commit, WEB_BUILD.commit)
  assert.equal(proposal.routes["/"].jsGzipBytes, 7154842)
  assert.equal(proposal.compose.routes["/"].jsGzipBytes, 123)
  assert.deepEqual(proposal.compose.precache, { entries: 4, totalBytes: 220 })
  assert.equal(checkBudgets(compose, parseBudgets(proposal, compose.build)).breaches, 0)
  assert.throws(() => calibrateBudgets(raw, compose, web), /build/)
  for (const change of [
    (x) => (x.build.commit = null),
    (x) => (x.build.commit = "different"),
    (x) => (x.build.version = "0.2.0"),
    (x) => (x.build.e2e = true),
    (x) => (x.precache.invalid = 1),
    (x) => (x.precache.entries = 3),
    (x) => (x.routes["/"].jsGzipBytes = 0),
    (x) => (x.routes["/"].missing = ["lost.js"]),
    (x) => delete x.routes["/status"],
  ]) {
    const broken = structuredClone(compose)
    change(broken)
    assert.throws(() => calibrateBudgets(raw, web, broken), /calibration/)
  }
})
