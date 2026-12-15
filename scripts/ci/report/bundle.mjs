#!/usr/bin/env node
/**
 * Structured bundle-size measurement for the static export.
 *
 * Replaces `du -sh out/`, which produced a human-readable string that nothing
 * could compare. There was a `.github/size-snapshot/build-size.txt` step meant
 * to hold a baseline, but it wrote into a directory that does not exist and
 * was marked `continue-on-error`, so no baseline was ever produced and the
 * size "analysis" could never diff anything.
 *
 * Emitting JSON is what makes the trend possible: `report.yml` downloads the
 * same artifact from the last successful run on the trunk branch and diffs.
 *
 * Whole-export totals cannot see a regression on one page: moving 900 KB from
 * a lazy chunk into the home page's entry leaves every total unchanged. So the
 * measurement also records, per exported route, the JS and CSS its HTML loads
 * before anything runs (raw and gzip), the part every route shares, and the
 * PWA precache. It carries the build identity the pages declare
 * (`<meta name="cognia-build">`), and two measurements of different builds —
 * the Capacitor export against the shared one, an E2E export against a release
 * — are never diffed.
 *
 * Per route it also records the Flight payload the HTML inlines
 * (`self.__next_f.push`), which the browser decodes before hydration, and it
 * checks representative routes and the precache against `budgets.json`
 * (plan docs/plans/2026-12-03-frontend-route-entry-split.md §4.4). In `warn`
 * mode size overruns warn. Incomplete exports fail in either mode.
 *
 * Usage:
 *   node scripts/ci/report/bundle.mjs out bundle-size.json [--budgets file]
 *   node scripts/ci/report/bundle.mjs --calibrate web.json compose.json > proposal.json
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

import { readBuildIdentity } from "../../build/lib/build-identity.mjs"
import { verifyExportPrecache } from "../../build/sw-precache-policy.mjs"

/** Chunk-level detail is only interesting for the biggest few. */
export const TOP_CHUNKS = 10

/**
 * Walk a directory tree, yielding `{ path, bytes }` for every file.
 * Injectable I/O so the walk itself is testable without a real export.
 *
 * @param {string} root
 * @param {{ readdir?: Function, stat?: Function }} [io]
 * @returns {Array<{ path: string, bytes: number }>}
 */
export function walk(root, io = {}) {
  const readdir = io.readdir ?? ((p) => readdirSync(p, { withFileTypes: true }))
  const stat = io.stat ?? ((p) => statSync(p))
  const files = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    for (const entry of readdir(dir)) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else files.push({ path: relative(root, full).split(sep).join("/"), bytes: stat(full).size })
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Reduce a file list into the metrics worth tracking over time. Pure.
 *
 * @param {Array<{ path: string, bytes: number }>} files
 * @returns {{ totalBytes: number, fileCount: number, jsBytes: number, pluginJsBytes: number, cssBytes: number, htmlBytes: number, largestChunks: Array<{ path: string, bytes: number }> }}
 */
export function summarizeFiles(files) {
  const sum = (pred) => files.filter(pred).reduce((n, f) => n + f.bytes, 0)
  const isJs = (f) => /\.[cm]?js$/.test(f.path)

  return {
    totalBytes: files.reduce((n, f) => n + f.bytes, 0),
    fileCount: files.length,
    jsBytes: sum(isJs),
    pluginJsBytes: sum((f) => isJs(f) && f.path.startsWith("_cognia/builtin-plugins/")),
    cssBytes: sum((f) => f.path.endsWith(".css")),
    htmlBytes: sum((f) => f.path.endsWith(".html")),
    largestChunks: files
      .filter(isJs)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, TOP_CHUNKS),
  }
}

/** The route an exported HTML file serves: `share/view.html` → `/share/view`. */
export function routeOf(htmlPath) {
  const route = `/${htmlPath.replace(/\.html$/, "")}`
  if (route === "/index") return "/"
  return route.endsWith("/index") ? route.slice(0, -"/index".length) : route
}

/**
 * The build output a page loads before anything runs: its `<script src>` and
 * stylesheet `<link>` tags under `/_next/static/`, as a modern browser loads
 * them (`noModule` polyfills excluded). Pure.
 *
 * @param {string} html
 * @returns {{ scripts: string[], styles: string[] }}
 */
export function initialAssets(html) {
  const scripts = new Set()
  const styles = new Set()
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    // A modern browser never fetches the legacy polyfill bundle.
    if (/\snomodule\b/i.test(tag)) continue
    const src = /\ssrc="(\/_next\/static\/[^"?#]+\.js)(?:[?#][^"]*)?"/i.exec(tag)?.[1]
    if (src) scripts.add(src)
  }
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\srel="stylesheet"/i.test(tag)) continue
    const href = /\shref="(\/_next\/static\/[^"?#]+\.css)(?:[?#][^"]*)?"/i.exec(tag)?.[1]
    if (href) styles.add(href)
  }
  return { scripts: [...scripts].sort(), styles: [...styles].sort() }
}

/** `self.__next_f.push([type, …])` payload types (next/dist/server/app-render/use-flight-response.js). */
const FLIGHT_DATA = 1
const FLIGHT_BINARY = 3
const FLIGHT_PUSH = "self.__next_f.push("

/**
 * The end of the JSON array that starts at `start`, honouring strings, or -1.
 * Next writes each push as `JSON.stringify([type, chunk])` with `<`, `>` and
 * `&` escaped, so a string can hold `]` or `)` but never a closing tag.
 */
function arrayEnd(text, start) {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (ch === "\\") i += 1
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === "[") depth += 1
    else if (ch === "]") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Decoded bytes of the Flight payload a page inlines: every data chunk as
 * UTF-8 and every binary chunk as the bytes its base64 carries. The bootstrap
 * and form-state entries carry no payload. Pure.
 *
 * @param {string} html
 * @returns {number}
 */
export function inlineFlightBytes(html) {
  let total = 0
  for (let at = html.indexOf(FLIGHT_PUSH); at !== -1; at = html.indexOf(FLIGHT_PUSH, at + 1)) {
    const start = at + FLIGHT_PUSH.length
    if (html[start] !== "[") continue
    const end = arrayEnd(html, start)
    if (end === -1) continue
    let entry
    try {
      entry = JSON.parse(html.slice(start, end + 1))
    } catch {
      continue
    }
    if (!Array.isArray(entry) || typeof entry[1] !== "string") continue
    if (entry[0] === FLIGHT_DATA) total += Buffer.byteLength(entry[1], "utf8")
    else if (entry[0] === FLIGHT_BINARY) total += Buffer.from(entry[1], "base64").length
  }
  return total
}

/**
 * Per-route initial bytes for every exported page, plus what all of them
 * share. Each asset is read and compressed once.
 *
 * @param {string} root the export directory
 * @param {Array<{ path: string }>} files from {@link walk}
 */
export function measureRoutes(root, files) {
  const sizes = new Map()
  const sizeOf = (asset) => {
    let size = sizes.get(asset)
    if (!size) {
      const file = join(root, asset.replaceAll("%28", "(").replaceAll("%29", ")"))
      if (existsSync(file)) {
        const bytes = readFileSync(file)
        size = { raw: bytes.length, gzip: gzipSync(bytes).length }
      } else {
        size = { raw: 0, gzip: 0, missing: true }
      }
      sizes.set(asset, size)
    }
    return size
  }
  const sum = (assets, key) => assets.reduce((n, asset) => n + sizeOf(asset)[key], 0)

  const routes = {}
  let shared = null
  for (const { path } of files) {
    if (!path.endsWith(".html")) continue
    const html = readFileSync(join(root, path), "utf8")
    const { scripts, styles } = initialAssets(html)
    if (scripts.length === 0 && styles.length === 0) continue
    routes[routeOf(path)] = {
      scripts: scripts.length,
      jsBytes: sum(scripts, "raw"),
      jsGzipBytes: sum(scripts, "gzip"),
      cssBytes: sum(styles, "raw"),
      cssGzipBytes: sum(styles, "gzip"),
      inlineFlightBytes: inlineFlightBytes(html),
      missing: [...scripts, ...styles].filter((asset) => sizeOf(asset).missing),
    }
    const assets = new Set(scripts)
    shared = shared === null ? assets : new Set([...shared].filter((asset) => assets.has(asset)))
  }
  const sharedScripts = [...(shared ?? [])]
  return {
    routes,
    shared: {
      scripts: sharedScripts.length,
      jsBytes: sum(sharedScripts, "raw"),
      jsGzipBytes: sum(sharedScripts, "gzip"),
    },
  }
}

/** @param {string} root @param {object} [io] */
export function measureBundle(root, io) {
  const files = walk(root, io)
  const summary = summarizeFiles(files)
  if (io) return summary
  const indexHtml = join(root, "index.html")
  const precache = verifyExportPrecache(root)
  return {
    ...summary,
    build: existsSync(indexHtml) ? readBuildIdentity(readFileSync(indexHtml, "utf8")) : null,
    ...measureRoutes(root, files),
    precache: {
      present: precache.present,
      entries: precache.entries,
      totalBytes: precache.totalBytes,
      missing: precache.missing.length,
      invalid: precache.invalid.length + precache.oversized.length,
    },
  }
}

/**
 * Whether two measurements describe the same kind of build. A measurement
 * that names no build (one taken before builds carried an identity) is
 * comparable with nothing.
 */
export function sameBuildKind(current, base) {
  const a = current?.build
  const b = base?.build
  if (!a || !b) return false
  return (
    a.variant === b.variant &&
    a.e2e === b.e2e &&
    Boolean(a.sameOriginHost) === Boolean(b.sameOriginHost)
  )
}

/** Human-readable build label distinguishing variant, E2E and Compose same-origin builds. */
export function describeBuildKind(build) {
  const parts = []
  if (build?.sameOriginHost) parts.push("compose")
  parts.push(build?.variant ?? "unknown")
  if (build?.e2e) parts.push("E2E")
  return parts.join(" ")
}

/** The budgets file this script reads unless `--budgets` names another. */
export const DEFAULT_BUDGETS_FILE = join(dirname(fileURLToPath(import.meta.url)), "budgets.json")

/** What a route budget may limit: keys of a measured route. */
export const ROUTE_BUDGET_METRICS = ["jsGzipBytes", "cssGzipBytes", "inlineFlightBytes"]
/** What the precache budget may limit: keys of `measurement.precache`. */
export const PRECACHE_BUDGET_METRICS = ["entries", "totalBytes"]

/**
 * Validate a budgets file. A limit is a non-negative integer, or `null`: a
 * budget that has not been calibrated yet, which is measured and reported but
 * can never breach (the plan's WP0 sets the first numbers from a real build).
 * An unknown metric is an error, so a typo cannot silently disable a budget.
 *
 * @param {unknown} raw
 * @returns {{ mode: "warn" | "enforce", build: { variant: string, e2e: boolean }, hydratedRoutes: string[], routes: Record<string, Record<string, number | null>>, precache: Record<string, number | null> }}
 */
export function parseBudgets(raw, build) {
  // Select only explicitly configured variants. Never compare two build kinds.
  if (build?.sameOriginHost && raw?.compose?.sameOriginHost === true) {
    raw = {
      ...raw,
      build: { ...raw.build, sameOriginHost: true },
      routes: { ...raw.routes, ...raw.compose.routes },
      precache: raw.compose.precache ?? raw.precache,
    }
  }
  const fail = (message) => {
    throw new Error(`budgets: ${message}`)
  }
  if (!raw || typeof raw !== "object") fail("not an object")
  if (raw.mode !== "warn" && raw.mode !== "enforce") fail(`mode must be "warn" or "enforce"`)
  if (typeof raw.build?.variant !== "string" || typeof raw.build?.e2e !== "boolean") {
    fail("build must name the variant and e2e flag the limits were calibrated on")
  }
  if (raw.build.sameOriginHost !== undefined && typeof raw.build.sameOriginHost !== "boolean") {
    fail("build.sameOriginHost must be a boolean when provided")
  }
  const limits = (where, value, allowed) => {
    if (!value || typeof value !== "object") fail(`${where} must be an object`)
    for (const [metric, limit] of Object.entries(value)) {
      if (!allowed.includes(metric)) fail(`${where}: unknown metric "${metric}"`)
      if (limit !== null && !(Number.isInteger(limit) && limit >= 0)) {
        fail(`${where}.${metric} must be a non-negative integer or null`)
      }
    }
    return value
  }
  const routes = {}
  for (const [route, value] of Object.entries(raw.routes ?? {})) {
    if (!route.startsWith("/")) fail(`route "${route}" must start with /`)
    routes[route] = limits(`routes["${route}"]`, value, ROUTE_BUDGET_METRICS)
  }
  const hydratedRoutes = raw.hydratedRoutes ?? []
  if (
    !Array.isArray(hydratedRoutes) ||
    hydratedRoutes.some((route) => !Object.hasOwn(routes, route))
  ) {
    fail("hydratedRoutes must name budgeted routes")
  }
  return {
    mode: raw.mode,
    hydratedRoutes,
    build: {
      variant: raw.build.variant,
      e2e: raw.build.e2e,
      sameOriginHost: Boolean(raw.build.sameOriginHost),
    },
    routes,
    precache: limits("precache", raw.precache ?? {}, PRECACHE_BUDGET_METRICS),
  }
}

/**
 * Check a measurement against budgets. Pure.
 *
 * Each row is `ok`, `over` (a breach) or `uncalibrated` (no limit yet;
 * reported only), one per budgeted metric; or `missing`, one per budgeted
 * route (or precache) the export does not have, with `metric: null`. A missing
 * one is a breach whatever its limits: the budget would otherwise go quietly
 * stale. A measurement of
 * another build kind is not checked. Asset integrity covers all routes.
 *
 * @param {object} measurement from {@link measureBundle}
 * @param {ReturnType<typeof parseBudgets>} budgets
 */
export function checkBudgets(measurement, budgets) {
  const base = { mode: budgets.mode, build: budgets.build }
  if (!sameBuildKind(measurement, { build: budgets.build })) {
    return { ...base, skipped: "build-mismatch", rows: [], breaches: 0, uncalibrated: 0 }
  }
  const rows = []
  const judge = (scope, metric, limit, actual) => {
    const status = limit === null ? "uncalibrated" : actual > limit ? "over" : "ok"
    rows.push({ scope, metric, limit, actual, status })
  }
  const missing = (scope) =>
    rows.push({ scope, metric: null, limit: null, actual: null, status: "missing" })
  for (const [route, limits] of Object.entries(budgets.routes)) {
    const measured = measurement.routes?.[route]
    if (
      !measured ||
      measured.missing?.length ||
      (budgets.hydratedRoutes.includes(route) &&
        !(measured.scripts > 0 && measured.jsBytes > 0 && measured.inlineFlightBytes > 0)) ||
      Object.keys(limits).some((metric) => !Number.isFinite(measured[metric]))
    ) {
      missing(route)
      continue
    }
    for (const [metric, limit] of Object.entries(limits)) {
      judge(route, metric, limit, measured[metric])
    }
  }
  for (const [route, measured] of Object.entries(measurement.routes ?? {})) {
    if (!budgets.routes[route] && measured.missing?.length) missing(route)
  }
  const precache = measurement.precache
  if (
    Object.keys(budgets.precache).length > 0 &&
    (!precache?.present ||
      precache.missing ||
      precache.invalid ||
      Object.keys(budgets.precache).some((metric) => !Number.isFinite(precache[metric])))
  ) {
    missing("precache")
  } else {
    for (const [metric, limit] of Object.entries(budgets.precache)) {
      judge("precache", metric, limit, precache[metric])
    }
  }
  return {
    ...base,
    rows,
    breaches: rows.filter((row) => row.status === "over" || row.status === "missing").length,
    uncalibrated: rows.filter((row) => row.status === "uncalibrated").length,
  }
}

/** The route metrics a diff reports, smallest first-paint payload first. */
const ROUTE_METRICS = ["jsGzipBytes", "cssGzipBytes"]

/**
 * Compare two measurements. Pure.
 *
 * `base` may be null — the first run on a branch has nothing to compare to,
 * and reporting "no baseline" is more honest than reporting a 100% increase.
 *
 * @param {ReturnType<typeof summarizeFiles>} current
 * @param {ReturnType<typeof summarizeFiles> | null} base
 */
export function diffBundle(current, base) {
  if (!base) return { hasBase: false, current, metrics: [], routes: [] }
  if (current.build !== undefined && !sameBuildKind(current, base)) {
    return { hasBase: false, reason: "build-mismatch", current, base, metrics: [], routes: [] }
  }
  const metrics = ["totalBytes", "jsBytes", "cssBytes", "htmlBytes", "fileCount"].map((key) => {
    const from = base[key] ?? 0
    const to = current[key] ?? 0
    return {
      key,
      from,
      to,
      delta: to - from,
      // Guard the zero-baseline case rather than emitting Infinity.
      percent: from === 0 ? null : ((to - from) / from) * 100,
    }
  })
  return { hasBase: true, current, base, metrics, routes: diffRoutes(current, base) }
}

/**
 * Per-route first-load deltas, largest change first, plus the shared part.
 * Routes only one side has are reported as added or removed. Pure.
 */
export function diffRoutes(current, base) {
  const now = current.routes ?? {}
  const then = base.routes ?? {}
  const rows = []
  for (const route of new Set([...Object.keys(now), ...Object.keys(then)])) {
    const to = now[route]
    const from = then[route]
    const row = { route, status: !from ? "added" : !to ? "removed" : "changed" }
    for (const key of ROUTE_METRICS) {
      row[key] = {
        from: from?.[key] ?? 0,
        to: to?.[key] ?? 0,
        delta: (to?.[key] ?? 0) - (from?.[key] ?? 0),
      }
    }
    rows.push(row)
  }
  if (current.shared && base.shared) {
    rows.push({
      route: "(shared by every route)",
      status: "changed",
      jsGzipBytes: {
        from: base.shared.jsGzipBytes,
        to: current.shared.jsGzipBytes,
        delta: current.shared.jsGzipBytes - base.shared.jsGzipBytes,
      },
      cssGzipBytes: { from: 0, to: 0, delta: 0 },
    })
  }
  const weight = (row) => ROUTE_METRICS.reduce((n, key) => n + Math.abs(row[key].delta), 0)
  return rows
    .filter((row) => row.status !== "changed" || weight(row) > 0)
    .sort((a, b) => weight(b) - weight(a) || a.route.localeCompare(b.route))
}

/** Human-readable bytes. Pure. */
export function formatBytes(bytes) {
  const sign = bytes < 0 ? "-" : ""
  let n = Math.abs(bytes)
  const units = ["B", "KB", "MB", "GB"]
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i += 1
  }
  return `${sign}${i === 0 ? n : n.toFixed(1)} ${units[i]}`
}

/** Pure. @param {string[]} argv */
export function parseCliArgs(argv) {
  const positional = []
  let budgets = DEFAULT_BUDGETS_FILE
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--budgets") budgets = argv[++i]
    else positional.push(argv[i])
  }
  const [root = "out", outFile = "bundle-size.json"] = positional
  return { root, outFile, budgets }
}

/** Propose independent limits for review. Never relax the offline file allowlist. */
export function calibrateBudgets(raw, web, compose) {
  const commit = web.build?.commit
  if (!commit || compose.build?.commit !== commit || web.build.version !== compose.build.version) {
    throw new Error("calibration requires the same commit for both builds")
  }

  function limits(measurement, sameOriginHost) {
    const budgets = parseBudgets(raw, { sameOriginHost })
    const report = checkBudgets(measurement, budgets)
    if (report.skipped || measurement.build.sameOriginHost !== sameOriginHost) {
      throw new Error("calibration requires production web and Compose builds in that order")
    }
    const routes = {}
    const precache = {}
    for (const { scope, metric, actual, limit } of report.rows) {
      if (
        !metric ||
        !Number.isSafeInteger(actual) ||
        actual <= 0 ||
        (metric === "entries" && actual !== limit)
      ) {
        throw new Error(`calibration requires complete measurements for ${scope}`)
      }
      const target = scope === "precache" ? precache : (routes[scope] ??= {})
      target[metric] = metric === "entries" ? actual : Math.ceil((actual * 11) / 10)
    }
    return { routes, precache }
  }
  return {
    $comment:
      "Production measurements plus 10%. Review changes against the route goals before adoption.",
    calibration: { commit, version: web.build.version },
    mode: "warn",
    build: raw.build,
    hydratedRoutes: raw.hydratedRoutes,
    ...limits(web, false),
    compose: { sameOriginHost: true, ...limits(compose, true) },
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("bundle.mjs")) {
  if (process.argv[2] === "--calibrate") {
    const read = (path) => JSON.parse(readFileSync(path, "utf8"))
    const proposal = calibrateBudgets(
      read(DEFAULT_BUDGETS_FILE),
      read(process.argv[3]),
      read(process.argv[4])
    )
    console.log(JSON.stringify(proposal, null, 2))
  } else reportExport(process.argv.slice(2))
}

function reportExport(args) {
  const { root, outFile, budgets } = parseCliArgs(args)
  const measurement = measureBundle(root)
  measurement.budget = checkBudgets(
    measurement,
    parseBudgets(JSON.parse(readFileSync(budgets, "utf8")), measurement.build)
  )
  writeFileSync(outFile, `${JSON.stringify(measurement, null, 2)}\n`)
  const home = measurement.routes?.["/"]
  console.log(
    `[bundle] ${root}: ${formatBytes(measurement.totalBytes)} across ` +
      `${measurement.fileCount} file(s) — JS ${formatBytes(measurement.jsBytes)}` +
      (home ? `, / loads ${formatBytes(home.jsGzipBytes)} gzip JS` : "") +
      (measurement.build
        ? ` (${measurement.build.variant} build ${measurement.build.commit ?? "?"})`
        : "") +
      ` → ${outFile}`
  )
  const budget = measurement.budget
  if (budget.skipped) {
    process.exitCode = 1
    console.log(
      `[bundle] budgets are calibrated for the ${describeBuildKind(budget.build)} build; not checked`
    )
  } else {
    for (const row of budget.rows.filter((r) => r.status === "over" || r.status === "missing")) {
      console.log(
        row.status === "missing"
          ? `[bundle] error: ${row.scope} missing or incomplete in this export`
          : `[bundle] ${budget.mode === "enforce" ? "error" : "warning"}: ${row.scope} ${row.metric} ${row.actual} > budget ${row.limit}`
      )
    }
    if (budget.uncalibrated > 0) {
      console.log(`[bundle] ${budget.uncalibrated} budget(s) have no limit yet and only report`)
    }
    if (
      budget.rows.some((row) => row.status === "missing") ||
      (budget.mode === "enforce" && budget.breaches > 0)
    )
      process.exitCode = 1
  }
}
