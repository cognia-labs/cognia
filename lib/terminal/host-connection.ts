"use client"

import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  TERMINAL_FRAME_HEADER_BYTES,
  type TerminalFrame,
} from "./protocol"

export type TerminalHostTransport = "local" | "lan" | "wan" | "memory"
export type TerminalHostConnectionState = "connecting" | "connected" | "reconnecting" | "closed"

export type TerminalFrameListener = (frame: TerminalFrame) => void
export type TerminalConnectionStateListener = (state: TerminalHostConnectionState) => void

export interface TerminalHostConnection {
  readonly transport: TerminalHostTransport
  readonly state: TerminalHostConnectionState
  /** Authenticated host-side client identity, when the adapter knows it. */
  readonly clientId?: string
  /** Optional connection-wide allocator for multiplexed request sequences. */
  nextSequence?(): bigint
  open(): Promise<void>
  send(frame: TerminalFrame): Promise<void>
  onFrame(listener: TerminalFrameListener): () => void
  onState(listener: TerminalConnectionStateListener): () => void
  close(): Promise<void>
}

abstract class BaseHostConnection implements TerminalHostConnection {
  abstract readonly transport: TerminalHostTransport
  private frameListeners = new Set<TerminalFrameListener>()
  private stateListeners = new Set<TerminalConnectionStateListener>()
  protected stateValue: TerminalHostConnectionState = "connecting"

  get state(): TerminalHostConnectionState {
    return this.stateValue
  }

  abstract open(): Promise<void>
  abstract send(frame: TerminalFrame): Promise<void>
  abstract close(): Promise<void>

  onFrame(listener: TerminalFrameListener): () => void {
    this.frameListeners.add(listener)
    return () => this.frameListeners.delete(listener)
  }

  onState(listener: TerminalConnectionStateListener): () => void {
    this.stateListeners.add(listener)
    queueMicrotask(() => {
      if (this.stateListeners.has(listener)) listener(this.stateValue)
    })
    return () => this.stateListeners.delete(listener)
  }

  protected emitBytes(bytes: ArrayBuffer | Uint8Array | number[]): void {
    const frame = decodeTerminalFrame(
      Array.isArray(bytes) ? new Uint8Array(bytes) : (bytes as ArrayBuffer | Uint8Array)
    )
    for (const listener of this.frameListeners) listener(frame)
  }

  protected setState(state: TerminalHostConnectionState): void {
    if (state === this.stateValue) return
    this.stateValue = state
    for (const listener of this.stateListeners) listener(state)
  }
}

export class LanTerminalHostConnection extends BaseHostConnection {
  readonly transport = "lan" as const
  private socket: WebSocket | null = null

  constructor(
    private readonly url: string,
    private readonly factory: (url: string) => WebSocket = (value) => new WebSocket(value),
    readonly clientId?: string
  ) {
    super()
  }

  async open(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return
    this.setState("connecting")
    const socket = this.factory(this.url)
    socket.binaryType = "arraybuffer"
    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener(
        "open",
        () => {
          this.setState("connected")
          resolve()
        },
        { once: true }
      )
      socket.addEventListener("error", () => reject(new Error("terminal LAN connection failed")), {
        once: true,
      })
      socket.addEventListener("message", (event) => {
        if (event.data instanceof ArrayBuffer) this.emitBytes(event.data)
      })
      socket.addEventListener("close", () => this.setState("closed"), { once: true })
    })
  }

  async send(frame: TerminalFrame): Promise<void> {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("terminal LAN connection is not open")
    }
    this.socket.send(encodeTerminalFrame(frame) as Uint8Array<ArrayBuffer>)
  }

  async close(): Promise<void> {
    this.socket?.close()
    this.socket = null
    this.setState("closed")
  }
}

export class WanTerminalHostConnection extends BaseHostConnection {
  readonly transport = "wan" as const
  private sequence = BigInt(1)
  private wired = false

  constructor(
    private readonly channel: RTCDataChannel,
    readonly clientId?: string
  ) {
    super()
    if (channel.label !== "cognia.terminal" || channel.ordered === false) {
      throw new Error(
        "terminal WebRTC channel must be reliable, ordered, and named cognia.terminal"
      )
    }
  }

  private static readonly OPEN_TIMEOUT_MS = 10_000

  async open(): Promise<void> {
    if (this.channel.readyState === "open") {
      this.setState("connected")
      this.wire()
      return
    }
    // C04: fail immediately when the RTCDataChannel is already closing/closed
    // instead of waiting forever for an "open" event that will never fire.
    if (this.channel.readyState === "closing" || this.channel.readyState === "closed") {
      this.setState("closed")
      throw new Error("terminal WAN channel is closed")
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        this.channel.removeEventListener("open", onOpen)
        this.channel.removeEventListener("error", onError)
        this.channel.removeEventListener("close", onClose)
      }
      const onOpen = () => {
        if (settled) return
        settled = true
        cleanup()
        this.wire()
        this.setState("connected")
        resolve()
      }
      const onError = () => {
        if (settled) return
        settled = true
        cleanup()
        this.setState("closed")
        reject(new Error("terminal WAN channel failed"))
      }
      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        this.setState("closed")
        reject(new Error("terminal WAN channel closed before opening"))
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        this.setState("closed")
        reject(new Error("terminal WAN channel open timed out"))
      }, WanTerminalHostConnection.OPEN_TIMEOUT_MS)
      this.channel.addEventListener("open", onOpen, { once: true })
      this.channel.addEventListener("error", onError, { once: true })
      this.channel.addEventListener("close", onClose, { once: true })
    })
  }

  async send(frame: TerminalFrame): Promise<void> {
    if (this.channel.readyState !== "open") throw new Error("terminal WAN channel is not open")
    this.channel.send(encodeTerminalFrame(frame) as Uint8Array<ArrayBuffer>)
  }

  nextSequence(): bigint {
    const sequence = this.sequence
    this.sequence += BigInt(1)
    return sequence
  }

  async close(): Promise<void> {
    this.channel.close()
    this.setState("closed")
  }

  private partialBuffer: Uint8Array | null = null

  private handleIncomingChunk(chunk: Uint8Array): void {
    // Fast path: complete single TerminalFrame in one message (normal LAN/DataChannel & <=16 KiB RelayMux).
    if (this.partialBuffer === null && chunk.byteLength >= TERMINAL_FRAME_HEADER_BYTES) {
      const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      const expectedTotal = TERMINAL_FRAME_HEADER_BYTES + view.getUint32(31, false)
      if (chunk.byteLength === expectedTotal) {
        this.emitBytes(chunk)
        return
      }
    }
    // Streaming reassembly for oversized TerminalFrames (e.g. >16 KiB SessionSnapshot
    // split across RelayMux chunks).
    let buf: Uint8Array
    if (this.partialBuffer === null) {
      buf = chunk
    } else {
      buf = new Uint8Array(this.partialBuffer.byteLength + chunk.byteLength)
      buf.set(this.partialBuffer, 0)
      buf.set(chunk, this.partialBuffer.byteLength)
    }
    let offset = 0
    while (buf.byteLength - offset >= TERMINAL_FRAME_HEADER_BYTES) {
      const view = new DataView(buf.buffer, buf.byteOffset + offset, buf.byteLength - offset)
      const expectedTotal = TERMINAL_FRAME_HEADER_BYTES + view.getUint32(31, false)
      if (buf.byteLength - offset < expectedTotal) break
      const slice = buf.slice(offset, offset + expectedTotal)
      offset += expectedTotal
      this.emitBytes(slice)
    }
    this.partialBuffer = offset < buf.byteLength ? buf.slice(offset) : null
  }

  private wire(): void {
    if (this.wired) return
    this.wired = true
    this.channel.binaryType = "arraybuffer"
    this.channel.addEventListener("message", (event) => {
      if (event.data instanceof ArrayBuffer) this.handleIncomingChunk(new Uint8Array(event.data))
    })
    this.channel.addEventListener(
      "close",
      () => {
        this.partialBuffer = null
        this.setState("closed")
      },
      { once: true }
    )
  }
}

/** Paired in-memory adapter used by protocol and controller-race tests. */
export class InMemoryTerminalHostConnection extends BaseHostConnection {
  readonly transport = "memory" as const
  private peer: InMemoryTerminalHostConnection | null = null

  static pair(): [InMemoryTerminalHostConnection, InMemoryTerminalHostConnection] {
    const first = new InMemoryTerminalHostConnection()
    const second = new InMemoryTerminalHostConnection()
    first.peer = second
    second.peer = first
    return [first, second]
  }

  async open(): Promise<void> {
    if (!this.peer) throw new Error("terminal memory connection has no peer")
    this.setState("connected")
  }

  async send(frame: TerminalFrame): Promise<void> {
    if (this.state !== "connected" || this.peer?.state !== "connected") {
      throw new Error("terminal memory connection is not open")
    }
    const bytes = encodeTerminalFrame(frame)
    queueMicrotask(() => this.peer?.emitBytes(bytes))
  }

  async close(): Promise<void> {
    this.setState("closed")
  }
}
