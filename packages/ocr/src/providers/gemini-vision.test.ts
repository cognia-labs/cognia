import { buildGeminiVisionProvider, geminiVisionExtract } from "./gemini-vision"
import type { OcrInput, OcrProviderContext } from "../types"

function makeFetch(resp: { status: number; body: unknown }) {
  return jest.fn(async () => {
    return new Response(typeof resp.body === "string" ? resp.body : JSON.stringify(resp.body), {
      status: resp.status,
    })
  }) as unknown as typeof fetch
}

function makeCtx(overrides: Partial<OcrProviderContext> = {}): OcrProviderContext {
  return {
    credentials: overrides.credentials ?? {
      secrets: {},
      getMainProviderConnection: async () => ({ apiKey: "gem-test" }),
    },
    config: overrides.config ?? {},
    platform: overrides.platform ?? "web",
    signal: overrides.signal,
  }
}

const input: OcrInput = {
  source: { kind: "data-url", dataUrl: "data:image/png;base64,YWJj", mimeType: "image/png" },
  languages: ["en"],
}

describe("buildGeminiVisionProvider", () => {
  it("declares vision metadata + main-key reuse", () => {
    const p = buildGeminiVisionProvider()
    expect(p.id).toBe("gemini-vision")
    expect(p.category).toBe("llm-vision")
    expect(p.reusesMainProviderKey).toBe(true)
    expect(p.credentialKeys).toEqual([])
  })
})

describe("geminiVisionExtract — success", () => {
  it("returns Markdown joined from candidate parts", async () => {
    const fetchImpl = makeFetch({
      status: 200,
      body: {
        candidates: [{ content: { parts: [{ text: "# Hello" }, { text: "\nworld" }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
      },
    })
    const result = await geminiVisionExtract(input, makeCtx(), fetchImpl)
    expect(result.pages[0]!.markdown).toContain("# Hello")
    expect(result.pages[0]!.markdown).toContain("world")
    expect(result.costEstimate?.unit).toBe("token")
  })

  it("defaults to the latest GA gemini-3.6-flash model in the endpoint path", async () => {
    let seenUrl = ""
    const fetchImpl = jest.fn(async (url: RequestInfo | URL) => {
      seenUrl = typeof url === "string" ? url : url.toString()
      return new Response(JSON.stringify({ candidates: [] }), { status: 200 })
    }) as unknown as typeof fetch
    await geminiVisionExtract(input, makeCtx(), fetchImpl)
    expect(seenUrl).toContain("/models/gemini-3.6-flash:generateContent")
  })

  it("warns but still returns partial text when finishReason is MAX_TOKENS", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const fetchImpl = makeFetch({
        status: 200,
        body: {
          candidates: [
            { content: { parts: [{ text: "partial transcript" }] }, finishReason: "MAX_TOKENS" },
          ],
        },
      })
      const result = await geminiVisionExtract(input, makeCtx(), fetchImpl)
      expect(result.pages[0]!.markdown).toBe("partial transcript")
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("truncated"))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("does not warn when finishReason is STOP", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const fetchImpl = makeFetch({
        status: 200,
        body: { candidates: [{ content: { parts: [{ text: "full" }] }, finishReason: "STOP" }] },
      })
      const result = await geminiVisionExtract(input, makeCtx(), fetchImpl)
      expect(result.pages[0]!.markdown).toBe("full")
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("sends the key only to the address it was saved for, with that row's headers", async () => {
    const fetchImpl = makeFetch({ status: 200, body: { candidates: [] } })
    const asked: string[] = []
    const ctx = makeCtx({
      credentials: {
        secrets: {},
        getMainProviderConnection: async (id) => {
          asked.push(id)
          return id === "google"
            ? {
                apiKey: "sk-relay",
                baseURL: "https://relay.example.com/v1beta",
                headers: { "x-tenant": "acme" },
              }
            : null
        },
      },
    })
    await geminiVisionExtract(input, ctx, fetchImpl)
    expect(asked).toEqual(["gemini", "google"])
    const [url, init] = jest.mocked(fetchImpl).mock.calls[0]!
    expect(String(url)).toBe(
      "https://relay.example.com/v1beta/models/gemini-3.6-flash:generateContent"
    )
    const headers = new Headers(init?.headers)
    expect(headers.get("x-goog-api-key")).toBe("sk-relay")
    expect(headers.get("x-tenant")).toBe("acme")
  })

  it("calls the vendor's own API when no address is saved, without the key in the URL", async () => {
    const fetchImpl = makeFetch({ status: 200, body: { candidates: [] } })
    await geminiVisionExtract(input, makeCtx(), fetchImpl)
    expect(String(jest.mocked(fetchImpl).mock.calls[0]![0])).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent"
    )
  })
})

describe("geminiVisionExtract — error paths", () => {
  it("throws missing_credentials when no key resolves", async () => {
    const fetchImpl = makeFetch({ status: 200, body: { candidates: [] } })
    await expect(
      geminiVisionExtract(input, makeCtx({ credentials: { secrets: {} } }), fetchImpl)
    ).rejects.toMatchObject({ code: "missing_credentials" })
  })

  it("maps code=429 / RESOURCE_EXHAUSTED to rate_limited", async () => {
    const fetchImpl = makeFetch({
      status: 200,
      body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "slow" } },
    })
    await expect(geminiVisionExtract(input, makeCtx(), fetchImpl)).rejects.toMatchObject({
      code: "rate_limited",
    })
  })

  it("maps INVALID_ARGUMENT to invalid_input", async () => {
    const fetchImpl = makeFetch({
      status: 200,
      body: { error: { code: 400, status: "INVALID_ARGUMENT", message: "bad" } },
    })
    await expect(geminiVisionExtract(input, makeCtx(), fetchImpl)).rejects.toMatchObject({
      code: "invalid_input",
    })
  })

  it("maps UNAUTHENTICATED to missing_credentials", async () => {
    const fetchImpl = makeFetch({
      status: 200,
      body: { error: { code: 401, status: "UNAUTHENTICATED", message: "no key" } },
    })
    await expect(geminiVisionExtract(input, makeCtx(), fetchImpl)).rejects.toMatchObject({
      code: "missing_credentials",
    })
  })

  it("maps generic Gemini errors to provider_failed", async () => {
    const fetchImpl = makeFetch({
      status: 200,
      body: { error: { code: 500, status: "INTERNAL", message: "boom" } },
    })
    await expect(geminiVisionExtract(input, makeCtx(), fetchImpl)).rejects.toMatchObject({
      code: "provider_failed",
    })
  })
})
