/** Decoder for crates/cognia-remote-desktop/src/frames.rs, version 1.
 * The transport is a byte stream: RTC messages split a frame at 16 KiB.
 * Dimensions describe the input proof's original coordinate extent; the JPEG
 * can have fewer pixels after the Host's size-cap downscaling.
 */
import { RemoteDesktopError } from "./host-client"
import type { Point, UiAction } from "@/lib/automation/types"

/** Mirrors NativeInput in frames.rs. The lease/fence stays Host-owned. */
export type NativeUiAction = Extract<
  UiAction,
  { kind: "click" | "drag" | "scroll" | "pressKey" | "typeText" }
>
export interface NativeControlInput {
  point?: Point | null
  action: NativeUiAction
  frameId: string
}
export type NativeInputResult = {
  sequence: number
  status: "accepted" | "rejected" | "stale" | "unknown" | "busy"
}
/** Every Host refuses more typed text than this in one action. */
export const MAX_TYPED_TEXT_BYTES = 4096
export function typedTextBytes(text: string): number {
  return new TextEncoder().encode(text).length
}
export function encodeNativeInput(
  input: NativeControlInput,
  sequence?: number
): Uint8Array<ArrayBuffer> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.frameId))
    invalid()
  const json = new TextEncoder().encode(
    JSON.stringify(sequence === undefined ? input : { sequence, input })
  )
  if (json.length === 0 || json.length > 32 * 1024) invalid()
  const bytes = new Uint8Array(4 + json.length)
  new DataView(bytes.buffer).setUint32(0, json.length)
  bytes.set(json, 4)
  return bytes
}

export const NATIVE_FRAME_HEADER_BYTES = 64
export const NATIVE_FRAME_MAX_BYTES = 1024 * 1024
export interface NativeFrameHeader {
  frameId: string
  fence: number
  width: number
  height: number
  capturedAtMs: number
  encoding: "jpeg" | "unchanged"
  payloadBytes: number
}
export interface NativeFrame extends NativeFrameHeader {
  jpeg: Uint8Array
}
function invalid(): never {
  throw new RemoteDesktopError("remote_desktop_frame_invalid")
}
function safeInteger(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) invalid()
  return Number(value)
}
export function decodeNativeFrameHeader(bytes: Uint8Array): NativeFrameHeader {
  if (bytes.byteLength < NATIVE_FRAME_HEADER_BYTES) invalid()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    view.getUint32(0) !== 0x43474652 ||
    view.getUint8(4) !== 1 ||
    ![1, 2].includes(view.getUint8(5)) ||
    view.getUint16(6) !== NATIVE_FRAME_HEADER_BYTES ||
    view.getUint32(20) !== 0 ||
    view.getBigUint64(56) !== BigInt(0)
  )
    invalid()
  const payloadBytes = view.getUint32(8)
  const width = view.getUint32(12)
  const height = view.getUint32(16)
  const encoding = view.getUint8(5) === 1 ? "jpeg" : "unchanged"
  if (
    !width ||
    !height ||
    payloadBytes > NATIVE_FRAME_MAX_BYTES - NATIVE_FRAME_HEADER_BYTES ||
    (encoding === "jpeg" ? payloadBytes === 0 : payloadBytes !== 0)
  )
    invalid()
  const id = Array.from(bytes.subarray(40, 56), (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  )
  return {
    frameId: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
    fence: safeInteger(view.getBigUint64(24)),
    capturedAtMs: safeInteger(view.getBigUint64(32)),
    width,
    height,
    payloadBytes,
    encoding,
  }
}
/**
 * Bounded incremental parser, including split headers and coalesced frames.
 * Frames and receipts are handed out in the order the Host wrote them, because
 * a proof that came before a receipt is spent. Each JPEG is copied once, into a
 * buffer of its announced size, however many chunks it arrives in.
 */
export class NativeFrameDecoder {
  constructor(
    private readonly onFrame: (frame: NativeFrame) => void,
    private readonly onReceipt?: (result: NativeInputResult) => void
  ) {}
  private readonly head = new Uint8Array(NATIVE_FRAME_HEADER_BYTES)
  private headBytes = 0
  private body: { header: NativeFrameHeader; jpeg: Uint8Array; filled: number } | undefined

  push(chunk: Uint8Array): void {
    if (chunk.byteLength > NATIVE_FRAME_MAX_BYTES) invalid()
    let offset = 0
    while (offset < chunk.length) {
      if (!this.body) {
        const part = chunk.subarray(offset, offset + this.head.length - this.headBytes)
        this.head.set(part, this.headBytes)
        this.headBytes += part.length
        offset += part.length
        if (this.headBytes < this.head.length) return
        this.headBytes = 0
        if (this.readReceipt()) continue
        const header = decodeNativeFrameHeader(this.head)
        const jpeg = new Uint8Array(header.payloadBytes)
        if (header.encoding === "unchanged") {
          this.onFrame({ ...header, jpeg })
          continue
        }
        this.body = { header, jpeg, filled: 0 }
      }
      const { header, jpeg, filled } = this.body
      const part = chunk.subarray(offset, offset + jpeg.length - filled)
      jpeg.set(part, filled)
      this.body.filled += part.length
      offset += part.length
      if (this.body.filled < jpeg.length) return
      this.body = undefined
      if (
        jpeg.length < 4 ||
        jpeg[0] !== 0xff ||
        jpeg[1] !== 0xd8 ||
        jpeg.at(-2) !== 0xff ||
        jpeg.at(-1) !== 0xd9
      )
        invalid()
      this.onFrame({ ...header, jpeg })
    }
  }

  /** CGIR is a fixed-size native input receipt, never image data. */
  private readReceipt(): boolean {
    const view = new DataView(this.head.buffer)
    if (view.getUint32(0) !== 0x43474952) return false
    const sequence = view.getUint32(4)
    const status = (["accepted", "rejected", "stale", "unknown"] as const)[view.getUint8(8)]
    if (!sequence || !status || !this.onReceipt || this.head.subarray(9).some(Boolean)) invalid()
    this.onReceipt({ sequence, status })
    return true
  }

  finish(): void {
    if (this.headBytes || this.body) invalid()
  }
}
