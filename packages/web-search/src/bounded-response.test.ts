import {
  decodeResponseBytes,
  encodeBytesBase64,
  InvalidEncodedBytesError,
  isBodylessResponse,
  isInvalidEncodedBytes,
  isResponseTooLarge,
  isUnsupportedCharset,
  limitResponseBody,
  parseContentTypeCharset,
  readBodyBounded,
  readBytesBounded,
  ResponseTooLargeError,
  UnsupportedCharsetError,
} from "./bounded-response"

function streamed(chunks: Array<string | Uint8Array>, init: ResponseInit = {}): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk)
      }
      controller.close()
    },
  })
  return new Response(stream, init)
}

describe("readBodyBounded", () => {
  it("returns a body within the ceiling", async () => {
    await expect(readBodyBounded(streamed(["ab", "cd"]), 4)).resolves.toBe("abcd")
  })

  it("refuses a declared length over the ceiling before reading", async () => {
    const res = new Response("x", { headers: { "content-length": "100" } })
    await expect(readBodyBounded(res, 10)).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it("stops a streamed body at the first chunk past the ceiling", async () => {
    const error = await readBodyBounded(streamed(["abc", "def"]), 4).catch((e: unknown) => e)
    expect(isResponseTooLarge(error)).toBe(true)
  })

  it("checks UTF-8 byte size rather than UTF-16 length when the transport exposes no stream", async () => {
    const ascii = {
      status: 200,
      headers: new Headers(),
      text: async () => "x".repeat(11),
    } as unknown as Response
    await expect(readBodyBounded(ascii, 10)).rejects.toThrow(/ceiling/)

    // 4 Chinese characters = 4 UTF-16 code units, but 12 UTF-8 bytes (> 10 byte ceiling).
    const cjk = {
      status: 200,
      headers: new Headers(),
      text: async () => "你好世界",
    } as unknown as Response
    await expect(readBodyBounded(cjk, 10)).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it("does not treat HEAD or 304 Content-Length as an oversized body", async () => {
    const head = new Response(null, {
      status: 200,
      headers: { "content-length": "999999999" },
    })
    await expect(readBodyBounded(head, 10, { method: "HEAD" })).resolves.toBe("")
    await expect(readBytesBounded(head, 10, { method: "HEAD" })).resolves.toEqual(new Uint8Array(0))

    const notModified = new Response(null, {
      status: 304,
      headers: { "content-length": "999999999" },
    })
    await expect(readBodyBounded(notModified, 10)).resolves.toBe("")
    expect(isBodylessResponse(notModified)).toBe(true)
    expect(isBodylessResponse(head, "HEAD")).toBe(true)
  })

  it("honours declared non-UTF-8 charsets like ISO-8859-1", async () => {
    // "café" in ISO-8859-1 / Windows-1252: 0x63 0x61 0x66 0xe9
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9])
    const res = streamed([latin1], {
      headers: { "content-type": "text/plain; charset=iso-8859-1" },
    })
    await expect(readBodyBounded(res, 100)).resolves.toBe("café")
    expect(parseContentTypeCharset('text/plain; charset="iso-8859-1"')).toBe("iso-8859-1")
  })

  it("throws UnsupportedCharsetError for unknown charsets", async () => {
    const res = streamed([new Uint8Array([0x61])], {
      headers: { "content-type": "text/plain; charset=x-not-a-real-charset" },
    })
    const err = await readBodyBounded(res, 100).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(UnsupportedCharsetError)
    expect(isUnsupportedCharset(err)).toBe(true)
  })

  it("encodes binary bytes losslessly as base64 and supports fatal UTF-8 checks", () => {
    const raw = new Uint8Array([0x00, 0xff, 0x80, 0x41])
    expect(encodeBytesBase64(raw)).toBe("AP+AQQ==")
    let thrown: unknown
    try {
      decodeResponseBytes(raw, "text/plain", { fatal: true })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(InvalidEncodedBytesError)
    expect(isInvalidEncodedBytes(thrown)).toBe(true)
  })
})

describe("limitResponseBody", () => {
  it("passes small bodies through with status, headers and url", async () => {
    const res = streamed(['{"a":1}'], { status: 201, headers: { "x-k": "v" } })
    Object.defineProperty(res, "url", { value: "https://s.example/search" })
    const limited = limitResponseBody(res, 100)
    expect(limited.status).toBe(201)
    expect(limited.headers.get("x-k")).toBe("v")
    expect(limited.url).toBe("https://s.example/search")
    await expect(limited.json()).resolves.toEqual({ a: 1 })
  })

  it("makes json() fail once the body passes the ceiling", async () => {
    const limited = limitResponseBody(streamed(['{"a":"', "x".repeat(20), '"}']), 10)
    await expect(limited.json()).rejects.toThrow(/ceiling/)
  })

  it("refuses an oversized declared length immediately on body-bearing responses", () => {
    const res = new Response("x", { headers: { "content-length": "9999" } })
    expect(() => limitResponseBody(res, 10)).toThrow(ResponseTooLargeError)
  })

  it("leaves bodiless doubles, HEAD, and 304 responses unchanged even with large Content-Length", () => {
    const fake = { status: 200, headers: new Headers() } as unknown as Response
    expect(limitResponseBody(fake, 10)).toBe(fake)
    const empty = new Response(null, { status: 204 })
    expect(limitResponseBody(empty, 10)).toBe(empty)
    const notModified = new Response(null, {
      status: 304,
      headers: { "content-length": "99999999" },
    })
    expect(limitResponseBody(notModified, 10)).toBe(notModified)
    const head = new Response(null, {
      status: 200,
      headers: { "content-length": "99999999" },
    })
    expect(limitResponseBody(head, 10, "HEAD")).toBe(head)
  })
})
