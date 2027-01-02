/**
 * Regression coverage for scripts/e2e/serve-out.mjs — the static-export
 * server the Playwright suite uses under PLAYWRIGHT_STATIC=1.
 *
 * Run with: node --test scripts/e2e/serve-out.test.mjs
 */

import { test } from "node:test"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createConnection } from "node:net"
import { closeHttpServer } from "./close-http-server.mjs"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  contentTypeFor,
  resolveFilePath,
  exportHasE2eMarker,
  createOutServer,
  E2E_MARKER,
  parseArgs,
} from "./serve-out.mjs"

test("parseArgs uses safe defaults and validates the port", () => {
  assert.deepEqual(parseArgs([]), {
    host: "127.0.0.1",
    port: 3000,
    root: "out",
    skipMarkerCheck: false,
  })
  assert.deepEqual(parseArgs(["--port", "0", "--root", "fixture", "--skip-e2e-marker-check"]), {
    host: "127.0.0.1",
    port: 0,
    root: "fixture",
    skipMarkerCheck: true,
  })
  assert.throws(() => parseArgs(["--port", "65536"]), /between 0 and 65535/)
  assert.throws(() => parseArgs(["--unknown"]), /unknown option/i)
})

/** Build a minimal fake `out/` export in a temp dir. */
function makeExport({ withMarker = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "serve-out-"))
  writeFileSync(join(root, "index.html"), "<html>home</html>")
  writeFileSync(join(root, "goals.html"), "<html>goals</html>")
  writeFileSync(join(root, "404.html"), "<html>missing</html>")
  mkdirSync(join(root, "goals"), { recursive: true })
  writeFileSync(join(root, "goals", "__next.goals.txt"), "rsc-payload")
  mkdirSync(join(root, "nested"), { recursive: true })
  writeFileSync(join(root, "nested", "index.html"), "<html>nested-index</html>")
  const chunks = join(root, "_next", "static", "chunks")
  mkdirSync(chunks, { recursive: true })
  writeFileSync(
    join(chunks, "main-abc123.js"),
    withMarker ? `window.${E2E_MARKER}=async()=>{}` : "console.log('prod')"
  )
  writeFileSync(join(chunks, "styles.css"), "body{}")
  return root
}

test("an absent or ordinary web build fails before listening and gives the E2E build command", (t) => {
  const root = makeExport({ withMarker: false })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of [root, join(root, "missing")]) {
    const run = spawnSync(
      process.execPath,
      ["scripts/e2e/serve-out.mjs", "--root", dir, "--port", "0"],
      {
        encoding: "utf8",
        timeout: 5_000,
      }
    )
    assert.equal(run.status, 1)
    assert.doesNotMatch(run.stdout, /serving /)
    assert.match(run.stderr, /pnpm test:e2e:build/)
  }
})

for (const native of [false, true]) {
  test(`a managed static server releases its port when ${native ? "Tauri" : "Playwright"} disappears`, async (t) => {
    const root = makeExport()
    const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"])
    const ownerVariable = native ? "COGNIA_DEV_LAUNCHER_PID" : "COGNIA_E2E_OWNER_PID"
    const child = spawn(
      process.execPath,
      [
        "scripts/e2e/serve-out.mjs",
        "--root",
        root,
        "--port",
        "0",
        ...(native ? ["--native-smoke"] : []),
      ],
      {
        env: { ...process.env, PLAYWRIGHT_PERF_CACHE: "0", [ownerVariable]: String(owner.pid) },
      }
    )
    t.after(() => {
      if (owner.exitCode === null) owner.kill()
      if (child.exitCode === null) child.kill()
      rmSync(root, { recursive: true, force: true })
    })
    const signal = AbortSignal.timeout(10_000)
    const [line] = await Promise.race([
      once(child.stdout, "data", { signal }),
      once(child, "exit", { signal }),
    ])
    const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
    assert.ok(url)
    const response = await fetch(url, { signal: AbortSignal.timeout(4000) })
    assert.equal(await response.text(), "<html>home</html>")
    assert.equal(response.headers.get("cache-control"), "no-store")
    const script = await fetch(`${url}/_next/static/chunks/main-abc123.js`, { signal })
    assert.equal(script.status, 200)
    assert.equal(
      script.headers.get("cache-control"),
      native ? "public, max-age=31536000, immutable" : "no-store"
    )
    const missing = await fetch(`${url}/_next/static/gone.js`, { signal })
    assert.equal(missing.status, 404)
    assert.equal(missing.headers.get("cache-control"), "no-store")
    const file = "cognia-native-automation-smoke.html"
    const boot = await fetch(new URL(file, url), { signal })
    assert.equal(boot.status, native ? 200 : 404)
    if (native) {
      assert.match(await boot.text(), /<title>Cognia native automation verification/)
      assert.equal(boot.headers.get("cache-control"), "no-store")
      const head = await fetch(new URL(file, url), { method: "HEAD", signal })
      assert.equal(head.status, 200)
      assert.equal(await head.text(), "")
      assert.equal(existsSync(join(root, file)), false)
    }
    const stopped = once(child, "exit", { signal: AbortSignal.timeout(4000) })
    owner.stdin.end()
    const [code] = await stopped
    assert.equal(code, 0)
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(2000) }), /fetch failed/)
  })
}

test("the native server cannot be combined with docs or a disabled E2E check", () => {
  for (const flag of ["--docs", "--skip-e2e-marker-check"]) {
    assert.throws(() => parseArgs(["--native-smoke", flag]), /requires an E2E export/)
  }
})

test("shutdown releases an in-flight static request before its body arrives", async (t) => {
  const root = makeExport()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const server = createOutServer(root)
  const startup = AbortSignal.timeout(4000)
  server.listen(0, "127.0.0.1")
  t.after(() => {
    if (server.listening) server.close()
  })
  await once(server, "listening", { signal: startup })
  const socket = createConnection({
    host: "127.0.0.1",
    port: server.address().port,
    signal: startup,
  })
  t.after(() => socket.destroy())
  await once(socket, "connect", { signal: startup })
  socket.write(
    "GET / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8\r\nExpect: 100-continue\r\n\r\n"
  )
  let ack = ""
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    ack += chunk.toString("ascii")
    if (ack.includes("\r\n\r\n")) break
  }
  assert.match(ack, /^HTTP\/1\.1 100 Continue\r\n/)
  const deadline = AbortSignal.timeout(1_000)
  const closed = once(server, "close", { signal: deadline })
  await Promise.all([closeHttpServer(server), closed])
  assert.equal(server.listening, false)
})

async function withServer(root, fn, options) {
  const server = createOutServer(root, options)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await fn(base)
  } finally {
    await closeHttpServer(server)
  }
}

test("resolveFilePath maps export-style routes", async () => {
  const root = makeExport()
  assert.equal(await resolveFilePath(root, "/"), join(root, "index.html"))
  assert.equal(await resolveFilePath(root, "/goals"), join(root, "goals.html"))
  // Directory with no index.html falls back to the sibling .html file.
  assert.equal(await resolveFilePath(root, "/goals/"), join(root, "goals.html"))
  assert.equal(await resolveFilePath(root, "/nested"), join(root, "nested", "index.html"))
  assert.equal(
    await resolveFilePath(root, "/goals/__next.goals.txt"),
    join(root, "goals", "__next.goals.txt")
  )
  assert.equal(await resolveFilePath(root, "/does-not-exist"), null)
  rmSync(root, { recursive: true, force: true })
})

test("resolveFilePath rejects traversal and malformed escapes", async () => {
  const root = makeExport()
  assert.equal(await resolveFilePath(root, "/../secret"), null)
  assert.equal(await resolveFilePath(root, "/%2e%2e/%2e%2e/etc/passwd"), null)
  assert.equal(await resolveFilePath(root, "/%zz"), null) // undecodable
  rmSync(root, { recursive: true, force: true })
})

test("contentTypeFor maps known and unknown extensions", () => {
  assert.equal(contentTypeFor("a.html"), "text/html; charset=utf-8")
  assert.equal(contentTypeFor("a.woff2"), "font/woff2")
  assert.equal(contentTypeFor("a.unknownext"), "application/octet-stream")
})

test("the server checks entry scripts before unrelated lazy chunks and still verifies the bytes", (t) => {
  const root = makeExport({ withMarker: false })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const chunks = join(root, "_next", "static", "chunks")
  const entry = join(chunks, "shell.js")
  writeFileSync(
    join(root, "index.html"),
    [
      '<script src="/_next/static/chunks/shell.js?build=2"></script>',
      '<script src="/_next/static/chunks/../outside.js"></script>',
    ].join("")
  )
  writeFileSync(join(chunks, "..", "outside.js"), E2E_MARKER)
  writeFileSync(entry, E2E_MARKER)
  const reads = []
  assert.equal(
    exportHasE2eMarker(root, (file) => {
      reads.push(file)
      return readFileSync(file)
    }),
    true
  )
  assert.deepEqual(reads, [entry])
  writeFileSync(entry, "console.log('rebuilt')")
  assert.equal(exportHasE2eMarker(root), false)
  mkdirSync(join(chunks, "nested"))
  writeFileSync(join(chunks, "nested", "lazy.mjs"), E2E_MARKER)
  assert.equal(exportHasE2eMarker(root), true)
})

test("exportHasE2eMarker detects the bridge marker in chunks", () => {
  const withMarker = makeExport({ withMarker: true })
  const withoutMarker = makeExport({ withMarker: false })
  assert.equal(exportHasE2eMarker(withMarker), true)
  assert.equal(exportHasE2eMarker(withoutMarker), false)
  assert.equal(exportHasE2eMarker(join(withMarker, "nope")), false)
  rmSync(withMarker, { recursive: true, force: true })
  rmSync(withoutMarker, { recursive: true, force: true })
})

test("server serves routes, assets, 404 page, HEAD, and rejects other methods", async () => {
  const root = makeExport()
  await withServer(root, async (base) => {
    const home = await fetch(`${base}/`)
    assert.equal(home.status, 200)
    assert.match(await home.text(), /home/)

    const goals = await fetch(`${base}/goals?tab=active`)
    assert.equal(goals.status, 200)
    assert.equal(goals.headers.get("content-type"), "text/html; charset=utf-8")
    assert.match(await goals.text(), /goals/)

    const css = await fetch(`${base}/_next/static/chunks/styles.css`)
    assert.equal(css.status, 200)
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8")

    const missing = await fetch(`${base}/definitely-not-a-route`)
    assert.equal(missing.status, 404)
    assert.match(await missing.text(), /missing/)

    const head = await fetch(`${base}/goals`, { method: "HEAD" })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), "")

    const post = await fetch(`${base}/goals`, { method: "POST" })
    assert.equal(post.status, 405)
  })
  rmSync(root, { recursive: true, force: true })
})

test("server returns plain 404 when 404.html itself is absent", async () => {
  const root = makeExport()
  rmSync(join(root, "404.html"))
  await withServer(root, async (base) => {
    const missing = await fetch(`${base}/definitely-not-a-route`)
    assert.equal(missing.status, 404)
    assert.equal(await missing.text(), "Not Found")
  })
  rmSync(root, { recursive: true, force: true })
})

test("caching across visits is limited to successful requests for build assets", async () => {
  const root = makeExport()
  try {
    for (const cacheBuildAssets of [false, true]) {
      await withServer(
        root,
        async (base) => {
          const script = await fetch(`${base}/_next/static/chunks/main-abc123.js`)
          assert.equal(
            script.headers.get("cache-control"),
            cacheBuildAssets ? "public, max-age=31536000, immutable" : "no-store"
          )
          for (const route of ["/", "/_next/static/gone.js"]) {
            const response = await fetch(base + route)
            assert.equal(response.headers.get("cache-control"), "no-store")
          }
        },
        { cacheBuildAssets }
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("docs preview serves locale routes without an app entry or test marker", async () => {
  const root = makeExport({ withMarker: false })
  try {
    rmSync(join(root, "index.html"))
    mkdirSync(join(root, "zh"))
    writeFileSync(join(root, "zh.html"), "home")
    writeFileSync(join(root, "zh", "docs.html"), "docs")
    const options = parseArgs(["--docs", "--root", root])
    await withServer(
      root,
      async (base) => {
        assert.equal(await (await fetch(base + "/")).text(), "home")
        assert.equal(await (await fetch(base + "/docs")).text(), "docs")
        assert.equal(await (await fetch(base + "/zh/docs")).text(), "docs")
      },
      options
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
