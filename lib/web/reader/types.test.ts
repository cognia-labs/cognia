import { readBoundedPlatformText, safeHostname, sameNormalizedUrl } from "./types"

describe("safeHostname", () => {
  it("lower-cases the hostname of a valid URL", () => {
    expect(safeHostname("https://Example.COM/path")).toBe("example.com")
  })

  it("returns null for a malformed URL", () => {
    expect(safeHostname("not a url")).toBeNull()
    expect(safeHostname("")).toBeNull()
  })
})

describe("sameNormalizedUrl", () => {
  it("treats trailing-slash and fragment canonicalization as identical", () => {
    expect(sameNormalizedUrl("https://example.com", "https://example.com/")).toBe(true)
    expect(sameNormalizedUrl("https://example.com/a#top", "https://example.com/a")).toBe(true)
    expect(sameNormalizedUrl("https://example.com/a", "https://example.com/b")).toBe(false)
  })
})

describe("readBoundedPlatformText", () => {
  it("follows public redirects hop-by-hop and blocks redirects to private or opaque targets", async () => {
    const blockedFetch = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => ({
      ok: false,
      status: 302,
      headers: {
        get: (k: string) => (k.toLowerCase() === "location" ? "http://169.254.169.254/meta" : null),
      },
      body: { cancel: jest.fn(async () => {}) },
    }))
    const blocked = await readBoundedPlatformText(
      "https://www.youtube.com/watch?v=abc",
      blockedFetch as unknown as typeof fetch,
      { statusSource: "origin", label: "YouTube" }
    )
    expect(blocked).toMatchObject({ ok: false, reason: "blocked" })
    expect(blockedFetch).toHaveBeenCalledTimes(1)
    expect(blockedFetch.mock.calls[0][1]).toMatchObject({ redirect: "manual" })

    const opaqueFetch = jest.fn(async () => ({
      type: "opaqueredirect",
      ok: false,
      status: 0,
      headers: { get: () => null },
      body: { cancel: jest.fn(async () => {}) },
    }))
    expect(
      await readBoundedPlatformText(
        "https://mp.weixin.qq.com/s/abc",
        opaqueFetch as unknown as typeof fetch,
        { statusSource: "origin", label: "WeChat" }
      )
    ).toMatchObject({ ok: false, reason: "blocked" })
  })

  it("keeps the leading diagnostic snippet even when an HTTP 403 error page exceeds 8 KiB", async () => {
    const largeChallenge = `<html><title>Just a moment...</title>${"x".repeat(16_384)}</html>`
    const fetchImpl = jest.fn(
      async () =>
        new Response(largeChallenge, {
          status: 403,
          headers: { "content-type": "text/html", "content-length": String(largeChallenge.length) },
        })
    )
    const out = await readBoundedPlatformText(
      "https://www.youtube.com/watch?v=bot403",
      fetchImpl as unknown as typeof fetch,
      { statusSource: "origin", label: "YouTube" }
    )
    expect(out).toMatchObject({ ok: false, reason: "http-error", status: 403 })
    expect(out.ok === false ? out.bodySnippet : "").toContain("Just a moment")
  })

  it("classifies unsupported charsets as unsupported-content instead of network", async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response("hello", {
          status: 200,
          headers: { "content-type": "text/html; charset=x-not-a-real-charset" },
        })
    )
    expect(
      await readBoundedPlatformText(
        "https://mp.weixin.qq.com/s/badcharset",
        fetchImpl as unknown as typeof fetch,
        { statusSource: "origin", label: "WeChat" }
      )
    ).toMatchObject({ ok: false, reason: "unsupported-content", status: 200 })
  })

  it("blocks credentialed redirect targets, strips custom credential headers cross-origin, and propagates error-snippet timeouts", async () => {
    const credFetch = jest.fn(async () => ({
      ok: false,
      status: 302,
      headers: {
        get: (k: string) =>
          k.toLowerCase() === "location" ? "https://user:secret@other.example/page" : null,
      },
      body: { cancel: jest.fn(async () => {}) },
    }))
    expect(
      await readBoundedPlatformText(
        "https://mp.weixin.qq.com/s/cred",
        credFetch as unknown as typeof fetch,
        { statusSource: "origin", label: "WeChat" }
      )
    ).toMatchObject({ ok: false, reason: "blocked" })

    const seenHeaders: Array<Record<string, string> | undefined> = []
    const crossFetch = jest.fn(async (u: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders.push(init?.headers as Record<string, string> | undefined)
      if (String(u).includes("origin.example")) {
        return {
          ok: false,
          status: 302,
          headers: {
            get: (k: string) =>
              k.toLowerCase() === "location" ? "https://other.example/ok" : null,
          },
          body: { cancel: jest.fn(async () => {}) },
        }
      }
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } })
    })
    await readBoundedPlatformText(
      "https://origin.example/start",
      crossFetch as unknown as typeof fetch,
      {
        headers: {
          "X-Api-Key": "secret",
          "X-Auth-Token": "tok",
          Referer: "https://origin.example/from",
          Accept: "text/html",
        },
        statusSource: "origin",
        label: "Site",
      }
    )
    expect(seenHeaders[1]).toEqual({ Accept: "text/html" })

    const slowErrFetch = jest.fn(async () => ({
      ok: false,
      status: 403,
      headers: new Headers({ "content-type": "text/html" }),
      arrayBuffer: async () => {
        throw new DOMException("Timed out reading error snippet", "TimeoutError")
      },
    }))
    expect(
      await readBoundedPlatformText(
        "https://mp.weixin.qq.com/s/slow403",
        slowErrFetch as unknown as typeof fetch,
        { statusSource: "origin", label: "WeChat" }
      )
    ).toMatchObject({ ok: false, reason: "timeout", status: 403 })
  })
})
