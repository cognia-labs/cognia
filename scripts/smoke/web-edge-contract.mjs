#!/usr/bin/env node
/**
 * The static-export edge contract for the same-origin Web front door
 * (deploy/compose/Caddyfile, published as the cognia-web image).
 *
 * The E2E static server (scripts/e2e/serve-out.mjs) is deterministic on
 * purpose and says nothing about how the shipped edge behaves, so this checks
 * a running front door directly:
 *
 *   - a missing file, under `/_next/static/` or anywhere else, is a 404 with
 *     no cacheable lifetime — never the home page as `200 text/html`, which the
 *     immutable header would pin in the browser cache for a year;
 *   - a hashed chunk the home page references is served with its own type and
 *     the immutable lifetime;
 *   - documents and RSC payloads revalidate whatever the spelling
 *     (`/<route>`, `/<route>.html`, `/<route>.txt`);
 *   - `/<route>/` redirects to the slashless URL and keeps the query;
 *   - an unknown route is a 404, not the home page.
 *
 * Usage:
 *   node scripts/smoke/web-edge-contract.mjs <baseUrl> [--route /settings]
 *
 * Exit 0 when every check passes, 1 otherwise. A front door with the
 * deployment's own TLS chain needs NODE_TLS_REJECT_UNAUTHORIZED=0 for a
 * self-signed local run; the compose smoke's tls tier sets it.
 */

import path from "node:path"
import { pathToFileURL } from "node:url"

/** A route every Web export ships (`app/(app)/settings/page.tsx`). */
export const DEFAULT_ROUTE = "/settings"

const MISSING_TOKEN = "__cognia-edge-contract-missing"

/** True when the response may not be reused without revalidation. */
export function revalidates(cacheControl) {
  if (!cacheControl) return false
  const directives = cacheControl.toLowerCase()
  return /\bno-cache\b|\bno-store\b|\bmax-age=0\b/.test(directives)
}

/** True when the response carries a reusable lifetime. */
export function hasCacheableLifetime(cacheControl) {
  if (!cacheControl) return false
  const directives = cacheControl.toLowerCase()
  if (/\bno-store\b/.test(directives)) return false
  if (/\bimmutable\b/.test(directives)) return true
  const maxAge = /\b(?:s-)?max-age=(\d+)/.exec(directives)
  return maxAge !== null && Number(maxAge[1]) > 0
}

/** The first hashed script the HTML references, as a same-origin path. */
export function firstHashedScript(html) {
  const match = /<script[^>]+src="(\/_next\/static\/[^"?#]+\.js)"/.exec(html)
  return match ? match[1] : null
}

function normalizeRoute(route) {
  const trimmed = route.replace(/\/+$/, "")
  if (!trimmed.startsWith("/") || trimmed === "") {
    throw new Error(`route must be an absolute, non-root path (got ${JSON.stringify(route)})`)
  }
  return trimmed
}

/**
 * Run the contract against a front door.
 *
 * @param {{ baseUrl: string, route?: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<Array<{ name: string, ok: boolean, detail: string }>>}
 */
export async function checkWebEdgeContract({ baseUrl, route = DEFAULT_ROUTE, fetchImpl = fetch }) {
  const base = baseUrl.replace(/\/+$/, "")
  const page = normalizeRoute(route)
  const checks = []
  const record = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail })
  const get = async (path) => {
    const response = await fetchImpl(`${base}${path}`, { redirect: "manual" })
    const body = await response.text()
    return {
      status: response.status,
      type: response.headers.get("content-type") ?? "",
      cache: response.headers.get("cache-control") ?? "",
      location: response.headers.get("location") ?? "",
      body,
    }
  }
  const describe = (r) =>
    `status ${r.status}, content-type ${JSON.stringify(r.type)}, cache-control ${JSON.stringify(r.cache)}`

  const home = await get("/")
  record(
    "home document revalidates",
    home.status === 200 && home.type.includes("text/html") && revalidates(home.cache),
    describe(home)
  )

  const chunk = firstHashedScript(home.body)
  if (!chunk) {
    record("home references a hashed chunk", false, "no /_next/static/*.js script in /")
  } else {
    const served = await get(chunk)
    record(
      "hashed chunk is immutable JavaScript",
      served.status === 200 &&
        served.type.includes("javascript") &&
        served.cache.toLowerCase().includes("immutable"),
      `${chunk}: ${describe(served)}`
    )
    const directory = chunk.slice(0, chunk.lastIndexOf("/"))
    const missingChunk = `${directory}/${MISSING_TOKEN}-${Date.now().toString(36)}.js`
    const missing = await get(missingChunk)
    record(
      "missing chunk is an uncacheable 404",
      missing.status === 404 && !hasCacheableLifetime(missing.cache),
      `${missingChunk}: ${describe(missing)}`
    )
  }

  const missingAsset = await get(`/${MISSING_TOKEN}.js`)
  record(
    "missing public asset is an uncacheable 404",
    missingAsset.status === 404 && !hasCacheableLifetime(missingAsset.cache),
    describe(missingAsset)
  )

  for (const spelling of [page, `${page}.html`]) {
    const document = await get(spelling)
    record(
      `${spelling} is a revalidating document`,
      document.status === 200 && document.type.includes("text/html") && revalidates(document.cache),
      describe(document)
    )
  }
  const rsc = await get(`${page}.txt`)
  record(
    `${page}.txt RSC payload revalidates`,
    rsc.status === 200 && !rsc.type.includes("text/html") && revalidates(rsc.cache),
    describe(rsc)
  )

  const rscSegment = await get(`${page}/__next._tree.txt`)
  record(
    `${page}/__next._tree.txt RSC segment revalidates`,
    rscSegment.status === 200 &&
      !rscSegment.type.includes("text/html") &&
      revalidates(rscSegment.cache),
    describe(rscSegment)
  )

  const slashed = await get(`${page}/?edge=contract`)
  record(
    `${page}/ redirects to the slashless URL with its query`,
    [301, 308].includes(slashed.status) &&
      new URL(slashed.location, `${base}/`).pathname === page &&
      new URL(slashed.location, `${base}/`).search === "?edge=contract",
    `${describe(slashed)}, location ${JSON.stringify(slashed.location)}`
  )

  const unknown = await get(`/${MISSING_TOKEN}-route`)
  record(
    "unknown route is an uncacheable 404",
    unknown.status === 404 && !hasCacheableLifetime(unknown.cache),
    describe(unknown)
  )

  const worker = await get("/sw.js")
  record(
    "service worker script revalidates",
    worker.status === 200 && revalidates(worker.cache),
    describe(worker)
  )

  return checks
}

function parseArgs(argv) {
  const [baseUrl, ...rest] = argv
  let route = DEFAULT_ROUTE
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--route") {
      route = rest[i + 1]
      i += 1
    } else {
      throw new Error(`unknown argument ${JSON.stringify(rest[i])}`)
    }
  }
  if (!baseUrl || !route) {
    throw new Error("usage: web-edge-contract.mjs <baseUrl> [--route /settings]")
  }
  return { baseUrl, route }
}

async function main() {
  const { baseUrl, route } = parseArgs(process.argv.slice(2))
  const checks = await checkWebEdgeContract({ baseUrl, route })
  for (const check of checks) {
    console.log(`${check.ok ? "✓" : "✗"} ${check.name} — ${check.detail}`)
  }
  const failed = checks.filter((check) => !check.ok)
  if (failed.length) {
    console.error(`[web-edge-contract] ${failed.length} of ${checks.length} check(s) failed`)
    process.exit(1)
  }
  console.log(`[web-edge-contract] ${checks.length} check(s) passed against ${baseUrl}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`[web-edge-contract] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
