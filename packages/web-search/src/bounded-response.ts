/**
 * Decoded-byte ceilings, bodyless-response checks, and charset-aware decoding
 * on HTTP response bodies, shared by Search and the Reader so neither can
 * buffer an unbounded body before its own output caps apply.
 *
 * - Bodyless responses (HEAD requests and 101/103/204/205/304 statuses) carry
 *   no body even when `Content-Length` describes the represented resource; they
 *   return empty bytes/text without tripping the ceiling.
 * - A declared `Content-Length` over the ceiling on a body-bearing response is
 *   refused before any byte is read; a streamed body is cut off (and its source
 *   cancelled) at the first chunk past the ceiling.
 * - Text decoding honours declared `charset=` parameters instead of silently
 *   rewriting non-UTF-8 text with U+FFFD replacement characters.
 */

export class ResponseTooLargeError extends Error {
  readonly ceiling: number
  constructor(ceiling: number) {
    super(`Response body exceeds the ${ceiling}-byte transport ceiling`)
    this.name = "ResponseTooLargeError"
    this.ceiling = ceiling
  }
}

export class UnsupportedCharsetError extends Error {
  readonly charset: string
  constructor(charset: string) {
    super(`Unsupported response charset: ${charset}`)
    this.name = "UnsupportedCharsetError"
    this.charset = charset
  }
}

export function isResponseTooLarge(error: unknown): error is ResponseTooLargeError {
  return error instanceof ResponseTooLargeError
}

export class InvalidEncodedBytesError extends Error {
  readonly encoding: string
  constructor(encoding: string) {
    super(`Response bytes are not valid ${encoding}`)
    this.name = "InvalidEncodedBytesError"
    this.encoding = encoding
  }
}

export function isUnsupportedCharset(error: unknown): error is UnsupportedCharsetError {
  return error instanceof UnsupportedCharsetError
}

export function isInvalidEncodedBytes(error: unknown): error is InvalidEncodedBytesError {
  return error instanceof InvalidEncodedBytesError
}

export const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304])

/** True when RFC 9110 forbids a response body (HEAD or null-body status). */
export function isBodylessResponse(res: Pick<Response, "status">, method?: string): boolean {
  if (method && method.toUpperCase() === "HEAD") return true
  return NULL_BODY_STATUSES.has(res.status)
}

function declaredLength(res: Response): number {
  const raw = res.headers?.get?.("content-length")
  if (!raw || !raw.trim()) return Number.NaN
  return Number(raw)
}

/** Extract the declared charset parameter from a Content-Type header, if any. */
export function parseContentTypeCharset(
  contentType: string | null | undefined
): string | undefined {
  if (!contentType) return undefined
  const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(contentType)
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3])?.trim()
  return raw || undefined
}

/** Sniff an HTML `<meta charset>` declaration from the leading ASCII bytes. */
function sniffHtmlMetaCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 2048)))
  // Match each `<meta ...>` tag and inspect real HTML attributes so `charset=`
  // inside unrelated `content="..."` prose (e.g. `<meta name="description">`)
  // is never mistaken for a document charset declaration.
  const metaTagRe = /<meta\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi
  const attrRe = /([a-z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = metaTagRe.exec(head)) !== null) {
    const attrs = new Map<string, string>()
    attrRe.lastIndex = 0
    let attrMatch: RegExpExecArray | null
    while ((attrMatch = attrRe.exec(tagMatch[1] ?? "")) !== null) {
      const name = attrMatch[1]?.toLowerCase()
      const value = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "").trim()
      if (name && !attrs.has(name)) attrs.set(name, value)
    }
    const directCharset = attrs.get("charset")
    if (directCharset) return directCharset
    if (attrs.get("http-equiv")?.toLowerCase() === "content-type") {
      const parsed = parseContentTypeCharset(attrs.get("content"))
      if (parsed) return parsed
    }
  }
  return undefined
}

/**
 * Base64 for the native bridges, whose messages are JSON.
 *
 * The built-in codec is used where the WebView has it (Safari 18.2, Chrome
 * 140): 64 MiB takes a few milliseconds there, against more than half a second
 * of blocked main thread for the string loop older engines need.
 */
export function encodeBytesBase64(bytes: Uint8Array): string {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64()
  let binary = ""
  const stride = 0x8000
  for (let i = 0; i < bytes.byteLength; i += stride) {
    binary += String.fromCharCode(...bytes.subarray(i, i + stride))
  }
  return btoa(binary)
}

/** The inverse of {@link encodeBytesBase64}. Throws on malformed input. */
export function decodeBase64Bytes(encoded: string): Uint8Array<ArrayBuffer> {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(encoded)
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export interface ReadBodyOptions {
  /** HTTP request method, so HEAD responses are recognized as bodyless. */
  method?: string
  /** Override Content-Type header when decoding text. */
  contentType?: string
  /** When true, invalid byte sequences throw TypeError instead of inserting U+FFFD. */
  fatal?: boolean
}

/**
 * Read a response body as raw bytes under `ceiling` decoded bytes.
 * Bodyless responses (HEAD, 204, 304, …) return an empty buffer without
 * consulting `Content-Length`. Streams are cancelled on the first chunk past
 * the ceiling; transports without a stream fall back to `arrayBuffer()` or
 * UTF-8 byte counting of `text()`.
 */
export async function readBytesBounded(
  res: Response,
  ceiling: number,
  options: Pick<ReadBodyOptions, "method"> = {}
): Promise<Uint8Array> {
  if (isBodylessResponse(res, options.method)) {
    const stream = (res as { body?: ReadableStream<Uint8Array> | null }).body
    await stream?.cancel?.().catch(() => {})
    return new Uint8Array(0)
  }
  const declared = declaredLength(res)
  if (Number.isFinite(declared) && declared > ceiling) throw new ResponseTooLargeError(ceiling)
  const stream = (res as { body?: ReadableStream<Uint8Array> | null }).body
  if (stream && typeof stream.getReader === "function") {
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > ceiling) {
        await reader.cancel().catch(() => {})
        throw new ResponseTooLargeError(ceiling)
      }
      chunks.push(value)
    }
    return concatChunks(chunks, received)
  }
  if (typeof (res as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === "function") {
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength > ceiling) throw new ResponseTooLargeError(ceiling)
    return bytes
  }
  const text = await res.text()
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength > ceiling) throw new ResponseTooLargeError(ceiling)
  return bytes
}

export interface DecodedTextBody {
  text: string
  /** Canonical WHATWG encoding label used to decode `bytes`. */
  encoding: string
  /** True when the encoding came from Content-Type or HTML meta rather than the UTF-8 default. */
  declared: boolean
}

/**
 * Decode `bytes` using the declared charset (or HTML `<meta charset>` when
 * applicable), defaulting to UTF-8. Throws {@link UnsupportedCharsetError} if
 * an explicit charset label is not supported by `TextDecoder`.
 */
export function decodeResponseBytes(
  bytes: Uint8Array,
  contentType: string | null | undefined,
  options: { fatal?: boolean; sniffHtmlMeta?: boolean } = {}
): DecodedTextBody {
  const headerCharset = parseContentTypeCharset(contentType)
  const metaCharset =
    !headerCharset && options.sniffHtmlMeta && /html/i.test(contentType ?? "")
      ? sniffHtmlMetaCharset(bytes)
      : undefined
  const requested = headerCharset ?? metaCharset
  const label = requested ?? "utf-8"
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(label, { fatal: options.fatal === true })
  } catch {
    throw new UnsupportedCharsetError(label)
  }
  let text: string
  try {
    text = decoder.decode(bytes)
  } catch {
    throw new InvalidEncodedBytesError(decoder.encoding)
  }
  return {
    text,
    encoding: decoder.encoding,
    declared: Boolean(requested),
  }
}

/**
 * Read a body as text under `ceiling` decoded bytes, honouring bodyless
 * responses and declared character encodings.
 */
export async function readBodyBounded(
  res: Response,
  ceiling: number,
  options: ReadBodyOptions = {}
): Promise<string> {
  if (isBodylessResponse(res, options.method)) {
    const stream = (res as { body?: ReadableStream<Uint8Array> | null }).body
    await stream?.cancel?.().catch(() => {})
    return ""
  }
  const bytes = await readBytesBounded(res, ceiling, options)
  const contentType = options.contentType ?? res.headers?.get?.("content-type") ?? ""
  return decodeResponseBytes(bytes, contentType, {
    fatal: options.fatal,
    sniffHtmlMeta: true,
  }).text
}

/**
 * Read at most `maxBytes` leading bytes of a response body as text without
 * throwing {@link ResponseTooLargeError}, cancelling the rest of the stream
 * once the prefix is collected. Used for bounded diagnostic / anti-bot /
 * auth-wall snippets on error responses that may exceed the snippet budget.
 */
export async function readBodyPrefixBounded(
  res: Response,
  maxBytes: number,
  options: ReadBodyOptions & { ceiling?: number } = {}
): Promise<string> {
  if (maxBytes <= 0 || isBodylessResponse(res, options.method)) {
    const stream = (res as { body?: ReadableStream<Uint8Array> | null }).body
    await stream?.cancel?.().catch(() => {})
    return ""
  }
  let bytes: Uint8Array
  const stream = (res as { body?: ReadableStream<Uint8Array> | null }).body
  if (stream && typeof stream.getReader === "function") {
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = maxBytes - received
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining))
        received += remaining
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      received += value.byteLength
    }
    bytes = concatChunks(chunks, received)
  } else {
    // On streamless Response objects, refuse to buffer an oversized body into
    // memory just to extract a small diagnostic prefix.
    const streamlessCeiling = options.ceiling ?? Math.max(maxBytes, 8 * 1024 * 1024)
    const declared = declaredLength(res)
    if (Number.isFinite(declared) && declared > streamlessCeiling) return ""
    if (typeof (res as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === "function") {
      const all = new Uint8Array(await res.arrayBuffer())
      bytes = all.byteLength > maxBytes ? all.subarray(0, maxBytes) : all
    } else {
      const encoded = new TextEncoder().encode(await res.text())
      bytes = encoded.byteLength > maxBytes ? encoded.subarray(0, maxBytes) : encoded
    }
  }
  const contentType = options.contentType ?? res.headers?.get?.("content-type") ?? ""
  try {
    return decodeResponseBytes(bytes, contentType, {
      fatal: false,
      sniffHtmlMeta: true,
    }).text
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
  }
}

/**
 * Wrap a response so every later `json()` / `text()` / stream read stops at
 * `ceiling` bytes. Bodyless statuses (204, 304, …) are returned unchanged
 * before checking `Content-Length`; oversized body-bearing responses throw
 * immediately on an oversized declared length.
 */
export function limitResponseBody(res: Response, ceiling: number, method?: string): Response {
  if (isBodylessResponse(res, method)) return res
  const declared = declaredLength(res)
  if (Number.isFinite(declared) && declared > ceiling) throw new ResponseTooLargeError(ceiling)
  const body = (res as { body?: ReadableStream<Uint8Array> | null }).body
  if (
    !body ||
    typeof body.pipeThrough !== "function" ||
    typeof TransformStream === "undefined" ||
    typeof Response === "undefined"
  ) {
    return res
  }
  let received = 0
  const limited = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > ceiling) controller.error(new ResponseTooLargeError(ceiling))
        else controller.enqueue(chunk)
      },
    })
  )
  const bounded = new Response(limited, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
  // `url` is read-only on a constructed Response; keep the transport's final
  // URL so redirect/origin checks downstream still see it.
  if (res.url) Object.defineProperty(bounded, "url", { value: res.url })
  return bounded
}
