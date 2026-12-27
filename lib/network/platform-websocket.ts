"use client"

/**
 * Proxy-aware WebSocket for the desktop Host.
 *
 * A renderer `new WebSocket("wss://…")` bypasses everything the Off/Manual/Auto
 * proxy settings control: there is no `Proxy-Authorization`, no CONNECT tunnel,
 * no bypass list, and no way to attach a header the handshake needs (an
 * `Authorization` bearer, most obviously — the `WebSocket` constructor takes
 * none). On the desktop it is also subject to `connect-src`.
 *
 * Rust already solved this once, for platform connectors: `connectors_ws_open`
 * dials through `wsproxy::connect_via_proxy`, applies `websocket_route_for`
 * (which *fails* rather than silently connecting direct when the user turned
 * WebSocket proxying off), and pumps frames back as Tauri events. That
 * capability was reachable only by importing `lib/connectors/**`, so everything
 * outside the connector subsystem — ACP, canvas collaboration — used a bare
 * socket instead.
 *
 * This is that transport with the connector-shaped naming removed. It adds no
 * Rust: `connectors_ws_*` stays the single WebSocket stack, and the existing
 * connector adapters keep calling it directly.
 *
 * Off Tauri it falls back to the platform `WebSocket`, which is the only option
 * a browser or Capacitor WebView has — and, per the desktop-Host scope, is
 * exactly the behaviour those shells had before.
 *
 * The renderer preallocates the native handle id and subscribes before asking
 * Rust to handshake, so a server's first event cannot race listener setup.
 */

import { loggers } from "@cognia/logging"
import { decodeBase64Bytes } from "@cognia/web-search/bounded-response"

import {
  connectorsWsClose,
  connectorsWsOpen,
  connectorsWsSend,
} from "@/lib/connectors/tauri/commands"
import { connectorListen, type ConnectorUnlistenFn } from "@/lib/connectors/events"
import { isTauri } from "@/lib/tauri"

const log = loggers.network

export interface PlatformWebSocketHandlers {
  /** A text frame. Binary frames arrive on `onBinary` instead. */
  onMessage?: (data: string) => void
  onBinary?: (data: Uint8Array) => void
  /**
   * Terminal, for a connection that opened. One that ends before it opened
   * rejects `createPlatformWebSocket` instead, so a caller hears of it once.
   *
   * `code`/`reason` are null when the peer vanished without a close frame,
   * which is what an abrupt EOF or a read error looks like.
   */
  onClose?: (info: { code: number | null; reason: string | null }) => void
  /** Non-terminal on its own — `onClose` always follows. */
  onError?: (message: string) => void
}

export interface PlatformWebSocketOptions extends PlatformWebSocketHandlers {
  /**
   * Handshake headers. Native only: a browser `WebSocket` cannot send them, so
   * off Tauri this throws rather than connecting without the auth the caller
   * asked for.
   */
  headers?: Record<string, string>
  /**
   * Handshake subprotocols, in preference order.
   *
   * Unlike `headers`, both shells can carry these: the browser constructor
   * takes them directly, and on the handshake they are one header, so the
   * native path sends `Sec-WebSocket-Protocol` itself. That matters because a
   * subprotocol is how a protocol that cannot use a header carries its
   * credential, and without this such a caller had to open a bare socket and
   * miss the proxy entirely.
   */
  protocols?: readonly string[]
  /**
   * Gives up on a connection that has not opened yet: the attempt is released
   * and `createPlatformWebSocket` rejects. End an open one with `close()`.
   */
  signal?: AbortSignal
}

export interface PlatformWebSocket {
  /** Stable handle id. Native only — `"browser"` on the fallback path. */
  readonly id: string
  /** Which transport actually carried the connection. */
  readonly kind: "native" | "browser"
  send(data: string | Uint8Array): Promise<void>
  close(): Promise<void>
}

/** Thrown when handshake headers are requested on a shell that cannot send them. */
export class PlatformWebSocketHeadersUnsupportedError extends Error {
  constructor() {
    super(
      "This shell cannot send WebSocket handshake headers; the browser WebSocket API has no way to set them."
    )
    this.name = "PlatformWebSocketHeadersUnsupportedError"
  }
}

async function openNative(
  options: PlatformWebSocketOptions,
  open: (handleId: string) => Promise<string>,
  createHandleId: () => string,
  onPrepared?: (socket: PlatformWebSocket) => void
): Promise<PlatformWebSocket> {
  const { signal } = options
  const id = createHandleId()
  const unlisteners: ConnectorUnlistenFn[] = []
  let closed = false
  let opening = true
  let cancelled = false
  let closedByPeer = false
  const teardown = () => {
    for (const unlisten of unlisteners) {
      try {
        unlisten()
      } catch (error) {
        log.debug("platform-websocket: unlisten threw during teardown", { error })
      }
    }
    unlisteners.length = 0
  }

  const connect = async (): Promise<PlatformWebSocket> => {
    try {
      unlisteners.push(
        await connectorListen<string>(`connectors://ws/${id}/message`, (event) => {
          options.onMessage?.(event.payload)
        })
      )

      unlisteners.push(
        await connectorListen<string>(`connectors://ws/${id}/binary`, (event) => {
          options.onBinary?.(decodeBase64Bytes(event.payload))
        })
      )
      unlisteners.push(
        await connectorListen<string>(`connectors://ws/${id}/error`, (event) => {
          options.onError?.(event.payload)
        })
      )
      unlisteners.push(
        await connectorListen<unknown>(`connectors://ws/${id}/close`, (event) => {
          if (closed) return
          closed = true
          const payload = event.payload as { code?: unknown; reason?: unknown } | null | undefined
          const code = typeof payload?.code === "number" ? payload.code : null
          const reason = typeof payload?.reason === "string" ? payload.reason : null
          teardown()
          // Rust pumps frames as soon as the upgrade succeeds, so a peer that
          // hangs up at once can overtake the reply to `open`.
          if (opening) closedByPeer = true
          else options.onClose?.({ code, reason })
        })
      )

      const socket: PlatformWebSocket = {
        id,
        kind: "native",
        send: (data) => connectorsWsSend(id, data),
        close: async () => {
          if (closed) return
          closed = true
          teardown()
          // The native handle enters the registry only after the upgrade succeeds.
          // During that wait detach now and release the handle as soon as it exists.
          if (opening) {
            cancelled = true
            return
          }
          await connectorsWsClose(id)
        },
      }
      onPrepared?.(socket)
      signal?.throwIfAborted()
      if (cancelled) return socket
      // Rust raises here when the target would be proxied but the user disabled
      // WebSocket proxying. Every listener already exists before the handshake.
      const openedId = await open(id)
      opening = false
      if (openedId !== id) {
        await connectorsWsClose(openedId).catch(() => undefined)
        throw new Error("native WebSocket returned a different handle id")
      }
      if (cancelled) await connectorsWsClose(id)
      else if (closedByPeer) throw new Error("WebSocket connection closed while opening")
      return socket
    } catch (error) {
      teardown()
      throw error
    }
  }

  if (!signal) return connect()
  // The native handshake cannot be interrupted and may take its whole time
  // limit. An abort ends the caller's wait at once, with the signal's reason;
  // `connect` runs on behind it to release a handle that still arrives.
  let giveUp = () => {}
  const givenUp = new Promise<never>((_, reject) => {
    giveUp = () => {
      if (!opening) return
      cancelled = true
      closed = true
      teardown()
      reject(signal.reason)
    }
  })
  signal.addEventListener("abort", giveUp, { once: true })
  try {
    return await Promise.race([connect(), givenUp])
  } finally {
    signal.removeEventListener("abort", giveUp)
  }
}

function openBrowser(
  url: string,
  options: PlatformWebSocketOptions,
  factory: (url: string, protocols?: readonly string[]) => WebSocket
): Promise<PlatformWebSocket> {
  if (options.headers && Object.keys(options.headers).length > 0) {
    throw new PlatformWebSocketHeadersUnsupportedError()
  }
  return new Promise((resolve, reject) => {
    const socket = factory(url, options.protocols)
    let opened = false
    let closed = false
    const { signal } = options
    const giveUp = () => {
      closed = true
      socket.close()
      reject(signal?.reason)
    }
    signal?.addEventListener("abort", giveUp, { once: true })

    socket.onopen = () => {
      signal?.removeEventListener("abort", giveUp)
      if (closed) return
      opened = true
      resolve({
        id: "browser",
        kind: "browser",
        send: async (data) => {
          if (typeof data === "string") {
            socket.send(data)
            return
          }
          // Copy into an ArrayBuffer-backed view. The shared contract accepts
          // any Uint8Array, including one backed by SharedArrayBuffer, while
          // the DOM WebSocket overload only accepts an ArrayBuffer-backed view.
          const bytes = new Uint8Array(data.byteLength)
          bytes.set(data)
          socket.send(bytes.buffer)
        },
        close: async () => {
          if (closed) return
          closed = true
          socket.close()
        },
      })
    }
    socket.onmessage = (event) => {
      if (typeof event.data === "string") {
        options.onMessage?.(event.data)
        return
      }
      if (!options.onBinary) return
      if (event.data instanceof ArrayBuffer) {
        options.onBinary(new Uint8Array(event.data))
      } else if (typeof Blob !== "undefined" && event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buffer) => options.onBinary?.(new Uint8Array(buffer)))
      }
    }
    socket.onerror = () => {
      if (closed) return
      // The browser event carries no diagnostic detail by design (it would
      // leak cross-origin information), so there is nothing better to report.
      options.onError?.("WebSocket error")
      // Before `onopen`, an error is the connect failing — reject rather than
      // resolve a handle whose socket is already dead.
      if (!opened) reject(new Error(`WebSocket connection to ${url} failed`))
    }
    socket.onclose = (event) => {
      if (closed) return
      closed = true
      signal?.removeEventListener("abort", giveUp)
      if (opened) {
        options.onClose?.({ code: event.code ?? null, reason: event.reason || null })
      } else {
        reject(new Error(`WebSocket connection to ${url} closed before opening`))
      }
    }
  })
}

/**
 * Fold subprotocols into the handshake header the native path sends.
 *
 * `Sec-WebSocket-Protocol` is a comma-separated list, which is what the browser
 * constructor builds from its array too, so the two shells send the same bytes.
 */
export function withSubprotocolHeader(
  headers: Record<string, string> | undefined,
  protocols: readonly string[] | undefined
): Record<string, string> | undefined {
  if (!protocols || protocols.length === 0) return headers
  return { ...headers, "Sec-WebSocket-Protocol": protocols.join(", ") }
}

/**
 * Open a WebSocket through this shell's proxy-aware transport.
 *
 * `deps` exists so tests can pin a shell and a socket factory; production
 * passes nothing.
 */
export async function createPlatformWebSocket(
  url: string,
  options: PlatformWebSocketOptions = {},
  deps: {
    isTauri?: () => boolean
    socketFactory?: (url: string, protocols?: readonly string[]) => WebSocket
    nativeOpen?: (handleId: string) => Promise<string>
    createHandleId?: () => string
    onNativePrepared?: (socket: PlatformWebSocket) => void
  } = {}
): Promise<PlatformWebSocket> {
  options.signal?.throwIfAborted()
  const onTauri = deps.isTauri ?? isTauri
  if (onTauri()) {
    const headers = withSubprotocolHeader(options.headers, options.protocols)
    const open = deps.nativeOpen ?? ((handleId) => connectorsWsOpen(url, headers, handleId))
    return openNative(
      options,
      open,
      deps.createHandleId ?? (() => crypto.randomUUID()),
      deps.onNativePrepared
    )
  }
  const factory =
    deps.socketFactory ??
    ((target: string, protocols?: readonly string[]) =>
      protocols && protocols.length > 0
        ? new WebSocket(target, [...protocols])
        : new WebSocket(target))
  return openBrowser(url, options, factory)
}

// The SDK starts draining above 1 MiB. Allow another frame before failing
// closed, and cap tiny frames independently of their byte count.
const SDK_MAX_BUFFERED_BYTES = 2 * 1024 * 1024
const SDK_MAX_BUFFERED_FRAMES = 1024
const SDK_KEY_PROTOCOL = "openai-insecure-api-key."

/** The provider SDK uses a browser subprotocol for its bearer token. Native
 * handshakes support Authorization directly. Never send both auth channels. */
function sdkHandshake(
  protocols: string | string[] = [],
  headers: Record<string, string | undefined> = {}
) {
  const handshake: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    if (name.toLowerCase() === "sec-websocket-protocol")
      throw new Error("Conflicting WebSocket protocols")
    handshake[name] = value
  }
  const offered: string[] = []
  for (const protocol of typeof protocols === "string" ? [protocols] : protocols) {
    if (!protocol || /[\s,]/u.test(protocol)) throw new Error("Invalid WebSocket protocol")
    if (!protocol.startsWith(SDK_KEY_PROTOCOL)) {
      offered.push(protocol)
      continue
    }
    const token = protocol.slice(SDK_KEY_PROTOCOL.length)
    if (!token || Object.keys(handshake).some((key) => key.toLowerCase() === "authorization")) {
      throw new Error("Invalid WebSocket credentials")
    }
    handshake.Authorization = `Bearer ${token}`
  }
  return { protocols: offered, headers: handshake }
}

type SdkFrame = string | Uint8Array

function frameSize(data: SdkFrame | ArrayBuffer) {
  return typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength
}

/**
 * Constructor-shaped adapter for SDK clients with synchronous send().
 * The SDK maps abort to close(), including while an upgrade is pending.
 * Keep the async connector as the single owner of native transport policy.
 */
export class PlatformSdkWebSocket {
  readyState = 0
  bufferedAmount = 0
  binaryType?: string
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null

  private socket?: PlatformWebSocket
  private readonly outgoing: Array<{ data: SdkFrame; bytes: number }> = []
  private readonly early: SdkFrame[] = []
  private earlyBytes = 0

  constructor(
    url: string | URL,
    protocols?: string | string[],
    options?: {
      headers?: Record<string, string | undefined>
    }
  ) {
    if (!isTauri()) throw new PlatformWebSocketHeadersUnsupportedError()
    let target: URL
    try {
      target = new URL(url)
    } catch {
      throw new Error("Invalid WebSocket URL")
    }
    if (target.protocol !== "wss:" || target.username || target.password)
      throw new Error("A secure WebSocket URL is required")
    const handshake = sdkHandshake(protocols, options?.headers)
    void createPlatformWebSocket(
      target.href,
      {
        ...handshake,
        onMessage: (data) => this.receive(data),
        onBinary: (data) => this.receive(data),
        onError: () => this.finish(1006, true),
        onClose: ({ code }) => this.finish(code ?? 1006, code !== 1000),
      },
      {
        onNativePrepared: (socket) => {
          if (this.readyState === 3) void socket.close().catch(() => {})
          else this.socket = socket
        },
      }
    )
      .then(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.onopen?.({})
        for (const frame of this.early) this.receive(frame)
        this.early.length = 0
        this.earlyBytes = 0
      })
      .catch(() => this.finish(1006, true))
  }

  private receive(data: SdkFrame) {
    if (this.readyState === 0) {
      this.earlyBytes += frameSize(data)
      if (
        this.earlyBytes > SDK_MAX_BUFFERED_BYTES ||
        this.early.length >= SDK_MAX_BUFFERED_FRAMES
      ) {
        this.finish(1009, true)
      } else {
        this.early.push(data)
      }
    } else if (this.readyState === 1) {
      this.onmessage?.({
        data:
          typeof data !== "string" && this.binaryType === "arraybuffer"
            ? data.slice().buffer
            : data,
      })
    }
  }

  send(data: SdkFrame | ArrayBuffer): void {
    if (this.readyState !== 1 || !this.socket) throw new Error("WebSocket is not open")
    const bytes = frameSize(data)
    if (
      this.bufferedAmount + bytes > SDK_MAX_BUFFERED_BYTES ||
      this.outgoing.length >= SDK_MAX_BUFFERED_FRAMES
    ) {
      this.finish(1009, true)
      throw new Error("WebSocket send buffer full")
    }
    // Capture the caller's bytes before it reuses the audio buffer.
    const frame =
      typeof data === "string"
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data.slice(0))
          : Uint8Array.from(data)
    this.outgoing.push({ data: frame, bytes })
    this.bufferedAmount += bytes
    if (this.outgoing.length === 1) void this.drain(this.socket)
  }

  private async drain(socket: PlatformWebSocket) {
    while (this.outgoing.length) {
      const { data, bytes } = this.outgoing[0]
      try {
        await socket.send(data)
      } catch {
        this.finish(1006, true)
        return
      }
      if (this.readyState !== 1) return
      this.outgoing.shift()
      this.bufferedAmount -= bytes
    }
  }

  close(code = 1000, _reason?: string): void {
    this.finish(code, false)
  }

  private finish(code: number, failed: boolean): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.outgoing.length = this.early.length = 0
    this.bufferedAmount = 0
    void this.socket?.close().catch(() => {})
    this.socket = undefined
    // Transport errors and peer-provided reasons may contain credentials.
    if (failed) this.onerror?.(new Error("WebSocket transport failed"))
    this.onclose?.({ code })
  }
}
