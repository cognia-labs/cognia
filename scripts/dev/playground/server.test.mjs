import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startPlaygroundServer } from "./server.mjs"

test("playground server binds loopback, serves fixed assets + index.json, and blocks everything else", async () => {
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
    assert.ok((await htmlRes.text()).includes("Cognia Journey Playground"))

    const jsonRes = await fetch(`${instance.url}index.json`)
    assert.equal(jsonRes.status, 200)
    assert.deepEqual(await jsonRes.json(), { schemaVersion: 1, ok: true })

    // Traversal, arbitrary files, and write methods are rejected
    assert.equal((await fetch(`${instance.url}../package.json`)).status, 404)
    assert.equal((await fetch(`${instance.url}package.json`)).status, 404)
    assert.equal((await fetch(`${instance.url}playwright-report/index.html`)).status, 404)
    assert.equal((await fetch(instance.url, { method: "POST" })).status, 405)
  } finally {
    await instance.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
