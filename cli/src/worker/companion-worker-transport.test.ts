import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto"
import { mkdtempSync, openAsBlob, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import net from "node:net"
import tls from "node:tls"
import { WebSocketServer } from "ws"

import {
  CompanionWorkerTransport,
  CompanionWorkerTransportError,
  normalizeSpkiFingerprint,
  verifyPinnedPeer,
} from "./companion-worker-transport"
import { CONNECT_TIMEOUT_CODE, neverSent } from "../util/connect-phase"

describe("CompanionWorkerTransport pinning", () => {
  it("normalizes SHA-256 SPKI fingerprints", () => {
    const hex = "ab".repeat(32)
    expect(normalizeSpkiFingerprint(`sha256:${hex.match(/../g)!.join(":")}`)).toEqual(
      Buffer.from(hex, "hex")
    )
    expect(() => normalizeSpkiFingerprint("not-a-pin")).toThrow(CompanionWorkerTransportError)
  })

  it("compares the exported peer SPKI in constant-size digest form", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    const digest = createHash("sha256")
      .update(publicKey.export({ type: "spki", format: "der" }))
      .digest("hex")
    const socket = {
      getPeerX509Certificate: () => ({ publicKey }),
    } as unknown as tls.TLSSocket

    expect(() => verifyPinnedPeer(socket, digest)).not.toThrow()
    expect(() => verifyPinnedPeer(socket, "00".repeat(32))).toThrow("does not match")
    expect(() =>
      verifyPinnedPeer(
        { getPeerX509Certificate: () => undefined } as unknown as tls.TLSSocket,
        digest
      )
    ).toThrow("did not provide")
  })

  it("uses the standard fetch/CA path when no fingerprint is configured", async () => {
    const original = global.fetch
    const fetchMock = jest.fn(async () => new Response("ok"))
    global.fetch = fetchMock as never
    try {
      const transport = new CompanionWorkerTransport()
      await transport.fetch("https://public.example/health", { method: "GET" })
      expect(fetchMock).toHaveBeenCalledWith(
        "https://public.example/health",
        expect.not.objectContaining({ serverFingerprint: expect.anything() })
      )
    } finally {
      global.fetch = original
    }
  })

  it("accepts a matching self-signed pin for HTTPS and WSS and rejects a wrong pin", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "cognia-worker-tls-"))
    const keyPath = path.join(directory, "key.pem")
    const certPath = path.join(directory, "cert.pem")
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
        "-days",
        "1",
      ],
      { stdio: "ignore" }
    )
    const certificate = readFileSync(certPath)
    const pin = createHash("sha256")
      .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }))
      .digest("hex")
    const server = https.createServer(
      { key: readFileSync(keyPath), cert: certificate },
      (request, response) => {
        if (request.url === "/stream") {
          response.writeHead(200, { "content-type": "text/event-stream" })
          response.write("data: first\n\n")
          return
        }
        const chunks: Buffer[] = []
        request.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
        request.on("end", () => {
          response.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": ["a=1", "b=2"],
          })
          response.end(
            JSON.stringify({
              ok: true,
              method: request.method,
              body: Buffer.concat(chunks).toString("utf8"),
              ...(request.url === "/upload" ? { length: request.headers["content-length"] } : {}),
            })
          )
        })
      }
    )
    const wss = new WebSocketServer({ server })
    wss.on("connection", (socket) => {
      socket.send("worker-frame")
      socket.on("message", () => socket.send(Buffer.from("binary-frame")))
    })
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("missing TLS test address")
    const transport = new CompanionWorkerTransport()
    try {
      const response = await transport.fetch(`https://localhost:${address.port}/health`, {
        method: "GET",
        serverFingerprint: pin,
      })
      await expect(response.json()).resolves.toEqual({ ok: true, method: "GET", body: "" })
      const posted = await transport.fetch(`https://localhost:${address.port}/ticket`, {
        method: "POST",
        body: "payload",
        serverFingerprint: `sha256-${pin}`,
      })
      await expect(posted.json()).resolves.toEqual({ ok: true, method: "POST", body: "payload" })
      const uploaded = await transport.fetchPinned(`https://localhost:${address.port}/upload`, {
        method: "POST",
        body: new Blob(["--b\r\n", await openAsBlob(certPath), "\r\n--b--"]),
        serverFingerprint: pin,
      })
      await expect(uploaded.json()).resolves.toEqual({
        ok: true,
        method: "POST",
        body: `--b\r\n${certificate.toString("utf8")}\r\n--b--`,
        length: String(certificate.byteLength + 12),
      })
      const controller = new AbortController()
      const streaming = await transport.fetch(`https://localhost:${address.port}/stream`, {
        method: "GET",
        serverFingerprint: pin,
        signal: controller.signal,
      })
      const reader = streaming.body!.getReader()
      const first = await reader.read()
      expect(Buffer.from(first.value!).toString("utf8")).toBe("data: first\n\n")
      controller.abort()
      await expect(reader.read()).rejects.toThrow()
      reader.releaseLock()

      const wrongPin = transport.fetch(`https://localhost:${address.port}/health`, {
        method: "GET",
        serverFingerprint: "00".repeat(32),
      })
      await expect(wrongPin).rejects.toThrow("does not match")
      // Refused before the request was handed the socket: it never left.
      await expect(wrongPin.catch((error: unknown) => neverSent(error))).resolves.toBe(true)
      await expect(wrongPin).rejects.toBeInstanceOf(CompanionWorkerTransportError)
      await expect(
        transport.fetch(`http://localhost:${address.port}/health`, {
          method: "GET",
          serverFingerprint: pin,
        })
      ).rejects.toThrow("requires an HTTPS")
      await expect(
        transport.fetch(`https://localhost:${address.port}/health`, {
          method: "POST",
          body: new URLSearchParams("unsupported=true") as never,
          serverFingerprint: pin,
        })
      ).rejects.toThrow("unsupported request body")
      expect(() =>
        transport.openWebSocket(`ws://localhost:${address.port}/ws/worker`, pin)
      ).toThrow("requires a WSS")

      const socket = transport.openWebSocket(`wss://localhost:${address.port}/ws/worker`, pin)
      const messages: unknown[] = []
      const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve())
      )
      const firstMessage = new Promise<void>((resolve, reject) => {
        socket.addEventListener("message", (event) => {
          messages.push(event.data)
          if (messages.length === 1) resolve()
        })
        socket.addEventListener("error", (event) => reject(event.error))
      })
      await firstMessage
      expect(messages[0]).toBe("worker-frame")
      expect(socket.bufferedAmount).toBe(0)
      socket.send("ping")
      await new Promise<void>((resolve) => {
        const poll = () => {
          if (messages.length >= 2) resolve()
          else setImmediate(poll)
        }
        poll()
      })
      expect(Buffer.isBuffer(messages[1])).toBe(true)
      socket.close()
      await closed

      const wrongPinSocket = transport.openWebSocket(
        `wss://localhost:${address.port}/ws/worker`,
        "00".repeat(32)
      )
      await expect(
        new Promise((resolve, reject) => {
          wrongPinSocket.addEventListener("open", resolve)
          wrongPinSocket.addEventListener("error", (event) => reject(event.error))
        })
      ).rejects.toThrow("does not match")

      const standardCaSocket = transport.openWebSocket(`wss://localhost:${address.port}/ws/worker`)
      await expect(
        new Promise((resolve, reject) => {
          standardCaSocket.addEventListener("open", resolve)
          standardCaSocket.addEventListener("error", (event) => reject(event.error))
        })
      ).rejects.toThrow()
    } finally {
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("gives up connecting after its connect deadline, as never sent", async () => {
    // Accepts TCP and never answers the ClientHello, like a black-holed route.
    const held: net.Socket[] = []
    const server = net.createServer((socket) => {
      held.push(socket)
      socket.resume()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as net.AddressInfo).port
    try {
      const started = Date.now()
      const failure = await new CompanionWorkerTransport()
        .fetchPinned(
          `https://127.0.0.1:${port}/api/_rpc/x`,
          { method: "POST", body: "{}", serverFingerprint: "ab".repeat(32) },
          80
        )
        .then(
          () => undefined,
          (error: unknown) => error
        )
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(failure).toMatchObject({ name: "HostConnectError", code: CONNECT_TIMEOUT_CODE })
      expect(neverSent(failure)).toBe(true)
    } finally {
      for (const socket of held) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it("gives up as soon as the caller aborts, even mid-handshake", async () => {
    // Accepts the TCP connection and never answers the TLS ClientHello: the
    // pinned agent is still waiting for the handshake when the abort lands.
    const held: net.Socket[] = []
    const closed: Array<Promise<void>> = []
    const server = net.createServer((socket) => {
      held.push(socket)
      socket.resume()
      closed.push(new Promise((resolve) => socket.once("close", () => resolve())))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as net.AddressInfo).port
    try {
      const transport = new CompanionWorkerTransport()
      const controller = new AbortController()
      const started = Date.now()
      const request = transport.fetch(`https://127.0.0.1:${port}/api/auth/config`, {
        method: "GET",
        serverFingerprint: "ab".repeat(32),
        signal: controller.signal,
      })
      setTimeout(() => controller.abort(), 50)
      await expect(request).rejects.toMatchObject({ name: "AbortError" })
      expect(Date.now() - started).toBeLessThan(2_000)
      // The half-open connection was torn down, not left to keep the process alive.
      expect(held).toHaveLength(1)
      await Promise.all(closed)

      const aborted = new AbortController()
      aborted.abort()
      await expect(
        transport.fetch(`https://127.0.0.1:${port}/`, {
          method: "GET",
          serverFingerprint: "ab".repeat(32),
          signal: aborted.signal,
        })
      ).rejects.toMatchObject({ name: "AbortError" })
    } finally {
      for (const socket of held) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

it("settles when a socket closes silently before TLS negotiation", async () => {
  const socket = new net.Socket()
  const connect = jest.spyOn(tls, "connect").mockImplementationOnce(() => {
    queueMicrotask(() => socket.destroy())
    return socket as tls.TLSSocket
  })
  try {
    await expect(
      new CompanionWorkerTransport().fetchPinned(
        "https://127.0.0.1/health",
        { method: "GET", serverFingerprint: "ab".repeat(32) },
        80
      )
    ).rejects.toMatchObject({ name: "HostConnectError", code: "COGNIA_CONNECT_FAILED" })
  } finally {
    connect.mockRestore()
  }
})

it.each([undefined, "ab".repeat(32)])(
  "ends a request the Host never answers at its deadline (pin: %s)",
  async (serverFingerprint) => {
    const held: net.Socket[] = []
    const server = net.createServer((socket) => held.push(socket))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as net.AddressInfo
    const scheme = serverFingerprint ? "https" : "http"
    try {
      await expect(
        new CompanionWorkerTransport().fetch(`${scheme}://127.0.0.1:${port}/api`, {
          method: "POST",
          timeoutMs: 50,
          ...(serverFingerprint ? { serverFingerprint } : {}),
        })
      ).rejects.toMatchObject({ name: "TimeoutError" })
    } finally {
      for (const socket of held) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
)
