/**
 * BridgeClient — the brain's side of `/internal/bridge` (ADR-0059 / T-B1).
 *
 * Implements the `RuntimeBridge` shape the three data-plane installers
 * accept (`listen` + `invoke`), so `installDesktopSyncSource({ bridge })`
 * and friends run VERBATIM against the socket:
 *
 * - `listen(event, handler)` — local subscription; the server's `event`
 *   frames fan out to matching handlers.
 * - `invoke(command, args)` — sends a `respond` frame carrying the Tauri
 *   response-command args verbatim (camelCase `requestId`, exactly what the
 *   installers pass today).
 *
 * Lifecycle: connect → hello → hello_ack; jittered-backoff reconnect with
 * re-hello; server pings answered with pong frames carrying the RSS gauge;
 * `token_refresh` frames update the token used on the next (re)connect.
 */
import {
  MAX_MEDIA_RESPONSE_BYTES,
  type MediaResponse,
  type RuntimeBridge,
} from "@/lib/headless/types"
import { HEADLESS_CONTRACT_VERSION, HEADLESS_EXECUTION_HASH } from "./headless-contract-identity"
import { reconnectDelayMs } from "../runtime/reconnect-delay"

import {
  BRAIN_REFUSED_EXIT_CODE,
  BRIDGE_PROTOCOL_VERSION,
  buildHello,
  buildPong,
  buildRespond,
  buildWorkerFrame,
  parseBridgeFrame,
  serializeBridgeFrame,
  MEDIA_RESPONSE_COMMAND,
  DEFAULT_BRAIN_CAPABILITIES,
  type RuntimeHealthReport,
  type StartupHoldsReport,
} from "./protocol"

/**
 * How long a request that arrived before its runtime waits for it. Shorter than
 * every timeout the server puts on a bridge request (`RUN_API_BRIDGE_TIMEOUT` is
 * the shortest, 10 s): a write the caller was already told had failed must not
 * run afterwards.
 */
const HELD_EVENT_MS = 8_000
/** The server's own bound on requests in flight (`MAX_BRIDGE_IN_FLIGHT`). */
const MAX_HELD_EVENTS = 128

export type BridgeClientState = "idle" | "connecting" | "connected" | "reconnecting" | "closed"

/** The other side's bridge identity, as it reported it. */
export interface BridgePeerIdentity {
  version?: string
  protocol?: number
  executionHash?: string
  contractVersion?: number
}

/**
 * The server and this brain do not speak the same bridge protocol or Headless
 * contract. Not retryable: the brain exits with {@link BRAIN_REFUSED_EXIT_CODE}
 * so its supervisor stops respawning it and reports the mismatch.
 */
export class BridgeRefusedError extends Error {
  readonly exitCode = BRAIN_REFUSED_EXIT_CODE
  constructor(
    readonly reason: "protocol_mismatch" | "contract_mismatch",
    readonly server: BridgePeerIdentity
  ) {
    super(
      `the server refused this brain (${reason}): brain protocol ${BRIDGE_PROTOCOL_VERSION} ` +
        `contract ${HEADLESS_CONTRACT_VERSION} execution ${HEADLESS_EXECUTION_HASH}, server ` +
        `${server.version ?? "unknown"} protocol ${server.protocol ?? "?"} contract ` +
        `${server.contractVersion ?? "?"} execution ${server.executionHash ?? "?"}. ` +
        "The server and brain come from different builds; update the host so both match."
    )
    this.name = "BridgeRefusedError"
  }
}

/** The subset of the WHATWG WebSocket surface the client uses (Node 20+'s
 * global `WebSocket` satisfies it; tests inject fakes). */
export interface WebSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: {
      data?: unknown
      error?: unknown
      message?: unknown
      code?: unknown
      reason?: unknown
    }) => void
  ): void
}

type Handler = (e: { payload: unknown }) => void

export interface BridgeClientOptions {
  /** `wss://127.0.0.1:<port>/internal/bridge` (no query — the token is appended). */
  url: string
  /** Initial service token; refreshed by `token_refresh` frames. */
  token: string
  accountId: string
  brainVersion?: string
  capabilities?: string[]
  // ── Injectable seams (tests) ────────────────────────────────────────────────
  wsFactory?: (url: string) => WebSocketLike
  now?: () => number
  random?: () => number
  /** Schedule a deferred call; returns a cancel fn. Defaults to setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void
  /** Fail the handshake when hello_ack does not arrive in time. */
  helloAckTimeoutMs?: number
  /** Disable automatic reconnection (tests, one-shot probes). */
  reconnect?: boolean
  onStateChange?: (state: BridgeClientState) => void
  onTokenRefresh?: (token: string) => void
  onWorkerAttach?: (worker: {
    connectionId: string
    hostRef: string
    manifest: Record<string, unknown>
  }) => void
  onWorkerFrame?: (connectionId: string, frame: string) => void
  onWorkerDetach?: (worker: { connectionId: string; hostRef: string; reason: string }) => void
  /** RSS gauge for pong frames. */
  rss?: () => { rssBytes: number; lastFlushAt: number }
  /** Runs executing now, for pong frames (the host's idle check). */
  activeRuns?: () => number
  /** Headless runtimes that failed to start, for pong frames. */
  failedRuntimes?: () => readonly string[]
  /** Presence advertises runtime-health in hello, closing the first-pong startup window. */
  runtimeHealth?: () => RuntimeHealthReport
  /** What this start holds under its startup policy (ADR-0260), for pong frames. */
  startupHolds?: () => StartupHoldsReport
  /** Work accepted and not started, or undefined before the first count. */
  queuedWork?: () => number | undefined
  log?: (level: "info" | "warn" | "error", message: string) => void
}

function redactBridgeErrorDetail(value: string): string {
  return value
    .replace(/([?&]token=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(authorization:\s*(?:bearer\s+)?)[^\s,;]+/gi, "$1[redacted]")
}

function describeBridgeSocketError(event: {
  error?: unknown
  message?: unknown
  code?: unknown
}): string | null {
  const parts: string[] = []
  let current = event.error
  for (let depth = 0; current != null && depth < 3; depth += 1) {
    if (current instanceof Error) {
      if (current.message) parts.push(current.message)
      current = current.cause
      continue
    }
    if (typeof current === "string") parts.push(current)
    break
  }
  if (parts.length === 0 && typeof event.message === "string" && event.message) {
    parts.push(event.message)
  }
  if (parts.length === 0 && (typeof event.code === "string" || typeof event.code === "number")) {
    parts.push(`code ${event.code}`)
  }
  return parts.length > 0 ? redactBridgeErrorDetail(parts.join(": ")) : null
}

function defaultWsFactory(url: string): WebSocketLike {
  const ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket
  if (!ctor) {
    throw new Error("no global WebSocket (Node >= 20 required)")
  }
  return new ctor(url)
}

/** The id a bridged request and its answer share; the sync channel spells it `request_id`. */
function requestIdOf(value: unknown): string | undefined {
  const { requestId, request_id: snakeId } = (value ?? {}) as Record<string, unknown>
  const id = requestId ?? snakeId
  return typeof id === "string" ? id : undefined
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

export class BridgeClient implements RuntimeBridge {
  private readonly opts: BridgeClientOptions
  private readonly handlers = new Map<string, Set<Handler>>()
  /** Requests that came while the runtimes that answer them were starting. */
  private held: Array<{ event: string; payload: unknown; at: number }> = []
  /** Requests handed to a runtime during the start and not answered yet, by id. */
  private readonly answering = new Set<string>()
  private onAllAnswered: (() => void) | null = null
  private socket: WebSocketLike | null = null
  private state: BridgeClientState = "idle"
  private token: string
  private attempts = 0
  private cancelTimer: (() => void) | null = null
  private connectResolve: (() => void) | null = null
  private connectReject: ((err: Error) => void) | null = null
  private settleEnded!: (reason: Error | null) => void

  /**
   * Resolves when the client has stopped for good, at the first connection or
   * at any later one: with the reason when the server ended it, with null after
   * {@link close}. The owner must exit on a reason, since nothing reconnects.
   */
  readonly ended: Promise<Error | null>

  constructor(opts: BridgeClientOptions) {
    this.opts = opts
    this.token = opts.token
    this.ended = new Promise((resolve) => {
      this.settleEnded = resolve
    })
  }

  getState(): BridgeClientState {
    return this.state
  }

  /**
   * Resolves once the first hello/hello_ack handshake completes; rejects when
   * the client stops for good before that.
   */
  connect(): Promise<void> {
    if (this.state === "closed") {
      return Promise.reject(new Error("bridge client is closed"))
    }
    const promise = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject
    })
    this.setState("connecting")
    this.open()
    return promise
  }

  /** Stop reconnecting and close the socket. */
  close(): void {
    this.end(null)
  }

  // ── RuntimeBridge ───────────────────────────────────────────────────────────

  async listen<T>(event: string, handler: (e: { payload: T }) => void): Promise<() => void> {
    let set = this.handlers.get(event)
    if (!set) {
      set = new Set()
      this.handlers.set(event, set)
    }
    const entry = handler as Handler
    set.add(entry)
    this.deliverHeld(event)
    return () => {
      set.delete(entry)
      if (set.size === 0) this.handlers.delete(event)
    }
  }

  async invoke(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.state !== "connected" || !this.socket) {
      // The server's pending request has already failed fast on disconnect;
      // dropping the response (loudly) beats an unhandled rejection inside
      // the fire-and-forget installer handlers.
      this.log("warn", `bridge invoke(${name}) dropped: not connected`)
      return null
    }
    this.socket.send(serializeBridgeFrame(buildRespond(name, args)))
    this.markAnswered(requestIdOf(args))
    return null
  }

  /**
   * Resolves once every request a runtime has taken is answered, after at most
   * `maxMs`. Starting a runtime loads its modules on the event loop, so a
   * request taken just before would wait for all of it. A request that outlasts
   * one wait is not waited for again.
   */
  async settleRequests(maxMs: number): Promise<void> {
    // Frames that came while the loop was blocked are read on its next turn.
    await nextTurn()
    if (this.answering.size === 0) return
    await new Promise<void>((resolve) => {
      const cancel = this.schedule(resolve, maxMs)
      this.onAllAnswered = () => {
        cancel()
        resolve()
      }
    })
    this.onAllAnswered = null
    this.answering.clear()
    // And the answer leaves on the turn after it was written.
    await nextTurn()
  }

  /**
   * Answer a session-media read over the WS bridge.
   *
   * The v3 frame set is newline-delimited JSON text and `ws_bridge.rs` reads
   * only `Message::Text`, so the bytes ride as base64 inside an ordinary
   * `respond` payload rather than as a binary frame. That costs 33% inflation
   * on a payload already capped at 10 MB, against a 64 MB frame ceiling, and
   * buys not having to bump `BRIDGE_PROTOCOL_VERSION` and upgrade both halves
   * in lockstep for one command.
   *
   * The payload is typed rather than a header bag. Tauri normalizes header
   * casing and a JSON object does not, so mirroring "headers" across the two
   * transports would make casing drift a silent 404 on one of them.
   */
  async respondMedia({ requestId, bytes, mediaType, etag, error }: MediaResponse): Promise<void> {
    if (this.state !== "connected" || !this.socket) {
      this.log("warn", `bridge respondMedia(${requestId}) dropped: not connected`)
      return
    }
    this.markAnswered(requestId)
    if (bytes.byteLength > MAX_MEDIA_RESPONSE_BYTES) {
      // Refused here as well as at the caller: this is the last point that
      // knows the true encoded size, and an oversized frame is dropped by the
      // server without resolving anything.
      this.log("warn", `bridge respondMedia(${requestId}) refused: ${bytes.byteLength} bytes`)
      this.socket.send(
        serializeBridgeFrame(
          buildRespond(MEDIA_RESPONSE_COMMAND, {
            requestId,
            bodyBase64: "",
            mediaType: "application/octet-stream",
            etag: null,
            error: "MEDIA_TOO_LARGE",
          })
        )
      )
      return
    }
    this.socket.send(
      serializeBridgeFrame(
        buildRespond(MEDIA_RESPONSE_COMMAND, {
          requestId,
          bodyBase64: Buffer.from(bytes).toString("base64"),
          mediaType,
          etag: etag ?? null,
          error: error ?? null,
        })
      )
    )
  }

  sendWorkerFrame(connectionId: string, frame: string): void {
    if (this.state !== "connected" || !this.socket) {
      throw new Error("brain bridge is not connected")
    }
    this.socket.send(serializeBridgeFrame(buildWorkerFrame(connectionId, frame)))
  }

  /** Publish a complete snapshot on startup, reconnect and runtime state changes. */
  publishRuntimeStatus(): void {
    if (this.state !== "connected" || !this.socket) return
    if (this.opts.runtimeHealth?.().bootstrapped) this.dropUnclaimed()
    const rss = this.opts.rss?.() ?? { rssBytes: 0, lastFlushAt: 0 }
    const activeRuns = Math.max(0, Math.trunc(this.opts.activeRuns?.() ?? 0))
    try {
      this.socket.send(
        serializeBridgeFrame(
          buildPong(
            this.now(),
            rss.rssBytes,
            rss.lastFlushAt,
            activeRuns,
            this.opts.failedRuntimes?.() ?? [],
            this.opts.runtimeHealth?.(),
            this.opts.startupHolds?.(),
            this.opts.queuedWork?.()
          )
        )
      )
    } catch {
      // The close handler reconnects and publishes a fresh snapshot.
    }
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  private setState(state: BridgeClientState): void {
    if (this.state === state) return
    this.state = state
    this.opts.onStateChange?.(state)
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.opts.log?.(level, message)
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private schedule(fn: () => void, ms: number): () => void {
    if (this.opts.schedule) return this.opts.schedule(fn, ms)
    const handle = setTimeout(fn, ms)
    return () => clearTimeout(handle)
  }

  private open(): void {
    const factory = this.opts.wsFactory ?? defaultWsFactory
    const url = `${this.opts.url}?token=${encodeURIComponent(this.token)}`
    let socket: WebSocketLike
    try {
      socket = factory(url)
    } catch (err) {
      this.onDisconnect(err instanceof Error ? err : new Error(String(err)))
      return
    }
    this.socket = socket
    let acked = false
    let cancelAckTimeout: (() => void) | null = null

    socket.addEventListener("open", () => {
      socket.send(
        serializeBridgeFrame(
          buildHello({
            brainVersion: this.opts.brainVersion ?? "0.0.0",
            accountId: this.opts.accountId,
            capabilities: this.opts.runtimeHealth
              ? [
                  ...new Set([
                    ...(this.opts.capabilities ?? DEFAULT_BRAIN_CAPABILITIES),
                    "runtime-health",
                  ]),
                ]
              : this.opts.capabilities,
          })
        )
      )
      const timeoutMs = this.opts.helloAckTimeoutMs ?? 10_000
      cancelAckTimeout = this.schedule(() => {
        if (!acked) {
          this.log("error", "bridge hello_ack timeout; closing")
          try {
            socket.close()
          } catch {
            // already gone
          }
        }
      }, timeoutMs)
    })

    socket.addEventListener("message", (event: { data?: unknown }) => {
      const text = typeof event.data === "string" ? event.data : String(event.data)
      const frame = parseBridgeFrame(text)
      if (!frame) {
        this.log("warn", "bridge: ignoring unparseable frame")
        return
      }
      switch (frame.type) {
        case "hello_ack": {
          if (frame.accountId !== this.opts.accountId) {
            this.log("error", "bridge account mismatch")
            this.end(new Error("bridge account mismatch"))
            return
          }
          if (frame.protocol !== BRIDGE_PROTOCOL_VERSION) {
            this.refuse(new BridgeRefusedError("protocol_mismatch", serverIdentity(frame)))
            return
          }
          if (
            frame.executionHash !== HEADLESS_EXECUTION_HASH ||
            frame.contractVersion !== HEADLESS_CONTRACT_VERSION
          ) {
            this.refuse(new BridgeRefusedError("contract_mismatch", serverIdentity(frame)))
            return
          }
          acked = true
          cancelAckTimeout?.()
          this.attempts = 0
          this.setState("connected")
          if (this.opts.runtimeHealth) this.publishRuntimeStatus()
          this.connectResolve?.()
          this.connectResolve = null
          this.connectReject = null
          this.log("info", `bridge connected (server ${frame.serverVersion})`)
          break
        }
        case "hello_refused": {
          this.refuse(new BridgeRefusedError(frame.reason, serverIdentity(frame)))
          return
        }
        case "event": {
          if (this.dispatch(frame.event, frame.payload)) break
          if (this.hold(frame.event, frame.payload)) break
          this.log("warn", `bridge: no handler for event ${frame.event}`)
          return
        }
        case "worker_attach": {
          this.opts.onWorkerAttach?.({
            connectionId: frame.connectionId,
            hostRef: frame.hostRef,
            manifest: frame.manifest,
          })
          break
        }
        case "worker_frame": {
          this.opts.onWorkerFrame?.(frame.connectionId, frame.frame)
          break
        }
        case "worker_detach": {
          this.opts.onWorkerDetach?.({
            connectionId: frame.connectionId,
            hostRef: frame.hostRef,
            reason: frame.reason,
          })
          break
        }
        case "ping": {
          this.publishRuntimeStatus()
          break
        }
        case "token_refresh": {
          this.token = frame.token
          this.opts.onTokenRefresh?.(frame.token)
          break
        }
        default:
          // hello / respond / pong are never server→brain; ignore.
          break
      }
    })

    socket.addEventListener("close", () => {
      cancelAckTimeout?.()
      this.onDisconnect(new Error("bridge socket closed"))
    })
    socket.addEventListener("error", (event) => {
      // The close event follows; nothing to do here beyond logging.
      const detail = describeBridgeSocketError(event)
      this.log("warn", detail ? `bridge socket error: ${detail}` : "bridge socket error")
    })
  }

  /** Stop for good: the server will refuse every attempt for this reason. */
  private refuse(error: BridgeRefusedError): void {
    if (this.state === "closed") return
    this.log("error", `bridge refused: ${error.message}`)
    this.end(error)
  }

  /** The one way to stop for good: settles a pending first connection and {@link ended}. */
  private end(reason: Error | null): void {
    if (this.state === "closed") return
    this.setState("closed")
    this.cancelTimer?.()
    this.cancelTimer = null
    try {
      this.socket?.close()
    } catch {
      // already gone
    }
    this.socket = null
    this.connectReject?.(reason ?? new Error("bridge client closed before it connected"))
    this.connectReject = null
    this.connectResolve = null
    this.settleEnded(reason)
  }

  /** Hands an event to its handlers; false when nothing listens for it. */
  private dispatch(event: string, payload: unknown): boolean {
    const set = this.handlers.get(event)
    if (!set || set.size === 0) return false
    const requestId = requestIdOf(payload)
    if (requestId && this.isStarting()) this.answering.add(requestId)
    for (const handler of set) {
      try {
        handler({ payload })
      } catch (err) {
        this.log(
          "error",
          `bridge handler for ${event} threw: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
    return true
  }

  /**
   * The server sends requests from the moment the bridge is up, and the runtimes
   * that answer them start after it. A request dropped in between was never
   * answered: its caller, a browser re-reading its data after a Host restart,
   * waited out the server's thirty seconds.
   */
  private hold(event: string, payload: unknown): boolean {
    if (!this.isStarting()) return false
    if (this.held.length >= MAX_HELD_EVENTS) return false
    this.held.push({ event, payload, at: this.now() })
    return true
  }

  private isStarting(): boolean {
    return this.opts.runtimeHealth?.().bootstrapped === false
  }

  private markAnswered(requestId: string | undefined): void {
    if (requestId && this.answering.delete(requestId) && this.answering.size === 0)
      this.onAllAnswered?.()
  }

  private deliverHeld(event: string): void {
    const due = this.held.filter((entry) => entry.event === event)
    if (due.length === 0) return
    this.held = this.held.filter((entry) => entry.event !== event)
    for (const { payload, at } of due) {
      if (this.now() - at <= HELD_EVENT_MS) this.dispatch(event, payload)
      else this.log("warn", `bridge: ${event} waited too long for its runtime`)
    }
  }

  /** Once every runtime is up, what is still held has nobody to answer it. */
  private dropUnclaimed(): void {
    for (const { event } of this.held.splice(0))
      this.log("warn", `bridge: no handler for event ${event}`)
  }

  private onDisconnect(cause: Error): void {
    if (this.state === "closed") return
    this.socket = null
    // The server fails its pending requests with the socket.
    this.held = []
    this.answering.clear()
    this.onAllAnswered?.()
    if (this.opts.reconnect === false) {
      this.end(cause)
      return
    }
    this.setState("reconnecting")
    const random = this.opts.random ? this.opts.random() : Math.random()
    const delay = reconnectDelayMs(this.attempts, random)
    this.attempts += 1
    this.log("info", `bridge reconnecting in ${delay} ms (${cause.message})`)
    this.cancelTimer?.()
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = null
      if (this.state === "closed") return
      this.open()
    }, delay)
  }
}

function serverIdentity(frame: {
  serverVersion?: string
  protocol?: number
  executionHash?: string
  contractVersion?: number
}): BridgePeerIdentity {
  return {
    ...(frame.serverVersion !== undefined ? { version: frame.serverVersion } : {}),
    ...(frame.protocol !== undefined ? { protocol: frame.protocol } : {}),
    ...(frame.executionHash !== undefined ? { executionHash: frame.executionHash } : {}),
    ...(frame.contractVersion !== undefined ? { contractVersion: frame.contractVersion } : {}),
  }
}
