import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { closeHttpServer } from "../../e2e/close-http-server.mjs"

const UI_DIR = fileURLToPath(new URL("./ui/", import.meta.url))

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ")

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
}

/**
 * A servable workbench file: one flat name directly under `ui/` (lowercase
 * words and dashes, one known extension). No path separators, no dots in the
 * stem — so neither `../`, subdirectories nor `*.test.mjs` can match.
 */
const UI_FILE = /^\/([a-z][a-z0-9-]*\.(?:html|css|mjs|svg))$/

/**
 * The workbench's typefaces, read from the `geist` package the app already
 * depends on. Without it the stylesheet falls back to system fonts.
 */
const FONT_FILES = {
  "/fonts/geist-sans.woff2": ["geist-sans", "Geist-Variable.woff2"],
  "/fonts/geist-mono.woff2": ["geist-mono", "GeistMono-Variable.woff2"],
}

let fontDir
function geistFontDir() {
  if (fontDir === undefined) {
    try {
      const entry = createRequire(import.meta.url).resolve("geist/font/sans")
      fontDir = path.join(path.dirname(entry), "fonts")
    } catch {
      fontDir = null
    }
  }
  return fontDir
}

const COMMON_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": CSP_HEADER,
}

function send(res, method, status, contentType, body, extraHeaders = {}) {
  res.writeHead(status, {
    ...COMMON_HEADERS,
    ...extraHeaders,
    "Content-Type": contentType,
    "Content-Length": body.byteLength,
  })
  res.end(method === "HEAD" ? undefined : body)
}

function notFound(res, method) {
  send(res, method, 404, "text/plain; charset=utf-8", Buffer.from("Not Found"))
}

/**
 * `/index.json` with a content ETag, so the workbench can poll cheaply with
 * `If-None-Match` and reload only when a run, pull or import rebuilt it.
 */
async function serveIndex(req, res, method, indexPath) {
  let body
  try {
    body = await readFile(indexPath)
  } catch {
    const missing = Buffer.from(JSON.stringify({ error: "Playground index not generated yet" }))
    send(res, method, 404, "application/json; charset=utf-8", missing)
    return
  }
  const etag = `"${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ...COMMON_HEADERS, ETag: etag })
    res.end()
    return
  }
  send(res, method, 200, "application/json; charset=utf-8", body, { ETag: etag })
}

/**
 * Read-only loopback server for the workbench: the flat files under `ui/`,
 * its two fonts and the generated index. Repository sources, raw Playwright reports and any
 * other path return 404. Files are read per request, so UI edits need no restart.
 */
function createPlaygroundServer({ indexPath }) {
  return createServer(async (req, res) => {
    const method = req.method ?? "GET"
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, {
        Allow: "GET, HEAD",
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      })
      res.end("Method Not Allowed")
      return
    }

    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1")
    if (pathname === "/index.json") {
      await serveIndex(req, res, method, indexPath)
      return
    }

    const font = Object.hasOwn(FONT_FILES, pathname) ? FONT_FILES[pathname] : null
    if (font) {
      const dir = geistFontDir()
      try {
        if (!dir) throw new Error("geist is not installed")
        const body = await readFile(path.join(dir, ...font))
        send(res, method, 200, "font/woff2", body, { "Cache-Control": "max-age=86400" })
      } catch {
        notFound(res, method)
      }
      return
    }

    const name = pathname === "/" ? "index.html" : UI_FILE.exec(pathname)?.[1]
    if (!name) {
      notFound(res, method)
      return
    }
    try {
      const body = await readFile(path.join(UI_DIR, name))
      send(res, method, 200, CONTENT_TYPES[path.extname(name)], body)
    } catch {
      notFound(res, method)
    }
  })
}

export async function startPlaygroundServer({ indexPath, port = 4173 }) {
  const server = createPlaygroundServer({ indexPath })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", resolve)
  })
  const address = server.address()
  const actualPort = typeof address === "object" && address ? address.port : port
  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/`,
    close: () => closeHttpServer(server),
  }
}
