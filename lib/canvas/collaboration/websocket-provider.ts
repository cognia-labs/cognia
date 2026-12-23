/**
 * The live half of Canvas collaboration.
 *
 * # Socket factory ownership
 *
 * The provider delegates socket creation to an `openSocket` factory called
 * afresh on initial connect and on every retry (supplied by
 * `CollabClient.openCanvasStream`). This ensures each attempt mints a fresh
 * single-use 30-second server ticket, routes through the platform transport
 * (honouring desktop proxy settings), and prevents callers from pointing the
 * transport at an arbitrary URL.
 *
 * # Fail closed
 *
 * Without an `openSocket` factory, no socket is opened; a Canvas with no
 * collaboration server configured stays local rather than half-connecting.
 *
 * # Sequence watermark and paged catch-up
 *
 * Every relayed update carries a sequence number, and the provider tracks the
 * highest contiguous sequence applied so reconnects resume from that point via
 * paged `catchUp` calls until the server reports no more history.
 *
 * This is a contiguous watermark, not a running maximum. Because updates are
 * relayed per write request, sequence 6 can arrive before 5; resuming from a
 * maximum after a drop in between would skip 5 permanently. The trade-off is
 * benign: because a client's own updates are not echoed back, the watermark
 * stops before them and a resume may re-fetch already-applied edits, which
 * Yjs applies as no-ops.
 */

import type {
  Participant,
  CursorPosition,
  LineRange,
  CollaborationEvent,
  CollaborationEventType,
} from "@cognia/plugin-contract/types/canvas/collaboration"
import type { PlatformWebSocket, PlatformWebSocketHandlers } from "@/lib/network/platform-websocket"
import { CanvasCRDTStore, mergeCanvasOperations, type CRDTOperation } from "./crdt-store"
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

/**
 * How much may be on its way to the server before later edits wait. On a slow
 * link they wait here, where they merge, instead of in the socket's buffer.
 */
const MAX_UNACKED_OPERATIONS = 64
const MAX_UNACKED_CHARS = 1024 * 1024
/** Waiting frames that trigger a merge, and the size a merged edit stops at. */
const COMPACT_QUEUE_AT = 64
const MAX_MERGED_CHARS = 256 * 1024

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
   * so an edit sent right before a silent disconnect is never lost.
   */
  private unackedOperations: Map<string, WebSocketMessage> = new Map()
  /** An acknowledgement arrived since the last heartbeat. */
  private acknowledged = false
  private draining = false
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
    // queue behind them instead of overtaking presence join or older edits.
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
   * automatic retry budget so recovery works even after retries were exhausted.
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
    for (const id of operationIds) this.retire(id)
    void this.drainQueue()
  }

  private retire(operationId: string): void {
    if (this.unackedOperations.delete(operationId)) this.acknowledged = true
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
      if (requeueOnFailure && !volatile && !this.closing) this.enqueue(message)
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
      if (requeueOnFailure && !volatile && !this.closing) this.enqueue(message)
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
      if (!volatile) this.enqueue(message)
      return
    }
    if (message.type === "operation" && (this.messageQueue.length > 0 || this.windowFull())) {
      this.enqueue(message)
      return
    }
    await this.sendNow(message)
  }

  /** Whether enough edits await acknowledgement that the next one should wait. */
  private windowFull(): boolean {
    if (this.unackedOperations.size >= MAX_UNACKED_OPERATIONS) return true
    let chars = 0
    for (const message of this.unackedOperations.values()) chars += updateSize(message)
    return chars >= MAX_UNACKED_CHARS
  }

  private enqueue(message: WebSocketMessage): void {
    this.messageQueue.push(message)
    if (this.messageQueue.length % COMPACT_QUEUE_AT === 0) this.compactQueue()
  }

  /** Replace each run of waiting edits with merged ones of a bounded size. */
  private compactQueue(): void {
    const compacted: WebSocketMessage[] = []
    let run: WebSocketMessage[] = []
    let chars = 0
    const endRun = () => {
      if (run.length > 0) {
        const last = run[run.length - 1]
        const data =
          run.length > 1
            ? mergeCanvasOperations(run.map((message) => message.data as CRDTOperation))
            : last.data
        compacted.push({ ...last, data })
      }
      run = []
      chars = 0
    }
    for (const message of this.messageQueue) {
      if (message.type !== "operation") {
        endRun()
        compacted.push(message)
        continue
      }
      const size = updateSize(message)
      if (run.length > 0 && chars + size > MAX_MERGED_CHARS) endRun()
      run.push(message)
      chars += size
    }
    endRun()
    this.messageQueue = compacted
  }

  /** Send what waited for the window, as far as the window allows. */
  private async drainQueue(): Promise<void> {
    if (this.draining || this.messageQueue.length === 0) return
    this.draining = true
    try {
      this.compactQueue()
      while (
        this.connectionState === "connected" &&
        this.messageQueue.length > 0 &&
        !this.windowFull()
      ) {
        await this.sendNow(this.messageQueue.shift()!)
      }
    } finally {
      this.draining = false
    }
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
      this.compactQueue()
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
    if (opId) this.retire(opId)
    const sequence = sequenceOf(message.data)
    if (sequence > 0) this.noteSequence(sequence)
    void this.drainQueue()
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
   * Merge an opaque snapshot frame into the CRDT document of the currently
   * connected session. Treating the payload as opaque document bytes scoped to
   * `this.sessionId` prevents a `"sync"` frame from replacing session
   * metadata, participants, or permissions.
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
    this.acknowledged = true
    this.heartbeatTimer = setInterval(() => {
      const socket = this.socket
      if (socket && this.windowFull() && !this.acknowledged) {
        // A full window and a whole beat without one acknowledgement: nothing
        // will reopen it. Reconnecting sends the unacknowledged edits again.
        void socket.close().catch(() => undefined)
        this.handleDisconnect(socket)
        return
      }
      this.acknowledged = false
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
function updateSize(message: WebSocketMessage): number {
  const update = (message.data as { update?: unknown } | null)?.update
  return typeof update === "string" ? update.length : 0
}

function operationIdOf(data: unknown): string | null {
  const id = (data as { id?: unknown } | null)?.id
  return typeof id === "string" && id.length > 0 ? id : null
}

export default CanvasWebSocketProvider
