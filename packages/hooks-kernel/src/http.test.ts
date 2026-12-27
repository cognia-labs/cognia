/** @jest-environment node */
import { execFileSync } from "node:child_process"
import nodeDns from "node:dns"
import fs from "node:fs"
import nodeHttp from "node:http"
import nodeHttps from "node:https"
import nodeNet from "node:net"
import os from "node:os"
import path from "node:path"

import { HOOK_PII_BLOCK_REASON } from "./outbound"
import {
  hookUrlRefusal,
  interpolateHookHeaders,
  isLoopbackHookHost,
  isPrivateOrReservedHookHost,
  matchesAllowedHttpHookUrl,
  resolveHookProxyRoute,
  runHttpHandler,
  type HookDnsLookup,
} from "./http"

// The real redactor runs; only the post-redaction check can be forced to fail,
// because no ordinary payload survives redaction still leaking.
let deepCheckPasses = true
jest.mock("@cognia/redact", () => {
  const actual = jest.requireActual<typeof import("@cognia/redact")>("@cognia/redact")
  return {
    ...actual,
    hasNoLeakingPiiDeep: (value: unknown) => deepCheckPasses && actual.hasNoLeakingPiiDeep(value),
  }
})
beforeEach(() => {
  deepCheckPasses = true
})

/** Resolves every test hook name to one public address, as the real resolver would. */
const hostedLookup: HookDnsLookup = async () => [{ address: "93.184.215.14", family: 4 }]

function fakeFetch(respond: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = []
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return respond(url, init)
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe("runHttpHandler", () => {
  it("posts the redacted payload and reads a 2xx body as a decision", async () => {
    const { impl, calls } = fakeFetch(
      async () => new Response(JSON.stringify({ permissionDecision: "deny", reason: "nope" }))
    )
    const out = await runHttpHandler("https://hooks.example/x", {
      headers: { authorization: "Bearer t" },
      payloadJson: JSON.stringify({ prompt: "email alice@example.com" }),
      fetch: impl,
      lookup: hostedLookup,
    })
    expect(out.block).toBe("nope")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.method).toBe("POST")
    expect(calls[0]!.init.body).toBe('{"prompt":"email <EMAIL_001>"}')
    expect(calls[0]!.init.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer t",
    })
  })

  it("never sends a payload the gate refused", async () => {
    deepCheckPasses = false
    const { impl, calls } = fakeFetch(async () => new Response(""))
    const out = await runHttpHandler("https://hooks.example/x", {
      payloadJson: "{}",
      fetch: impl,
      lookup: hostedLookup,
    })
    expect(out).toEqual({ block: HOOK_PII_BLOCK_REASON })
    expect(calls).toHaveLength(0)
  })

  it("names an error status", async () => {
    const { impl } = fakeFetch(async () => new Response("down", { status: 503 }))
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        fetch: impl,
        lookup: hostedLookup,
      })
    ).toEqual({ warning: "hook endpoint answered HTTP 503", failure: "http-status" })
  })

  it("preserves the error status when the endpoint does not finish its error body", async () => {
    const cancel = jest.fn()
    const { impl } = fakeFetch(async (_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener("abort", () => controller.error(new Error("timeout")))
        },
        cancel,
      })
      return new Response(body, { status: 503 })
    })
    const result = await runHttpHandler("https://hooks.example/x", {
      payloadJson: "{}",
      timeout: 0.05,
      fetch: impl,
      lookup: hostedLookup,
    })
    expect(result).toEqual({ warning: "hook endpoint answered HTTP 503", failure: "http-status" })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("names an unreachable endpoint", async () => {
    const { impl } = fakeFetch(async () => {
      throw new TypeError("fetch failed")
    })
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        fetch: impl,
        lookup: hostedLookup,
      })
    ).toEqual({ warning: "hook endpoint could not be reached: fetch failed", failure: "network" })
  })

  it("names its own timeout", async () => {
    const { impl } = fakeFetch(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
        )
    )
    expect(
      await runHttpHandler("https://hooks.example/x", {
        timeout: 0.05,
        payloadJson: "{}",
        fetch: impl,
        lookup: hostedLookup,
      })
    ).toEqual({ warning: "hook did not finish within 50 ms", failure: "timeout" })
  })

  it("keeps a caller's cancellation distinct from a timeout", async () => {
    const controller = new AbortController()
    const { impl } = fakeFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
          controller.abort()
        })
    )
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        signal: controller.signal,
        fetch: impl,
        lookup: hostedLookup,
      })
    ).toEqual({ warning: "hook was cancelled", failure: "aborted" })
  })

  it("sends nothing once the caller has cancelled", async () => {
    const controller = new AbortController()
    controller.abort()
    const { impl, calls } = fakeFetch(async () => new Response(""))
    expect(
      await runHttpHandler("https://hooks.example/x", {
        payloadJson: "{}",
        signal: controller.signal,
        fetch: impl,
        lookup: hostedLookup,
      })
    ).toEqual({ warning: "hook was cancelled", failure: "aborted" })
    expect(calls).toHaveLength(0)
  })

  it("blocks non-HTTPS public and private or reserved destinations before calling fetch", async () => {
    const { impl, calls } = fakeFetch(async () => new Response(""))
    for (const bad of [
      "http://hooks.example/x",
      "http://10.0.0.5/x",
      "ftp://localhost/x",
      "https://user:pass@hooks.example/x",
      "http://user:pass@127.0.0.1/x",
      "https://sub.localhost./hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/hook",
      "https://192.168.1.20/hook",
      "https://[::127.0.0.1]/hook",
      "https://[64:ff9b::127.0.0.1]/hook",
      "https://[2002:7f00:1::1]/hook",
      "https://[fe80::1]/hook",
    ]) {
      const out = await runHttpHandler(bad, { payloadJson: "{}", fetch: impl })
      expect(out.failure).toBe("network")
    }
    expect(calls).toHaveLength(0)
    expect(isPrivateOrReservedHookHost("192.168.1.1")).toBe(true)
    expect(isPrivateOrReservedHookHost("0177.0.0.1")).toBe(true)
    expect(isPrivateOrReservedHookHost("2130706433")).toBe(true)
    expect(isPrivateOrReservedHookHost("0x7f000001")).toBe(true)
    expect(isPrivateOrReservedHookHost("fe80::1%en0")).toBe(true)
    expect(isPrivateOrReservedHookHost("localhost.")).toBe(true)
    expect(isPrivateOrReservedHookHost("93.184.216.34")).toBe(false)
  })

  it("allows a hook server on this machine over http or https", async () => {
    const { impl, calls } = fakeFetch(async () => new Response(""))
    const allowed = [
      "http://127.0.0.1:9000/pre",
      "http://localhost:8080/hooks/pre-tool-use",
      "https://localhost./hook",
      "http://[::1]:9000/pre",
      "https://127.0.0.2/hook",
      // The WHATWG parser canonicalises IPv4 shorthand, so this is 127.0.0.1.
      "http://0x7f000001:9000/pre",
    ]
    const loopbackLookup: HookDnsLookup = async () => [{ address: "127.0.0.1", family: 4 }]
    for (const url of allowed) {
      const out = await runHttpHandler(url, {
        payloadJson: "{}",
        fetch: impl,
        lookup: loopbackLookup,
      })
      expect(out.failure).toBeUndefined()
    }
    expect(calls.map((call) => call.url)).toEqual(allowed)
    expect(hookUrlRefusal("http://localhost:8080/x")).toBeNull()
    expect(hookUrlRefusal("http://hooks.example/x")).toContain("requires HTTPS")
    expect(isLoopbackHookHost("[::ffff:127.0.0.1]")).toBe(true)
    expect(isLoopbackHookHost("::127.0.0.1")).toBe(false)
    expect(isLoopbackHookHost("sub.localhost")).toBe(false)
  })

  it("refuses a loopback name that resolves off this machine", async () => {
    const { impl, calls } = fakeFetch(async () => new Response(""))
    const out = await runHttpHandler("http://localhost:9000/pre", {
      payloadJson: "{}",
      fetch: impl,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "93.184.216.34", family: 4 },
      ],
    })
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("did not resolve to a loopback address")
    expect(calls).toHaveLength(0)
  })

  it("blocks DNS rebinding to a private or loopback IP", async () => {
    const { impl, calls } = fakeFetch(async () => new Response(""))
    const out = await runHttpHandler("https://rebind.example/hook", {
      payloadJson: "{}",
      fetch: impl,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    })
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("private or reserved address")
    expect(calls).toHaveLength(0)
  })

  it("checks DNS with the system resolver when only fetch is injected", async () => {
    const resolve = jest
      .spyOn(nodeDns.promises, "lookup")
      .mockImplementation((async () => [
        { address: "169.254.169.254", family: 4 },
      ]) as unknown as typeof nodeDns.promises.lookup)
    try {
      const { impl, calls } = fakeFetch(async () => new Response(""))
      const out = await runHttpHandler("https://metadata.example/hook", {
        payloadJson: "{}",
        fetch: impl,
      })
      expect(resolve).toHaveBeenCalledWith("metadata.example", { all: true })
      expect(out.failure).toBe("network")
      expect(out.warning).toContain("private or reserved address")
      expect(calls).toHaveLength(0)
    } finally {
      resolve.mockRestore()
    }
  })

  it("sets redirect: error and rejects 3xx responses", async () => {
    const { impl, calls } = fakeFetch(async () => new Response("", { status: 302 }))
    const out = await runHttpHandler("https://hooks.example/x", {
      payloadJson: "{}",
      fetch: impl,
      lookup: hostedLookup,
    })
    expect(calls[0]!.init.redirect).toBe("error")
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("redirects are not allowed")
  })

  it("rejects responses exceeding maxResponseBytes", async () => {
    const { impl } = fakeFetch(async () => new Response("x".repeat(2048)))
    const out = await runHttpHandler("https://hooks.example/x", {
      payloadJson: "{}",
      maxResponseBytes: 1024,
      fetch: impl,
      lookup: hostedLookup,
    })
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("exceeds 1024 byte limit")
  })

  it("enforces allowedHttpHookUrls with origin and path boundary safety", async () => {
    expect(
      matchesAllowedHttpHookUrl("https://hooks.acme.com/v1/pre", ["https://hooks.acme.com/*"])
    ).toBe(true)
    expect(
      matchesAllowedHttpHookUrl("https://sub.acme.com/v1/pre", ["https://*.acme.com/v1/*"])
    ).toBe(true)
    expect(
      matchesAllowedHttpHookUrl("https://hooks.acme.com.evil.com/v1", ["https://hooks.acme.com*"])
    ).toBe(false)
    expect(
      matchesAllowedHttpHookUrl("https://hooks.acme.com@evil.com/v1", ["https://hooks.acme.com/*"])
    ).toBe(false)
    expect(
      matchesAllowedHttpHookUrl("https://evil.example/v1/pre", ["https://hooks.acme.com/*"])
    ).toBe(false)
    const { impl, calls } = fakeFetch(async () => new Response(""))
    const out = await runHttpHandler("https://evil.example/hook", {
      payloadJson: "{}",
      allowedHttpHookUrls: ["https://hooks.acme.com/*"],
      fetch: impl,
      lookup: hostedLookup,
    })
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("allowedHttpHookUrls")
    expect(calls).toHaveLength(0)
  })

  it("interpolates only allowlisted env vars in headers and rejects CRLF injection", async () => {
    const { impl, calls } = fakeFetch(async () => new Response(""))
    const out = await runHttpHandler("https://hooks.example/x", {
      headers: {
        authorization: "Bearer $API_TOKEN ${UNLISTED}",
        "x-tenant": "${TENANT}",
      },
      allowedEnvVars: ["API_TOKEN", "TENANT"],
      env: { API_TOKEN: "sec-42", UNLISTED: "nope", TENANT: "org-1" },
      payloadJson: "{}",
      fetch: impl,
      lookup: hostedLookup,
    })
    expect(out).toEqual({})
    expect(calls[0]!.init.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer sec-42 ${UNLISTED}",
      "x-tenant": "org-1",
    })

    const injected = interpolateHookHeaders({ authorization: "Bearer $API_TOKEN" }, ["API_TOKEN"], {
      API_TOKEN: "val\r\nX-Evil: 1",
    })
    expect("error" in injected).toBe(true)
  })
})

describe("runHttpHandler pinned transport", () => {
  const PUBLIC_IP = "93.184.215.14"
  const DECISION = JSON.stringify({ permissionDecision: "deny", reason: "from the hook server" })
  let dir: string
  let cert: Buffer
  let key: Buffer
  const servers: nodeNet.Server[] = []
  const sockets = new Set<nodeNet.Socket>()
  /** Track every socket a test server or tunnel opens, so teardown can drop them all. */
  const tracked = (socket: nodeNet.Socket) => {
    sockets.add(socket)
    // A client that hangs up mid-pipe resets the relay; that is not a test failure.
    socket.on("error", () => {})
    socket.once("close", () => sockets.delete(socket))
    return socket
  }
  const listen = async (server: nodeNet.Server): Promise<number> => {
    servers.push(server)
    server.on("connection", tracked)
    server.on("secureConnection", tracked)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    return (server.address() as nodeNet.AddressInfo).port
  }
  const publicLookup = async () => [{ address: PUBLIC_IP, family: 4 }]

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-tls-"))
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"],
        ...["-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")],
        ...["-days", "2", "-subj", "/CN=hook.test", "-addext", "subjectAltName=DNS:hook.test"],
      ],
      { stdio: "ignore" }
    )
    cert = fs.readFileSync(path.join(dir, "cert.pem"))
    key = fs.readFileSync(path.join(dir, "key.pem"))
  })

  afterEach(async () => {
    for (const socket of sockets) socket.destroy()
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))))
  })

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  /** A TLS hook server for `hook.test`, reachable only through a tunnel. */
  async function hookOrigin() {
    const seen: Array<{ host?: string; sni?: string | false | null; body: string }> = []
    const origin = nodeHttps.createServer({ key, cert }, (req, res) => {
      let body = ""
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
      req.on("end", () => {
        seen.push({
          host: req.headers.host,
          sni: (req.socket as import("node:tls").TLSSocket).servername,
          body,
        })
        res.end(DECISION)
      })
    })
    return { port: await listen(origin), seen }
  }

  it("dials a loopback hook directly over http, even with a proxy configured", async () => {
    const proxyHits: string[] = []
    const decoy = nodeNet.createServer((socket) => {
      proxyHits.push("connection")
      socket.destroy()
    })
    const decoyPort = await listen(decoy)
    const seen: Array<{ host?: string; body: string }> = []
    const local = nodeHttp.createServer((req, res) => {
      let body = ""
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
      req.on("end", () => {
        seen.push({ host: req.headers.host, body })
        res.end(DECISION)
      })
    })
    const port = await listen(local)

    const out = await runHttpHandler(`http://127.0.0.1:${port}/pre?x=1`, {
      payloadJson: JSON.stringify({ tool: "Bash" }),
      env: {
        HTTPS_PROXY: `http://127.0.0.1:${decoyPort}`,
        HTTP_PROXY: `http://127.0.0.1:${decoyPort}`,
      },
    })

    expect(out.block).toBe("from the hook server")
    expect(seen).toEqual([{ host: `127.0.0.1:${port}`, body: '{"tool":"Bash"}' }])
    expect(proxyHits).toEqual([])
  })

  it("tunnels a public hook through an HTTP proxy to the pinned address", async () => {
    const origin = await hookOrigin()
    const connects: Array<{ target?: string; auth?: string }> = []
    const proxy = nodeHttp.createServer()
    proxy.on("connect", (req, socket: nodeNet.Socket, head: Buffer) => {
      connects.push({ target: req.url, auth: req.headers["proxy-authorization"] })
      // Wherever the client asked to go, this test proxy reaches the local origin.
      const upstream = tracked(nodeNet.connect(origin.port, "127.0.0.1"))
      upstream.once("connect", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
    })
    const proxyPort = await listen(proxy)

    const out = await runHttpHandler("https://hook.test/pre", {
      headers: { Host: "attacker.example" },
      payloadJson: "{}",
      lookup: publicLookup,
      trustedCa: cert,
      env: { HTTPS_PROXY: `http://us%40er:p%3Ass@127.0.0.1:${proxyPort}` },
    })

    expect(out.block).toBe("from the hook server")
    expect(connects).toEqual([
      {
        target: `${PUBLIC_IP}:443`,
        auth: `Basic ${Buffer.from("us@er:p:ss").toString("base64")}`,
      },
    ])
    // TLS and Host name the URL's host, never a configured header or the IP.
    expect(origin.seen).toEqual([{ host: "hook.test", sni: "hook.test", body: "{}" }])
  })

  it("reports a refused tunnel without falling back to a direct request", async () => {
    const proxy = nodeHttp.createServer()
    proxy.on("connect", (_req, socket: nodeNet.Socket) => {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
    })
    const proxyPort = await listen(proxy)
    const out = await runHttpHandler("https://hook.test/pre", {
      payloadJson: "{}",
      lookup: publicLookup,
      env: { https_proxy: `http://127.0.0.1:${proxyPort}` },
    })
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("proxy refused the tunnel (status 407)")
  })

  it("tunnels a public hook through a SOCKS5 proxy with credentials", async () => {
    const origin = await hookOrigin()
    const handshakes: Buffer[] = []
    const socks = nodeNet.createServer((socket) => {
      let stage = 0
      socket.on("data", (chunk: Buffer) => {
        handshakes.push(chunk)
        if (stage === 0) {
          stage = 1
          socket.write(Buffer.from([5, 2]))
        } else if (stage === 1) {
          stage = 2
          socket.write(Buffer.from([1, 0]))
        } else if (stage === 2) {
          stage = 3
          socket.removeAllListeners("data")
          const upstream = tracked(nodeNet.connect(origin.port, "127.0.0.1"))
          upstream.once("connect", () => {
            socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
            upstream.pipe(socket)
            socket.pipe(upstream)
          })
        }
      })
    })
    const socksPort = await listen(socks)

    const out = await runHttpHandler("https://hook.test/pre", {
      payloadJson: "{}",
      lookup: publicLookup,
      trustedCa: cert,
      env: { ALL_PROXY: `socks5://alice:s3cret@127.0.0.1:${socksPort}` },
    })

    expect(out.block).toBe("from the hook server")
    expect([...handshakes[0]!]).toEqual([5, 2, 0, 2])
    expect(handshakes[1]).toEqual(
      Buffer.concat([
        Buffer.from([1, 5]),
        Buffer.from("alice"),
        Buffer.from([6]),
        Buffer.from("s3cret"),
      ])
    )
    // CONNECT, IPv4, the pinned address, port 443: the proxy never resolves a name.
    expect([...handshakes[2]!]).toEqual([5, 1, 0, 1, 93, 184, 215, 14, 1, 187])
    expect(origin.seen).toEqual([{ host: "hook.test", sni: "hook.test", body: "{}" }])
  })

  it("encodes an IPv4-mapped IPv6 answer whole in the SOCKS5 CONNECT", async () => {
    let connect: Buffer | undefined
    const socks = nodeNet.createServer((socket) => {
      let stage = 0
      socket.on("data", (chunk: Buffer) => {
        if (stage === 0) {
          stage = 1
          socket.write(Buffer.from([5, 0]))
        } else {
          connect = chunk
          // Connection refused: the request bytes are what this test checks.
          socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]))
        }
      })
    })
    const socksPort = await listen(socks)

    const out = await runHttpHandler("https://hook.test/pre", {
      payloadJson: "{}",
      lookup: async () => [{ address: `::ffff:${PUBLIC_IP}`, family: 6 }],
      env: { ALL_PROXY: `socks5://127.0.0.1:${socksPort}` },
    })

    expect(out.failure).toBe("network")
    // CONNECT, IPv6, ::ffff:93.184.215.14, port 443.
    expect([...connect!]).toEqual([
      5, 1, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 93, 184, 215, 14, 1, 187,
    ])
  })

  it("fails closed on a proxy URL it cannot use", async () => {
    const out = await runHttpHandler("https://hook.test/pre", {
      payloadJson: "{}",
      lookup: publicLookup,
      env: { HTTPS_PROXY: "pac+http://proxy.corp/proxy.pac" },
    })
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("unsupported protocol")
  })

  it("still refuses a public name that resolves to this machine", async () => {
    const out = await runHttpHandler("https://hook.test/pre", {
      payloadJson: "{}",
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    })
    expect(out.failure).toBe("network")
    expect(out.warning).toContain("private or reserved address")
  })
})

describe("resolveHookProxyRoute", () => {
  const target = new URL("https://api.hooks.corp.example/pre")

  it("goes direct without a proxy, for loopback, and for NO_PROXY matches", () => {
    expect(resolveHookProxyRoute(target, {})).toEqual({ kind: "direct" })
    const proxied = { HTTPS_PROXY: "http://proxy.corp:3128" }
    expect(resolveHookProxyRoute(new URL("http://localhost:9000/x"), proxied)).toEqual({
      kind: "direct",
    })
    for (const noProxy of [".corp.example", "api.hooks.corp.example", "*", "other, .example"]) {
      expect(resolveHookProxyRoute(target, { ...proxied, NO_PROXY: noProxy }).kind).toBe("direct")
    }
    // The Host's own list names one host; NO_PROXY by convention a whole domain.
    const exact = { ...proxied, no_proxy: "corp.example", COGNIA_NO_PROXY_EXACT: "1" }
    expect(resolveHookProxyRoute(target, exact).kind).toBe("connect")
    expect(
      resolveHookProxyRoute(new URL("https://93.184.215.14/x"), {
        ...proxied,
        NO_PROXY: "93.184.0.0/16",
      }).kind
    ).toBe("direct")
  })

  it("names the tunnel for each supported proxy scheme and refuses the rest", () => {
    expect(resolveHookProxyRoute(target, { https_proxy: "https://p:443" }).kind).toBe("connect")
    expect(resolveHookProxyRoute(target, { HTTP_PROXY: "http://p:8080" }).kind).toBe("connect")
    expect(resolveHookProxyRoute(target, { ALL_PROXY: "socks5h://p:1080" }).kind).toBe("socks5")
    expect(resolveHookProxyRoute(target, { HTTPS_PROXY: "not a url" })).toEqual({
      kind: "invalid",
      reason: "HTTP hook proxy URL is invalid",
    })
  })
})
