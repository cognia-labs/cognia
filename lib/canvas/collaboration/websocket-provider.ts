/**
 * The live half of Canvas collaboration.
 *
 * # It no longer knows where the server is
 *
 * This used to hold a `url` and an `authorization.token` and call
 * `new WebSocket(url, ["cognia.canvas.v1", token])` itself. Three things were
 * wrong with that.
 *
 * A bare `WebSocket` in the renderer misses the desktop proxy settings
 * entirely, so a machine that reaches the plane over a proxy could not open a
 * Canvas socket at all while every other collaboration call worked.
 *
 * The token was reused on every reconnect. The server's tickets are single-use
 * and live 30 seconds, so the first reconnect would have failed, and so would
 * every one after it.
 *
 * And the URL was configuration a caller supplied, which is what let the old
 * join page point the transport at an arbitrary host.
 *
 * So the provider now takes `openSocket`, a factory that is called afresh for
 * the first connection and for each retry. `CollabClient.openCanvasStream`
 * mints a new ticket per call and opens the socket through the platform
 * transport, which answers all three.
 *
 * # Fail closed
 *
 * No factory means no socket. A Canvas with no collaboration server configured
 * stays local rather than half-connecting.
 *
 * # It knows how far it has read
 *
 * Every update the server relays carries its sequence, and the provider keeps
 * the highest sequence below which it has applied everything. A reconnect
 * resumes from there through `catchUp`, which pages until the server says
 * there is nothing more. It used to ask the socket for everything since 0 and
 * get one page back, so a document with more history than a page lost its
 * tail on every rejoin.
 *
 * It is a watermark, not a running maximum. The server relays each update
 * from the request that wrote it, so 6 can arrive before 5, and a socket that
 * drops between them has seen 6 and not 5. Resuming from the maximum would
 * never fetch 5, and every later edit from that author would wait on it for
 * good. The cost is the other direction: this client's own updates are never
 * echoed back, so the watermark stops at its first edit and a resume fetches
 * a little it already has. Yjs applies those as no-ops.
 */

import type {
  Participant,
  CursorPosition,
  LineRange,
  CollaborationEvent,
  CollaborationEventType,
} from "@/types/canvas/collaboration"
import type { PlatformWebSocket, PlatformWebSocketHandlers } from "@/lib/network/platform-websocket"
import { CanvasCRDTStore, type CRDTOperation } from "./crdt-store"
import { loggers } from "@cognia/logging"

const log = loggers.canvas

export interface WebSocketMessage {
  type: "operation" | "cursor" | "selection" | "presence" | "sync" | "awareness" | "ack" | "error"
  sessionId: string
  participantId: string
  data: unknown
  timestamp: number
}

/**
 * Opens one socket for one document.
 *
 * Called again for every reconnect attempt, so whatever short-lived credential
 * the transport needs is minted per call rather than captured once.
 */
export type CanvasSocketFactory = (
  handlers: PlatformWebSocketHandlers
) => Promise<PlatformWebSocket>

export interface WebSocketProviderConfig {
  openSocket?: CanvasSocketFactory
  /**
   * Identifier placed in outgoing frames' `sessionId` field. On the real
   * collaboration server this must match the document id (`canvas_api.rs`).
   * Defaults to the local session id when omitted.
   */
  wireSessionId?: string
  /**
   * Bring the document up to date from `since`, returning the highest
   * sequence now applied. Run after every reconnect. Without it the provider
   * falls back to asking the socket, which answers from the same log.
   */
  catchUp?: (since: number) => Promise<number>
  reconnectAttempts?: number
  reconnectInterval?: number
  heartbeatInterval?: number
}

/**
 * Frames worth nothing once they are stale. Cursors and awareness describe
 * where somebody is now, so a queue replaying them after a reconnect would
 * only move carets through positions the peer has already left.
 */
const VOLATILE_FRAMES: ReadonlySet<WebSocketMessage["type"]> = new Set([
  "cursor",
  "selection",
  "awareness",
])

/** Thrown when a socket is asked for on an install with no server configured. */
export class CanvasTransportUnavailableError extends Error {
  readonly code = "CANVAS_REMOTE_AUTH_REQUIRED" as const

  constructor() {
    super("Canvas collaboration has no configured transport")
    this.name = "CanvasTransportUnavailableError"
  }
}

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error"

/** Internal sentinel distinguishing a send failure where `onClose` already triggered reconnect. */
class HandshakeFlushError extends Error {
  constructor(readonly alreadyDisconnected: boolean) {
    super("Canvas socket closed while flushing initial frames")
    this.name = "HandshakeFlushError"
  }
}

export class CanvasWebSocketProvider {
  private socket: PlatformWebSocket | null = null
  private crdtStore: CanvasCRDTStore
  private config: WebSocketProviderConfig
  private sessionId: string | null = null
  private participantId: string | null = null
  private participant: Participant | null = null
  private connectionState: ConnectionState = "disconnected"
  private reconnectAttempts = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private eventListeners: Map<CollaborationEventType, Set<(event: CollaborationEvent) => void>> =
    new Map()
  private messageQueue: WebSocketMessage[] = []
  /**
   * Operations handed to the socket but not yet acknowledged by the server,
   * keyed by `operation.id` in send order. Replayed idempotently on reconnect
   * so an edit sent right before a silent disconnect is never lost (A03).
   */
  private unackedOperations: Map<string, WebSocketMessage> = new Map()
  /** Set by `disconnect`, so a deliberate close does not schedule a retry. */
  private closing = false
  /** Every server sequence at or below this has been applied. */
  private lastSequence = 0
  /** Sequences applied above the watermark, waiting for the gap to close. */
  private appliedAhead = new Set<number>()

  constructor(crdtStore: CanvasCRDTStore, config: WebSocketProviderConfig) {
    this.crdtStore = crdtStore
    this.config = {
      reconnectAttempts: 5,
      reconnectInterval: 1000,
      heartbeatInterval: 30000,
      ...config,
    }
  }

  async connect(sessionId: string, participant: Participant): Promise<void> {
    if (!this.config.openSocket) throw new CanvasTransportUnavailableError()
    this.closing = false
    this.sessionId = sessionId
    this.participantId = participant.id
    this.participant = participant
    this.connectionState = "connecting"

    let socket!: PlatformWebSocket
    try {
      socket = await this.config.openSocket({
        onMessage: (data) => this.handleMessage(data),
        onClose: () => this.handleDisconnect(socket),
        onError: (message) => {
          if (this.socket !== socket) return
          this.connectionState = "error"
          this.emitEvent({ type: "error", timestamp: new Date(), data: message })
        },
      })
    } catch (error) {
      if (this.closing) return
      this.connectionState = "error"
      this.emitEvent({ type: "error", timestamp: new Date(), data: error })
      throw error
    }
    // `disconnect` ran while the socket was opening. Keeping it would leave a
    // connection and a heartbeat that nothing will ever close.
    if (this.closing) {
      void socket.close()
      return
    }
    this.socket = socket

    // Stay in `"connecting"` while sending presence join and draining queued /
    // unacked frames via `sendNow` so concurrent `broadcastOperation` calls
    // queue behind them instead of overtaking presence join or older edits (A03).
    const joined = await this.sendNow(
      {
        type: "presence",
        sessionId: this.outboundSessionId(sessionId),
        participantId: participant.id,
        data: { action: "join", participant },
        timestamp: Date.now(),
      },
      { requeueOnFailure: false, triggerDisconnectOnFailure: false }
    )
    const flushed =
      joined && !this.closing && this.socket === socket
        ? await this.flushMessageQueue(socket)
        : false
    if (this.closing) return
    if (!joined || !flushed || this.socket !== socket) {
      const alreadyDisconnected = this.socket !== socket
      if (!alreadyDisconnected) {
        this.socket = null
        void socket.close().catch(() => undefined)
        this.connectionState = "error"
        this.emitEvent({
          type: "error",
          timestamp: new Date(),
          data: new Error("Failed to flush queued canvas frames"),
        })
      }
      throw new HandshakeFlushError(alreadyDisconnected)
    }

    this.reconnectAttempts = 0
    this.connectionState = "connected"
    this.startHeartbeat()
    this.announceLocalAwareness()
    this.emitEvent({ type: "connected", timestamp: new Date() })
  }

  /**
   * Manually recover a disconnected or errored transport, resetting the
   * automatic retry budget so recovery works even after retries were exhausted (A03).
   */
  async reconnect(): Promise<boolean> {
    if (!this.sessionId || !this.participant) return false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.reconnectAttempts = 0
    this.closing = false
    try {
      await this.connect(this.sessionId, this.participant)
      await this.resume()
      return true
    } catch (error) {
      if (!(error instanceof HandshakeFlushError && error.alreadyDisconnected)) {
        this.handleDisconnect()
      }
      return false
    }
  }

  private outboundSessionId(fallback = this.sessionId ?? ""): string {
    return this.config.wireSessionId ?? fallback
  }

  disconnect(): void {
    this.closing = true
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    if (this.socket && this.sessionId && this.participantId) {
      void this.sendNow(
        {
          type: "presence",
          sessionId: this.outboundSessionId(),
          participantId: this.participantId,
          data: { action: "leave" },
          timestamp: Date.now(),
        },
        { requeueOnFailure: false, triggerDisconnectOnFailure: false }
      )
    }

    const socket = this.socket
    this.socket = null
    void socket?.close()

    this.messageQueue = []
    this.unackedOperations.clear()
    this.connectionState = "disconnected"
    this.emitEvent({ type: "disconnected", timestamp: new Date() })
  }

  broadcastOperation(operation: CRDTOperation): void {
    if (!this.sessionId || !this.participantId) return
    void this.dispatch({
      type: "operation",
      sessionId: this.outboundSessionId(),
      participantId: this.participantId,
      data: operation,
      timestamp: Date.now(),
    })
  }

  /** Send this client's awareness change (base64 of a y-protocols update). */
  broadcastAwareness(update: string): void {
    if (!this.sessionId || !this.participantId) return
    void this.dispatch({
      type: "awareness",
      sessionId: this.outboundSessionId(),
      participantId: this.participantId,
      data: { update },
      timestamp: Date.now(),
    })
  }

  /** Retire unacknowledged operations confirmed durable by server ack or catch-up. */
  acknowledgeOperations(operationIds: Iterable<string>): void {
    for (const id of operationIds) {
      this.unackedOperations.delete(id)
    }
  }

  /** Number of local operations still awaiting delivery or server acknowledgement. */
  getPendingOperationCount(): number {
    const ids = new Set<string>(this.unackedOperations.keys())
    let anonymous = 0
    for (const message of this.messageQueue) {
      if (message.type !== "operation") continue
      const opId = operationIdOf(message.data)
      if (opId) ids.add(opId)
      else anonymous += 1
    }
    return ids.size + anonymous
  }

  /**
   * Record that the document holds everything up to `sequence`.
   *
   * Called by whoever applied updates outside the socket, such as the initial
   * catch-up over HTTP, and for a snapshot, which covers every sequence it
   * folded in. The next reconnect does not fetch them again.
   */
  noteCaughtUpTo(sequence: number): void {
    if (!Number.isFinite(sequence) || sequence <= this.lastSequence) return
    this.lastSequence = sequence
    for (const ahead of this.appliedAhead) {
      if (ahead <= sequence) this.appliedAhead.delete(ahead)
    }
    this.advanceWatermark()
  }

  /** Record that one update, and only that one, has been applied. */
  noteSequence(sequence: number): void {
    if (!Number.isFinite(sequence) || sequence <= this.lastSequence) return
    this.appliedAhead.add(sequence)
    this.advanceWatermark()
  }

  private advanceWatermark(): void {
    while (this.appliedAhead.delete(this.lastSequence + 1)) this.lastSequence += 1
  }

  getLastSequence(): number {
    return this.lastSequence
  }

  broadcastCursor(cursor: CursorPosition): void {
    if (!this.sessionId || !this.participantId) return
    void this.dispatch({
      type: "cursor",
      sessionId: this.outboundSessionId(),
      participantId: this.participantId,
      data: cursor,
      timestamp: Date.now(),
    })
  }

  broadcastSelection(selection: LineRange | null): void {
    if (!this.sessionId || !this.participantId) return
    void this.dispatch({
      type: "selection",
      sessionId: this.outboundSessionId(),
      participantId: this.participantId,
      data: selection,
      timestamp: Date.now(),
    })
  }

  /**
   * Ask for everything after `since`.
   *
   * The server answers with the baseline when this client is behind it, then
   * each later update, as separate frames. Applying them one at a time is
   * equivalent to applying a merged update, which is what lets the server relay
   * Yjs without decoding it.
   */
  requestSync(since = this.lastSequence): void {
    if (!this.sessionId || !this.participantId) return
    void this.dispatch({
      type: "sync",
      sessionId: this.outboundSessionId(),
      participantId: this.participantId,
      data: { action: "request", since },
      timestamp: Date.now(),
    })
  }

  on(eventType: CollaborationEventType, callback: (event: CollaborationEvent) => void): () => void {
    if (!this.eventListeners.has(eventType)) {
      this.eventListeners.set(eventType, new Set())
    }
    this.eventListeners.get(eventType)!.add(callback)

    return () => {
      this.eventListeners.get(eventType)?.delete(callback)
    }
  }

  getConnectionState(): ConnectionState {
    return this.connectionState
  }

  private async sendNow(
    message: WebSocketMessage,
    options: {
      requeueOnFailure?: boolean
      preserveUnackedOnFailure?: boolean
      triggerDisconnectOnFailure?: boolean
    } = {}
  ): Promise<boolean> {
    const {
      requeueOnFailure = true,
      preserveUnackedOnFailure = false,
      triggerDisconnectOnFailure = true,
    } = options
    const volatile = VOLATILE_FRAMES.has(message.type)
    const opId = message.type === "operation" ? operationIdOf(message.data) : null
    const socket = this.socket
    if (!socket) {
      if (requeueOnFailure && !volatile && !this.closing) this.messageQueue.push(message)
      return false
    }
    if (opId) {
      this.unackedOperations.set(opId, message)
    }
    try {
      await socket.send(JSON.stringify(message))
      return true
    } catch (error) {
      // A send that fails means the socket is already gone. Queue the frame so
      // the reconnect delivers it rather than dropping the edit.
      if (opId && !preserveUnackedOnFailure) this.unackedOperations.delete(opId)
      if (requeueOnFailure && !volatile && !this.closing) this.messageQueue.push(message)
      log.warn("canvas frame not sent", { error: String(error) })
      if (triggerDisconnectOnFailure && !this.closing && this.socket === socket) {
        void socket.close().catch(() => undefined)
        this.handleDisconnect(socket)
      }
      return false
    }
  }

  private async dispatch(message: WebSocketMessage): Promise<void> {
    const volatile = VOLATILE_FRAMES.has(message.type)
    if (!this.socket || this.connectionState !== "connected") {
      if (!volatile) this.messageQueue.push(message)
      return
    }
    await this.sendNow(message)
  }

  /** Tell a peer that just arrived where this client is, if it is anywhere. */
  private sendLocalAwareness(): void {
    if (!this.sessionId) return
    const update = this.crdtStore.encodeLocalAwareness(this.sessionId)
    if (update) this.broadcastAwareness(update)
  }

  /**
   * Announce this client after (re)joining, under a new clock.
   *
   * Peers dropped this client's state when it left, and they keep the clock
   * they last saw. Resending the same state under that clock is ignored, so
   * a reconnected caret stayed invisible until it next moved or the renewal
   * came round.
   */
  private announceLocalAwareness(): void {
    if (!this.sessionId) return
    const update = this.crdtStore.renewLocalAwareness(this.sessionId)
    if (update) this.broadcastAwareness(update)
  }

  private async flushMessageQueue(socket: PlatformWebSocket): Promise<boolean> {
    const unacked = [...this.unackedOperations.values()]
    const seenOpIds = new Set<string>(this.unackedOperations.keys())
    for (const message of unacked) {
      if (this.closing || this.socket !== socket) return false
      const ok = await this.sendNow(message, {
        requeueOnFailure: false,
        preserveUnackedOnFailure: true,
        triggerDisconnectOnFailure: false,
      })
      if (!ok) return false
    }
    while (this.messageQueue.length > 0) {
      if (this.closing || this.socket !== socket) return false
      const pending = this.messageQueue
      this.messageQueue = []
      for (let i = 0; i < pending.length; i += 1) {
        const message = pending[i]
        if (this.closing || this.socket !== socket) {
          const rest = pending.slice(i).filter((item) => !VOLATILE_FRAMES.has(item.type))
          this.messageQueue = [...rest, ...this.messageQueue]
          return false
        }
        if (message.type === "operation") {
          const opId = operationIdOf(message.data)
          if (opId && seenOpIds.has(opId)) continue
          if (opId) seenOpIds.add(opId)
        }
        const ok = await this.sendNow(message, {
          requeueOnFailure: false,
          triggerDisconnectOnFailure: false,
        })
        if (!ok) {
          // Restore the failed frame AND the unsent tail ahead of any frames
          // queued while awaiting `sendNow` so FIFO order is preserved.
          const rest = pending.slice(i).filter((item) => !VOLATILE_FRAMES.has(item.type))
          this.messageQueue = [...rest, ...this.messageQueue]
          return false
        }
      }
    }
    return !this.closing && this.socket === socket
  }

  private handleMessage(data: string): void {
    try {
      const message: WebSocketMessage = JSON.parse(data)

      switch (message.type) {
        case "operation":
          this.handleRemoteOperation(message)
          break
        case "cursor":
          this.handleRemoteCursor(message)
          break
        case "selection":
          this.handleRemoteSelection(message)
          break
        case "presence":
          this.handlePresence(message)
          break
        case "sync":
          this.handleSync(message)
          break
        case "awareness":
          this.handleRemoteAwareness(message)
          break
        case "ack":
          this.handleAck(message)
          break
        case "error":
          this.emitEvent({
            type: "error",
            timestamp: new Date(),
            data: message.data,
          })
          break
      }
    } catch (error) {
      log.error("Failed to parse WebSocket message", error as Error)
    }
  }

  private handleAck(message: WebSocketMessage): void {
    const opId = operationIdOf(message.data)
    if (opId) this.unackedOperations.delete(opId)
    const sequence = sequenceOf(message.data)
    if (sequence > 0) this.noteSequence(sequence)
  }

  private handleRemoteOperation(message: WebSocketMessage): void {
    if (!this.sessionId || message.participantId === this.participantId) return

    const operation = this.deserializeOperation(message.data)
    if (!operation) return
    this.crdtStore.applyRemoteUpdate(this.sessionId, operation)
    this.noteSequence(sequenceOf(message.data))

    this.emitEvent({
      type: "content-updated",
      timestamp: new Date(),
      participantId: message.participantId,
      data: operation,
    })
  }

  private handleRemoteCursor(message: WebSocketMessage): void {
    if (message.participantId === this.participantId) return

    this.emitEvent({
      type: "cursor-moved",
      timestamp: new Date(),
      participantId: message.participantId,
      data: message.data,
    })
  }

  private handleRemoteSelection(message: WebSocketMessage): void {
    if (message.participantId === this.participantId) return

    this.emitEvent({
      type: "selection-changed",
      timestamp: new Date(),
      participantId: message.participantId,
      data: message.data,
    })
  }

  private handleRemoteAwareness(message: WebSocketMessage): void {
    if (!this.sessionId || message.participantId === this.participantId) return
    const update = (message.data as { update?: unknown } | null)?.update
    if (typeof update !== "string") return
    this.crdtStore.applyRemoteAwareness(this.sessionId, update)
  }

  private handlePresence(message: WebSocketMessage): void {
    const presenceData = message.data as { action: string; participant?: Participant }

    if (presenceData.action === "join" && presenceData.participant) {
      // A newcomer has no idea where anybody is until they next move, because
      // awareness only ever sends changes. Tell them now.
      if (message.participantId !== this.participantId) this.sendLocalAwareness()
      this.emitEvent({
        type: "participant-joined",
        timestamp: new Date(),
        participantId: message.participantId,
        data: presenceData.participant,
      })
    } else if (presenceData.action === "leave") {
      if (this.sessionId)
        this.crdtStore.removeRemoteAwareness(this.sessionId, message.participantId)
      this.emitEvent({
        type: "participant-left",
        timestamp: new Date(),
        participantId: message.participantId,
      })
    }
  }

  /**
   * A state frame, merged into the session we are already in.
   *
   * This used to call `deserializeState`, which `JSON.parse`d the frame and
   * installed whatever session and document it described, with no validation.
   * Any frame typed `"sync"` could therefore replace the session, its
   * participants and its permissions. A snapshot is opaque bytes now, and it
   * can only merge into the document of the session this provider is already
   * connected to.
   */
  private handleSync(message: WebSocketMessage): void {
    const syncData = message.data as { action?: unknown; state?: unknown }

    if (syncData.action !== "response" || typeof syncData.state !== "string" || !this.sessionId) {
      return
    }
    if (this.crdtStore.applySnapshot(this.sessionId, syncData.state)) {
      const sequence = sequenceOf(message.data)
      if ((message.data as { snapshot?: unknown }).snapshot === true) {
        this.noteCaughtUpTo(sequence)
      } else {
        this.noteSequence(sequence)
      }
    }
  }

  private handleDisconnect(closedSocket?: PlatformWebSocket): void {
    if (closedSocket && this.socket !== closedSocket) return
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.socket = null
    this.connectionState = "disconnected"
    if (this.closing) return

    const limit = this.config.reconnectAttempts ?? 5
    if (this.reconnectAttempts >= limit) {
      this.emitEvent({ type: "disconnected", timestamp: new Date() })
      return
    }

    this.connectionState = "reconnecting"
    this.reconnectAttempts++
    const sessionId = this.sessionId
    // Reconnecting AS somebody, not as a placeholder. The old code invented a
    // participant named "Reconnecting..." in a grey colour, which is what
    // every other peer then saw in the roster.
    const participant = this.participant
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!sessionId || !participant) return
      this.connect(sessionId, participant)
        .then(() => this.resume())
        .catch((error) => {
          if (!(error instanceof HandshakeFlushError && error.alreadyDisconnected)) {
            this.handleDisconnect()
          }
        })
    }, this.config.reconnectInterval)
  }

  /**
   * Fetch what the server stored while this client was away. The socket only
   * relays what happens while it is open, so without this the updates written
   * during the gap would never arrive.
   */
  private async resume(): Promise<void> {
    if (!this.config.catchUp) {
      this.requestSync()
      return
    }
    try {
      this.noteCaughtUpTo(await this.config.catchUp(this.lastSequence))
    } catch (error) {
      log.warn("canvas catch-up after reconnect failed", { error: String(error) })
      this.requestSync()
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this.connectionState === "connected" && this.sessionId && this.participantId) {
        void this.dispatch({
          type: "presence",
          sessionId: this.outboundSessionId(),
          participantId: this.participantId,
          data: { action: "heartbeat" },
          timestamp: Date.now(),
        })
      }
    }, this.config.heartbeatInterval)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private emitEvent(event: CollaborationEvent): void {
    const listeners = this.eventListeners.get(event.type)
    if (listeners) {
      for (const callback of listeners) {
        callback(event)
      }
    }
  }

  /**
   * `null` for a frame that is not shaped like an operation. Nothing here
   * trusts the sender: an unparseable update is refused by `Y.applyUpdate`
   * downstream, but a frame missing the fields entirely is dropped here rather
   * than reaching it as `undefined`.
   */
  private deserializeOperation(data: unknown): CRDTOperation | null {
    if (!data || typeof data !== "object") return null
    const raw = data as Partial<CRDTOperation>
    if (typeof raw.update !== "string" || typeof raw.origin !== "string") return null
    return {
      id: typeof raw.id === "string" ? raw.id : `op-${Date.now()}`,
      update: raw.update,
      origin: raw.origin,
      timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
    }
  }
}

/** The server sequence a relayed frame names, or 0 when it names none. */
function sequenceOf(data: unknown): number {
  const sequence = (data as { sequence?: unknown } | null)?.sequence
  return typeof sequence === "number" && Number.isFinite(sequence) ? sequence : 0
}

/** The operation id carried by an operation or ack frame, if present. */
function operationIdOf(data: unknown): string | null {
  const id = (data as { id?: unknown } | null)?.id
  return typeof id === "string" && id.length > 0 ? id : null
}

export default CanvasWebSocketProvider
