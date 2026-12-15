/** Build a response scrubber scoped to the credentials used for this request.
 * Keep credential resolution local to the transport. This helper never reads
 * or persists credentials and does not modify the original request.
 */
export function createCredentialEchoMask(values: Iterable<string>) {
  const secrets = new Set([...values].filter(Boolean))
  // A server may echo a credential in response headers, data or an error URL.
  // Match the transport encodings too; the native gateway returns JSON as text.
  const hidden = [
    ...new Set(
      [...secrets].flatMap((secret) => {
        const json = JSON.stringify(secret).slice(1, -1)
        const base64 = btoa(
          Array.from(new TextEncoder().encode(secret), (byte) => String.fromCharCode(byte)).join("")
        )
        return [
          secret,
          json,
          json.replaceAll("/", "\\/"),
          secret
            .split("")
            .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
            .join(""),
          encodeURIComponent(secret),
          encodeURI(secret),
          new URLSearchParams({ v: secret }).toString().slice(2),
          base64,
          base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
        ]
      })
    ),
  ].sort((a, b) => b.length - a.length)
  const createPattern = (values: string[]) =>
    new RegExp(
      values
        .map((secret) =>
          secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(
            /%([0-9a-f]{2})/gi,
            (_match, hex: string) =>
              `%${hex
                .split("")
                .map((char) =>
                  /[a-f]/i.test(char) ? `[${char.toUpperCase()}${char.toLowerCase()}]` : char
                )
                .join("")}`
          )
        )
        .join("|"),
      "g"
    )
  const pattern = hidden.length ? createPattern(hidden) : undefined
  const binaryNeedles = hidden.map((secret) => new TextEncoder().encode(secret))
  const hideJson = (value: unknown): unknown => {
    if (typeof value === "string") return hideText(value)
    if (Array.isArray(value)) return value.map(hideJson)
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [hideText(key), hideJson(entry)])
      )
    }
    return value
  }
  const hideText = (text: string): string => {
    if (!pattern) return text
    let parsed: unknown
    if (/^\s*[{[\"]/.test(text)) {
      try {
        parsed = JSON.parse(text)
      } catch {
        /* Non-JSON response text. */
      }
    }
    if (typeof parsed === "string" || (parsed !== null && typeof parsed === "object")) {
      const cleaned = JSON.stringify(hideJson(parsed))
      if (cleaned !== JSON.stringify(parsed)) return cleaned
    }
    return text.replace(pattern, "[REDACTED]")
  }
  const hideBytes = (bytes: Uint8Array): Uint8Array => {
    const first = bytes.find((byte) => ![9, 10, 11, 12, 13, 32].includes(byte))
    if (first === 123 || first === 91 || first === 34) {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        const cleaned = hideText(text)
        if (cleaned !== text) return new TextEncoder().encode(cleaned)
      } catch {
        // Invalid UTF-8 is scanned as bytes below, without converting the body
        // to a per-byte string or corrupting unrelated binary content.
      }
    }
    const matches: Array<{ start: number; end: number }> = []
    for (const needle of binaryNeedles) {
      for (
        let start = bytes.indexOf(needle[0]!);
        start !== -1;
        start = bytes.indexOf(needle[0]!, start + 1)
      ) {
        if (start + needle.length > bytes.length) break
        let matched = true
        for (let offset = 1; offset < needle.length; offset++) {
          const actual = bytes[start + offset]!
          const expected = needle[offset]!
          // Percent-encoded hex digits are case insensitive, just as in text.
          const hex = needle[offset - 1] === 37 || (offset > 1 && needle[offset - 2] === 37)
          if (
            actual !== expected &&
            !(
              hex &&
              (actual | 32) === (expected | 32) &&
              (expected | 32) >= 97 &&
              (expected | 32) <= 102
            )
          ) {
            matched = false
            break
          }
        }
        if (matched) matches.push({ start, end: start + needle.length })
      }
    }
    if (!matches.length) return bytes
    matches.sort((a, b) => a.start - b.start || b.end - a.end)
    const replacement = new TextEncoder().encode("[REDACTED]")
    const chunks: Uint8Array[] = []
    let cursor = 0
    for (const match of matches) {
      if (match.start < cursor) continue
      chunks.push(bytes.subarray(cursor, match.start), replacement)
      cursor = match.end
    }
    chunks.push(bytes.subarray(cursor))
    const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      result.set(chunk, offset)
      offset += chunk.length
    }
    return result
  }
  const hideResponse = async (value: unknown): Promise<unknown> => {
    if (typeof value === "string") return hideText(value)
    if (value instanceof ArrayBuffer) return hideBytes(new Uint8Array(value)).buffer
    if (typeof Blob !== "undefined" && value instanceof Blob) {
      return new Blob(
        [hideBytes(new Uint8Array(await value.arrayBuffer())) as Uint8Array<ArrayBuffer>],
        { type: hideText(value.type) }
      )
    }
    if (Array.isArray(value)) return Promise.all(value.map(hideResponse))
    if (value && typeof value === "object") {
      return Object.fromEntries(
        await Promise.all(
          Object.entries(value).map(async ([key, entry]) => [
            hideText(key),
            await hideResponse(entry),
          ])
        )
      )
    }
    return value
  }
  const hideError = (error: unknown, seen = new WeakMap<object, unknown>()): unknown => {
    if (typeof error === "string") return hideText(error)
    if (!error || typeof error !== "object") return error
    if (seen.has(error)) return seen.get(error)
    // Retain prototypes and transport metadata (name/code/requestId), including
    // DOMException's native accessors, while replacing only private text.
    if (
      error instanceof Error ||
      (typeof DOMException !== "undefined" && error instanceof DOMException)
    ) {
      const clean = Object.create(Object.getPrototypeOf(error))
      seen.set(error, clean)
      // Build the scrubbed descriptors before defining any property: source
      // errors may be frozen and carry non-configurable message/cause fields.
      const descriptors: Record<string, PropertyDescriptor> = {
        ...Object.getOwnPropertyDescriptors(error),
      }
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (
          "value" in descriptor &&
          !["message", "stack", "cause", "name", "details"].includes(key)
        )
          descriptor.value = hideError(descriptor.value, seen)
      }
      descriptors.name = { value: hideText(error.name), configurable: true }
      if ("code" in error)
        descriptors.code = { value: hideError(error.code, seen), configurable: true }
      descriptors.message = { value: hideText(error.message), configurable: true }
      if (error.stack) descriptors.stack = { value: hideText(error.stack), configurable: true }
      if ("cause" in error)
        descriptors.cause = { value: hideError(error.cause, seen), configurable: true }
      if ("details" in error)
        descriptors.details = {
          value: hideError(error.details, seen),
          configurable: true,
          enumerable: true,
        }
      Object.defineProperties(clean, descriptors)
      return clean
    }
    const clean = Array.isArray(error) ? [] : Object.create(Object.getPrototypeOf(error))
    seen.set(error, clean)
    for (const [key, entry] of Object.entries(error)) {
      Object.defineProperty(clean, hideText(key), {
        value: hideError(entry, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return clean
  }
  return {
    hideText,
    hideError,
    async dispatch<T>(send: () => Promise<T>): Promise<T> {
      if (!hidden.length) return send()
      try {
        return (await hideResponse(await send())) as T
      } catch (error) {
        throw hideError(error)
      }
    },
  }
}
