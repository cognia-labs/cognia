import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { renderAppJs, renderIndexHtml, renderStylesCss } from "./ui.mjs"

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

const STATIC_ASSETS = new Map([
  ["/", { contentType: "text/html; charset=utf-8", body: () => renderIndexHtml() }],
  ["/index.html", { contentType: "text/html; charset=utf-8", body: () => renderIndexHtml() }],
  ["/styles.css", { contentType: "text/css; charset=utf-8", body: () => renderStylesCss() }],
  ["/app.js", { contentType: "text/javascript; charset=utf-8", body: () => renderAppJs() }],
])

/**
 * Create a read-only loopback server that exposes ONLY the fixed workbench
 * assets and the generated `.cache/playground/index.json`. Repository source,
 * raw Playwright HTML reports, and arbitrary filesystem paths are strictly out
 * of scope and always return 404.
 */
export function createPlaygroundServer({ indexPath }) {
  return createServer((req, res) => {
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

    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname
    const commonHeaders = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": CSP_HEADER,
    }

    if (pathname === "/index.json") {
      if (!existsSync(indexPath)) {
        res.writeHead(404, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: "Playground index not generated yet" }))
        return
      }
      const body = readFileSync(indexPath)
      res.writeHead(200, {
        ...commonHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": body.byteLength,
      })
      res.end(method === "HEAD" ? undefined : body)
      return
    }

    const asset = STATIC_ASSETS.get(pathname)
    if (!asset) {
      res.writeHead(404, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" })
      res.end("Not Found")
      return
    }

    const body = Buffer.from(asset.body(), "utf8")
    res.writeHead(200, {
      ...commonHeaders,
      "Content-Type": asset.contentType,
      "Content-Length": body.byteLength,
    })
    res.end(method === "HEAD" ? undefined : body)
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
  const url = `http://127.0.0.1:${actualPort}/`
  return {
    server,
    port: actualPort,
    url,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
