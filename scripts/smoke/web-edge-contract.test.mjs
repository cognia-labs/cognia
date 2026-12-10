import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  checkWebEdgeContract,
  firstHashedScript,
  hasCacheableLifetime,
  revalidates,
} from "./web-edge-contract.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const FILES = {
  "/index.html": [
    '<html><script src="/_next/static/chunks/main-app-1a2b.js"></script></html>',
    "text/html",
  ],
  "/404.html": ["<html>not found</html>", "text/html"],
  "/settings.html": ["<html>settings</html>", "text/html"],
  "/settings.txt": ["rsc", "text/plain"],
  "/settings/__next._tree.txt": ["rsc-tree", "text/plain"],
  "/_next/static/chunks/main-app-1a2b.js": ["console.log(1)", "text/javascript"],
  "/sw.js": ["self.x = 1", "text/javascript"],
}

/** A front door that follows the contract (what the Caddyfile does). */
function correctEdge(req, res) {
  const url = new URL(req.url, "http://edge")
  const send = (status, [body, type], cache) => {
    res.writeHead(status, { "content-type": type, "cache-control": cache })
    res.end(body)
  }
  if (/^(.+)\/$/.test(url.pathname) && url.pathname !== "/") {
    res.writeHead(308, { location: `${url.pathname.slice(0, -1)}${url.search}` })
    return res.end()
  }
  const immutable = url.pathname.startsWith("/_next/static/")
  const candidates = url.pathname === "/" ? ["/index.html"] : [url.pathname, `${url.pathname}.html`]
  for (const candidate of candidates) {
    if (FILES[candidate]) {
      return send(
        200,
        FILES[candidate],
        immutable ? "public, max-age=31536000, immutable" : "no-cache"
      )
    }
  }
  return send(404, FILES["/404.html"], "no-store")
}

/** The front door the audit reproduced: catch-all to the home page. */
function legacyEdge(req, res) {
  const url = new URL(req.url, "http://edge")
  const immutable = url.pathname.startsWith("/_next/static/")
  const headers = (type) => ({
    "content-type": type,
    ...(immutable ? { "cache-control": "public, max-age=31536000, immutable" } : {}),
    ...(url.pathname.endsWith(".html") || url.pathname === "/sw.js"
      ? { "cache-control": "no-store" }
      : {}),
  })
  if (url.pathname === "/settings/") {
    res.writeHead(404)
    return res.end()
  }
  const [body, type] = FILES[url.pathname] ?? FILES[`${url.pathname}.html`] ?? FILES["/index.html"]
  res.writeHead(200, headers(type))
  res.end(body)
}

async function serve(handler, run) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    return await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test("cache-control helpers distinguish revalidating, cacheable and uncacheable responses", () => {
  assert.equal(revalidates("no-cache"), true)
  assert.equal(revalidates("no-store"), true)
  assert.equal(revalidates("public, max-age=0, must-revalidate"), true)
  assert.equal(revalidates(""), false)
  assert.equal(revalidates("public, max-age=600"), false)
  assert.equal(hasCacheableLifetime("public, max-age=31536000, immutable"), true)
  assert.equal(hasCacheableLifetime("max-age=60"), true)
  assert.equal(hasCacheableLifetime("no-store"), false)
  assert.equal(hasCacheableLifetime(""), false)
  assert.equal(
    firstHashedScript('<script src="/_next/static/chunks/a-1.js" async=""></script>'),
    "/_next/static/chunks/a-1.js"
  )
  assert.equal(firstHashedScript("<html></html>"), null)
})

test("a front door that follows the contract passes every check", async () => {
  const checks = await serve(correctEdge, (baseUrl) => checkWebEdgeContract({ baseUrl }))
  assert.deepEqual(
    checks.filter((check) => !check.ok),
    []
  )
  assert.equal(checks.length, 11)
})

test("the catch-all front door fails exactly the checks the audit reproduced", async () => {
  const checks = await serve(legacyEdge, (baseUrl) => checkWebEdgeContract({ baseUrl }))
  const failed = checks.filter((check) => !check.ok).map((check) => check.name)
  assert.deepEqual(failed, [
    "home document revalidates",
    "missing chunk is an uncacheable 404",
    "missing public asset is an uncacheable 404",
    "/settings is a revalidating document",
    "/settings.txt RSC payload revalidates",
    "/settings/__next._tree.txt RSC segment revalidates",
    "/settings/ redirects to the slashless URL with its query",
    "unknown route is an uncacheable 404",
  ])
})

test("rejects a root or relative route", async () => {
  await assert.rejects(
    checkWebEdgeContract({ baseUrl: "http://127.0.0.1:1", route: "/" }),
    /absolute, non-root path/
  )
  await assert.rejects(
    checkWebEdgeContract({ baseUrl: "http://127.0.0.1:1", route: "settings" }),
    /absolute, non-root path/
  )
})

/**
 * The repository Caddyfile against a real Caddy. Set CADDY_BIN to a Caddy
 * binary of the line the cognia-web image pins (`caddy:2.10`) to run it.
 */
test(
  "the repository Caddyfile satisfies the contract on a real Caddy",
  { skip: !process.env.CADDY_BIN && "set CADDY_BIN to run against a real Caddy" },
  async () => {
    const work = await mkdtemp(path.join(tmpdir(), "cognia-edge-contract-"))
    let child = null
    try {
      const site = path.join(work, "srv")
      for (const [file, [body]] of Object.entries(FILES)) {
        const target = path.join(site, file)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, body)
      }
      // The proxied routes load a trust pool at startup; any PEM satisfies it.
      const pem = path.join(work, "tls.pem")
      const generated = spawnSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          path.join(work, "key.pem"),
          "-out",
          pem,
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
        ],
        { encoding: "utf8" }
      )
      assert.equal(generated.status, 0, generated.stderr)

      const source = await readFile(path.join(root, "deploy/compose/Caddyfile"), "utf8")
      assert.match(source, /root \* \/srv/)
      assert.match(source, /\/cognia-data\/cognia\/companion\/tls\.pem/)
      const config = path.join(work, "Caddyfile")
      await writeFile(
        config,
        source
          .replaceAll("root * /srv", `root * ${site}`)
          .replaceAll("/cognia-data/cognia/companion/tls.pem", pem)
      )

      const port = 20000 + Math.floor(Math.random() * 20000)
      const baseUrl = `http://127.0.0.1:${port}`
      child = spawn(process.env.CADDY_BIN, ["run", "--config", config, "--adapter", "caddyfile"], {
        env: { ...process.env, COGNIA_DOMAIN: baseUrl, HOME: work, XDG_DATA_HOME: work },
        stdio: ["ignore", "ignore", "pipe"],
      })
      let stderr = ""
      child.stderr.on("data", (chunk) => (stderr += chunk))
      const deadline = Date.now() + 15_000
      for (;;) {
        try {
          await fetch(`${baseUrl}/`)
          break
        } catch {
          if (Date.now() > deadline) assert.fail(`Caddy did not start:\n${stderr}`)
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
      }

      const checks = await checkWebEdgeContract({ baseUrl })
      assert.deepEqual(
        checks.filter((check) => !check.ok),
        []
      )
    } finally {
      child?.kill("SIGTERM")
      await rm(work, { recursive: true, force: true })
    }
  }
)
