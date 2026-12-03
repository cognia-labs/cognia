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
 * Usage:
 *   node scripts/ci/report/bundle.mjs out bundle-size.json
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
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
 * @returns {{ totalBytes: number, fileCount: number, jsBytes: number, cssBytes: number, htmlBytes: number, largestChunks: Array<{ path: string, bytes: number }> }}
 */
export function summarizeFiles(files) {
  const sum = (pred) => files.filter(pred).reduce((n, f) => n + f.bytes, 0)
  const isJs = (f) => f.path.endsWith(".js") || f.path.endsWith(".mjs")

  return {
    totalBytes: files.reduce((n, f) => n + f.bytes, 0),
    fileCount: files.length,
    jsBytes: sum(isJs),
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
    const src = /\ssrc="(\/_next\/static\/[^"?#]+\.js)"/i.exec(tag)?.[1]
    if (src) scripts.add(src)
  }
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\srel="stylesheet"/i.test(tag)) continue
    const href = /\shref="(\/_next\/static\/[^"?#]+\.css)"/i.exec(tag)?.[1]
    if (href) styles.add(href)
  }
  return { scripts: [...scripts].sort(), styles: [...styles].sort() }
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
      const file = join(root, asset)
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
    const { scripts, styles } = initialAssets(readFileSync(join(root, path), "utf8"))
    if (scripts.length === 0 && styles.length === 0) continue
    routes[routeOf(path)] = {
      scripts: scripts.length,
      jsBytes: sum(scripts, "raw"),
      jsGzipBytes: sum(scripts, "gzip"),
      cssBytes: sum(styles, "raw"),
      cssGzipBytes: sum(styles, "gzip"),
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
  return a.variant === b.variant && a.e2e === b.e2e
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

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("bundle.mjs")) {
  const [root = "out", outFile = "bundle-size.json"] = process.argv.slice(2)
  const measurement = measureBundle(root)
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
}
