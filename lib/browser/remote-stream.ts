import {
  createLocalInputQueue,
  type LocalBrowserInput,
  type LocalInputQueue,
} from "./local-input-queue"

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
 * sat a few hundred pixels away from it.
 *
 * Null for a point in the bars, where there is no page, unless `clamp` asks for
 * the nearest pixel: a drag that began on the page goes on outside it.
 */
export function canvasPointToFrame(
  client: { x: number; y: number },
  box: { left: number; top: number; width: number; height: number },
  frame: { width: number; height: number },
  clamp = false
): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0 || frame.width <= 0 || frame.height <= 0) return null
  const scale = Math.min(box.width / frame.width, box.height / frame.height)
  const drawnWidth = frame.width * scale
  const drawnHeight = frame.height * scale
  const left = box.left + (box.width - drawnWidth) / 2
  const top = box.top + (box.height - drawnHeight) / 2
  const x = (client.x - left) / scale
  const y = (client.y - top) / scale
  if (x >= 0 && x < frame.width && y >= 0 && y < frame.height) return { x, y }
  if (!clamp) return null
  return {
    x: Math.max(0, Math.min(frame.width - 1, x)),
    y: Math.max(0, Math.min(frame.height - 1, y)),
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

export interface RemoteBrowserStreamOptions {
  sessionId: string
  serverBaseUrl: string
  issueTicket(): Promise<{ ticket: string; expiresAt: number }>
  createSocket?: (url: string) => WebSocket
  onFrame?: (frame: RemoteBrowserFrame) => void
  onInputSent?: () => void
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
  private deviceId?: string
  private latestEpoch = 0
  private inputId = 0
  private legacyInputReceipts = false
  private queue: LocalInputQueue | null = null
  private pending?: { id: number; finish: () => void }
  private readonly createSocket: (url: string) => WebSocket

  constructor(private readonly options: RemoteBrowserStreamOptions) {
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url))
  }

  async connect(): Promise<void> {
    const previous = this.socket
    this.socket = null
    previous?.close()
    this.updateLease(null)
    this.deviceId = undefined
    this.legacyInputReceipts = false
    this.latestEpoch = 0
    const attempt = ++this.generation
    this.options.onState?.("connecting")
    const { ticket } = await this.options.issueTicket()
    if (this.generation !== attempt) return
    const socket = this.createSocket(
      remoteBrowserWebSocketUrl(this.options.serverBaseUrl, this.options.sessionId, ticket)
    )
    socket.binaryType = "arraybuffer"
    this.socket = socket
    socket.onerror = () => {
      if (this.socket !== socket) return
      this.options.onState?.("failed")
    }
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = null
      this.updateLease(null)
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

  sendInput(input: LocalBrowserInput): boolean {
    if (!this.socket || !this.lease || this.lease.controller.kind !== "human") return false
    if (typeof this.socket.readyState === "number" && this.socket.readyState !== 1) return false
    this.queue?.send(input)
    return true
  }

  close(): void {
    this.generation += 1
    const socket = this.socket
    this.socket = null
    socket?.close()
    this.updateLease(null)
  }

  private updateLease(next: RemoteBrowserLease | null) {
    if (next && next.epoch < this.latestEpoch) return
    if (next) this.latestEpoch = next.epoch
    // A broadcast lease names its controller, not necessarily this viewer.
    const owned =
      next?.controller.kind === "human" && this.deviceId === next.controller.id ? next : null
    if (owned?.epoch === this.lease?.epoch) return
    this.queue?.dispose()
    this.pending?.finish()
    this.queue = null
    this.lease = owned
    if (owned) {
      this.queue = createLocalInputQueue(
        (input) =>
          new Promise<void>((resolve, reject) => {
            const id = ++this.inputId
            const timeout = setTimeout(() => {
              this.options.onError?.("browser_input_timeout")
              this.socket?.close()
              this.updateLease(null)
            }, 15000)
            this.pending = {
              id,
              finish: () => {
                clearTimeout(timeout)
                this.pending = undefined
                resolve()
              },
            }
            try {
              this.sendEnvelope("input", { inputId: id, epoch: owned.epoch, input })
              this.options.onInputSent?.()
            } catch (error) {
              clearTimeout(timeout)
              this.pending = undefined
              reject(error)
            }
          })
      )
    }
    this.options.onLease?.(owned)
  }

  private handleMessage(data: string | ArrayBuffer | Blob, socket: WebSocket): void {
    if (this.socket !== socket) return
    if (data instanceof ArrayBuffer) {
      try {
        const frame = decodeRemoteBrowserFrame(data)
        this.options.onFrame?.(frame)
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
          lease?: RemoteBrowserLease | null
          deviceId?: string
          inputId?: number
          accepted?: boolean
          viewerCount?: number
          kind?: string
        }
      }
      if (envelope.version !== 1) return
      if (envelope.type === "connected") {
        this.deviceId = envelope.payload?.deviceId
        this.legacyInputReceipts = this.deviceId === undefined
        this.updateLease(envelope.payload?.lease ?? null)
        this.options.onState?.("connected")
        if (typeof envelope.payload?.viewerCount === "number") {
          this.options.onViewers?.(envelope.payload.viewerCount)
        }
      } else if (envelope.type === "result" && envelope.payload?.lease) {
        // Only the response to our own takeover can identify us on older hosts.
        this.deviceId ??= envelope.payload.lease.controller.id
        this.updateLease(envelope.payload.lease)
      } else if (envelope.type === "event") {
        const eventPayload = envelope.payload as Record<string, unknown>
        if (
          eventPayload?.kind === "viewers.changed" &&
          typeof eventPayload.viewerCount === "number"
        ) {
          this.options.onViewers?.(eventPayload.viewerCount)
        }
        if (eventPayload?.kind === "control.changed")
          this.updateLease(envelope.payload?.lease ?? null)
        this.options.onEvent?.(eventPayload)
      } else if (envelope.type === "error") {
        const code = envelope.payload?.code ?? "browser_stream_error"
        if (code === "browser_stale_lease" || code === "browser_control_stale")
          this.updateLease(null)
        this.options.onError?.(code)
        if (code === "browser_viewer_quota_exceeded") {
          this.close()
          this.options.onState?.("failed")
        }
      }
      if (
        (envelope.type === "result" || envelope.type === "error") &&
        this.pending &&
        (this.pending.id === envelope.payload?.inputId ||
          // Older v1 gateways only ACK acceptance. The input queue permits
          // exactly one outstanding command on this socket.
          (this.legacyInputReceipts &&
            envelope.type === "result" &&
            envelope.payload?.inputId === undefined &&
            envelope.payload?.accepted === true))
      )
        this.pending.finish()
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
