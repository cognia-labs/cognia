/**
 * WebSocket transport for live voice.
 *
 * Owns the socket only. Every byte on the wire is shaped by the provider
 * adapter (`Experimental_RealtimeModelV4`), so this module never learns a
 * vendor's event names:
 *
 *   send    → adapter.serializeClientEvent → text/binary wire frame → socket
 *   receive → socket frame → adapter.parseServerEvent → normalized events
 *
 * Three behaviours worth knowing about:
 *
 * - **Send order is preserved even though serialization may be async.**
 *   `serializeClientEvent` is allowed to return a promise, and audio appends
 *   are high-rate, so sends are chained through a tail promise. Awaiting each
 *   call at the call site would be the alternative; a reordered audio stream is
 *   not recoverable.
 *
 * - **Frames are dropped, never buffered, while the socket is not open.**
 *   Replaying stale microphone audio into a freshly reconnected server's VAD
 *   produces a session that looks alive and transcribes nonsense; a gap is the
 *   lesser failure.
 *
 * - **`parseServerEvent` may fan one message out to several events.** Google
 *   packs audio, text and turn-complete into a single `serverContent` message.
 */

import {
  UnsupportedFunctionalityError,
  type Experimental_RealtimeModelV4 as RealtimeModel,
  type Experimental_RealtimeModelV4ClientEvent as RealtimeClientEvent,
  type Experimental_RealtimeModelV4ServerEvent as RealtimeServerEvent,
} from "@ai-sdk/provider"
import {
  createPlatformWebSocket,
  PlatformSdkWebSocket,
  type PlatformWebSocket,
} from "@/lib/network/platform-websocket"
import { isTauri, voiceLiveWsOpen } from "@/lib/tauri"
import type { PreparedHostKeyringRealtimeSession, PreparedRealtimeSession } from "./types"

/** The subset of the WebSocket API this transport relies on. */
export interface WebSocketLike {
  readonly readyState: number
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
}

export const WS_OPEN = 1

export interface LiveVoiceTransportOptions {
  adapter: RealtimeModel
  onServerEvent(event: RealtimeServerEvent): void
  onOpen?(): void
  onClose?(info: { code?: number; reason?: string }): void
  onError?(error: Error): void
  /** Injectable socket constructor (tests pass a fake). */
  createWebSocket?(url: string, protocols?: string[]): WebSocketLike
  /** Injectable native policy socket opener (tests never touch the host keyring). */
  openNativeSocket?(
    session: PreparedHostKeyringRealtimeSession,
    handlers: {
      onPrepared(socket: PlatformWebSocket): void
      onMessage(data: string): void
      onBinary(data: Uint8Array): void
      onClose(info: { code: number | null; reason: string | null }): void
      onError(message: string): void
    }
  ): Promise<PlatformWebSocket>
  /** Maximum queued uplink audio frames before oldest frames are shed (AV07). */
  maxAudioQueueFrames?: number
  /** Maximum age (ms) for a queued uplink audio frame before it is dropped as stale (AV07). */
  maxAudioQueueAgeMs?: number
  /** Injectable wall clock for audio queue TTL checks. */
  now?: () => number
}

const DEFAULT_MAX_AUDIO_QUEUE_FRAMES = 8
const DEFAULT_MAX_AUDIO_QUEUE_AGE_MS = 250

export interface LiveVoiceConnectOptions {
  /** Maximum time allowed for the WebSocket handshake. */
  timeoutMs?: number
  /** Cancels a handshake without surfacing it as an unexpected transport error. */
  signal?: AbortSignal
}

/**
 * On the desktop a token session dials through Rust like a keyring one does:
 * the renderer's own socket would go around the user's proxy.
 */
function defaultCreateWebSocket(url: string, protocols?: string[]): WebSocketLike {
  if (isTauri()) return new PlatformSdkWebSocket(url, protocols)
  const Ctor = (globalThis as { WebSocket?: new (u: string, p?: string[]) => WebSocketLike })
    .WebSocket
  if (!Ctor) throw new Error("WebSocket is not available in this environment")
  return protocols && protocols.length > 0 ? new Ctor(url, protocols) : new Ctor(url)
}

function defaultOpenNativeSocket(
  session: PreparedHostKeyringRealtimeSession,
  handlers: Parameters<NonNullable<LiveVoiceTransportOptions["openNativeSocket"]>>[1]
): Promise<PlatformWebSocket> {
  return createPlatformWebSocket("voice-live://host-keyring", handlers, {
    isTauri: () => true,
    nativeOpen: (handleId) => voiceLiveWsOpen(session.provider, session.deployment, handleId),
    onNativePrepared: handlers.onPrepared,
  })
}

export class LiveVoiceTransport {
  private socket: WebSocketLike | null = null
  private nativeSocket: PlatformWebSocket | null = null
  private nativeReady = false
  /** Monotonic socket generation so stale queued/in-flight frames never leak across reconnects (CR1). */
  private connectionGeneration = 0
  private controlQueue: Array<{ event: RealtimeClientEvent; generation: number }> = []
  private audioQueue: Array<{
    event: RealtimeClientEvent
    generation: number
    enqueuedAt: number
  }> = []
  private draining = false
  private droppedAudioFrames = 0
  private closing = false
  private pendingConnect: {
    resolve(): void
    reject(error: Error): void
    timer: ReturnType<typeof setTimeout> | null
    signal?: AbortSignal
    onAbort?: () => void
  } | null = null

  constructor(private readonly options: LiveVoiceTransportOptions) {}

  get isOpen(): boolean {
    return this.socket?.readyState === WS_OPEN || this.nativeReady
  }

  /** Number of uplink audio frames currently queued waiting on the socket. */
  get pendingAudioCount(): number {
    return this.audioQueue.length
  }

  /** Total uplink audio frames shed due to queue cap, TTL expiry, or clear/cancel. */
  get droppedAudioCount(): number {
    return this.droppedAudioFrames
  }

  /**
   * Synchronously drop the queued uplink audio nobody asked to send yet (e.g. on
   * mute) so stale audio cannot overtake control events
   * (AV07). An utterance that was already committed stays, whole.
   */
  private clearPendingAudio(): void {
    this.droppedAudioFrames += this.audioQueue.splice(this.committedLength()).length
  }

  /** How much of the audio queue belongs to turns that were already committed. */
  private committedLength(): number {
    return this.audioQueue.findLastIndex((item) => item.event.type !== "input-audio-append") + 1
  }

  /**
   * Send what was said since the last commit as one turn, and ask for the reply.
   *
   * Both wait behind the audio they are about. A reply request sent as an
   * ordinary control event would overtake a backlog and ask the provider to
   * answer a turn it has not received.
   */
  commitUtterance(): void {
    if (!this.isOpen) return
    this.queueInOrder({ type: "input-audio-commit" })
    this.queueInOrder({ type: "response-create" })
    void this.drainSendQueue()
  }

  /** Queue an event behind the audio before it. It never goes stale. */
  private queueInOrder(event: RealtimeClientEvent): void {
    this.audioQueue.push({
      event,
      generation: this.connectionGeneration,
      enqueuedAt: Number.POSITIVE_INFINITY,
    })
  }

  /**
   * Dial the provider. `token` and `url` come from the minted session; the
   * adapter decides how they map onto the actual socket URL and subprotocols
   * (OpenAI authenticates via subprotocol, xAI via a query parameter).
   */
  connect(session: PreparedRealtimeSession, options: LiveVoiceConnectOptions = {}): Promise<void> {
    if (this.socket || this.nativeSocket || this.pendingConnect) {
      throw new Error("live voice transport is already connected")
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error("live voice connection was cancelled"))
    }
    this.closing = false
    this.connectionGeneration += 1
    this.controlQueue = []
    this.audioQueue = []

    if (session.connection === "host-keyring") {
      return this.connectNative(session, options)
    }

    const { adapter, createWebSocket = defaultCreateWebSocket } = this.options
    if (typeof adapter.getWebSocketConfig !== "function") {
      throw new UnsupportedFunctionalityError({
        functionality: `${adapter.provider} realtime WebSocket transport`,
      })
    }
    const config = adapter.getWebSocketConfig({ token: session.token, url: session.url })
    const socket = createWebSocket(config.url, config.protocols)

    const connected = new Promise<void>((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        timer: null as ReturnType<typeof setTimeout> | null,
        signal: options.signal,
        onAbort: undefined as (() => void) | undefined,
      }
      this.pendingConnect = pending

      if (options.timeoutMs && options.timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.cancelPendingConnect(
            new Error(`live voice connection timed out after ${options.timeoutMs}ms`),
            "connection timeout"
          )
        }, options.timeoutMs)
      }
      if (options.signal) {
        pending.onAbort = () => {
          this.cancelPendingConnect(
            new Error("live voice connection was cancelled"),
            "connection cancelled"
          )
        }
        options.signal.addEventListener("abort", pending.onAbort, { once: true })
      }
    })

    socket.onopen = () => {
      this.settlePendingConnect()
      this.options.onOpen?.()
    }
    socket.onerror = () => {
      const error = new Error("live voice socket error")
      this.rejectPendingConnect(error)
      this.fail(error)
    }
    socket.onclose = (event) => {
      this.socket = null
      this.connectionGeneration += 1
      this.controlQueue = []
      this.audioQueue = []
      this.rejectPendingConnect(
        new Error(
          `live voice connection closed before readiness${event?.code ? ` (${event.code})` : ""}`
        )
      )
      this.options.onClose?.({ code: event?.code, reason: event?.reason })
    }
    socket.onmessage = (event) => this.handleMessage(event.data)

    this.socket = socket
    // Some fire-and-forget callers observe lifecycle through callbacks. Mark
    // the promise handled for them while preserving rejection for callers that
    // await it (the controller does, so candidate fallback remains reliable).
    void connected.catch(() => undefined)
    return connected
  }

  private connectNative(
    session: PreparedHostKeyringRealtimeSession,
    options: LiveVoiceConnectOptions
  ): Promise<void> {
    const connected = this.createPendingConnect(options)
    const openNativeSocket = this.options.openNativeSocket ?? defaultOpenNativeSocket
    void openNativeSocket(session, {
      onPrepared: (socket) => {
        if (this.closing || !this.pendingConnect) return
        this.nativeSocket = socket
      },
      onMessage: (data) => this.handleMessage(data),
      onBinary: (data) => this.handleMessage(data),
      onError: (message) => {
        const error = new Error(message)
        this.rejectPendingConnect(error)
        this.fail(error)
      },
      onClose: (info) => {
        this.nativeSocket = null
        this.nativeReady = false
        this.connectionGeneration += 1
        this.controlQueue = []
        this.audioQueue = []
        this.rejectPendingConnect(new Error("live voice connection closed before readiness"))
        this.options.onClose?.({
          ...(info.code === null ? {} : { code: info.code }),
          ...(info.reason === null ? {} : { reason: info.reason }),
        })
      },
    })
      .then((socket) => {
        if (this.closing || !this.pendingConnect) {
          void socket.close()
          return
        }
        this.nativeSocket = socket
        this.nativeReady = true
        this.settlePendingConnect()
        this.options.onOpen?.()
      })
      .catch((cause: unknown) => {
        this.nativeSocket = null
        this.nativeReady = false
        const error = cause instanceof Error ? cause : new Error(String(cause))
        this.rejectPendingConnect(error)
        this.fail(error)
      })
    void connected.catch(() => undefined)
    return connected
  }

  private createPendingConnect(options: LiveVoiceConnectOptions): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        timer: null as ReturnType<typeof setTimeout> | null,
        signal: options.signal,
        onAbort: undefined as (() => void) | undefined,
      }
      this.pendingConnect = pending
      if (options.timeoutMs && options.timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.closing = true
          this.cancelPendingConnect(
            new Error(`live voice connection timed out after ${options.timeoutMs}ms`),
            "connection timeout"
          )
        }, options.timeoutMs)
      }
      if (options.signal) {
        pending.onAbort = () => {
          this.closing = true
          this.cancelPendingConnect(
            new Error("live voice connection was cancelled"),
            "connection cancelled"
          )
        }
        options.signal.addEventListener("abort", pending.onAbort, { once: true })
      }
    })
  }

  /**
   * Serialize and send a normalized client event.
   *
   * Uses a prioritized two-lane outbound queue (AV07):
   * - Control events (`input-audio-clear`, `response-cancel`, `session-update`,
   *   tool outputs, etc.) always drain ahead of queued audio frames.
   * - `input-audio-clear` forgets what is being said: queued audio is purged, so
   *   stale pre-mute audio never stalls or overtakes it. It follows a turn that
   *   {@link commitUtterance} queued, which the person did send.
   * - `response-cancel` forgets what was asked: such a queued turn goes, with its
   *   reply request. What the person is saying now stays.
   * - Audio frames sit in a bounded TTL queue so a slow native/network send
   *   sheds stale frames instead of building an unbounded backlog.
   * - Every queued item is tagged with `connectionGeneration` so closing or
   *   reconnecting can never leak frames onto the next socket (CR1).
   */
  send(event: RealtimeClientEvent): void {
    if (!this.isOpen) return
    const generation = this.connectionGeneration
    const now = this.options.now ?? Date.now
    const maxFrames = this.options.maxAudioQueueFrames ?? DEFAULT_MAX_AUDIO_QUEUE_FRAMES

    if (event.type === "input-audio-append") {
      this.audioQueue.push({ event, generation, enqueuedAt: now() })
      // Shed oldest audio appends when the queue exceeds its cap.
      while (
        this.audioQueue.filter((item) => item.event.type === "input-audio-append").length >
        maxFrames
      ) {
        const dropIndex = this.audioQueue.findIndex(
          (item) => item.event.type === "input-audio-append"
        )
        if (dropIndex < 0) break
        this.audioQueue.splice(dropIndex, 1)
        this.droppedAudioFrames += 1
      }
    } else if (event.type === "input-audio-clear") {
      this.clearPendingAudio()
      // Overtaking a committed utterance would empty the buffer it is about.
      if (this.audioQueue.length > 0) this.queueInOrder(event)
      else this.controlQueue.push({ event, generation })
    } else {
      if (event.type === "response-cancel") {
        const asked = this.audioQueue.splice(0, this.committedLength())
        this.droppedAudioFrames += asked.filter(
          (item) => item.event.type === "input-audio-append"
        ).length
      }
      this.controlQueue.push({ event, generation })
    }

    void this.drainSendQueue()
  }

  private async drainSendQueue(): Promise<void> {
    if (this.draining) return
    this.draining = true
    const now = this.options.now ?? Date.now
    const maxAgeMs = this.options.maxAudioQueueAgeMs ?? DEFAULT_MAX_AUDIO_QUEUE_AGE_MS

    try {
      while (this.controlQueue.length > 0 || this.audioQueue.length > 0) {
        if (!this.isOpen) {
          this.controlQueue = []
          this.audioQueue = []
          break
        }

        let next: { event: RealtimeClientEvent; generation: number } | undefined
        if (this.controlQueue.length > 0) {
          next = this.controlQueue.shift()
        } else {
          const audio = this.audioQueue.shift()
          if (!audio) continue
          if (audio.generation !== this.connectionGeneration) continue
          if (audio.event.type === "input-audio-append" && now() - audio.enqueuedAt > maxAgeMs) {
            this.droppedAudioFrames += 1
            continue
          }
          next = audio
        }

        if (!next || next.generation !== this.connectionGeneration) continue

        try {
          const payload = await this.options.adapter.serializeClientEvent(next.event)
          if (next.generation !== this.connectionGeneration || !this.isOpen) continue
          if (payload === undefined || payload === null) continue
          const wire =
            typeof payload === "string" || payload instanceof Uint8Array
              ? payload
              : JSON.stringify(payload)
          if (this.nativeSocket) await this.nativeSocket.send(wire)
          else this.socket?.send(wire)
        } catch (error: unknown) {
          if (next.generation === this.connectionGeneration) {
            this.fail(error instanceof Error ? error : new Error(String(error)))
          }
        }
      }
    } finally {
      this.draining = false
      if (this.isOpen && (this.controlQueue.length > 0 || this.audioQueue.length > 0)) {
        void this.drainSendQueue()
      }
    }
  }

  /** Close the socket. Safe to call when already closed. */
  close(code?: number, reason?: string): void {
    this.closing = true
    this.connectionGeneration += 1
    this.controlQueue = []
    this.audioQueue = []
    const wasConnecting = this.pendingConnect !== null
    this.rejectPendingConnect(new Error("live voice connection was cancelled"))
    const socket = this.socket
    const nativeSocket = this.nativeSocket
    this.socket = null
    this.nativeSocket = null
    this.nativeReady = false
    if (nativeSocket && !wasConnecting) void nativeSocket.close()
    if (!socket) return
    socket.onmessage = null
    socket.onopen = null
    socket.onerror = null
    socket.onclose = null
    try {
      socket.close(code, reason)
    } catch {
      // A socket closing mid-handshake throws in some engines; nothing to do.
    }
  }

  private handleMessage(raw: unknown): void {
    let parsed: unknown
    try {
      parsed = typeof raw === "string" ? JSON.parse(raw) : raw
    } catch (error) {
      this.fail(new Error(`live voice received malformed JSON: ${String(error)}`))
      return
    }

    const { adapter, onServerEvent } = this.options
    try {
      // Vendor keepalive (Google sends periodic pings) is answered before the
      // message is interpreted as a session event.
      const health = adapter.getHealthCheckResponse?.(parsed)
      if (health !== undefined && health !== null) {
        const wire =
          typeof health === "string" || health instanceof Uint8Array
            ? health
            : JSON.stringify(health)
        if (this.nativeSocket) void this.nativeSocket.send(wire)
        else this.socket?.send(wire)
        return
      }

      const events = adapter.parseServerEvent(parsed)
      for (const event of Array.isArray(events) ? events : [events]) {
        if (event) onServerEvent(event)
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private fail(error: Error): void {
    // A close we initiated is not an error worth surfacing.
    if (this.closing) return
    this.options.onError?.(error)
  }

  private clearPendingConnect(): typeof this.pendingConnect {
    const pending = this.pendingConnect
    if (!pending) return null
    this.pendingConnect = null
    if (pending.timer) clearTimeout(pending.timer)
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort)
    }
    return pending
  }

  private settlePendingConnect(): void {
    this.clearPendingConnect()?.resolve()
  }

  private rejectPendingConnect(error: Error): void {
    this.clearPendingConnect()?.reject(error)
  }

  private cancelPendingConnect(error: Error, reason: string): void {
    const socket = this.socket
    this.socket = null
    this.rejectPendingConnect(error)
    if (!socket) return
    socket.onopen = null
    socket.onerror = null
    socket.onmessage = null
    socket.onclose = null
    try {
      socket.close(4000, reason)
    } catch {
      // The rejection above is the observable cancellation result.
    }
  }
}

export function createLiveVoiceTransport(options: LiveVoiceTransportOptions): LiveVoiceTransport {
  return new LiveVoiceTransport(options)
}
