export type RemoteBrowserCodec = "jpeg" | "webp" | "h264"

export interface RemoteBrowserFrame {
  version: 1
  codec: RemoteBrowserCodec
  sequence: number
  width: number
  height: number
  timestamp: number
  jpeg: Uint8Array
}

export interface RemoteBrowserLease {
  epoch: number
  controller: { kind: "agent" | "human"; id: string }
  expiresAt?: number
}

export type RemoteBrowserConnectionState =
  "connecting" | "connected" | "reconnecting" | "offline" | "failed"

const FRAME_HEADER_BYTES = 24
const CODEC_BY_ID: Record<number, RemoteBrowserCodec> = {
  1: "jpeg",
  2: "webp",
  3: "h264",
}

export function decodeRemoteBrowserFrameBytes(bytes: Uint8Array): RemoteBrowserFrame {
  if (bytes.byteLength < FRAME_HEADER_BYTES) throw new Error("remote browser frame is truncated")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint8(0) !== 1) throw new Error("unsupported remote browser frame version")
  const codec = CODEC_BY_ID[view.getUint8(1)]
  if (!codec) throw new Error("unsupported remote browser frame codec")
  const headerBytes = view.getUint16(2)
  const payloadBytes = view.getUint32(20)
  if (headerBytes !== FRAME_HEADER_BYTES || bytes.byteLength !== headerBytes + payloadBytes) {
    throw new Error("invalid remote browser frame length")
  }
  return {
    version: 1,
    codec,
    sequence: view.getUint32(4),
    width: view.getUint16(8),
    height: view.getUint16(10),
    timestamp: Number(view.getBigUint64(12)),
    jpeg: bytes.subarray(headerBytes, headerBytes + payloadBytes),
  }
}

export function decodeRemoteBrowserFrame(buffer: ArrayBuffer): RemoteBrowserFrame {
  return decodeRemoteBrowserFrameBytes(new Uint8Array(buffer))
}

/**
 * Map a pointer on the canvas element to a point in the page's own pixels.
 *
 * The canvas is drawn `object-contain`, so whenever the pane's aspect ratio
 * differs from the remote viewport's the picture is letterboxed inside the
 * element. Scaling against the element's box instead of the drawn picture sent
 * every click to the wrong spot — off by the letterbox and stretched along the
 * other axis — which on a tall chat rail meant clicking a button hit whatever
 * sat a few hundred pixels away from it. Points in the bars clamp to the edge.
 */
export function canvasPointToFrame(
  client: { x: number; y: number },
  box: { left: number; top: number; width: number; height: number },
  frame: { width: number; height: number }
): { x: number; y: number } {
  if (box.width <= 0 || box.height <= 0 || frame.width <= 0 || frame.height <= 0) {
    return { x: 0, y: 0 }
  }
  const scale = Math.min(box.width / frame.width, box.height / frame.height)
  const drawnWidth = frame.width * scale
  const drawnHeight = frame.height * scale
  const left = box.left + (box.width - drawnWidth) / 2
  const top = box.top + (box.height - drawnHeight) / 2
  return {
    x: Math.max(0, Math.min(frame.width, (client.x - left) / scale)),
    y: Math.max(0, Math.min(frame.height, (client.y - top) / scale)),
  }
}

export function remoteBrowserWebSocketUrl(
  serverBaseUrl: string,
  sessionId: string,
  ticket: string
): string {
  const base = new URL(serverBaseUrl)
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:"
  base.pathname = `/ws/browser/${encodeURIComponent(sessionId)}`
  base.search = new URLSearchParams({ ticket }).toString()
  base.hash = ""
  return base.toString()
}

type BrowserInput =
  | { kind: "mouse"; payload: Record<string, unknown> }
  | { kind: "key"; payload: Record<string, unknown> }

export interface RemoteBrowserStreamOptions {
  sessionId: string
  serverBaseUrl: string
  issueTicket(): Promise<{ ticket: string; expiresAt: number }>
  createSocket?: (url: string) => WebSocket
  onFrame?: (frame: RemoteBrowserFrame) => void
  onLease?: (lease: RemoteBrowserLease | null) => void
  onViewers?: (viewerCount: number) => void
  onEvent?: (event: Record<string, unknown>) => void
  onState?: (state: RemoteBrowserConnectionState) => void
  onError?: (code: string) => void
}

/** Ticket-authenticated media/control stream. No account JWT enters the URL. */
export class RemoteBrowserStream {
  private socket: WebSocket | null = null
  private lease: RemoteBrowserLease | null = null
  private generation = 0
  private readonly createSocket: (url: string) => WebSocket

  constructor(private readonly options: RemoteBrowserStreamOptions) {
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url))
  }

  async connect(): Promise<void> {
    const previous = this.socket
    this.socket = null
    previous?.close()
    this.lease = null
    const attempt = ++this.generation
    this.options.onState?.("connecting")
    const { ticket } = await this.options.issueTicket()
    if (this.generation !== attempt) return
    const socket = this.createSocket(
      remoteBrowserWebSocketUrl(this.options.serverBaseUrl, this.options.sessionId, ticket)
    )
    socket.binaryType = "arraybuffer"
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      this.options.onState?.("connected")
    }
    socket.onerror = () => {
      if (this.socket !== socket) return
      this.options.onState?.("failed")
    }
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = null
      if (this.lease !== null) {
        this.lease = null
        this.options.onLease?.(null)
      }
      this.options.onState?.("offline")
    }
    socket.onmessage = (event) => {
      if (this.socket !== socket) return
      this.handleMessage(event.data, socket)
    }
  }

  takeover(): void {
    this.sendEnvelope("control.takeover", {})
  }

  sendInput(input: BrowserInput): boolean {
    if (!this.socket || !this.lease || this.lease.controller.kind !== "human") return false
    if (typeof this.socket.readyState === "number" && this.socket.readyState !== 1) return false
    this.sendEnvelope("input", { epoch: this.lease.epoch, input })
    return true
  }

  close(): void {
    this.generation += 1
    const socket = this.socket
    this.socket = null
    socket?.close()
    this.lease = null
  }

  private handleMessage(data: string | ArrayBuffer | Blob, socket: WebSocket): void {
    if (this.socket !== socket) return
    if (data instanceof ArrayBuffer) {
      try {
        const frame = decodeRemoteBrowserFrame(data)
        this.options.onFrame?.(frame)
        this.sendEnvelope("frame.ack", { sequence: frame.sequence })
      } catch {
        this.options.onError?.("browser_media_invalid")
      }
      return
    }
    if (typeof data !== "string") {
      void data.arrayBuffer().then((buffer) => {
        if (this.socket === socket) this.handleMessage(buffer, socket)
      })
      return
    }
    try {
      const envelope = JSON.parse(data) as {
        version?: number
        type?: string
        payload?: {
          code?: string
          lease?: RemoteBrowserLease
          viewerCount?: number
          kind?: string
        }
      }
      if (envelope.version !== 1) return
      if (envelope.type === "connected") {
        if (envelope.payload?.lease !== undefined) {
          this.lease = envelope.payload.lease ?? null
          this.options.onLease?.(this.lease)
        }
        if (typeof envelope.payload?.viewerCount === "number") {
          this.options.onViewers?.(envelope.payload.viewerCount)
        }
      } else if (envelope.type === "result" && envelope.payload?.lease) {
        this.lease = envelope.payload.lease
        this.options.onLease?.(this.lease)
      } else if (envelope.type === "event") {
        const eventPayload = envelope.payload as Record<string, unknown>
        if (
          eventPayload?.kind === "viewers.changed" &&
          typeof eventPayload.viewerCount === "number"
        ) {
          this.options.onViewers?.(eventPayload.viewerCount)
        }
        this.options.onEvent?.(eventPayload)
      } else if (envelope.type === "error") {
        if (envelope.payload?.code === "browser_stale_lease") {
          this.lease = null
          this.options.onLease?.(null)
        }
        this.options.onError?.(envelope.payload?.code ?? "browser_stream_error")
      }
    } catch {
      this.options.onError?.("browser_message_invalid")
    }
  }

  private sendEnvelope(type: string, payload: Record<string, unknown>): void {
    const socket = this.socket
    if (!socket) return
    if (typeof socket.readyState === "number" && socket.readyState !== 1) return
    socket.send(JSON.stringify({ version: 1, type, payload }))
  }
}
