import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startPlaygroundServer } from "./server.mjs"

test("playground server binds loopback, serves the ui/ assets + index.json, and blocks everything else", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-server-"))
  const indexPath = path.join(dir, "index.json")
  writeFileSync(indexPath, JSON.stringify({ schemaVersion: 1, ok: true }), "utf8")

  const instance = await startPlaygroundServer({ indexPath, port: 0 })
  try {
    assert.ok(instance.url.startsWith("http://127.0.0.1:"))

    const htmlRes = await fetch(instance.url)
    assert.equal(htmlRes.status, 200)
    assert.ok(htmlRes.headers.get("content-security-policy")?.includes("script-src 'self'"))
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff")
    const html = await htmlRes.text()
    assert.ok(html.includes("<title>Journey Playground</title>"))
    assert.ok(html.includes('<script type="module" src="./app.mjs">'))

    for (const asset of [
      "app.mjs",
      "chrome.mjs",
      "dom.mjs",
      "evidence.mjs",
      "icons.mjs",
      "journey.mjs",
      "model.mjs",
      "overview.mjs",
      "parts.mjs",
      "sidebar.mjs",
      "state.mjs",
    ]) {
      const res = await fetch(`${instance.url}${asset}`)
      assert.equal(res.status, 200, asset)
      assert.match(res.headers.get("content-type") ?? "", /^text\/javascript/)
      assert.ok((await res.text()).length > 0)
    }
    const css = await fetch(`${instance.url}styles.css`)
    assert.equal(css.status, 200)
    assert.match(css.headers.get("content-type") ?? "", /^text\/css/)

    // The two typefaces come from the geist package, cacheable, and nothing else under /fonts/.
    for (const font of ["fonts/geist-sans.woff2", "fonts/geist-mono.woff2"]) {
      const res = await fetch(`${instance.url}${font}`)
      assert.equal(res.status, 200, font)
      assert.equal(res.headers.get("content-type"), "font/woff2")
      assert.match(res.headers.get("cache-control") ?? "", /max-age=/)
      assert.ok((await res.arrayBuffer()).byteLength > 1000)
    }
    assert.equal((await fetch(`${instance.url}fonts/Geist-Bold.woff2`)).status, 404)
    assert.equal((await fetch(`${instance.url}fonts/../package.json`)).status, 404)

    const headRes = await fetch(`${instance.url}app.mjs`, { method: "HEAD" })
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), "")

    const jsonRes = await fetch(`${instance.url}index.json`)
    assert.equal(jsonRes.status, 200)
    assert.deepEqual(await jsonRes.json(), { schemaVersion: 1, ok: true })

    // Content ETag: unchanged index answers 304, a rebuilt one a new tag
    const etag = jsonRes.headers.get("etag")
    assert.match(etag ?? "", /^"[\w-]+"$/)
    const notModified = await fetch(`${instance.url}index.json`, {
      headers: { "If-None-Match": etag },
    })
    assert.equal(notModified.status, 304)
    assert.equal(await notModified.text(), "")
    writeFileSync(indexPath, JSON.stringify({ schemaVersion: 1, ok: false }), "utf8")
    const rebuilt = await fetch(`${instance.url}index.json`, { headers: { "If-None-Match": etag } })
    assert.equal(rebuilt.status, 200)
    assert.notEqual(rebuilt.headers.get("etag"), etag)
    assert.deepEqual(await rebuilt.json(), { schemaVersion: 1, ok: false })

    // Only the allowlisted URL paths resolve: not the ui/ directory, sources,
    // traversal, raw reports, or write methods.
    assert.equal((await fetch(`${instance.url}ui/app.mjs`)).status, 404)
    assert.equal((await fetch(`${instance.url}model.test.mjs`)).status, 404)
    assert.equal((await fetch(`${instance.url}missing-file.mjs`)).status, 404)
    assert.equal((await fetch(`${instance.url}%2e%2e%2fserver.mjs`)).status, 404)
    assert.equal((await fetch(`${instance.url}App.mjs`)).status, 404)
    assert.equal((await fetch(`${instance.url}server.mjs`)).status, 404)
    assert.equal((await fetch(`${instance.url}../package.json`)).status, 404)
    assert.equal((await fetch(`${instance.url}package.json`)).status, 404)
    assert.equal((await fetch(`${instance.url}playwright-report/index.html`)).status, 404)
    assert.equal((await fetch(instance.url, { method: "POST" })).status, 405)

    rmSync(indexPath)
    const missing = await fetch(`${instance.url}index.json`)
    assert.equal(missing.status, 404)
    assert.deepEqual(await missing.json(), { error: "Playground index not generated yet" })
  } finally {
    await instance.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test(
  "playground closes while an HTTP client is still sending headers",
  { timeout: 5_000 },
  async (t) => {
    const instance = await startPlaygroundServer({ indexPath: "unused", port: 0 })
    const connected = once(instance.server, "connection")
    const socket = createConnection(instance.port, "127.0.0.1")
    t.after(() => {
      socket.destroy()
      if (instance.server.listening) instance.server.close()
    })
    const [peer] = await connected
    const received = once(peer, "data")
    socket.write("GET / HTTP/1.1\r\nHost: local")
    await received
    const closed = once(instance.server, "close", { signal: AbortSignal.timeout(1_000) })
    await Promise.all([instance.close(), closed])
    assert.equal(instance.server.listening, false)
  }
)
