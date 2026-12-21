/**
 * Cross-runtime Base64 / Base64Url byte and UTF-8 helpers (browser, WebView, Node).
 *
 * Uses chunked `String.fromCharCode` (`0x8000` bytes/chunk) in browser
 * environments to avoid O(N) intermediate short-string GC churn and
 * argument-count stack overflows on multi-megabyte payloads.
 */

const CHUNK_SIZE = 0x8000
const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
  }
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    const slice = bytes.subarray(offset, Math.min(offset + CHUNK_SIZE, bytes.length))
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(""))
}

export function base64ToBytes(value: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(value, "base64")
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice()
  }
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function base64UrlToBytes(value: string): Uint8Array {
  if (value.length % 4 === 1) {
    throw new Error("Invalid base64url string length")
  }
  const padding = (4 - (value.length % 4)) % 4
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padding)
  return base64ToBytes(normalized)
}

export function encodeBase64Utf8(text: string): string {
  return bytesToBase64(UTF8_ENCODER.encode(text))
}

export function decodeBase64Utf8(value: string): string {
  return UTF8_DECODER.decode(base64ToBytes(value))
}
