import {
  searchWithSearchAPI,
  searchNewsWithSearchAPI,
  searchImagesWithSearchAPI,
  searchScholarWithSearchAPI,
  testSearchAPIConnection,
} from "./searchapi"

const fetchMock = jest.fn()
jest.mock("../proxy-search-fetch", () => ({
  ...jest.requireActual("../proxy-search-fetch"),
  searchApiFetch: (...a: unknown[]) => fetchMock(...a),
}))

function fakeResp(opts: { ok?: boolean; json?: unknown; text?: string }) {
  return {
    ok: opts.ok ?? true,
    status: opts.ok === false ? 401 : 200,
    json: () => Promise.resolve(opts.json ?? {}),
    text: () => Promise.resolve(opts.text ?? ""),
  }
}

beforeEach(() => {
  fetchMock.mockReset()
  jest.spyOn(console, "error").mockImplementation(() => {})
})

describe("searchWithSearchAPI", () => {
  it("requires apiKey", async () => {
    await expect(searchWithSearchAPI("q", "")).rejects.toThrow(/required/)
  })

  it("maps organic results", async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: {
          organic_results: [
            {
              position: 1,
              title: "T",
              link: "https://x.com",
              snippet: "s",
              source: "x",
            },
          ],
          search_information: { total_results: 100 },
        },
      })
    )
    const r = await searchWithSearchAPI("q", "k")
    expect(r.provider).toBe("searchapi")
    expect(r.totalResults).toBe(100)
  })

  it("uses news_results when engine is google_news", async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: {
          news_results: [
            {
              position: 1,
              title: "T",
              link: "https://x.com",
              snippet: "s",
              source: "x",
            },
          ],
        },
      })
    )
    const r = await searchWithSearchAPI("q", "k", { engine: "google_news" })
    expect(r.results).toHaveLength(1)
  })

  it("uses image_results when engine is google_images", async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: {
          image_results: [
            {
              position: 1,
              title: "img",
              link: "https://page.com",
              thumbnail: "thumb",
              original: "https://img.com",
            },
          ],
        },
      })
    )
    const r = await searchWithSearchAPI("q", "k", { engine: "google_images" })
    expect(r.images).toHaveLength(1)
  })

  it("prefers ai_overview > answer_box.answer > answer_box.snippet", async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: {
          ai_overview: { text: "ai" },
          answer_box: { type: "x", answer: "ans", snippet: "snip" },
        },
      })
    )
    expect((await searchWithSearchAPI("q", "k")).answer).toBe("ai")

    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: { answer_box: { type: "x", answer: "ans" } },
      })
    )
    expect((await searchWithSearchAPI("q", "k")).answer).toBe("ans")

    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: { answer_box: { type: "x", snippet: "snip" } },
      })
    )
    expect((await searchWithSearchAPI("q", "k")).answer).toBe("snip")
  })

  it("forwards parameters", async () => {
    fetchMock.mockResolvedValueOnce(fakeResp({ json: {} }))
    await searchWithSearchAPI("q", "k", {
      country: "us",
      language: "en",
      location: "Beijing",
      googleDomain: "google.com",
      recency: "month",
      page: 2,
    })
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toContain("gl=us")
    expect(url).toContain("hl=en")
    expect(url).toContain("location=Beijing")
    expect(url).toContain("google_domain=google.com")
    expect(url).toContain("safe=active")
    expect(url).toContain("time_period=last_month")
    expect(url).toContain("page=2")
  })

  it.each([
    ["off", false],
    ["moderate", true],
    ["strict", true],
  ] as const)("maps common safe search level %s", async (safeSearch, active) => {
    fetchMock.mockResolvedValueOnce(fakeResp({ json: {} }))
    await searchWithSearchAPI("q", "k", { safeSearch })
    const url = fetchMock.mock.calls[0][0] as string
    expect(url.includes("safe=active")).toBe(active)
  })

  it("throws on non-ok response", async () => {
    fetchMock.mockResolvedValueOnce(fakeResp({ ok: false, text: "bad" }))
    await expect(searchWithSearchAPI("q", "k")).rejects.toThrow(/SearchAPI/)
  })
})

describe("specialty wrappers", () => {
  it("searchNewsWithSearchAPI uses google_news engine", async () => {
    fetchMock.mockResolvedValueOnce(fakeResp({ json: { news_results: [] } }))
    await searchNewsWithSearchAPI("q", "k")
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toContain("engine=google_news")
  })

  it("searchImagesWithSearchAPI uses google_images engine", async () => {
    fetchMock.mockResolvedValueOnce(fakeResp({ json: { image_results: [] } }))
    await searchImagesWithSearchAPI("q", "k")
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toContain("engine=google_images")
  })

  it("searchScholarWithSearchAPI uses google_scholar engine", async () => {
    fetchMock.mockResolvedValueOnce(fakeResp({ json: {} }))
    await searchScholarWithSearchAPI("q", "k")
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toContain("engine=google_scholar")
  })

  it("reads SearchAPI google_images top-level images[], sends time_period instead of tbs, and omits num/page on non-Google engines", async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: {
          images: [
            {
              original: { link: "https://img.example/1.png", width: 800, height: 600 },
              thumbnail: "https://img.example/t.png",
              title: "Cat",
            },
          ],
        },
      })
    )
    const imgRes = await searchImagesWithSearchAPI("cat", "k", { recency: "week" })
    const imgUrl = fetchMock.mock.calls[0][0] as string
    expect(imgUrl).toContain("time_period=last_week")
    expect(imgUrl).not.toContain("tbs=")
    expect(imgRes.images).toEqual([
      {
        url: "https://img.example/1.png",
        thumbnailUrl: "https://img.example/t.png",
        title: "Cat",
        width: 800,
        height: 600,
      },
    ])

    fetchMock.mockResolvedValueOnce(
      fakeResp({
        json: {
          organic_results: [
            { position: 1, title: "A", link: "https://a.test", snippet: "a" },
            { position: 2, title: "B", link: "https://b.test", snippet: "b" },
            { position: 3, title: "C", link: "https://c.test", snippet: "c" },
          ],
        },
      })
    )
    const ddgRes = await searchWithSearchAPI("rust", "k", { engine: "duckduckgo", maxResults: 2 })
    const ddgUrl = fetchMock.mock.calls[1][0] as string
    expect(ddgUrl).not.toContain("num=")
    expect(ddgUrl).not.toContain("page=")
    expect(ddgRes.results).toHaveLength(2)
    expect(ddgRes.diagnostics?.degradedControls).toBeUndefined()
  })

  it("sends Bearer auth, explicit safe=off on Google, and omits Google-only params on non-Google engines", async () => {
    fetchMock.mockResolvedValueOnce(fakeResp({ json: {} }))
    await searchWithSearchAPI("q", "secret-sapi-key", { engine: "google", safeSearch: "off" })
    const [gUrl, gInit] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }]
    expect(gUrl).not.toContain("secret-sapi-key")
    expect(gUrl).toContain("safe=off")
    expect(gInit.headers.Authorization).toBe("Bearer secret-sapi-key")

    fetchMock.mockResolvedValueOnce(fakeResp({ json: {} }))
    const bingRes = await searchWithSearchAPI("q", "k", {
      engine: "bing",
      country: "us",
      language: "en",
      recency: "week",
      safeSearch: "moderate",
    })
    const bUrl = fetchMock.mock.calls[1][0] as string
    expect(bUrl).not.toContain("gl=")
    expect(bUrl).not.toContain("hl=")
    expect(bUrl).not.toContain("tbs=")
    expect(bUrl).not.toContain("safe=")
    expect(bingRes.diagnostics?.degradedControls).toEqual([
      "country",
      "language",
      "recency",
      "safeSearch",
    ])
  })
})

describe("testSearchAPIConnection", () => {
  it("returns true on success", async () => {
    fetchMock.mockResolvedValueOnce(fakeResp({ json: {} }))
    expect(await testSearchAPIConnection("k")).toBe(true)
  })

  it("returns false on error", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network"))
    expect(await testSearchAPIConnection("k")).toBe(false)
  })
})
