/**
 * Send a file's bytes to a Host that appends them in order.
 *
 * Each chunk waits for the answer to the one before it: the Host keeps one
 * write head per upload and refuses a gap. What a slow connection pays is
 * therefore one round trip per chunk, which is why the Host asks for large
 * ones. A link that cannot carry one in time gets small ones instead.
 */

/** Small enough for any Host's request limit and for a link that barely holds. */
export const SMALL_UPLOAD_CHUNK_BYTES = 32 * 1024

export interface UploadChunksInput {
  bytes: Uint8Array
  /** The Host's write head when the upload was opened. */
  offset: number
  /** What the Host asked for. */
  chunkSize: number
  send(offset: number, chunk: Uint8Array): Promise<{ receivedBytes?: number } | undefined>
  /** The Host's write head after each chunk. */
  onConfirmed?(offset: number): void
  throwIfAborted?(): void
}

/** The chunk did not arrive because of its size: refused as too large, or not through in time. */
function wasTooMuchAtOnce(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (code !== undefined)
    return code === "timeout" || code === "http_413" || code === "payload_too_large"
  // The peer lane has no code for its own timeout.
  return typeof message === "string" && message.includes("timed out")
}

/** Resolves once the Host holds every byte. */
export async function sendUploadChunks(input: UploadChunksInput): Promise<void> {
  const total = input.bytes.byteLength
  // A zero or negative size would never advance the offset.
  let chunkSize = input.chunkSize > 0 ? input.chunkSize : SMALL_UPLOAD_CHUNK_BYTES
  let offset = Math.min(Math.max(input.offset, 0), total)
  while (offset < total) {
    input.throwIfAborted?.()
    const end = Math.min(offset + chunkSize, total)
    let answer: { receivedBytes?: number } | undefined
    try {
      answer = await input.send(offset, input.bytes.subarray(offset, end))
    } catch (error) {
      if (chunkSize <= SMALL_UPLOAD_CHUNK_BYTES || !wasTooMuchAtOnce(error)) throw error
      // Sent again from the same place. Had it arrived after all, the Host
      // answers with a write head past it and nothing is written twice.
      chunkSize = SMALL_UPLOAD_CHUNK_BYTES
      continue
    }
    // Follow the Host's write head rather than our own arithmetic. It is the
    // side that knows what it kept, and a resumed upload whose first chunk
    // overlapped what was already stored would otherwise leave the two
    // permanently one chunk apart.
    const confirmed = Number.isFinite(answer?.receivedBytes) ? answer!.receivedBytes! : end
    offset = Math.min(Math.max(confirmed, end), total)
    input.onConfirmed?.(offset)
  }
}
