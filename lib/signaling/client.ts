/**
 * Browser-side signaling client.
 *
 * The rendezvous service authenticates a challenge-bound role proof and only
 * relays ECDSA-signed AES-256-GCM envelopes. SDP and ICE never appear in
 * server-readable fields.
 */

import {
  StrictReplayWindow,
  buildSubscribeProof,
  buildEnvelope,
  deriveDirectionKey,
  generateEcdhKeyPair,
  importEcdhPublicKey,
  importSigningPublicKey,
  isJoinableRoom,
  verifyAndDecryptEnvelope,
  verifyPeerSessionProof,
  type RoomDescriptor,
  type SignalingEnvelope,
  type SubscribeProof,
  type SignalingKeyPair,
} from "./crypto"
import {
  BinaryDataReplayWindow,
  computeSessionEpochTag,
  decodeBinaryMuxFrame,
  decryptBinaryDataFrame,
  deriveBinaryDataDirectionMaterial,
  encryptBinaryDataFrame,
  isBinaryDataFrame,
  peekBinaryDataHeader,
  type BinaryDataKind,
  type BinaryDataDirectionMaterial,
} from "./binary-data"
import {
  SIGNALING_BACKOFF_MS,
  SIGNALING_PING_INTERVAL_MS,
  relayLaneFor,
  type ClientFrame,
  type Envelope,
  type EnvelopeKind,
  type PeerRole,
  type PeerSnapshot,
  type ServerFrame,
} from "./types"
import { loggers } from "@cognia/logging"

const signalingLog = loggers.network.child("signaling")

const CONNECT_DEADLINE_MS = 8_000
const SUBSCRIBE_DEADLINE_MS = 5_000
const PONG_DEADLINE_MS = 10_000
const HEALTHY_RESET_MS = 60_000
const OUTBOUND_QUEUE_CAPACITY = 64
/**
 * Data-lane frames queue deeper: one 1 MiB logical message is 32 chunks and
 * the RPC caller awaits each `send`, so the ceiling is a backstop against a
 * runaway producer, not a per-message budget. Matches the Host's
 * `RELAY_OUTBOUND_QUEUE`.
 */
const DATA_OUTBOUND_QUEUE_CAPACITY = 1024
// Mirrors cognia-services/services/signaling-server/core/src/limits.rs. Data cannot consume
// the separately budgeted signaling lane, even when a large transfer queues.
const DATA_RATE_CAPACITY = 256
const DATA_RATE_PER_MS = 64 / 1_000
const DATA_BYTE_RATE_CAPACITY = 4 * 1024 * 1024
const DATA_BYTE_RATE_PER_MS = (2 * 1024 * 1024) / 1_000
const SOCKET_BUFFER_HIGH_WATER = 1024 * 1024
const SOCKET_CAPACITY_POLL_MS = 25
const SOCKET_CAPACITY_TIMEOUT_MS = 15_000
const BINARY_TEXT_DECODER = new TextDecoder()

export type SignalingState =
  "idle" | "connecting" | "subscribed" | "awaiting-peer" | "reconnecting" | "rejected" | "closed"

const TERMINAL_ERROR_CODES = new Set(["auth_failed", "session_replaced"])

export interface SignalingEventMap {
  state: SignalingState
  subscribed: { peers: PeerSnapshot[] }
  envelope: { fromRole: PeerRole; envelope: Envelope }
  peerJoined: PeerRole
  peerLeft: PeerRole
  error: { code: string; message: string }
}

export type SignalingListener<K extends keyof SignalingEventMap> = (
  payload: SignalingEventMap[K]
) => void

export interface SignalingClientOptions {
  url: string
  descriptor: RoomDescriptor
  signingPrivateKey: CryptoKey
  role: PeerRole
  webSocketFactory?: (url: string) => WebSocket
  generateEcdhKeyPair?: typeof generateEcdhKeyPair
  buildEnvelope?: typeof buildEnvelope
  scheduler?: {
    setTimeout: typeof globalThis.setTimeout
    clearTimeout: typeof globalThis.clearTimeout
  }
}

interface PeerCrypto {
  proof: SubscribeProof
  outboundKey: CryptoKey
  inboundKey: CryptoKey
  outboundData: BinaryDataDirectionMaterial
  inboundData: BinaryDataDirectionMaterial
  ownDataTag: bigint
  peerDataTag: bigint
}

interface QueuedEnvelope {
  kind: EnvelopeKind
  body: unknown
  proof: SubscribeProof
  peer: PeerCrypto
  signal?: AbortSignal
  resolve: () => void
  reject: (error: Error) => void
}

interface OutboundSession {
  socket: WebSocket
  relayBinaryData: boolean
  signal: QueuedEnvelope[]
  data: QueuedEnvelope[]
  active: QueuedEnvelope | null
  running: boolean
  wakeTimer: ReturnType<typeof setTimeout> | null
  dataTokens: number
  dataByteTokens: number
  lastRefill: number
  blockedSince: number | null
  binarySendTail: Promise<void>
  binaryQueued: number
  binaryWakeTimer: ReturnType<typeof setTimeout> | null
  binaryWakeResolve: (() => void) | null
  cancelled: boolean
}

function revokedError(): Error {
  return new Error("signaling: the frame was revoked before it was sent")
}

export class SignalingClient {
  private readonly opts: Required<
    Omit<
      SignalingClientOptions,
      "webSocketFactory" | "generateEcdhKeyPair" | "buildEnvelope" | "scheduler"
    >
  > & {
    webSocketFactory: (url: string) => WebSocket
    generateEcdhKeyPair: typeof generateEcdhKeyPair
    buildEnvelope: typeof buildEnvelope
    scheduler: {
      setTimeout: typeof globalThis.setTimeout
      clearTimeout: typeof globalThis.clearTimeout
    }
  }
  private ws: WebSocket | null = null
  private state: SignalingState = "idle"
  private outboundSeq = 1
  private outboundBinarySeq = BigInt(1)
  private replay = new StrictReplayWindow()
  private binaryReplay = new BinaryDataReplayWindow()

  private ephemeral: SignalingKeyPair | null = null
  private ownProof: SubscribeProof | null = null
  private peerCrypto: PeerCrypto | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setTimeout> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null
  private healthyTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private destroyed = false
  private rejected = false
  private outboundSession: OutboundSession | null = null
  private inboundTail: Promise<void> = Promise.resolve()
  private seenPeerSessions = new Set<string>()

  private readonly listeners: {
    [K in keyof SignalingEventMap]: Set<SignalingListener<K>>
  } = {
    state: new Set(),
    subscribed: new Set(),
    envelope: new Set(),
    peerJoined: new Set(),
    peerLeft: new Set(),
    error: new Set(),
  }

  constructor(opts: SignalingClientOptions) {
    if (!isJoinableRoom(opts.descriptor)) {
      throw new Error("signaling: the room does not match its id; pair this device again")
    }
    this.opts = {
      url: opts.url,
      descriptor: opts.descriptor,
      signingPrivateKey: opts.signingPrivateKey,
      role: opts.role,
      webSocketFactory: opts.webSocketFactory ?? ((url) => new WebSocket(url)),
      generateEcdhKeyPair: opts.generateEcdhKeyPair ?? generateEcdhKeyPair,
      buildEnvelope: opts.buildEnvelope ?? buildEnvelope,
      scheduler: opts.scheduler ?? {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
    }
  }

  getState(): SignalingState {
    return this.state
  }

  on<K extends keyof SignalingEventMap>(event: K, listener: SignalingListener<K>): () => void {
    this.listeners[event].add(listener)
    return () => this.listeners[event].delete(listener)
  }

  connect(): void {
    if (this.destroyed || this.state === "connecting" || this.isConnectedState()) return
    this.rejected = false
    this.openSocket()
  }

  /** `signal` revokes a frame that is still queued; one already written is out. */
  async send(kind: EnvelopeKind, body: unknown, signal?: AbortSignal): Promise<void> {
    const socket = this.ws
    const session = this.outboundSession
    const proof = this.ownProof
    const peer = this.peerCrypto
    if (
      !socket ||
      !session ||
      session.socket !== socket ||
      socket.readyState !== WebSocket.OPEN ||
      !proof ||
      !peer ||
      !this.isConnectedState()
    ) {
      throw new Error("signaling: authenticated peer is not connected")
    }
    const data = relayLaneFor(kind) === "data"
    const queue = data ? session.data : session.signal
    const capacity = data ? DATA_OUTBOUND_QUEUE_CAPACITY : OUTBOUND_QUEUE_CAPACITY
    const activeInLane =
      session.active && (relayLaneFor(session.active.kind) === "data") === data ? 1 : 0
    if (queue.length + activeInLane >= capacity) {
      // A full data queue is local backpressure, not evidence that the
      // authenticated signaling connection has failed.
      if (!data) this.failSocket("outbound_queue_overflow")
      throw Object.assign(new Error("signaling: outbound signaling queue is full"), {
        code: "signaling_queue_full",
      })
    }
    return new Promise<void>((resolve, reject) => {
      queue.push({ kind, body, proof, peer, signal, resolve, reject })
      this.wakeOutbound(session)
    })
  }

  private wakeOutbound(session: OutboundSession): void {
    if (session.wakeTimer !== null) {
      this.opts.scheduler.clearTimeout(session.wakeTimer)
      session.wakeTimer = null
    }
    void this.pumpOutbound(session)
  }

  private async pumpOutbound(session: OutboundSession): Promise<void> {
    if (session.running || this.outboundSession !== session) return
    session.running = true
    try {
      while (this.outboundSession === session && (session.signal.length || session.data.length)) {
        const now = performance.now()
        this.refillDataBuckets(session, now)
        let delay = 0
        if (session.socket.bufferedAmount > SOCKET_BUFFER_HIGH_WATER) {
          session.blockedSince ??= now
          if (now - session.blockedSince >= SOCKET_CAPACITY_TIMEOUT_MS) {
            this.failSocket("outbound_backpressure_timeout")
            return
          }
          delay = SOCKET_CAPACITY_POLL_MS
        } else {
          session.blockedSince = null
          if (!session.signal.length && session.dataTokens < 1) {
            delay = Math.ceil((1 - session.dataTokens) / DATA_RATE_PER_MS)
          }
        }
        if (delay > 0) {
          session.wakeTimer = this.opts.scheduler.setTimeout(() => {
            session.wakeTimer = null
            void this.pumpOutbound(session)
          }, delay)
          return
        }
        // Pick before allocating the signed sequence: priority must never
        // reorder envelopes after signing or the peer rejects them as replay.
        const item = session.signal.shift() ?? session.data.shift()!
        if (item.signal?.aborted) {
          item.reject(revokedError())
          continue
        }
        session.active = item
        if (relayLaneFor(item.kind) === "data") session.dataTokens--
        try {
          if (this.peerCrypto !== item.peer || this.ownProof !== item.proof) {
            throw new Error("signaling: authenticated peer changed before send")
          }
          const envelope = await this.opts.buildEnvelope({
            roomId: this.opts.descriptor.roomId,
            senderRole: this.opts.role,
            sessionId: item.proof.sessionId,
            epoch: item.proof.epoch,
            seq: this.outboundSeq++,
            kind: item.kind,
            body: item.body,
            signingPrivateKey: this.opts.signingPrivateKey,
            encryptionKey: item.peer.outboundKey,
          })
          if (
            this.outboundSession !== session ||
            this.peerCrypto !== item.peer ||
            session.socket.readyState !== WebSocket.OPEN
          ) {
            throw new Error("signaling: connection changed before send")
          }
          const lane = relayLaneFor(item.kind)
          const frame: ClientFrame = {
            kind: "relay",
            rendezvousId: this.opts.descriptor.roomId,
            payload: JSON.stringify(envelope),
            ...(lane === "data" ? { lane } : {}),
          }
          const wireText = JSON.stringify(frame)
          if (lane === "data") {
            session.dataByteTokens = Math.max(0, session.dataByteTokens - wireText.length)
          }
          session.socket.send(wireText)
          item.resolve()
        } catch (error) {
          item.reject(error instanceof Error ? error : new Error(String(error)))
        } finally {
          session.active = null
        }
      }
    } finally {
      session.running = false
    }
  }

  private refillDataBuckets(session: OutboundSession, now: number): void {
    const elapsed = Math.max(0, now - session.lastRefill)
    if (elapsed > 0) {
      session.dataTokens = Math.min(
        DATA_RATE_CAPACITY,
        session.dataTokens + elapsed * DATA_RATE_PER_MS
      )
      session.dataByteTokens = Math.min(
        DATA_BYTE_RATE_CAPACITY,
        session.dataByteTokens + elapsed * DATA_BYTE_RATE_PER_MS
      )
    }
    session.lastRefill = now
  }

  private cancelOutbound(socket: WebSocket | null): void {
    const session = this.outboundSession
    if (!session || session.socket !== socket) return
    this.outboundSession = null
    session.cancelled = true
    if (session.wakeTimer !== null) this.opts.scheduler.clearTimeout(session.wakeTimer)
    if (session.binaryWakeTimer !== null) {
      this.opts.scheduler.clearTimeout(session.binaryWakeTimer)
      session.binaryWakeTimer = null
    }
    const binaryWakeResolve = session.binaryWakeResolve
    session.binaryWakeResolve = null
    binaryWakeResolve?.()
    const error = new Error("signaling: connection changed before send")
    session.active?.reject(error)
    for (const item of [...session.signal, ...session.data]) item.reject(error)
    session.signal.length = 0
    session.data.length = 0
  }

  /** Whether the authenticated binary data lane is ready for outbound frames. */
  isBinaryDataLaneReady(): boolean {
    return (
      this.outboundSession?.relayBinaryData === true &&
      this.ws?.readyState === WebSocket.OPEN &&
      this.peerCrypto !== null &&
      this.ownProof !== null
    )
  }

  private sleepSessionMs(session: OutboundSession, ms: number): Promise<void> {
    if (session.cancelled) return Promise.resolve()
    return new Promise((resolve) => {
      session.binaryWakeResolve = resolve
      session.binaryWakeTimer = this.opts.scheduler.setTimeout(() => {
        session.binaryWakeTimer = null
        session.binaryWakeResolve = null
        resolve()
      }, ms)
    })
  }

  private async waitForBinaryBudget(
    session: OutboundSession,
    socket: WebSocket,
    peer: PeerCrypto,
    bytes: number
  ): Promise<void> {
    let blockedSince: number | null = null
    while (
      !session.cancelled &&
      this.outboundSession === session &&
      this.ws === socket &&
      this.peerCrypto === peer &&
      socket.readyState === WebSocket.OPEN
    ) {
      const now = performance.now()
      this.refillDataBuckets(session, now)
      if (socket.bufferedAmount > SOCKET_BUFFER_HIGH_WATER) {
        blockedSince ??= now
        if (now - blockedSince >= SOCKET_CAPACITY_TIMEOUT_MS) {
          this.failSocket("outbound_backpressure_timeout")
          throw new Error("signaling: outbound binary backpressure timeout")
        }
        await this.sleepSessionMs(session, SOCKET_CAPACITY_POLL_MS)
        continue
      }
      blockedSince = null
      const cost = Math.max(1, bytes)
      // Enforce BOTH server buckets: 256-frame/64fps frame bucket AND 4MiB/2MiB/s byte bucket.
      if (session.dataTokens >= 1 && session.dataByteTokens >= cost) {
        session.dataTokens -= 1
        session.dataByteTokens -= cost
        return
      }
      const frameWait =
        session.dataTokens < 1 ? Math.ceil((1 - session.dataTokens) / DATA_RATE_PER_MS) : 0
      const byteWait =
        session.dataByteTokens < cost
          ? Math.ceil((cost - session.dataByteTokens) / DATA_BYTE_RATE_PER_MS)
          : 0
      await this.sleepSessionMs(session, Math.max(1, frameWait, byteWait))
    }
  }

  /**
   * Send one compact binary relay data frame (zero JSON / zero Base64 / zero per-frame ECDSA).
   * Bound to the enqueue-time `(session, socket, peer, proof)` and serialized FIFO per
   * connection so reconnects never leak frames across sockets or reorder sequence numbers.
   * `signal` revokes a frame that is still queued or waiting for its budget.
   */
  sendBinaryData(
    kind: BinaryDataKind,
    payload: Uint8Array,
    options: { allowCompression?: boolean; signal?: AbortSignal } = {}
  ): Promise<void> {
    const session = this.outboundSession
    const socket = this.ws
    const peer = this.peerCrypto
    const proof = this.ownProof
    if (
      !this.isBinaryDataLaneReady() ||
      !session ||
      session.cancelled ||
      session.socket !== socket ||
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      !peer ||
      !proof
    ) {
      return Promise.reject(new Error("signaling: binary data lane is not ready"))
    }
    if (session.binaryQueued >= DATA_OUTBOUND_QUEUE_CAPACITY) {
      return Promise.reject(
        Object.assign(new Error("signaling: outbound binary signaling queue is full"), {
          code: "signaling_queue_full",
        })
      )
    }
    session.binaryQueued += 1
    const task = session.binarySendTail.then(async () => {
      try {
        if (
          session.cancelled ||
          this.outboundSession !== session ||
          this.ws !== socket ||
          this.peerCrypto !== peer ||
          this.ownProof !== proof ||
          socket.readyState !== WebSocket.OPEN
        ) {
          throw new Error("signaling: connection changed before binary send")
        }
        if (options.signal?.aborted) throw revokedError()
        const seq = this.outboundBinarySeq
        this.outboundBinarySeq += BigInt(1)
        const wire = await encryptBinaryDataFrame({
          roomId: this.opts.descriptor.roomId,
          senderRole: this.opts.role,
          sessionId: proof.sessionId,
          epoch: proof.epoch,
          sessionEpochTag: peer.ownDataTag,
          seq,
          kind,
          payload,
          material: peer.outboundData,
          allowCompression: options.allowCompression,
        })
        await this.waitForBinaryBudget(session, socket, peer, wire.byteLength)
        if (
          session.cancelled ||
          this.outboundSession !== session ||
          this.ws !== socket ||
          this.peerCrypto !== peer ||
          socket.readyState !== WebSocket.OPEN
        ) {
          throw new Error("signaling: connection changed before binary send")
        }
        // The receiver only requires growing sequence numbers, so an
        // allocated one may stay unused.
        if (options.signal?.aborted) throw revokedError()
        socket.send(wire)
      } finally {
        session.binaryQueued = Math.max(0, session.binaryQueued - 1)
      }
    })
    session.binarySendTail = task.catch(() => undefined)
    return task
  }

  close(): void {
    this.destroyed = true
    this.clearTimers()
    this.closeSocket()
    this.setState("closed")
  }

  private isConnectedState(): boolean {
    return this.state === "subscribed" || this.state === "awaiting-peer"
  }

  private connectUrl(): string {
    const separator = this.opts.url.includes("?") ? "&" : "?"
    return `${this.opts.url}${separator}rid=${encodeURIComponent(this.opts.descriptor.roomId)}`
  }

  private openSocket(): void {
    if (this.destroyed) return
    this.resetSessionCrypto()
    this.inboundTail = Promise.resolve()
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting")
    const socket = this.opts.webSocketFactory(this.connectUrl())
    try {
      socket.binaryType = "arraybuffer"
    } catch {
      // Test stubs may not implement writable binaryType.
    }
    this.ws = socket
    this.outboundSession = {
      socket,
      relayBinaryData: false,
      signal: [],
      data: [],
      active: null,
      running: false,
      wakeTimer: null,
      dataTokens: DATA_RATE_CAPACITY,
      dataByteTokens: DATA_BYTE_RATE_CAPACITY,
      lastRefill: performance.now(),
      blockedSince: null,
      binarySendTail: Promise.resolve(),
      binaryQueued: 0,
      binaryWakeTimer: null,
      binaryWakeResolve: null,
      cancelled: false,
    }
    this.armDeadline(CONNECT_DEADLINE_MS, "connect_timeout")

    socket.onopen = () => {
      if (this.ws !== socket) return
      this.armDeadline(SUBSCRIBE_DEADLINE_MS, "challenge_timeout")
    }
    socket.onmessage = (event: MessageEvent) => {
      if (this.ws !== socket) return
      const raw = event.data
      if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
        const bytes =
          raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        this.inboundTail = this.inboundTail
          .then(async () => {
            if (this.ws === socket) await this.handleBinary(socket, bytes)
          })
          .catch((error) => {
            this.emit("error", {
              code: "frame_processing",
              message: error instanceof Error ? error.message : String(error),
            })
          })
        return
      }
      if (typeof Blob !== "undefined" && raw instanceof Blob) {
        this.inboundTail = this.inboundTail
          .then(async () => {
            if (this.ws !== socket) return
            const buf = await raw.arrayBuffer()
            if (this.ws === socket) await this.handleBinary(socket, new Uint8Array(buf))
          })
          .catch((error) => {
            this.emit("error", {
              code: "frame_processing",
              message: error instanceof Error ? error.message : String(error),
            })
          })
        return
      }
      const text = String(raw)
      this.inboundTail = this.inboundTail
        .then(async () => {
          if (this.ws === socket) await this.handleRaw(socket, text)
        })
        .catch((error) => {
          this.emit("error", {
            code: "frame_processing",
            message: error instanceof Error ? error.message : String(error),
          })
        })
    }
    socket.onerror = () => {
      // onclose owns recovery.
    }
    socket.onclose = () => {
      if (this.ws !== socket) return
      this.ws = null
      this.cancelOutbound(socket)
      this.clearConnectionTimers()
      this.resetSessionCrypto()
      if (!this.destroyed && !this.rejected) this.scheduleReconnect()
    }
  }

  private async handleRaw(socket: WebSocket, text: string): Promise<void> {
    let frame: ServerFrame
    try {
      frame = JSON.parse(text) as ServerFrame
    } catch {
      this.emit("error", { code: "malformed_frame", message: "server frame is not JSON" })
      return
    }
    switch (frame.kind) {
      case "challenge":
        await this.handleChallenge(frame)
        break
      case "subscribed":
        // A JSON data lane alone does not imply binary forwarding on this socket.
        if (this.outboundSession?.socket === socket) {
          this.outboundSession.relayBinaryData = frame.capabilities?.relayBinaryData === true
        }
        await this.handleSubscribed(socket, frame.peers ?? [])
        break
      case "peerJoined": {
        const accepted = await this.acceptPeer(socket, frame.peer)
        if (accepted && this.ws === socket && !this.destroyed && !this.rejected) {
          this.emit("peerJoined", frame.peer.proof.role)
        }
        break
      }
      case "peerLeft":
        if (this.ws === socket && this.peerCrypto?.proof.sessionId === frame.sessionId) {
          this.peerCrypto = null
          this.replay = new StrictReplayWindow()
          this.setState("awaiting-peer")
          this.emit("peerLeft", frame.role)
        }
        break
      case "relay":
        await this.handleRelay(socket, frame)
        break
      case "pong":
        this.clearPongDeadline()
        break
      case "error":
        this.emit("error", { code: frame.code, message: frame.message })
        if (TERMINAL_ERROR_CODES.has(frame.code)) this.reject()
        break
    }
  }

  private async handleChallenge(frame: Extract<ServerFrame, { kind: "challenge" }>): Promise<void> {
    const socket = this.ws
    if (!socket || socket.readyState !== WebSocket.OPEN || Date.now() > frame.expiresAt) {
      this.failSocket("challenge_expired")
      return
    }
    try {
      const ephemeral = await this.opts.generateEcdhKeyPair()
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return
      const proof = await buildSubscribeProof({
        roomId: this.opts.descriptor.roomId,
        role: this.opts.role,
        sessionId: cryptoRandomBase64Url(16),
        epoch: cryptoRandomBase64Url(16),
        challenge: frame.challenge,
        ecdhPublicKey: ephemeral.encodedPublicKey,
        signingPrivateKey: this.opts.signingPrivateKey,
      })
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return
      this.ephemeral = ephemeral
      this.ownProof = proof
      const subscribe: ClientFrame = {
        kind: "subscribe",
        descriptor: this.opts.descriptor,
        proof,
      }
      socket.send(JSON.stringify(subscribe))
      this.armDeadline(SUBSCRIBE_DEADLINE_MS, "subscribe_timeout")
    } catch (error) {
      this.emit("error", {
        code: "subscribe_crypto",
        message: error instanceof Error ? error.message : String(error),
      })
      this.failSocket("subscribe_crypto")
    }
  }

  private async handleSubscribed(socket: WebSocket, peers: PeerSnapshot[]): Promise<void> {
    if (this.ws !== socket || this.destroyed || this.rejected) return
    this.clearDeadline()
    this.startPing()
    this.armHealthyReset()
    const opposite = peers.find((peer) => peer.proof.role !== this.opts.role)
    if (opposite) await this.acceptPeer(socket, opposite)
    if (this.ws !== socket || this.destroyed || this.rejected) return
    this.setState(this.peerCrypto ? "subscribed" : "awaiting-peer")
    this.emit("subscribed", { peers })
  }

  private async acceptPeer(socket: WebSocket, peer: PeerSnapshot): Promise<boolean> {
    if (this.ws !== socket || this.destroyed || this.rejected) return false
    if (peer.proof.role === this.opts.role) {
      this.emit("error", {
        code: "peer_role",
        message: "relay returned a peer with our own role",
      })
      return false
    }
    const ephemeral = this.ephemeral
    const ownProof = this.ownProof
    if (!ephemeral || !ownProof) return false
    try {
      await verifyPeerSessionProof(this.opts.descriptor, peer.proof)
      if (
        this.ws !== socket ||
        this.ephemeral !== ephemeral ||
        this.ownProof !== ownProof ||
        this.destroyed ||
        this.rejected
      ) {
        return false
      }
      const sessionKey = `${peer.proof.sessionId}|${peer.proof.epoch}`
      if (this.seenPeerSessions.has(sessionKey)) {
        if (
          this.peerCrypto &&
          this.peerCrypto.proof.sessionId === peer.proof.sessionId &&
          this.peerCrypto.proof.epoch === peer.proof.epoch &&
          this.peerCrypto.proof.ecdhPublicKey === peer.proof.ecdhPublicKey
        ) {
          // Idempotent duplicate for active peer: preserve replay windows & monotonic seq.
          return true
        }
        throw new Error("replayed retired peer session proof")
      }
      const peerPublicKey = await importEcdhPublicKey(peer.proof.ecdhPublicKey)
      const [outboundKey, inboundKey, outboundData, inboundData, ownDataTag, peerDataTag] =
        await Promise.all([
          deriveDirectionKey({
            privateKey: ephemeral.privateKey,
            peerPublicKey,
            roomId: this.opts.descriptor.roomId,
            senderRole: this.opts.role,
            epoch: ownProof.epoch,
          }),
          deriveDirectionKey({
            privateKey: ephemeral.privateKey,
            peerPublicKey,
            roomId: this.opts.descriptor.roomId,
            senderRole: peer.proof.role,
            epoch: peer.proof.epoch,
          }),
          deriveBinaryDataDirectionMaterial({
            ownEcdhPrivateKey: ephemeral.privateKey,
            peerEcdhPublicKey: peerPublicKey,
            roomId: this.opts.descriptor.roomId,
            senderRole: this.opts.role,
            epoch: ownProof.epoch,
          }),
          deriveBinaryDataDirectionMaterial({
            ownEcdhPrivateKey: ephemeral.privateKey,
            peerEcdhPublicKey: peerPublicKey,
            roomId: this.opts.descriptor.roomId,
            senderRole: peer.proof.role,
            epoch: peer.proof.epoch,
          }),
          computeSessionEpochTag(ownProof.sessionId, ownProof.epoch),
          computeSessionEpochTag(peer.proof.sessionId, peer.proof.epoch),
        ])
      // Guard against socket close or reconnect occurring while WebCrypto awaited.
      if (
        this.ws !== socket ||
        this.ephemeral !== ephemeral ||
        this.ownProof !== ownProof ||
        this.destroyed ||
        this.rejected
      ) {
        return false
      }
      this.seenPeerSessions.add(sessionKey)
      this.peerCrypto = {
        proof: peer.proof,
        outboundKey,
        inboundKey,
        outboundData,
        inboundData,
        ownDataTag,
        peerDataTag,
      }
      this.replay = new StrictReplayWindow()
      this.binaryReplay.reset()
      // NEVER reset `this.outboundBinarySeq` here: local `ephemeral` & `ownProof.epoch`
      // are unchanged on this WebSocket, so keeping `outboundBinarySeq` strictly
      // monotonic prevents AES-256-GCM nonce reuse even across PeerJoined replays.
      this.setState("subscribed")
      return true
    } catch (error) {
      if (this.ws === socket && !this.destroyed && !this.rejected) {
        this.emit("error", {
          code: "peer_auth_failed",
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return false
    }
  }

  private async handleBinary(socket: WebSocket, bytes: Uint8Array): Promise<void> {
    if (!isBinaryDataFrame(bytes)) return
    const peer = this.peerCrypto
    if (!peer || this.ws !== socket) return
    const peek = peekBinaryDataHeader(bytes)
    if (!peek || peek.sessionEpochTag !== peer.peerDataTag) {
      // Stale in-flight binary frame from a superseded peer session/epoch: drop quietly.
      return
    }
    try {
      const decoded = await decryptBinaryDataFrame({
        wire: bytes,
        roomId: this.opts.descriptor.roomId,
        expectedSenderRole: peer.proof.role,
        expectedSessionId: peer.proof.sessionId,
        expectedEpoch: peer.proof.epoch,
        expectedSessionEpochTag: peer.peerDataTag,
        material: peer.inboundData,
      })
      if (this.ws !== socket || this.peerCrypto !== peer || this.destroyed || this.rejected) {
        return
      }
      this.binaryReplay.observe(decoded.seq)
      let body: unknown
      if (decoded.kind === "text") {
        body = { text: BINARY_TEXT_DECODER.decode(decoded.payload) }
      } else if (decoded.kind === "mux") {
        body = { mux: decodeBinaryMuxFrame(decoded.payload) }
      } else {
        body = { raw: decoded.payload }
      }
      this.emit("envelope", {
        fromRole: peer.proof.role,
        envelope: {
          roomId: this.opts.descriptor.roomId,
          senderRole: peer.proof.role,
          sessionId: peer.proof.sessionId,
          epoch: peer.proof.epoch,
          seq: Number(decoded.seq),
          issuedAt: Date.now(),
          kind: "data",
          body,
        },
      })
    } catch (error) {
      this.emit("error", {
        code: "relay_auth_failed",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async handleRelay(
    socket: WebSocket,
    frame: Extract<ServerFrame, { kind: "relay" }>
  ): Promise<void> {
    const peer = this.peerCrypto
    if (
      this.ws !== socket ||
      !peer ||
      frame.fromRole !== peer.proof.role ||
      frame.fromSessionId !== peer.proof.sessionId
    ) {
      this.emit("error", { code: "relay_session", message: "relay sender session mismatch" })
      return
    }
    let raw: SignalingEnvelope
    try {
      raw = JSON.parse(frame.payload) as SignalingEnvelope
    } catch {
      this.emit("error", { code: "relay_parse", message: "relay payload is not JSON" })
      return
    }
    if (raw.sessionId !== peer.proof.sessionId || raw.epoch !== peer.proof.epoch) {
      this.emit("error", { code: "relay_session", message: "relay epoch mismatch" })
      return
    }
    try {
      const decrypted = await verifyAndDecryptEnvelope(raw, {
        expectedRoomId: this.opts.descriptor.roomId,
        expectedSenderRole: peer.proof.role,
        signingPublicKey: await this.peerSigningPublicKey(peer.proof.role),
        encryptionKey: peer.inboundKey,
      })
      if (this.ws !== socket || this.peerCrypto !== peer || this.destroyed || this.rejected) {
        return
      }
      if (!this.replay.observe(raw.epoch, raw.seq)) {
        this.emit("error", {
          code: "replayed",
          message: "duplicate or retired signaling epoch",
        })
        return
      }
      this.emit("envelope", {
        fromRole: peer.proof.role,
        envelope: {
          roomId: raw.roomId,
          senderRole: raw.senderRole,
          sessionId: raw.sessionId,
          epoch: raw.epoch,
          seq: raw.seq,
          issuedAt: raw.issuedAt,
          kind: decrypted.kind,
          body: decrypted.body,
        },
      })
    } catch (error) {
      this.emit("error", {
        code: "relay_auth_failed",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async peerSigningPublicKey(role: PeerRole): Promise<CryptoKey> {
    return importSigningPublicKey(
      role === "desktop"
        ? this.opts.descriptor.desktopSigningKey
        : this.opts.descriptor.mobileSigningKey
    )
  }

  private reject(): void {
    this.rejected = true
    this.clearTimers()
    this.closeSocket()
    this.setState("rejected")
  }

  private failSocket(code: string): void {
    this.emit("error", { code, message: code })
    const socket = this.ws
    if (!socket) {
      this.scheduleReconnect()
      return
    }
    try {
      socket.close()
    } catch {
      if (this.ws === socket) this.ws = null
      this.cancelOutbound(socket)
      this.scheduleReconnect()
    }
  }

  private closeSocket(): void {
    const socket = this.ws
    this.ws = null
    this.cancelOutbound(socket)
    this.resetSessionCrypto()
    if (socket) {
      try {
        socket.close()
      } catch {
        // Closing is best effort.
      }
    }
  }

  private resetSessionCrypto(): void {
    this.ephemeral = null
    this.ownProof = null
    this.peerCrypto = null
    this.seenPeerSessions.clear()
    this.outboundSeq = 1
    this.outboundBinarySeq = BigInt(1)
    this.replay = new StrictReplayWindow()
    this.binaryReplay.reset()
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.destroyed || this.rejected) return
    const index = Math.min(this.reconnectAttempt, SIGNALING_BACKOFF_MS.length - 1)
    const base = SIGNALING_BACKOFF_MS[index]
    const delay = Math.floor(Math.random() * base)
    this.reconnectAttempt++
    this.setState("reconnecting")
    this.reconnectTimer = this.opts.scheduler.setTimeout(() => {
      this.reconnectTimer = null
      this.openSocket()
    }, delay)
  }

  private startPing(): void {
    this.cancelPing()
    const ping = () => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
      this.ws.send(JSON.stringify({ kind: "ping" } satisfies ClientFrame))
      this.clearPongDeadline()
      this.pongTimer = this.opts.scheduler.setTimeout(() => {
        this.pongTimer = null
        this.failSocket("pong_timeout")
      }, PONG_DEADLINE_MS)
      this.pingTimer = this.opts.scheduler.setTimeout(ping, SIGNALING_PING_INTERVAL_MS)
    }
    this.pingTimer = this.opts.scheduler.setTimeout(ping, SIGNALING_PING_INTERVAL_MS)
  }

  private armHealthyReset(): void {
    if (this.healthyTimer) this.opts.scheduler.clearTimeout(this.healthyTimer)
    this.healthyTimer = this.opts.scheduler.setTimeout(() => {
      this.healthyTimer = null
      this.reconnectAttempt = 0
    }, HEALTHY_RESET_MS)
  }

  private armDeadline(delay: number, code: string): void {
    this.clearDeadline()
    this.deadlineTimer = this.opts.scheduler.setTimeout(() => {
      this.deadlineTimer = null
      this.failSocket(code)
    }, delay)
  }

  private clearDeadline(): void {
    if (this.deadlineTimer) {
      this.opts.scheduler.clearTimeout(this.deadlineTimer)
      this.deadlineTimer = null
    }
  }

  private clearPongDeadline(): void {
    if (this.pongTimer) {
      this.opts.scheduler.clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
  }

  private cancelPing(): void {
    if (this.pingTimer) {
      this.opts.scheduler.clearTimeout(this.pingTimer)
      this.pingTimer = null
    }
    this.clearPongDeadline()
  }

  private clearConnectionTimers(): void {
    this.cancelPing()
    this.clearDeadline()
    if (this.healthyTimer) {
      this.opts.scheduler.clearTimeout(this.healthyTimer)
      this.healthyTimer = null
    }
  }

  private clearTimers(): void {
    this.clearConnectionTimers()
    if (this.reconnectTimer) {
      this.opts.scheduler.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private setState(next: SignalingState): void {
    if (this.state === next) return
    this.state = next
    this.emit("state", next)
  }

  private emit<K extends keyof SignalingEventMap>(event: K, payload: SignalingEventMap[K]): void {
    for (const listener of this.listeners[event]) {
      try {
        listener(payload)
      } catch (error) {
        signalingLog.warn(`signaling: listener for ${event} threw`, { error })
      }
    }
  }
}

function cryptoRandomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  globalThis.crypto.getRandomValues(bytes)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}
