/**
 * Compact binary data-lane codec for the signaling relay.
 *
 * Matches `cognia-services/services/signaling-server/core/src/binary.rs`:
 *   [0]      magic = 0xC1 (Cognia binary data frame)
 *   [1]      opcode        = 0x01 (relay binary data)
 *   [2..10]  session_epoch_tag (u64 BE, first 8 bytes of SHA-256(sessionId + "|" + epoch))
 *   [10..18] seq (u64 BE, independent monotonic data-lane sequence starting at 1)
 *   [18..]   AES-256-GCM ciphertext + 16-byte tag over `[inner_flags: u8][payload]`
 *
 * Cryptographic & safety invariants:
 * - Domain-separated HKDF info `"cognia-signaling-data|<role>|<epoch>"` derives
 *   an independent 32-byte AES-256-GCM key + 12-byte `baseIv` per direction, so
 *   data-lane sequence numbers can NEVER collide with signal-lane nonces.
 * - Per-frame nonce uses TLS 1.3 `baseIv XOR (0u32 || seq_be)` (zero per-frame SHA-256).
 * - Optional per-frame stateless `deflate-raw` via `fflate` (compatible with iOS 16.0+
 *   WKWebView where `CompressionStream` is absent), capped at `MAX_DECOMPRESSED_BYTES`
 *   (1 MiB Zip Bomb guard), and disabled when `allowCompression` is `false` (e.g.
 *   credential/secret RPCs) to avoid BREACH length side channels.
 */

import { Inflate, deflateSync, inflateSync } from "fflate"

import type { PeerRole } from "./types"

export const BINARY_DATA_MAGIC = 0xc1
export const BINARY_DATA_OPCODE_RELAY = 0x01
export const BINARY_DATA_HEADER_BYTES = 18
export const BINARY_DATA_MIN_CIPHERTEXT_BYTES = 17
export const BINARY_DATA_MIN_FRAME_BYTES =
  BINARY_DATA_HEADER_BYTES + BINARY_DATA_MIN_CIPHERTEXT_BYTES
/** Maximum binary data frame on the wire (48 KiB payload + 256 B headroom). */
export const BINARY_DATA_MAX_FRAME_BYTES = 48 * 1024 + 256
/** Minimum plaintext payload size before attempting stateless deflate-raw. */
export const BINARY_DATA_COMPRESS_THRESHOLD_BYTES = 256
/** Hard ceiling on decompressed bytes (matches DataChannel 1 MiB logical message limit). */
export const BINARY_DATA_MAX_DECOMPRESSED_BYTES = 1024 * 1024

export const BINARY_DATA_INNER_FLAG_COMPRESSED = 0x01
export type BinaryDataKind = "text" | "binary" | "mux"

const KIND_TO_BITS: Record<BinaryDataKind, number> = {
  text: 0 << 1,
  binary: 1 << 1,
  mux: 2 << 1,
}

const BITS_TO_KIND: Record<number, BinaryDataKind> = {
  0: "text",
  1: "binary",
  2: "mux",
}

const TEXT_ENCODER = new TextEncoder()

export interface BinaryDataDirectionMaterial {
  key: CryptoKey
  baseIv: Uint8Array
  /** Lazily cached UTF-8 AAD prefix for `(roomId, role, sessionId, epoch)`. */
  aadCacheKey?: string
  aadCachePrefix?: Uint8Array
}

export interface BinaryDataDecodedFrame {
  sessionEpochTag: bigint
  seq: bigint
  kind: BinaryDataKind
  compressed: boolean
  payload: Uint8Array
}

function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : Uint8Array.from(bytes)
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer
  }
  const copy = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(copy).set(bytes)
  return copy
}

function subtle(): SubtleCrypto {
  if (typeof globalThis.crypto === "undefined" || !globalThis.crypto.subtle) {
    throw new Error("Web Crypto Subtle API is not available")
  }
  return globalThis.crypto.subtle
}

/** Compute the 64-bit `session_epoch_tag` placed in bytes 2..10 of the header. */
export async function computeSessionEpochTag(sessionId: string, epoch: string): Promise<bigint> {
  const digest = await subtle().digest(
    "SHA-256",
    ownedBuffer(TEXT_ENCODER.encode(`${sessionId}|${epoch}`))
  )
  return new DataView(digest).getBigUint64(0, false)
}

/**
 * Derive an independent binary relay data-lane AES-256-GCM key + 12-byte
 * `baseIv` using domain-separated HKDF-SHA-256 info (`cognia-signaling-data`).
 */
export async function deriveBinaryDataDirectionMaterial(params: {
  ownEcdhPrivateKey: CryptoKey
  peerEcdhPublicKey: CryptoKey
  roomId: string
  senderRole: PeerRole
  epoch: string
}): Promise<BinaryDataDirectionMaterial> {
  const cryptoSubtle = subtle()
  const sharedBits = await cryptoSubtle.deriveBits(
    { name: "ECDH", public: params.peerEcdhPublicKey },
    params.ownEcdhPrivateKey,
    256
  )
  const hkdfKey = await cryptoSubtle.importKey("raw", sharedBits, "HKDF", false, ["deriveBits"])
  const salt = await cryptoSubtle.digest("SHA-256", ownedBuffer(TEXT_ENCODER.encode(params.roomId)))
  const info = TEXT_ENCODER.encode(`cognia-signaling-data|${params.senderRole}|${params.epoch}`)
  // 32 bytes AES-256 key + 12 bytes TLS-1.3 style base IV = 44 bytes (352 bits).
  const material = new Uint8Array(
    await cryptoSubtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: ownedBuffer(info) },
      hkdfKey,
      44 * 8
    )
  )
  const key = await cryptoSubtle.importKey(
    "raw",
    ownedBuffer(material.subarray(0, 32)),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  )
  return {
    key,
    baseIv: Uint8Array.from(material.subarray(32, 44)),
  }
}

/** TLS 1.3 RFC 8446 §5.3 nonce construction: `baseIv XOR (0u32 || seq_u64_be)`. */
export function deriveBinaryDataNonce(baseIv: Uint8Array, seq: bigint): Uint8Array<ArrayBuffer> {
  if (baseIv.byteLength !== 12) throw new Error("baseIv must be 12 bytes")
  if (seq <= BigInt(0)) throw new Error("binary data seq must be positive")
  const nonce = new Uint8Array(12)
  nonce.set(baseIv, 0)
  const hi = Number((seq >> BigInt(32)) & BigInt(0xffffffff))
  const lo = Number(seq & BigInt(0xffffffff))
  nonce[4] ^= (hi >>> 24) & 0xff
  nonce[5] ^= (hi >>> 16) & 0xff
  nonce[6] ^= (hi >>> 8) & 0xff
  nonce[7] ^= hi & 0xff
  nonce[8] ^= (lo >>> 24) & 0xff
  nonce[9] ^= (lo >>> 16) & 0xff
  nonce[10] ^= (lo >>> 8) & 0xff
  nonce[11] ^= lo & 0xff
  return nonce
}

function buildBinaryDataAad(params: {
  roomId: string
  senderRole: PeerRole
  sessionId: string
  epoch: string
  header: Uint8Array
  material?: BinaryDataDirectionMaterial
}): Uint8Array<ArrayBuffer> {
  const cacheKey = `cognia-relay-data|${params.roomId}|${params.senderRole}|${params.sessionId}|${params.epoch}|`
  let prefix: Uint8Array
  if (
    params.material &&
    params.material.aadCacheKey === cacheKey &&
    params.material.aadCachePrefix
  ) {
    prefix = params.material.aadCachePrefix
  } else {
    prefix = TEXT_ENCODER.encode(cacheKey)
    if (params.material) {
      params.material.aadCacheKey = cacheKey
      params.material.aadCachePrefix = prefix
    }
  }
  const out = new Uint8Array(prefix.byteLength + params.header.byteLength)
  out.set(prefix, 0)
  out.set(params.header, prefix.byteLength)
  return out
}

/**
 * RFC 1951 deflate maximum theoretical expansion ratio is 1032:1, so any
 * compressed input <= 1,016 B can NEVER inflate past 1,048,512 B (< 1 MiB).
 * Inputs <= this threshold take the zero-allocation reusable scratch fast path;
 * larger compressed inputs use chunked streaming `Inflate` that aborts
 * immediately on the first chunk crossing `maxBytes` (blocking CPU Zip Bombs).
 */
const SMALL_INFLATE_SAFE_INPUT_BYTES = 1016
const STREAM_INFLATE_SLICE_BYTES = 1024
let reusableInflateScratch: Uint8Array | null = null

function inflateWithLimit(rawBody: Uint8Array, maxBytes: number): Uint8Array {
  if (
    rawBody.byteLength <= SMALL_INFLATE_SAFE_INPUT_BYTES &&
    maxBytes >= BINARY_DATA_MAX_DECOMPRESSED_BYTES
  ) {
    if (!reusableInflateScratch || reusableInflateScratch.byteLength !== maxBytes + 1) {
      reusableInflateScratch = new Uint8Array(maxBytes + 1)
    }
    const inflated = inflateSync(rawBody, { out: reusableInflateScratch })
    if (inflated.byteLength > maxBytes) {
      throw new Error("binary data decompressed payload exceeds 1 MiB limit")
    }
    return inflated.slice()
  }

  let total = 0
  const chunks: Uint8Array[] = []
  const inflator = new Inflate((chunk) => {
    total += chunk.byteLength
    if (total > maxBytes) {
      throw new Error("binary data decompressed payload exceeds 1 MiB limit")
    }
    if (chunk.byteLength === 0) return
    chunks.push(
      chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength ? chunk : chunk.slice()
    )
  })
  for (let off = 0; off < rawBody.byteLength; off += STREAM_INFLATE_SLICE_BYTES) {
    const end = Math.min(off + STREAM_INFLATE_SLICE_BYTES, rawBody.byteLength)
    inflator.push(rawBody.subarray(off, end), end === rawBody.byteLength)
  }
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function isBinaryDataFrame(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= BINARY_DATA_MIN_FRAME_BYTES &&
    bytes[0] === BINARY_DATA_MAGIC &&
    bytes[1] === BINARY_DATA_OPCODE_RELAY
  )
}

export function peekBinaryDataHeader(
  bytes: Uint8Array
): { sessionEpochTag: bigint; seq: bigint } | null {
  if (!isBinaryDataFrame(bytes)) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, BINARY_DATA_HEADER_BYTES)
  const sessionEpochTag = view.getBigUint64(2, false)
  const seq = view.getBigUint64(10, false)
  if (seq === BigInt(0)) return null
  return { sessionEpochTag, seq }
}

/** Seal one binary relay data frame with optional stateless deflate-raw compression. */
export async function encryptBinaryDataFrame(params: {
  roomId: string
  senderRole: PeerRole
  sessionId: string
  epoch: string
  sessionEpochTag: bigint
  seq: bigint
  kind: BinaryDataKind
  payload: Uint8Array
  material: BinaryDataDirectionMaterial
  /**
   * Permit per-frame stateless deflate-raw compression for text payloads >256 B.
   * Callers carrying credentials/secrets MUST pass `false` to prevent BREACH.
   */
  allowCompression?: boolean
}): Promise<Uint8Array<ArrayBuffer>> {
  if (params.seq <= BigInt(0)) throw new Error("binary data seq must be positive")

  let body = params.payload
  let compressed = false
  if (
    params.allowCompression === true &&
    params.kind === "text" &&
    params.payload.byteLength > BINARY_DATA_COMPRESS_THRESHOLD_BYTES
  ) {
    // Level 1 yields 3-5x faster JS CPU than level 6 with near-identical JSON ratios.
    const deflated = deflateSync(params.payload, { level: 1 })
    if (deflated.byteLength < params.payload.byteLength) {
      body = deflated
      compressed = true
    }
  }

  const innerFlags =
    KIND_TO_BITS[params.kind] | (compressed ? BINARY_DATA_INNER_FLAG_COMPRESSED : 0)
  const plaintext = new Uint8Array(1 + body.byteLength)
  plaintext[0] = innerFlags
  plaintext.set(body, 1)

  const header = new Uint8Array(BINARY_DATA_HEADER_BYTES)
  header[0] = BINARY_DATA_MAGIC
  header[1] = BINARY_DATA_OPCODE_RELAY
  const headerView = new DataView(header.buffer)
  headerView.setBigUint64(2, params.sessionEpochTag, false)
  headerView.setBigUint64(10, params.seq, false)

  const nonce = deriveBinaryDataNonce(params.material.baseIv, params.seq)
  const aad = buildBinaryDataAad({
    roomId: params.roomId,
    senderRole: params.senderRole,
    sessionId: params.sessionId,
    epoch: params.epoch,
    header,
    material: params.material,
  })
  const ciphertext = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: aad },
      params.material.key,
      plaintext
    )
  )

  const wire = new Uint8Array(BINARY_DATA_HEADER_BYTES + ciphertext.byteLength)
  wire.set(header, 0)
  wire.set(ciphertext, BINARY_DATA_HEADER_BYTES)
  if (wire.byteLength > BINARY_DATA_MAX_FRAME_BYTES) {
    throw new Error(`binary data frame exceeds ${BINARY_DATA_MAX_FRAME_BYTES} byte limit`)
  }
  return wire
}

/** Authenticate, decrypt, and optionally inflate one binary relay data frame. */
export async function decryptBinaryDataFrame(params: {
  wire: Uint8Array
  roomId: string
  expectedSenderRole: PeerRole
  expectedSessionId: string
  expectedEpoch: string
  expectedSessionEpochTag: bigint
  material: BinaryDataDirectionMaterial
}): Promise<BinaryDataDecodedFrame> {
  if (params.wire.byteLength > BINARY_DATA_MAX_FRAME_BYTES) {
    throw new Error(`binary data frame exceeds ${BINARY_DATA_MAX_FRAME_BYTES} byte limit`)
  }
  const parsed = peekBinaryDataHeader(params.wire)
  if (!parsed) throw new Error("invalid binary data header")
  if (parsed.sessionEpochTag !== params.expectedSessionEpochTag) {
    throw new Error("binary data session/epoch tag mismatch")
  }
  const header = params.wire.subarray(0, BINARY_DATA_HEADER_BYTES)
  const ciphertext = params.wire.subarray(BINARY_DATA_HEADER_BYTES)
  const nonce = deriveBinaryDataNonce(params.material.baseIv, parsed.seq)
  const aad = buildBinaryDataAad({
    roomId: params.roomId,
    senderRole: params.expectedSenderRole,
    sessionId: params.expectedSessionId,
    epoch: params.expectedEpoch,
    header,
    material: params.material,
  })
  const plaintext = new Uint8Array(
    await subtle().decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: aad },
      params.material.key,
      asBufferSource(ciphertext)
    )
  )
  if (plaintext.byteLength < 1) throw new Error("empty binary data plaintext")
  const innerFlags = plaintext[0]!
  const compressed = (innerFlags & BINARY_DATA_INNER_FLAG_COMPRESSED) !== 0
  const kind = BITS_TO_KIND[(innerFlags >> 1) & 0x03]
  if (!kind) throw new Error("unknown binary data data kind")

  const rawBody = plaintext.subarray(1)
  if (!compressed) {
    return {
      sessionEpochTag: parsed.sessionEpochTag,
      seq: parsed.seq,
      kind,
      compressed: false,
      payload: rawBody,
    }
  }
  // Zip Bomb defense: streaming inflate aborts immediately past 1 MiB without
  // allocating or retaining a 1 MiB buffer for ordinary frames.
  const inflated = inflateWithLimit(rawBody, BINARY_DATA_MAX_DECOMPRESSED_BYTES)
  return {
    sessionEpochTag: parsed.sessionEpochTag,
    seq: parsed.seq,
    kind,
    compressed: true,
    payload: inflated,
  }
}

/** Strictly monotonic replay guard dedicated to the binary relay data lane. */
export class BinaryDataReplayWindow {
  private lastSeq = BigInt(0)

  observe(seq: bigint): void {
    if (seq <= BigInt(0) || seq <= this.lastSeq) {
      throw new Error("binary data data frame replayed or out of order")
    }
    this.lastSeq = seq
  }

  reset(): void {
    this.lastSeq = BigInt(0)
  }
}

import type { RelayMuxChannelLabel, RelayMuxFrame } from "@/lib/tauri/relay-mux"

const BINARY_MUX_OP_OPEN = 0x01
const BINARY_MUX_OP_DATA = 0x02
const BINARY_MUX_OP_CREDIT = 0x03
const BINARY_MUX_OP_CLOSE = 0x04
const BINARY_MUX_DATA_FLAG_TEXT = 0x01
const TEXT_DECODER = new TextDecoder()

const CHANNEL_TO_BYTE: Record<RelayMuxChannelLabel, number> = {
  "cognia.terminal": 0,
  "cognia.worker": 1,
  "cognia.rfb": 2,
}

const BYTE_TO_CHANNEL: Record<number, RelayMuxChannelLabel> = {
  0: "cognia.terminal",
  1: "cognia.worker",
  2: "cognia.rfb",
}

function b64UrlToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64url"))
  const padded = b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * Encode a `RelayMuxFrame` into compact binary (zero Base64) matching Rust
 * `cognia_companion_connectivity::signaling::binary_data::encode_binary_mux_frame`.
 */
export function encodeBinaryMuxFrame(frame: RelayMuxFrame): Uint8Array {
  switch (frame.op) {
    case "open": {
      const out = new Uint8Array(10)
      const view = new DataView(out.buffer)
      out[0] = BINARY_MUX_OP_OPEN
      view.setUint32(1, frame.streamId, false)
      out[5] = CHANNEL_TO_BYTE[frame.channel]
      view.setUint32(6, frame.window ?? 0, false)
      return out
    }
    case "data": {
      const raw = frame.raw ?? b64UrlToBytes(frame.b64 ?? "")
      const out = new Uint8Array(14 + raw.byteLength)
      const view = new DataView(out.buffer)
      out[0] = BINARY_MUX_OP_DATA
      view.setUint32(1, frame.streamId, false)
      view.setBigUint64(5, BigInt(frame.seq), false)
      out[13] = frame.text ? BINARY_MUX_DATA_FLAG_TEXT : 0
      out.set(raw, 14)
      return out
    }
    case "credit": {
      const out = new Uint8Array(9)
      const view = new DataView(out.buffer)
      out[0] = BINARY_MUX_OP_CREDIT
      view.setUint32(1, frame.streamId, false)
      view.setUint32(5, frame.bytes, false)
      return out
    }
    case "close": {
      const reason = frame.reason ? TEXT_ENCODER.encode(frame.reason) : new Uint8Array(0)
      const out = new Uint8Array(5 + reason.byteLength)
      const view = new DataView(out.buffer)
      out[0] = BINARY_MUX_OP_CLOSE
      view.setUint32(1, frame.streamId, false)
      out.set(reason, 5)
      return out
    }
  }
}

/** Decode a compact binary mux payload back into a `RelayMuxFrame`. */
export function decodeBinaryMuxFrame(bytes: Uint8Array): RelayMuxFrame {
  if (bytes.byteLength < 5) throw new Error("binary mux frame too short")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const op = bytes[0]!
  const streamId = view.getUint32(1, false)
  switch (op) {
    case BINARY_MUX_OP_OPEN: {
      if (bytes.byteLength !== 10) throw new Error("invalid binary mux open frame")
      const channel = BYTE_TO_CHANNEL[bytes[5]!]
      if (!channel) throw new Error("unknown binary mux channel")
      const win = view.getUint32(6, false)
      return { op: "open", streamId, channel, ...(win > 0 ? { window: win } : {}) }
    }
    case BINARY_MUX_OP_DATA: {
      if (bytes.byteLength < 14) throw new Error("invalid binary mux data frame")
      const seq = Number(view.getBigUint64(5, false))
      const text = (bytes[13]! & BINARY_MUX_DATA_FLAG_TEXT) !== 0
      const raw = bytes.subarray(14)
      return { op: "data", streamId, seq, ...(text ? { text: true } : {}), raw }
    }
    case BINARY_MUX_OP_CREDIT: {
      if (bytes.byteLength !== 9) throw new Error("invalid binary mux credit frame")
      return { op: "credit", streamId, bytes: view.getUint32(5, false) }
    }
    case BINARY_MUX_OP_CLOSE: {
      const reason = bytes.byteLength > 5 ? TEXT_DECODER.decode(bytes.subarray(5)) : undefined
      return { op: "close", streamId, ...(reason ? { reason } : {}) }
    }
    default:
      throw new Error(`unknown binary mux opcode ${op}`)
  }
}

const SENSITIVE_MARKER_RE =
  /secret|credential|password|passphrase|apikey|api_key|access_token|refresh_token|private[\s_-]?key|keyring|authorization|bearer|cookie|turn_provision|push_cred|oauth|mnemonic|"token"|"jwk"|"pem"|"cert"|BEGIN [A-Z ]*PRIVATE KEY/i

/** Conservative BREACH guard disabling compression on frames touching credentials/secrets. */
export function isSensitiveJsonPayload(text: string): boolean {
  return SENSITIVE_MARKER_RE.test(text)
}
