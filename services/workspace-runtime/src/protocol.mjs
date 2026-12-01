export const PRIVATE_PROTOCOL_VERSION = 1
export const FRAME_HEADER_BYTES = 24
export const MEDIA_CODEC_JPEG = 1
export const MEDIA_CODEC_WEBP = 2
export const MEDIA_CODEC_H264 = 3

const CODEC_TO_ID = {
  jpeg: MEDIA_CODEC_JPEG,
  webp: MEDIA_CODEC_WEBP,
  h264: MEDIA_CODEC_H264,
}
const ID_TO_CODEC = {
  [MEDIA_CODEC_JPEG]: "jpeg",
  [MEDIA_CODEC_WEBP]: "webp",
  [MEDIA_CODEC_H264]: "h264",
}

export function protocolEnvelope(type, payload, requestId) {
  return {
    version: PRIVATE_PROTOCOL_VERSION,
    type,
    ...(requestId ? { requestId } : {}),
    payload,
  }
}

export function encodeMediaFrame({
  sequence,
  width,
  height,
  timestamp,
  jpeg,
  payload: rawPayload,
  codec = "jpeg",
}) {
  const codecId = typeof codec === "number" ? codec : CODEC_TO_ID[codec]
  if (!ID_TO_CODEC[codecId]) throw new Error("unsupported media codec")
  const source = rawPayload ?? jpeg
  // Avoid copying when the caller already passed a Buffer/Uint8Array view.
  const payload = Buffer.isBuffer(source)
    ? source
    : ArrayBuffer.isView(source)
      ? Buffer.from(source.buffer, source.byteOffset, source.byteLength)
      : Buffer.from(source)
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length)
  frame.writeUInt8(PRIVATE_PROTOCOL_VERSION, 0)
  frame.writeUInt8(codecId, 1)
  frame.writeUInt16BE(FRAME_HEADER_BYTES, 2)
  frame.writeUInt32BE(sequence, 4)
  frame.writeUInt16BE(width, 8)
  frame.writeUInt16BE(height, 10)
  frame.writeBigUInt64BE(BigInt(timestamp), 12)
  frame.writeUInt32BE(payload.length, 20)
  payload.copy(frame, FRAME_HEADER_BYTES)
  return frame
}

export function decodeMediaFrame(frame) {
  const bytes = Buffer.isBuffer(frame)
    ? frame
    : ArrayBuffer.isView(frame)
      ? Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
      : Buffer.from(frame)
  if (bytes.length < FRAME_HEADER_BYTES) throw new Error("media frame header is truncated")
  const version = bytes.readUInt8(0)
  const codecId = bytes.readUInt8(1)
  const codec = ID_TO_CODEC[codecId]
  const headerBytes = bytes.readUInt16BE(2)
  const payloadBytes = bytes.readUInt32BE(20)
  if (version !== PRIVATE_PROTOCOL_VERSION) throw new Error("unsupported media protocol version")
  if (!codec) throw new Error("unsupported media codec")
  if (headerBytes !== FRAME_HEADER_BYTES || bytes.length !== headerBytes + payloadBytes) {
    throw new Error("invalid media frame length")
  }
  return {
    version,
    codec,
    sequence: bytes.readUInt32BE(4),
    width: bytes.readUInt16BE(8),
    height: bytes.readUInt16BE(10),
    timestamp: Number(bytes.readBigUInt64BE(12)),
    jpeg: bytes.subarray(headerBytes),
  }
}
