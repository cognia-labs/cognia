#!/usr/bin/env node
/**
 * The PWA precache policy (ADR-0027, PWA layer) and the checks that keep the
 * emitted service worker honest.
 *
 * The precache is the offline shell and nothing else: `offline.html`, the
 * image it shows, and the icons `public/manifest.webmanifest` declares. Build output and
 * every other public file are cached as pages use them (`app/sw.ts`). The
 * 2026-12-01 audit found the opposite: every `public/` file outside
 * `plugins/` and `_cognia/` (713 files, 128.62 MiB) plus every webpack asset
 * up to 2 MiB went into the install, and because `@serwist/next` appends the
 * public files after its size filter, 13 of them were over the 2 MiB cap.
 *
 *   - `publicPrecacheEntries` builds the explicit list next.config.ts hands
 *     Serwist, enforcing the size cap itself.
 *   - `removeStaleServiceWorker` deletes a worker an earlier build left in
 *     `public/`. Serwist writes `public/sw.js` only when it is enabled, and the
 *     export copies `public/` verbatim, so a Capacitor build (Serwist off)
 *     shipped the previous web build's worker, its manifest naming chunks the
 *     new export does not have. The Capacitor prepare step calls it.
 *   - `verifyExportPrecache` reads the manifest out of an export's `sw.js`
 *     and fails when an entry is missing from the export or over the cap;
 *     `postbuild` runs it on every build.
 *
 * Usage:
 *   node scripts/build/sw-precache-policy.mjs verify <outDir>
 *   node scripts/build/sw-precache-policy.mjs prune <publicDir>
 */

import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

/** No precache entry may be larger than this. */
export const MAX_PRECACHE_ASSET_BYTES = 2 * 1024 * 1024

/**
 * The offline shell, relative to `public/`: the fallback document `app/sw.ts`
 * serves for an uncached navigation, the image it shows, and the icons
 * `public/manifest.webmanifest` declares. sw-precache-policy.test.mjs keeps this in step
 * with both files.
 */
export const PRECACHE_PUBLIC_FILES = Object.freeze([
  "offline.html",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-512-maskable.png",
])

/** What `@serwist/next` writes into `public/` (its own cleanup list). */
const SERVICE_WORKER_OUTPUT = /^(?:sw\.js(?:\.map)?|swe-worker-[^/]+\.js(?:\.map)?)$/

/**
 * The precache entries for the offline shell, each revisioned by content.
 * A listed file that is missing or over the cap fails the build: the shell is
 * what an offline launch falls back to, so it has to be there and small.
 */
export function publicPrecacheEntries(
  publicDir,
  { files = PRECACHE_PUBLIC_FILES, maxBytes = MAX_PRECACHE_ASSET_BYTES } = {}
) {
  return files.map((file) => {
    const absolute = path.join(publicDir, file)
    if (!existsSync(absolute)) {
      throw new Error(`PWA precache: public/${file} does not exist`)
    }
    const { size } = statSync(absolute)
    if (size > maxBytes) {
      throw new Error(`PWA precache: public/${file} is ${size} bytes, over the ${maxBytes}-byte cap`)
    }
    const revision = createHash("md5").update(readFileSync(absolute)).digest("hex")
    return { url: `/${file}`, revision }
  })
}

/** Delete a service worker an earlier build left in `public/`. */
export function removeStaleServiceWorker(publicDir) {
  if (!existsSync(publicDir)) return []
  const removed = readdirSync(publicDir).filter((name) => SERVICE_WORKER_OUTPUT.test(name))
  for (const name of removed) rmSync(path.join(publicDir, name), { force: true })
  return removed
}

/** The precache entries an emitted (minified) `sw.js` carries, in either key order. */
export function readPrecacheManifest(source) {
  const entry =
    /\{\s*(?:["']?revision["']?\s*:\s*(?:["']([^"']*)["']|null)\s*,\s*["']?url["']?\s*:\s*["']([^"']+)["']|["']?url["']?\s*:\s*["']([^"']+)["']\s*,\s*["']?revision["']?\s*:\s*(?:["']([^"']*)["']|null))\s*\}/g
  const entries = []
  for (const match of source.matchAll(entry)) {
    const url = match[2] ?? match[3]
    const revision = match[2] !== undefined ? (match[1] ?? null) : (match[4] ?? null)
    entries.push({ revision, url })
  }
  return entries
}

function exportPath(outDir, url) {
  const pathname = decodeURIComponent(new URL(url, "http://export.invalid").pathname)
  return path.join(outDir, pathname)
}

/**
 * Check an export's service worker against the export itself.
 *
 * @returns {{ present: boolean, entries: number, totalBytes: number,
 *   invalid: string[], missing: string[], oversized: Array<{ url: string, bytes: number }> }}
 */
export function verifyExportPrecache(outDir, { maxBytes = MAX_PRECACHE_ASSET_BYTES } = {}) {
  const worker = path.join(outDir, "sw.js")
  if (!existsSync(worker)) {
    return { present: false, entries: 0, totalBytes: 0, missing: [], oversized: [], invalid: [] }
  }
  const entries = readPrecacheManifest(readFileSync(worker, "utf8"))
  const missing = []
  const oversized = []
  let totalBytes = 0
  const expected = new Set(PRECACHE_PUBLIC_FILES.map((file) => `/${file}`))
  const invalid = []
  for (const { url, revision } of entries) {
    const shellFile = expected.delete(url)
    if (!shellFile) invalid.push(`unexpected or duplicate entry ${url}`)
    const file = exportPath(outDir, url)
    if (!existsSync(file) || !statSync(file).isFile()) {
      missing.push(url)
      continue
    }
    const { size } = statSync(file)
    totalBytes += size
    if (size > maxBytes) oversized.push({ url, bytes: size })
    else if (shellFile && revision !== createHash("md5").update(readFileSync(file)).digest("hex")) {
      invalid.push(`stale revision ${url}`)
    }
  }
  for (const url of expected) invalid.push(`missing shell entry ${url}`)
  return { present: true, entries: entries.length, totalBytes, missing, oversized, invalid }
}

function main(argv) {
  const [command, target] = argv
  if (command === "prune" && target) {
    const removed = removeStaleServiceWorker(path.resolve(target))
    if (removed.length) console.log(`[sw-precache] removed a stale worker: ${removed.join(", ")}`)
    return 0
  }
  if (command === "verify" && target) {
    const outDir = path.resolve(target)
    const result = verifyExportPrecache(outDir)
    if (!result.present) {
      console.log(`[sw-precache] ${target}: no service worker (Serwist disabled for this build)`)
      return 0
    }
    for (const url of result.missing) console.error(`[sw-precache] missing from the export: ${url}`)
    for (const { url, bytes } of result.oversized) {
      console.error(`[sw-precache] over the ${MAX_PRECACHE_ASSET_BYTES}-byte cap: ${url} (${bytes})`)
    }
    if (result.entries === 0) {
      console.error(
        `[sw-precache] ${target}/sw.js carries 0 precache entries: ` +
          "the offline shell manifest is missing or its emitted format changed."
      )
      return 1
    }
    for (const issue of result.invalid) console.error(`[sw-precache] ${issue}`)
    if (result.missing.length || result.oversized.length || result.invalid.length) {
      console.error(
        `[sw-precache] ${target}/sw.js does not match this export: ` +
          `${result.missing.length} missing, ${result.oversized.length} over the cap. ` +
          "A worker from another build is the usual cause."
      )
      return 1
    }
    console.log(
      `[sw-precache] ${target}/sw.js: ${result.entries} entries, ${result.totalBytes} bytes, all present`
    )
    return 0
  }
  console.error("usage: sw-precache-policy.mjs verify <outDir> | prune <publicDir>")
  return 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2))
}
