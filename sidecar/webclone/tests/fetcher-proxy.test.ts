// The route, the time limit and the connections of a page fetch. Imports the
// BUILT output, like the other suites. The target names do not resolve and every
// proxy is on loopback: nothing leaves this machine.

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"

import { fetchWithTimeout, resolveProxyAgent } from "../dist/fetcher.js"

const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [
  name,
  name.toLowerCase(),
])
const inherited = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, process.env[name]]))
const servers: net.Server[] = []

function useProxy(env: Record<string, string>) {
  for (const name of PROXY_VARIABLES) delete process.env[name]
  Object.assign(process.env, env)
}

afterEach(() => {
  for (const name of PROXY_VARIABLES) {
    if (inherited[name] === undefined) delete process.env[name]
    else process.env[name] = inherited[name]
  }
  for (const server of servers.splice(0)) {
    if (server instanceof http.Server) server.closeAllConnections()
    server.close()
  }
})

async function listen(server: net.Server): Promise<number> {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

/** A SOCKS5 proxy that sends every accepted request to `origin`. */
async function socksProxy(origin: number) {
  const targets: string[] = []
  const firstBytes: number[] = []
  const port = await listen(
    net.createServer((client) => {
      client.on("error", () => {})
      client.once("data", () => {
        client.write(Buffer.from([5, 0]))
        client.once("data", (request: Buffer) => {
          const end = 5 + request[4]
          targets.push(`${request.subarray(5, end).toString()}:${request.readUInt16BE(end)}`)
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          client.once("data", (first: Buffer) => {
            firstBytes.push(first[0])
            const upstream = net.connect(origin, "127.0.0.1", () => {
              upstream.write(first)
              client.pipe(upstream).pipe(client)
            })
            upstream.on("error", () => client.destroy())
          })
        })
      })
    })
  )
  return { port, targets, firstBytes }
}

test("the Host's bypass list routes the same way here as in the Host", () => {
  const shared = JSON.parse(
    readFileSync(
      new URL("../../../protocol/fixtures/proxy-bypass-cases.json", import.meta.url),
      "utf8"
    )
  ) as { bypass: string[]; cases: Array<{ url: string; direct: boolean }> }
  const env = {
    HTTPS_PROXY: "http://proxy.test:8080",
    NO_PROXY: shared.bypass.join(","),
    COGNIA_NO_PROXY_EXACT: "1",
  }
  for (const { url, direct } of shared.cases) {
    assert.equal(resolveProxyAgent(url, env) === undefined, direct, url)
  }
})

test("every environment a Host writes names a proxy an agent can use", () => {
  const shared = JSON.parse(
    readFileSync(
      new URL("../../../protocol/fixtures/proxy-child-env-cases.json", import.meta.url),
      "utf8"
    )
  ) as { cases: Array<{ name: string; env: Record<string, string>; proxy: unknown }> }
  for (const { name, env, proxy } of shared.cases) {
    for (const url of ["http://page.test/", "https://page.test/"]) {
      assert.equal(resolveProxyAgent(url, env) !== undefined, proxy !== null, `${name} ${url}`)
    }
  }
})

test("a proxy is found in any variable, and an unusable one is refused", () => {
  for (const name of ["HTTP_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    assert.ok(
      resolveProxyAgent("https://page.test/", { [name]: "socks5h://proxy.test:1080" }),
      name
    )
  }
  assert.equal(resolveProxyAgent("https://page.test/", { HTTPS_PROXY: " " }), undefined)
  assert.throws(() => resolveProxyAgent("https://page.test/", { HTTPS_PROXY: "ftp://proxy.test" }))
})

test("resources go through a SOCKS5 proxy, over one connection when they can", async () => {
  const origin = await listen(http.createServer((request, response) => response.end(request.url)))
  const proxy = await socksProxy(origin)
  useProxy({ ALL_PROXY: `socks5://127.0.0.1:${proxy.port}` })

  for (const path of ["/a.css", "/b.css"]) {
    const result = await fetchWithTimeout(`http://page.test${path}`, 5_000)
    assert.equal(result.buffer.toString(), path)
  }
  assert.deepEqual(proxy.targets, ["page.test:80"])

  // An https: resource speaks TLS inside the tunnel (22 opens a handshake).
  await assert.rejects(fetchWithTimeout("https://page.test/", 5_000))
  assert.equal(proxy.targets.at(-1), "page.test:443")
  assert.equal(proxy.firstBytes.at(-1), 22)
})

test("an http: resource is asked of an HTTP proxy, not tunnelled", async () => {
  const seen: string[] = []
  const port = await listen(
    http.createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`)
      response.end("ok")
    })
  )
  useProxy({ HTTP_PROXY: `http://127.0.0.1:${port}` })
  await fetchWithTimeout("http://page.test/a.css", 5_000)
  await fetchWithTimeout("http://page.test/b.css", 5_000)
  assert.deepEqual(seen, ["GET http://page.test/a.css", "GET http://page.test/b.css"])
})

test("one time limit covers a request and all of its redirects", async () => {
  let requests = 0
  const port = await listen(
    http.createServer((_request, response) => {
      requests += 1
      setTimeout(() => {
        response.writeHead(302, { location: `/hop-${requests}` })
        response.end()
      }, 180)
    })
  )
  useProxy({ HTTP_PROXY: `http://127.0.0.1:${port}` })
  const started = performance.now()
  await assert.rejects(fetchWithTimeout("http://page.test/", 300), /Timeout after 300ms/)
  assert.ok(performance.now() - started < 1_000)
  assert.equal(requests, 2)
})

test("a redirect that never ends is refused", async () => {
  const port = await listen(
    http.createServer((_request, response) => {
      response.writeHead(302, { location: "/again" })
      response.end()
    })
  )
  useProxy({ HTTP_PROXY: `http://127.0.0.1:${port}` })
  await assert.rejects(fetchWithTimeout("http://page.test/", 5_000), /Too many redirects/)
})

test("a resource over the size limit ends its download", async () => {
  let closed!: () => void
  const connectionClosed = new Promise<void>((resolve) => (closed = resolve))
  const port = await listen(
    http.createServer((_request, response) => {
      response.on("close", closed)
      response.writeHead(200, { "content-length": "1000000" })
      response.write("x")
    })
  )
  useProxy({ HTTP_PROXY: `http://127.0.0.1:${port}` })
  await assert.rejects(fetchWithTimeout("http://page.test/big", 5_000, undefined, 10), {
    name: "SizeLimitError",
  })
  await connectionClosed
})
