"use client"

/**
 * Bounded byte-stream multiplexing over the Signaling Relay data lane (D2.1).
 *
 * Mirrors `crates/cognia-companion-connectivity/src/signaling/relay_mux.rs` so
 * `cognia.terminal`, Execution Worker streams (`cognia.worker`), and degraded
 * `cognia.rfb` Remote Desktop work even when WebRTC ICE fails (symmetric NAT /
 * corporate firewall) without deploying a hosted TURN server.
 */

export const RELAY_MUX_MAX_STREAMS = 16
export const RELAY_MUX_MAX_CHUNK_BYTES = 32 * 1024
export const RELAY_MUX_INITIAL_WINDOW_BYTES = 256 * 1024
export const RELAY_MUX_RFB_FPS_CAP = 4
export const RELAY_MUX_CREDIT_FLUSH_MS = 100

export type RelayMuxChannelLabel = "cognia.terminal" | "cognia.worker" | "cognia.rfb"

export type RelayMuxFrame =
  | { op: "open"; streamId: number; channel: RelayMuxChannelLabel; window?: number }
  | { op: "data"; streamId: number; seq: number; text?: boolean; b64?: string; raw?: Uint8Array }
  | { op: "credit"; streamId: number; bytes: number }
  | { op: "close"; streamId: number; reason?: string }

/** Populate `b64` from `raw` only when serializing over a legacy JSON fallback. */
export function ensureRelayMuxFrameJsonB64(frame: RelayMuxFrame): RelayMuxFrame {
  if (frame.op !== "data" || frame.b64 !== undefined || !frame.raw) return frame
  return {
    op: "data",
    streamId: frame.streamId,
    seq: frame.seq,
    ...(frame.text ? { text: true } : {}),
    b64: bytesToBase64Url(frame.raw),
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url")
  }
  const CHUNK = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)))
  }
  return btoa(parts.join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function base64UrlToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64url"))
  }
  const padded = b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4)
  const binary = atob(padded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/**
 * Virtual `RTCDataChannel`-shaped handle backed by a multiplexed Relay stream.
 * Exposes `degradedRfb` so Remote Desktop viewers can show the tunnel upgrade
 * banner when running over the Signaling Relay fallback.
 */
export class RelayMuxVirtualChannel {
  readonly label: RelayMuxChannelLabel
  readonly streamId: number
  readonly transport = "relay-mux" as const
  readonly degradedRfb: boolean
  readonly rfbFpsCap: number | null
  binaryType: BinaryType = "arraybuffer"
  readyState: RTCDataChannelState = "open"
  bufferedAmountLowThreshold = 64 * 1024

  onopen: ((ev: Event) => unknown) | null = null
  onmessage: ((ev: MessageEvent) => unknown) | null = null
  onclose: ((ev: Event) => unknown) | null = null
  onerror: ((ev: Event) => unknown) | null = null
  onbufferedamountlow: ((ev: Event) => unknown) | null = null

  private readonly listeners = new Map<string, Set<(ev: Event) => void>>()
  private readonly sendFrame: (frame: RelayMuxFrame) => Promise<void>
  private readonly onDispose: () => void
  private readonly initialWindow: number
  private readonly maxChunkBytes: number
  private sendWindow: number
  private nextSeq = 0
  private pendingQueue: Array<{ isText: boolean; bytes: Uint8Array }> = []
  private flushing = false
  private _bufferedAmount = 0
  private readonly creditThreshold: number
  private pendingCredit = 0
  private creditFlushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: {
    streamId: number
    label: RelayMuxChannelLabel
    initialWindow: number
    sendFrame: (frame: RelayMuxFrame) => Promise<void>
    onDispose: () => void
  }) {
    const safeWindow =
      Number.isFinite(options.initialWindow) && options.initialWindow >= 1
        ? Math.floor(options.initialWindow)
        : RELAY_MUX_INITIAL_WINDOW_BYTES
    this.streamId = options.streamId
    this.label = options.label
    this.degradedRfb = options.label === "cognia.rfb"
    this.rfbFpsCap = this.degradedRfb ? RELAY_MUX_RFB_FPS_CAP : null
    this.initialWindow = safeWindow
    this.maxChunkBytes = Math.max(1, Math.min(RELAY_MUX_MAX_CHUNK_BYTES, safeWindow))
    this.sendWindow = safeWindow
    this.creditThreshold = Math.max(1, Math.floor(safeWindow / 2))
    this.sendFrame = options.sendFrame
    this.onDispose = options.onDispose
  }

  get bufferedAmount(): number {
    return this._bufferedAmount
  }

  addEventListener(type: string, listener: (ev: Event) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== "open") {
      throw new Error("RelayMuxVirtualChannel is not open")
    }
    const isText = typeof data === "string"
    const raw =
      typeof data === "string"
        ? textEncoder.encode(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)

    if (raw.byteLength === 0) {
      this.pendingQueue.push({ isText, bytes: raw })
    } else {
      for (let offset = 0; offset < raw.byteLength; offset += this.maxChunkBytes) {
        const chunk = raw.slice(offset, offset + this.maxChunkBytes)
        this.pendingQueue.push({ isText, bytes: chunk })
        this._bufferedAmount += chunk.byteLength
      }
    }
    void this.flush()
  }

  close(reason?: string): void {
    if (this.readyState === "closed") return
    this.readyState = "closed"
    this.clearCreditTimer()
    this.pendingCredit = 0
    this.pendingQueue = []
    this._bufferedAmount = 0
    this.onDispose()
    void this.sendFrame({
      op: "close",
      streamId: this.streamId,
      ...(reason ? { reason } : {}),
    }).catch(() => undefined)
    this.emit("close", new Event("close"))
  }

  /** @internal */
  deliverInboundData(payload: string | Uint8Array, isText: boolean): void {
    if (this.readyState !== "open") return
    let bytes: Uint8Array
    if (payload instanceof Uint8Array) {
      bytes = payload
    } else {
      try {
        bytes = base64UrlToBytes(payload)
      } catch {
        return
      }
    }
    const data = isText
      ? textDecoder.decode(bytes)
      : bytes.byteOffset === 0 &&
          bytes.byteLength === bytes.buffer.byteLength &&
          bytes.buffer instanceof ArrayBuffer
        ? bytes.buffer
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    try {
      this.emit("message", new MessageEvent("message", { data }))
    } finally {
      if (bytes.byteLength > 0 && this.readyState === "open") {
        this.pendingCredit += bytes.byteLength
        if (this.pendingCredit >= this.creditThreshold) {
          this.flushCredit()
        } else if (this.creditFlushTimer === null) {
          this.creditFlushTimer = setTimeout(() => {
            this.creditFlushTimer = null
            this.flushCredit()
          }, RELAY_MUX_CREDIT_FLUSH_MS)
        }
      }
    }
  }

  private clearCreditTimer(): void {
    if (this.creditFlushTimer !== null) {
      clearTimeout(this.creditFlushTimer)
      this.creditFlushTimer = null
    }
  }

  private flushCredit(): void {
    this.clearCreditTimer()
    if (this.readyState !== "open" || this.pendingCredit <= 0) return
    const amount = this.pendingCredit
    this.pendingCredit = 0
    void this.sendFrame({
      op: "credit",
      streamId: this.streamId,
      bytes: amount,
    }).catch(() => {
      if (this.readyState !== "open") return
      // Restore un-sent credit so flow control can never permanently stall.
      this.pendingCredit += amount
      if (this.creditFlushTimer === null) {
        this.creditFlushTimer = setTimeout(() => {
          this.creditFlushTimer = null
          this.flushCredit()
        }, RELAY_MUX_CREDIT_FLUSH_MS)
      }
    })
  }

  /** @internal */
  deliverCredit(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return
    const cap = Math.max(this.initialWindow * 2, RELAY_MUX_INITIAL_WINDOW_BYTES * 2)
    this.sendWindow = Math.min(this.sendWindow + Math.floor(bytes), cap)
    void this.flush()
  }

  /** @internal */
  deliverRemoteClose(): void {
    if (this.readyState === "closed") return
    this.readyState = "closed"
    this.clearCreditTimer()
    this.pendingCredit = 0
    this.pendingQueue = []
    this._bufferedAmount = 0
    this.onDispose()
    this.emit("close", new Event("close"))
  }

  private async flush(): Promise<void> {
    if (this.flushing || this.readyState !== "open") return
    this.flushing = true
    try {
      while (this.readyState === "open" && this.pendingQueue.length > 0) {
        const head = this.pendingQueue[0]!
        if (head.bytes.byteLength > this.sendWindow) {
          break
        }
        this.pendingQueue.shift()
        this.sendWindow -= head.bytes.byteLength
        const before = this._bufferedAmount
        this._bufferedAmount = Math.max(0, this._bufferedAmount - head.bytes.byteLength)
        const seq = this.nextSeq++
        await this.sendFrame({
          op: "data",
          streamId: this.streamId,
          seq,
          ...(head.isText ? { text: true } : {}),
          raw: head.bytes,
        })
        if (
          before > this.bufferedAmountLowThreshold &&
          this._bufferedAmount <= this.bufferedAmountLowThreshold
        ) {
          this.emit("bufferedamountlow", new Event("bufferedamountlow"))
        }
      }
    } catch {
      this.emit("error", new Event("error"))
      this.deliverRemoteClose()
    } finally {
      this.flushing = false
    }
  }

  private emit(type: string, event: Event): void {
    try {
      if (type === "open") this.onopen?.(event)
      else if (type === "message") this.onmessage?.(event as MessageEvent)
      else if (type === "close") this.onclose?.(event)
      else if (type === "error") this.onerror?.(event)
      else if (type === "bufferedamountlow") this.onbufferedamountlow?.(event)
    } catch {
      // isolate callback errors so flow-control credit accounting never stalls
    }
    const set = this.listeners.get(type)
    if (set) {
      for (const listener of [...set]) {
        try {
          listener(event)
        } catch {
          // isolate listener errors
        }
      }
    }
  }
}

export class RelayMuxHub {
  private readonly streams = new Map<number, RelayMuxVirtualChannel>()
  private nextStreamId = 1 // client uses odd ids; host uses even ids
  private readonly sendFrame: (frame: RelayMuxFrame) => Promise<void>
  private readonly onIncoming?: (channel: RelayMuxVirtualChannel) => void

  constructor(
    sendFrame: (frame: RelayMuxFrame) => Promise<void>,
    onIncoming?: (channel: RelayMuxVirtualChannel) => void
  ) {
    this.sendFrame = sendFrame
    this.onIncoming = onIncoming
  }

  get activeStreamCount(): number {
    return this.streams.size
  }

  openChannel(
    label: RelayMuxChannelLabel,
    initialWindow: number = RELAY_MUX_INITIAL_WINDOW_BYTES
  ): RelayMuxVirtualChannel {
    if (this.streams.size >= RELAY_MUX_MAX_STREAMS) {
      throw new Error(`Relay mux stream limit (${RELAY_MUX_MAX_STREAMS}) reached`)
    }
    let streamId = this.nextStreamId
    while (this.streams.has(streamId)) {
      streamId += 2
    }
    this.nextStreamId = streamId + 2
    const channel = new RelayMuxVirtualChannel({
      streamId,
      label,
      initialWindow,
      sendFrame: this.sendFrame,
      onDispose: () => {
        this.streams.delete(streamId)
      },
    })
    this.streams.set(streamId, channel)
    void this.sendFrame({ op: "open", streamId, channel: label, window: initialWindow }).catch(() =>
      channel.deliverRemoteClose()
    )
    return channel
  }

  handleInbound(frame: RelayMuxFrame): void {
    switch (frame.op) {
      case "open": {
        // Ignore duplicate Open for an already-live stream instead of killing it with Close.
        if (this.streams.has(frame.streamId)) {
          return
        }
        if (this.streams.size >= RELAY_MUX_MAX_STREAMS) {
          void this.sendFrame({
            op: "close",
            streamId: frame.streamId,
            reason: "stream_refused",
          }).catch(() => undefined)
          return
        }
        if (frame.window !== undefined && (!Number.isFinite(frame.window) || frame.window <= 0)) {
          void this.sendFrame({
            op: "close",
            streamId: frame.streamId,
            reason: "invalid_window",
          }).catch(() => undefined)
          return
        }
        // Clamp peer-advertised window to [32 KiB, 512 KiB] to prevent 1-byte
        // amplification DoS and unbounded window inflation.
        const negotiatedWindow =
          frame.window === undefined
            ? RELAY_MUX_INITIAL_WINDOW_BYTES
            : Math.min(
                RELAY_MUX_INITIAL_WINDOW_BYTES * 2,
                Math.max(RELAY_MUX_MAX_CHUNK_BYTES, Math.floor(frame.window))
              )
        const channel = new RelayMuxVirtualChannel({
          streamId: frame.streamId,
          label: frame.channel,
          initialWindow: negotiatedWindow,
          sendFrame: this.sendFrame,
          onDispose: () => {
            this.streams.delete(frame.streamId)
          },
        })
        this.streams.set(frame.streamId, channel)
        this.onIncoming?.(channel)
        return
      }
      case "data": {
        this.streams
          .get(frame.streamId)
          ?.deliverInboundData(frame.raw ?? frame.b64 ?? "", frame.text === true)
        return
      }
      case "credit": {
        this.streams.get(frame.streamId)?.deliverCredit(frame.bytes)
        return
      }
      case "close": {
        this.streams.get(frame.streamId)?.deliverRemoteClose()
      }
    }
  }

  closeAll(): void {
    for (const channel of [...this.streams.values()]) {
      channel.deliverRemoteClose()
    }
    this.streams.clear()
  }
}
