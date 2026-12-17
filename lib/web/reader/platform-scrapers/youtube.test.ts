import {
  decodeEntities,
  extractJsonAfter,
  extractVideoId,
  parseTimedText,
  readYouTube,
  scrapeYouTube,
} from "./youtube"

function res(body: string, opts: { ok?: boolean; status?: number } = {}): Response {
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: { get: () => "text/html" },
    text: async () => body,
  } as unknown as Response
}

describe("extractVideoId", () => {
  it("handles watch, youtu.be, shorts, embed and live URLs and rejects spoofed hosts or injected ids", () => {
    expect(extractVideoId("https://www.youtube.com/watch?v=abc123")).toBe("abc123")
    expect(extractVideoId("https://youtu.be/abc123")).toBe("abc123")
    expect(extractVideoId("https://www.youtube.com/shorts/abc123")).toBe("abc123")
    expect(extractVideoId("https://www.youtube.com/embed/abc123")).toBe("abc123")
    expect(extractVideoId("https://www.youtube.com/live/abc123")).toBe("abc123")
    expect(extractVideoId("https://evilyoutu.be/abc123")).toBeNull()
    expect(extractVideoId("https://www.youtube.com/watch?v=abc%26evil=1")).toBeNull()
  })

  it("returns null for a non-video URL", () => {
    expect(extractVideoId("https://www.youtube.com/feed/subscriptions")).toBeNull()
    expect(extractVideoId("not a url")).toBeNull()
  })
})

describe("extractJsonAfter", () => {
  it("extracts the first balanced object after the marker", () => {
    expect(extractJsonAfter('var foo = {"a":{"b":1}}; var x = 2', "foo")).toBe('{"a":{"b":1}}')
  })

  it("respects braces inside string literals", () => {
    expect(extractJsonAfter('foo = {"s":"}{"} ;', "foo")).toBe('{"s":"}{"}')
  })

  it("returns null when the marker or object is absent", () => {
    expect(extractJsonAfter("no marker here", "foo")).toBeNull()
    expect(extractJsonAfter("foo = not-an-object", "foo")).toBeNull()
  })
})

describe("decodeEntities", () => {
  it("decodes named, decimal and hex entities safely including case-insensitive & out-of-range code points", () => {
    expect(decodeEntities("a &AMP; b &lt; c &#39;d&#39; &#x41;")).toBe("a & b < c 'd' A")
    expect(decodeEntities("safe &#99999999; &#x110000; text")).toBe(
      "safe &#99999999; &#x110000; text"
    )
  })
})

describe("parseTimedText", () => {
  it("joins <text> nodes and decodes entities", () => {
    const xml = '<text start="0">a &amp;amp; b</text><text start="1">c</text>'
    expect(parseTimedText(xml)).toBe("a & b c")
  })
})

describe("scrapeYouTube", () => {
  const player = {
    videoDetails: { title: "Vid", shortDescription: "the description", author: "Chan" },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: "https://www.youtube.com/api/timedtext?v=abc", languageCode: "en" },
        ],
      },
    },
  }
  const watchHtml = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script></html>`

  it("assembles title + description + transcript", async () => {
    const fetchImpl = jest.fn(async (url: string) =>
      url.includes("/watch") ? res(watchHtml) : res("<text>hello there</text>")
    )
    const r = await scrapeYouTube(
      "https://www.youtube.com/watch?v=abc",
      fetchImpl as unknown as typeof fetch
    )
    expect(r?.source).toBe("youtube")
    expect(r?.title).toBe("Vid")
    expect(r?.markdown).toContain("# Vid")
    expect(r?.markdown).toContain("the description")
    expect(r?.markdown).toContain("hello there")
  })

  it("still returns title + description when captions are missing", async () => {
    const noCaps = { videoDetails: { title: "V", shortDescription: "d" } }
    const html = `<html><script>ytInitialPlayerResponse = ${JSON.stringify(noCaps)};</script></html>`
    const fetchImpl = jest.fn(async () => res(html))
    const r = await scrapeYouTube("https://youtu.be/abc", fetchImpl as unknown as typeof fetch)
    expect(r?.markdown).toContain("# V")
    expect(r?.markdown).not.toContain("Transcript")
  })

  it("returns null when no player response is present", async () => {
    const fetchImpl = jest.fn(async () => res("<html>nothing</html>"))
    expect(
      await scrapeYouTube("https://youtu.be/abc", fetchImpl as unknown as typeof fetch)
    ).toBeNull()
  })

  it("keeps transcripts over 40,000 chars intact for unified pagination and enforces byteCeiling", async () => {
    const longTranscript = "word ".repeat(11_000).trim()
    const fetchImpl = jest.fn(async (url: string) =>
      url.includes("/watch") ? res(watchHtml) : res(`<text>${longTranscript}</text>`)
    )
    const full = await readYouTube(
      "https://www.youtube.com/watch?v=abc",
      fetchImpl as unknown as typeof fetch
    )
    expect(full.ok).toBe(true)
    if (full.ok) {
      expect(full.result.markdown.length).toBeGreaterThan(50_000)
      expect(full.result.markdown).toContain(longTranscript.slice(-40))
    }

    const capped = await readYouTube(
      "https://www.youtube.com/watch?v=abc",
      fetchImpl as unknown as typeof fetch,
      undefined,
      24
    )
    expect(capped).toMatchObject({ ok: false, reason: "too-large" })
  })

  it("preserves HTTP failures such as 429 instead of collapsing to empty", async () => {
    const fetchImpl = jest.fn(async () => res("rate limited", { ok: false, status: 429 }))
    expect(
      await readYouTube("https://www.youtube.com/watch?v=abc", fetchImpl as unknown as typeof fetch)
    ).toMatchObject({
      ok: false,
      reason: "http-error",
      status: 429,
      statusSource: "origin",
    })
  })

  it("refuses to fetch caption tracks pointing to non-YouTube, credentialed, or private addresses", async () => {
    const evilUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "https://attacker.example/steal",
      "https://user:pass@www.youtube.com/api/timedtext?v=abc",
    ]
    for (const baseUrl of evilUrls) {
      const evilPlayer = {
        videoDetails: { title: "Safe Title", shortDescription: "desc" },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [{ baseUrl, languageCode: "en" }],
          },
        },
      }
      const html = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(evilPlayer)};</script></html>`
      const fetchImpl = jest.fn(async () => res(html))
      const out = await readYouTube(
        "https://www.youtube.com/watch?v=abc",
        fetchImpl as unknown as typeof fetch
      )
      expect(out.ok).toBe(true)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it("does not report synthetic &hl=en as a redirect on normal watch URLs, while canonicalizing youtu.be", async () => {
    const fetchImpl = jest.fn(
      async (url: string) => Object.assign(res(watchHtml), { url }) as unknown as Response
    )
    const watchOut = await readYouTube(
      "https://www.youtube.com/watch?v=abc",
      fetchImpl as unknown as typeof fetch
    )
    expect(watchOut.ok).toBe(true)
    if (watchOut.ok) expect(watchOut.finalUrl).toBeUndefined()

    const shortOut = await readYouTube("https://youtu.be/abc", fetchImpl as unknown as typeof fetch)
    expect(shortOut.ok).toBe(true)
    if (shortOut.ok) expect(shortOut.finalUrl).toBe("https://www.youtube.com/watch?v=abc")
  })

  it("returns null when the URL has no video id", async () => {
    const fetchImpl = jest.fn(async () => res(watchHtml))
    expect(
      await scrapeYouTube("https://www.youtube.com/feed", fetchImpl as unknown as typeof fetch)
    ).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
