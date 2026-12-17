import * as net from "node:net"
import {
  createSharedTcpProxyClient,
  parseTcpProxyAddress,
  tcpProxyRequestId,
} from "./tcp-ndjson-proxy-client"

describe("parseTcpProxyAddress", () => {
  it("parses IPv4, hostname, bare IPv6, and bracketed IPv6 addresses", () => {
    expect(parseTcpProxyAddress("127.0.0.1:4100", "PROXY")).toEqual({
      host: "127.0.0.1",
      port: 4100,
    })
    expect(parseTcpProxyAddress("localhost:8080", "PROXY")).toEqual({
      host: "localhost",
      port: 8080,
    })
    expect(parseTcpProxyAddress("::1:4100", "PROXY")).toEqual({
      host: "::1",
      port: 4100,
    })
    expect(parseTcpProxyAddress("[::1]:4100", "PROXY")).toEqual({
      host: "::1",
      port: 4100,
    })
  })

  it("rejects malformed addresses and out-of-range ports", () => {
    for (const bad of ["", ":4100", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:70000", "[::1]4100"]) {
      expect(() => parseTcpProxyAddress(bad, "PROXY")).toThrow("invalid PROXY value")
    }
  })
})

describe("createSharedTcpProxyClient", () => {
  it("deduplicates cold parallel connects, preserves U+2028/U+2029, and keeps healthy siblings alive on !ok", async () => {
    let accepted = 0
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      accepted++
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
      let buf = ""
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8")
        let nl: number
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          const env = JSON.parse(line)
          const fail = env.args?.fail === true
          setTimeout(
            () => {
              if (!socket.destroyed) {
                socket.write(
                  `${JSON.stringify(
                    fail
                      ? { id: env.id, ok: false, error: "denied" }
                      : { id: env.id, ok: true, result: { text: env.args?.text ?? "ok" } }
                  )}\n`
                )
              }
            },
            fail ? 5 : 20
          )
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const addr = `127.0.0.1:${(server.address() as net.AddressInfo).port}`
    const client = createSharedTcpProxyClient({
      label: "test_proxy",
      envVarName: "TEST_PROXY",
    })

    try {
      const specialText = "line\u2028sep\u2029ok"
      const results = await Promise.all([
        client.send(addr, {
          id: tcpProxyRequestId(),
          token: "t",
          command: "c",
          args: { fail: true },
        }),
        ...Array.from({ length: 19 }, () =>
          client.send(addr, {
            id: tcpProxyRequestId(),
            token: "t",
            command: "c",
            args: { text: specialText },
          })
        ),
      ])
      expect(accepted).toBe(1)
      expect(results[0].ok).toBe(false)
      expect(results[0].error).toBe("denied")
      expect(
        results.slice(1).every((r) => r.ok && (r.result as { text: string }).text === specialText)
      ).toBe(true)
    } finally {
      client.reset()
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("times out stalled requests without leaking pending entries", async () => {
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
      // Intentionally never answers
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const addr = `127.0.0.1:${(server.address() as net.AddressInfo).port}`
    const client = createSharedTcpProxyClient({
      label: "test_proxy",
      envVarName: "TEST_PROXY",
      requestTimeoutMs: 30,
    })

    try {
      await expect(
        client.send(addr, { id: tcpProxyRequestId(), token: "t", command: "c", args: {} })
      ).rejects.toThrow("test_proxy request timed out after 30ms")
    } finally {
      client.reset()
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
