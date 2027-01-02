#!/usr/bin/env node
/**
 * Static server for the Next.js export (`out/`) used by the Playwright E2E
 * suite (`PLAYWRIGHT_STATIC=1`).
 *
 * The prebuilt export keeps Turbopack's on-demand route compilation out of
 * test timings.
 *
 * Resolution mirrors Next.js `output: "export"` semantics with
 * `trailingSlash: false`:
 *   /            → out/index.html
 *   /goals       → out/goals.html   (extensionless routes gain .html)
 *   /goals/      → out/goals/index.html, falling back to out/goals.html
 *   /_next/...   → exact static asset
 *   anything else → out/404.html with status 404
 *
 * The export must be built with `NEXT_PUBLIC_E2E=1` (the test-globals bridge
 * is dead-code-eliminated otherwise and every spec would time out waiting
 * for `window.__cogniaResetDb`). On startup the server greps the exported
 * chunks for that marker and refuses to start when it is missing — override
 * with --skip-e2e-marker-check for non-E2E use of this server.
 *
 * Usage:
 *   node scripts/e2e/serve-out.mjs [--port 3000] [--host 127.0.0.1]
 *     [--root out] [--skip-e2e-marker-check]
 */

import { createServer } from "node:http"
import { promises as fs } from "node:fs"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Command, CommanderError } from "commander"
import { z } from "zod"
import { closeHttpServer } from "./close-http-server.mjs"

/** Marker string the E2E bridge hangs off `window`; survives minification. */
export const E2E_MARKER = "__cogniaResetDb"

const CONTENT_TYPES = {
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".data": "application/octet-stream",
  ".bin": "application/octet-stream",
  ".moc3": "application/octet-stream",
}

export function contentTypeFor(filePath) {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream"
}

/**
 * Map a request pathname onto a file inside `root` using static-export
 * semantics. Returns `{ file, status }` — `file` is an absolute path or
 * `null` when nothing matches (the caller then serves 404.html). Never
 * resolves outside `root` (traversal attempts are treated as a miss).
 */
export async function resolveFilePath(root, rawPathname) {
  let pathname
  try {
    pathname = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  // Normalize and confine to the export root. `path.resolve` collapses any
  // `..` segments; requests escaping the root are rejected outright.
  const absRoot = path.resolve(root)
  const joined = path.resolve(absRoot, "." + path.posix.normalize("/" + pathname))
  if (joined !== absRoot && !joined.startsWith(absRoot + path.sep)) return null

  const statOf = async (p) => {
    try {
      return await fs.stat(p)
    } catch {
      return null
    }
  }

  const direct = await statOf(joined)
  if (direct?.isFile()) return joined
  if (direct?.isDirectory()) {
    const index = path.join(joined, "index.html")
    if ((await statOf(index))?.isFile()) return index
  }
  // Extensionless route → sibling .html (Next export with trailingSlash:false).
  if (!path.extname(joined)) {
    const html = joined.replace(/[/\\]+$/, "") + ".html"
    if (html.startsWith(absRoot) && (await statOf(html))?.isFile()) return html
  }
  return null
}

/**
 * Scan the exported client chunks for the E2E bridge marker. Returns true
 * when the marker is present (the export was built with NEXT_PUBLIC_E2E=1).
 */
export function exportHasE2eMarker(root, readChunk = readFileSync) {
  const chunksDir = path.join(root, "_next", "static", "chunks")
  if (!existsSync(chunksDir)) return false
  const index = path.join(root, "index.html")
  const priority = new Map()
  if (existsSync(index)) {
    // Next emits shared libraries before the app shell. Rank real directory
    // entries by script order without opening any path supplied by the HTML.
    const scripts =
      /<script\b[^>]*\bsrc=["']\/_next\/static\/chunks\/([^/?#"'\\]+\.m?js)(?=[?#"'])/gi
    for (const match of readFileSync(index, "utf8").matchAll(scripts)) {
      priority.set(match[1], match.index + 1)
    }
  }
  const stack = [chunksDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    const entries = readdirSync(dir, { withFileTypes: true })
    if (dir === chunksDir && priority.size) {
      entries.sort((a, b) => (priority.get(b.name) ?? 0) - (priority.get(a.name) ?? 0))
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && /\.(js|mjs)$/.test(entry.name)) {
        if (readChunk(full).includes(E2E_MARKER)) return true
      }
    }
  }
  return false
}

export function assertExport(root, { docs = false, skipMarkerCheck = false } = {}) {
  const entry = docs ? "zh.html" : "index.html"
  if (!existsSync(path.join(root, entry))) {
    const build = docs ? "pnpm docs:build" : "pnpm test:e2e:build"
    throw new Error(`Missing ${root}/${entry}. Run ${build} first.`)
  }
  if (!docs && !skipMarkerCheck && !exportHasE2eMarker(root)) {
    throw new Error(
      `The export at ${root} lacks the E2E bridge (${E2E_MARKER}). ` +
        "Run pnpm test:e2e:build before starting the tests."
    )
  }
}

/** Create (but do not bind) the HTTP server for a static export at `root`. */
export function createOutServer(
  root,
  { cacheBuildAssets = false, docs = false, nativeSmoke } = {}
) {
  const absRoot = path.resolve(root)
  return createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" })
      res.end()
      return
    }
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname
    if (nativeSmoke && pathname === "/" + nativeSmoke.NATIVE_SMOKE_FILE) {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      })
      res.end(req.method === "HEAD" ? undefined : nativeSmoke.NATIVE_SMOKE_HTML)
      return
    }
    if (docs && (pathname === "/" || pathname === "/docs" || pathname === "/docs/")) {
      res.writeHead(302, { Location: pathname === "/" ? "/zh/" : "/zh/docs" })
      res.end()
      return
    }
    let file = await resolveFilePath(absRoot, pathname)
    let status = 200
    if (!file) {
      status = 404
      const notFound = path.join(absRoot, "404.html")
      file = existsSync(notFound) ? notFound : null
    }
    if (!file) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Not Found")
      return
    }
    try {
      const body = await fs.readFile(file)
      res.writeHead(status, {
        "Content-Type": contentTypeFor(file),
        "Content-Length": body.byteLength,
        "Cache-Control":
          cacheBuildAssets && status === 200 && pathname.startsWith("/_next/static/")
            ? "public, max-age=31536000, immutable"
            : "no-store",
      })
      res.end(req.method === "HEAD" ? undefined : body)
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Internal Server Error")
    }
  })
}

const cliSchema = z
  .object({
    host: z.string().trim().min(1, "--host must not be empty").default("127.0.0.1"),
    port: z.coerce
      .number({ error: "--port must be an integer between 0 and 65535" })
      .int("--port must be an integer between 0 and 65535")
      .min(0, "--port must be an integer between 0 and 65535")
      .max(65_535, "--port must be an integer between 0 and 65535")
      .default(3000),
    root: z.string().trim().min(1, "--root must not be empty").default("out"),
    docs: z.boolean().optional(),
    nativeSmoke: z.boolean().optional(),
    skipMarkerCheck: z.boolean().default(false),
  })
  .refine((args) => !args.nativeSmoke || (!args.docs && !args.skipMarkerCheck), {
    message: "--native-smoke requires an E2E export",
  })

function createProgram() {
  return new Command()
    .name("node scripts/e2e/serve-out.mjs")
    .description("Serve Cognia's static export for Playwright E2E runs.")
    .configureOutput({ writeErr: () => {} })
    .showHelpAfterError()
    .exitOverride()
    .option("--port <port>", "TCP port; use 0 to select an available port.", "3000")
    .option("--host <host>", "Network interface to bind.", "127.0.0.1")
    .option("--root <directory>", "Static export directory.", "out")
    .option("--docs", "Serve the localized docs export and redirect bare roots.")
    .option("--native-smoke", "Serve the same-origin Tauri startup document in memory.")
    .option("--skip-e2e-marker-check", "Serve exports without the E2E bridge marker.")
}

export function parseArgs(argv) {
  const program = createProgram()
  try {
    program.parse(argv, { from: "user" })
  } catch (error) {
    if (error instanceof CommanderError && error.code === "commander.helpDisplayed") return null
    throw error
  }
  const options = program.opts()
  return cliSchema.parse({ ...options, skipMarkerCheck: options.skipE2eMarkerCheck })
}

async function main(argv) {
  const args = parseArgs(argv)
  if (!args) return
  const root = path.resolve(args.root)
  assertExport(root, args)
  const server = createOutServer(root, {
    docs: args.docs,
    nativeSmoke: args.nativeSmoke ? await import("../tauri/agent-debug.mjs") : undefined,
    cacheBuildAssets: args.nativeSmoke || process.env.PLAYWRIGHT_PERF_CACHE === "1",
  })
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject)
    server.listen(args.port, args.host, resolvePromise)
  })
  const { port } = server.address()
  console.log(`[serve-out] serving ${root} at http://${args.host}:${port}`)
  const shutdown = async () => {
    if (!server.listening) return
    await closeHttpServer(server)
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
  const owner = Number(
    args.nativeSmoke ? process.env.COGNIA_DEV_LAUNCHER_PID : process.env.COGNIA_E2E_OWNER_PID
  )
  if (Number.isSafeInteger(owner) && owner > 0) {
    const monitor = setInterval(() => {
      try {
        process.kill(owner, 0)
      } catch (error) {
        if (error.code === "ESRCH") void shutdown()
      }
    }, 1000)
    monitor.unref()
    server.once("close", () => clearInterval(monitor))
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`[serve-out] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
