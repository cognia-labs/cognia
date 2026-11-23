/**
 * SHA-256 as lowercase hex, the one digest the performance subsystem stores
 * (capture metadata and chunks, package manifests, budgets, environment
 * identities).
 */
export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value
  // `BufferSource` excludes `SharedArrayBuffer`-backed views, so a bare
  // `Uint8Array` (`Uint8Array<ArrayBufferLike>`) no longer satisfies it. Every
  // caller passes an ArrayBuffer-backed array.
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}
