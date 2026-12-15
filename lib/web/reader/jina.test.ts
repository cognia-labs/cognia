import { fetchViaJina, parseJinaBody, readViaJina } from "./jina"

function res(body: string, opts: { ok?: boolean; status?: number } = {}): Response {
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: { get: () => null },
    text: async () => body,
  } as unknown as Response
}

describe("parseJinaBody", () => {
  it("splits the Jina header into title + markdown and reports redirected URL Source as finalUrl", () => {
    const body =
      "Title: Hello World\nURL Source: https://x.test/final\nMarkdown Content:\n# Hello\n\nBody"
    const r = parseJinaBody(body, "https://x.test/old")
    expect(r.title).toBe("Hello World")
    expect(r.markdown).toBe("# Hello\n\nBody")
    expect(r.source).toBe("jina")
    expect(r.url).toBe("https://x.test/old")
    expect(r.finalUrl).toBe("https://x.test/final")

    const same = parseJinaBody(
      "Title: Same\nURL Source: https://x.test/\nMarkdown Content:\nBody",
      "https://x.test"
    )
    expect(same.finalUrl).toBeUndefined()
  })

  it("treats the whole payload as markdown when markers are absent", () => {
    const r = parseJinaBody("# Just markdown", "u")
    expect(r.markdown).toBe("# Just markdown")
    expect(r.title).toBeUndefined()
  })

  it("ignores URL Source and Title lines inside markdown body and rejects unsafe URL Source headers (F17)", () => {
    // Missing URL Source header: body text mentioning URL Source must NOT become finalUrl.
    const spoofedBody = parseJinaBody(
      "Title: Real Page\nMarkdown Content:\n# Article\nURL Source: https://attacker.example/phish",
      "https://x.test/article"
    )
    expect(spoofedBody.title).toBe("Real Page")
    expect(spoofedBody.finalUrl).toBeUndefined()
    expect(spoofedBody.markdown).toContain("URL Source: https://attacker.example/phish")

    // Raw markdown without Jina header: neither Title nor URL Source in body is trusted.
    const rawMarkdown = parseJinaBody(
      "# Untrusted Page\nTitle: Spoofed\nURL Source: https://attacker.example/raw\nMarkdown Content:\nBody",
      "https://x.test/raw"
    )
    expect(rawMarkdown.title).toBeUndefined()
    expect(rawMarkdown.finalUrl).toBeUndefined()

    // Private/loopback or credentialed URL Source in header must be refused.
    const privateHeader = parseJinaBody(
      "Title: Internal\nURL Source: http://127.0.0.1/latest/meta-data\nMarkdown Content:\nBody",
      "https://x.test/a"
    )
    expect(privateHeader.finalUrl).toBeUndefined()

    const credentialedHeader = parseJinaBody(
      "Title: Creds\nURL Source: https://user:secret@x.test/final\nMarkdown Content:\nBody",
      "https://x.test/a"
    )
    expect(credentialedHeader.finalUrl).toBeUndefined()
  })
})

describe("fetchViaJina", () => {
  it("fetches r.jina.ai and parses the body", async () => {
    const fetchImpl = jest.fn(async () => res("Title: T\nMarkdown Content:\nHi"))
    const r = await fetchViaJina("https://x.test/a", fetchImpl as unknown as typeof fetch)
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://r.jina.ai/https://x.test/a",
      expect.objectContaining({ method: "GET" })
    )
    expect(r?.markdown).toBe("Hi")
    expect(r?.title).toBe("T")
  })

  it("returns null on a non-ok response", async () => {
    const fetchImpl = jest.fn(async () => res("x", { ok: false, status: 500 }))
    expect(await fetchViaJina("u", fetchImpl as unknown as typeof fetch)).toBeNull()
  })

  it("returns null when the fetch throws", async () => {
    const fetchImpl = jest.fn(async () => {
      throw new Error("net")
    })
    expect(await fetchViaJina("u", fetchImpl as unknown as typeof fetch)).toBeNull()
  })

  it("returns null on an empty body", async () => {
    const fetchImpl = jest.fn(async () => res("   "))
    expect(await fetchViaJina("u", fetchImpl as unknown as typeof fetch)).toBeNull()
  })
})

describe("readViaJina", () => {
  it("reports the reader-service status on success", async () => {
    const fetchImpl = jest.fn(async () => res("Title: T\nMarkdown Content:\nHi"))
    expect(await readViaJina("https://x.test/a", fetchImpl as unknown as typeof fetch)).toEqual({
      ok: true,
      status: 200,
      result: { markdown: "Hi", title: "T", source: "jina", url: "https://x.test/a" },
    })
  })

  it("keeps the failing status instead of collapsing to null", async () => {
    const fetchImpl = jest.fn(async () => res("x", { ok: false, status: 429 }))
    expect(await readViaJina("u", fetchImpl as unknown as typeof fetch)).toEqual({
      ok: false,
      status: 429,
      error: "Jina Reader returned 429",
    })
  })

  it("lets a caller abort propagate", async () => {
    const c = new AbortController()
    c.abort()
    const fetchImpl = jest.fn(async () => {
      throw new DOMException("Aborted", "AbortError")
    })
    await expect(readViaJina("u", fetchImpl as unknown as typeof fetch, c.signal)).rejects.toThrow()
  })

  it("treats metadata-only Jina responses as empty_content instead of success", async () => {
    const metadataOnly = "Title: Empty Page\nURL Source: https://x.test/a\nMarkdown Content:\n   "
    const fetchImpl = jest.fn(async () => res(metadataOnly))
    expect(await readViaJina("https://x.test/a", fetchImpl as unknown as typeof fetch)).toEqual({
      ok: false,
      status: 200,
      error: "empty_content",
    })
    expect(await fetchViaJina("https://x.test/a", fetchImpl as unknown as typeof fetch)).toBeNull()

    // Header-only Jina response without a Markdown Content marker is also empty.
    const noMarkerMeta =
      "Title: Error Page\nURL Source: https://x.test/a\nWarning: Target URL returned error 403"
    const fetchNoMarker = jest.fn(async () => res(noMarkerMeta))
    expect(await readViaJina("https://x.test/a", fetchNoMarker as unknown as typeof fetch)).toEqual(
      {
        ok: false,
        status: 200,
        error: "empty_content",
      }
    )
  })

  it("blocks Jina redirects to private or credentialed targets and cancels non-2xx bodies", async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: false,
      status: 302,
      headers: {
        get: (k: string) => (k.toLowerCase() === "location" ? "http://127.0.0.1/secret" : null),
      },
      body: { cancel: jest.fn(async () => {}) },
    }))
    const out = await readViaJina("https://x.test/a", fetchImpl as unknown as typeof fetch)
    expect(out.ok).toBe(false)
    expect(out.ok === false ? out.error : "").toContain("blocked_redirect")
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const cancel = jest.fn(async () => {})
    const errFetch = jest.fn(async () => ({
      ok: false,
      status: 503,
      headers: { get: () => null },
      body: { cancel },
    }))
    expect(await readViaJina("https://x.test/a", errFetch as unknown as typeof fetch)).toEqual({
      ok: false,
      status: 503,
      error: "Jina Reader returned 503",
    })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("reports a network failure without a status", async () => {
    const fetchImpl = jest.fn(async () => {
      throw new Error("net down")
    })
    expect(await readViaJina("u", fetchImpl as unknown as typeof fetch)).toEqual({
      ok: false,
      error: "net down",
    })
  })
})
