const readWithVendorMock = jest.fn()
jest.mock("./vendor-readers", () => ({
  readWithVendor: (...a: unknown[]) => readWithVendorMock(...a),
}))

import type { WebReaderId } from "@cognia/agent-config-types"
import { OperationAdmission } from "@cognia/web-search/operation-policy"
import { FetchCache } from "@/lib/web/fetch-cache"
import {
  READER_DISTILL_PROMPT,
  planReaders,
  readWithPolicy,
  usableReaders,
  type FetchSummarize,
  type ReaderHostDeps,
} from "./configured-reader"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import type { ReaderPolicy } from "./reader-settings"

const LONG_TEXT = "Readable paragraph about the topic. ".repeat(20)
const ARTICLE = `<html><head><title>Article</title></head><body><article><p>${LONG_TEXT}</p></article></body></html>`

function res(
  body: string,
  opts: { status?: number; contentType?: string; contentLength?: number } = {}
): Response {
  const headers = new Map<string, string>([["content-type", opts.contentType ?? "text/html"]])
  if (opts.contentLength !== undefined) headers.set("content-length", String(opts.contentLength))
  const status = opts.status ?? 200
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    text: async () => body,
  } as unknown as Response
}

function policy(overrides: Partial<ReaderPolicy> & { enable?: WebReaderId[] } = {}): ReaderPolicy {
  const enabled = new Set<WebReaderId>(overrides.enable ?? ["direct", "platform"])
  return {
    defaultReader: "auto",
    enabled,
    externalOrder: (["jina", "tavily", "exa", "deepseek", "tinyfish"] as WebReaderId[]).filter(
      (id) => enabled.has(id)
    ),
    externalFallback: false,
    distillation: "off",
    timeoutMs: 60_000,
    maxAttempts: 3,
    revision: "test",
    ...overrides,
  }
}

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>

function host(route: Route, overrides: Partial<ReaderHostDeps> = {}) {
  const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    route(String(input), init)
  )
  const deps: ReaderHostDeps = {
    policy: policy(),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    admission: new OperationAdmission(),
    ...overrides,
  }
  return { deps, fetchImpl }
}

const jinaUrl = (url: string) => `https://r.jina.ai/${url}`

beforeEach(() => readWithVendorMock.mockReset())

describe("direct reading", () => {
  it("extracts readable text and reports the origin status", async () => {
    const { deps } = host(() => res(ARTICLE))
    const r = (await readWithPolicy({ url: "https://site.example/a" }, deps)) as Record<
      string,
      unknown
    >
    expect(r).toMatchObject({
      ok: true,
      status: 200,
      statusSource: "origin",
      reader: "direct",
      title: "Article",
      extraction: "html",
      truncated: false,
      readWindow: { offset: 0, cap: 40 * 1024, unit: "characters" },
    })
    expect(String(r.text)).toContain("Readable paragraph")
  })

  it("rejects URLs with embedded credentials", async () => {
    const { deps, fetchImpl } = host(() => res(ARTICLE))
    expect(await readWithPolicy({ url: "https://u:p@site.example/" }, deps)).toMatchObject({
      ok: false,
      code: "invalid-arguments",
      reason: "credentialed-url",
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("blocks private targets unless the host allows them, and never sends them to a remote reader", async () => {
    const { deps, fetchImpl } = host(() => res(ARTICLE), {
      policy: policy({ enable: ["direct", "jina"], externalFallback: true }),
    })
    expect(await readWithPolicy({ url: "http://127.0.0.1:8080/" }, deps)).toMatchObject({
      code: "blocked",
    })
    const allowed = { ...deps, allowPrivateHosts: true }
    expect(
      await readWithPolicy({ url: "http://127.0.0.1:8080/", reader: "jina" }, allowed)
    ).toMatchObject({ code: "blocked", reason: "private-target" })
    fetchImpl.mockImplementationOnce(async () => {
      throw new Error("connection refused")
    })
    await readWithPolicy({ url: "http://127.0.0.1:8080/" }, allowed)
    expect(fetchImpl.mock.calls.map((c) => String(c[0]))).toEqual(["http://127.0.0.1:8080/"])
  })
})

describe("direct-only requests (AC14)", () => {
  const external = policy({ enable: ["direct", "jina", "tavily"], externalFallback: true })

  it.each([
    [{ format: "raw" as const }],
    [{ method: "POST", body: "x=1" }],
    [{ headers: { Authorization: "Bearer t" } }],
  ])("only reaches the direct transport for %j", async (extra) => {
    const { deps, fetchImpl } = host(() => res("nope", { status: 503 }), {
      policy: external,
      credentialFor: () => "k",
    })
    await readWithPolicy({ url: "https://site.example/a", ...extra }, deps)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(String(fetchImpl.mock.calls[0][0])).toBe("https://site.example/a")
    expect(readWithVendorMock).not.toHaveBeenCalled()
  })

  it("refuses to pin a remote reader for a raw request", async () => {
    const { deps } = host(() => res(ARTICLE), { policy: external })
    expect(
      await readWithPolicy({ url: "https://site.example/a", format: "raw", reader: "jina" }, deps)
    ).toMatchObject({ code: "invalid-arguments", reason: "reader-not-allowed" })
  })

  it("rejects raw requests while required distillation is on, before any I/O", async () => {
    const { deps, fetchImpl } = host(() => res(ARTICLE), {
      policy: policy({ distillation: "required" }),
    })
    expect(
      await readWithPolicy({ url: "https://site.example/a", format: "raw" }, deps)
    ).toMatchObject({ code: "invalid-arguments", reason: "conflicting-mode" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("returns a raw body verbatim with its HTTP status", async () => {
    const { deps } = host(() => res('{"a":1}', { status: 404, contentType: "application/json" }))
    expect(
      await readWithPolicy({ url: "https://site.example/a", format: "raw" }, deps)
    ).toMatchObject({ ok: false, status: 404, body: '{"a":1}', statusSource: "origin" })
  })
})

describe("fallback routing (AC09)", () => {
  const withJina = policy({ enable: ["direct", "jina"], externalFallback: true })

  it("falls back to an enabled external reader after a network rejection", async () => {
    const { deps } = host(
      (url) => {
        if (url.startsWith("https://r.jina.ai/"))
          return res(`Title: J\nMarkdown Content:\n${LONG_TEXT}`, { contentType: "text/plain" })
        throw new Error("ECONNRESET")
      },
      { policy: withJina }
    )
    const r = await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(r).toMatchObject({
      ok: true,
      reader: "jina",
      source: "jina",
      statusSource: "reader-service",
      title: "J",
      attemptedReaders: ["direct", "jina"],
    })
    expect(r).not.toHaveProperty("originStatus")
  })

  it("keeps the origin's anti-bot status as metadata when a reader recovers the page", async () => {
    const { deps } = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res(`Markdown Content:\n${LONG_TEXT}`, { contentType: "text/plain" })
          : res("<html>Just a moment... cf-chl</html>", { status: 403 }),
      { policy: withJina }
    )
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      ok: true,
      status: 200,
      statusSource: "reader-service",
      originStatus: 403,
    })
  })

  it.each([
    ["404", res("missing", { status: 404 })],
    ["plain 403", res("forbidden", { status: 403 })],
    ["401", res("auth", { status: 401 })],
    ["paywall 403", res("Subscribe to continue reading", { status: 403 })],
  ])("treats %s as terminal and never calls an external reader", async (_label, response) => {
    const { deps, fetchImpl } = host(() => response, { policy: withJina })
    const r = await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ statusSource: "origin", reader: "direct" })
  })

  it("does not use external readers when external fallback is off", async () => {
    const { deps, fetchImpl } = host(
      () => {
        throw new Error("ECONNRESET")
      },
      { policy: policy({ enable: ["direct", "jina"], externalFallback: false }) }
    )
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      ok: false,
      reason: "all-readers-failed",
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("keeps thin local text when the external reader has nothing better", async () => {
    const { deps } = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res("", { status: 500, contentType: "text/plain" })
          : res("<html><body><p>tiny</p></body></html>"),
      { policy: withJina }
    )
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      ok: true,
      reader: "direct",
      text: "tiny",
    })
  })

  it("converts a PDF through an external reader and otherwise explains the binary", async () => {
    const pdf = () => res("%PDF", { contentType: "application/pdf" })
    const { deps } = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res(`Markdown Content:\n${LONG_TEXT}`, { contentType: "text/plain" })
          : pdf(),
      { policy: withJina }
    )
    expect(await readWithPolicy({ url: "https://site.example/a.pdf" }, deps)).toMatchObject({
      reader: "jina",
    })
    const plain = host(pdf)
    expect(await readWithPolicy({ url: "https://site.example/a.pdf" }, plain.deps)).toMatchObject({
      binary: true,
      note: expect.stringContaining("PDF"),
    })
  })

  it("respects the attempt budget", async () => {
    const { deps, fetchImpl } = host(
      () => {
        throw new Error("ECONNRESET")
      },
      { policy: { ...withJina, maxAttempts: 1 } }
    )
    await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe("reader selection (AC13)", () => {
  it("pins a vendor reader strictly, without a direct pre-fetch", async () => {
    readWithVendorMock.mockResolvedValueOnce({
      kind: "content",
      reader: "tavily",
      source: "tavily",
      text: LONG_TEXT,
      contentType: "text/markdown",
      status: 200,
      statusSource: "reader-service",
      extraction: "markdown",
    })
    const { deps, fetchImpl } = host(() => res(ARTICLE), {
      policy: policy({ enable: ["direct", "tavily"] }),
      credentialFor: (id) => (id === "tavily" ? "tvly-key" : undefined),
    })
    expect(
      await readWithPolicy({ url: "https://site.example/a", reader: "tavily" }, deps)
    ).toMatchObject({
      reader: "tavily",
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(readWithVendorMock).toHaveBeenCalledWith(
      "tavily",
      "https://site.example/a",
      "tvly-key",
      expect.objectContaining({ signal: expect.any(Object) })
    )
  })

  it("refuses a pinned reader that is disabled or has no credential", async () => {
    const { deps } = host(() => res(ARTICLE), { policy: policy({ enable: ["direct", "tavily"] }) })
    expect(
      await readWithPolicy({ url: "https://site.example/a", reader: "tavily" }, deps)
    ).toMatchObject({
      code: "unsupported-host",
      reason: "reader-unavailable",
    })
    expect(
      await readWithPolicy({ url: "https://site.example/a", reader: "exa" }, deps)
    ).toMatchObject({
      reason: "reader-unavailable",
    })
    expect(readWithVendorMock).not.toHaveBeenCalled()
  })

  it("does not fall back from a strict pin, but does with allowFallback", async () => {
    readWithVendorMock.mockResolvedValue({
      kind: "failure",
      reader: "tavily",
      failure: "vendor-quota",
      detail: "402",
    })
    const { deps, fetchImpl } = host(() => res(ARTICLE), {
      policy: policy({ enable: ["direct", "tavily"] }),
      credentialFor: () => "k",
    })
    expect(
      await readWithPolicy({ url: "https://site.example/a", reader: "tavily" }, deps)
    ).toMatchObject({
      ok: false,
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(
      await readWithPolicy(
        { url: "https://site.example/a", reader: "tavily", allowFallback: true },
        deps
      )
    ).toMatchObject({ ok: true, reader: "direct" })
  })

  it("never enables a vendor reader just because a credential exists", () => {
    const plan = planReaders(
      "https://site.example/a",
      {},
      { policy: policy({ externalFallback: true }), credentialFor: () => "k" }
    )
    expect(plan.plan).toEqual(["direct"])
  })

  it("routes X posts to FxTwitter only when that recipient is enabled", () => {
    expect(planReaders("https://x.com/a/status/1", {}, { policy: policy() }).plan).toEqual([
      "direct",
    ])
    expect(
      planReaders(
        "https://x.com/a/status/1",
        {},
        { policy: policy({ enable: ["direct", "fxtwitter"] }) }
      ).plan
    ).toEqual(["fxtwitter", "direct"])
  })

  it("skips readers the host cannot reach", () => {
    const plan = planReaders(
      "https://site.example/a",
      {},
      {
        policy: policy({ enable: ["direct", "jina"], externalFallback: true }),
        hostReachable: { jina: false },
      }
    )
    expect(plan.plan).toEqual(["direct"])
  })
})

describe("distillation (AC08 / Q2)", () => {
  it("fails closed when required distillation has no model", async () => {
    const { deps } = host(() => res(ARTICLE), { policy: policy({ distillation: "required" }) })
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      ok: false,
      code: "unsupported-host",
      reason: "distillation-unavailable",
    })
  })

  it("fails closed when the required extraction fails", async () => {
    const { deps } = host(() => res(ARTICLE), {
      policy: policy({ distillation: "required" }),
      summarize: async () => {
        throw new Error("model down")
      },
    })
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      reason: "distillation-failed",
    })
  })

  it("distills JSON too under required mode, never returning the raw body", async () => {
    const summarize = jest.fn(async () => "summary")
    const { deps } = host(() => res('{"secret":1}', { contentType: "application/json" }), {
      policy: policy({ distillation: "required" }),
      summarize,
    })
    const r = await readWithPolicy({ url: "https://site.example/a.json" }, deps)
    expect(r).toMatchObject({ text: "summary", distilled: true })
    expect(r).not.toHaveProperty("body")
  })

  it("withholds error-page bodies under required mode", async () => {
    const { deps } = host(() => res("secret error page", { status: 404 }), {
      policy: policy({ distillation: "required" }),
      summarize: async () => "x",
    })
    const r = await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(r).toMatchObject({ status: 404, distilled: false })
    expect(r).not.toHaveProperty("body")
  })

  it("marks a best-effort failure as not distilled and keeps the text", async () => {
    const { deps } = host(() => res(ARTICLE), {
      policy: policy({ distillation: "best-effort" }),
      summarize: async () => "",
    })
    const r = await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(r).toMatchObject({
      distilled: false,
      warnings: [expect.stringContaining("distillation-failed")],
    })
    expect(String((r as { text?: string }).text)).toContain("Readable paragraph")
  })

  it("narrows to the prompt when a model exists", async () => {
    const summarize = jest.fn(async () => "focused")
    const { deps } = host(() => res(ARTICLE), { summarize })
    expect(
      await readWithPolicy({ url: "https://site.example/a", prompt: "who?" }, deps)
    ).toMatchObject({
      text: "focused",
      distilled: true,
    })
    expect(summarize).toHaveBeenCalledWith(expect.any(String), "who?", expect.any(Object))
  })
})

describe("cache (AC02a / AC15)", () => {
  it("pages from the cached representation without another fetch", async () => {
    const cache = new FetchCache()
    const { deps, fetchImpl } = host(() => res(ARTICLE), { cache, scope: "a" })
    const first = (await readWithPolicy(
      { url: "https://site.example/a", maxBytes: 100 },
      deps
    )) as {
      nextOffset: number
    }
    const second = await readWithPolicy(
      { url: "https://site.example/a", maxBytes: 100, offset: first.nextOffset },
      deps
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(second).toMatchObject({ cacheHit: true, readWindow: { offset: 100, cap: 100 } })
  })

  it("never serves another scope's entry", async () => {
    const cache = new FetchCache()
    const a = host(() => res(ARTICLE), { cache, scope: "a" })
    await readWithPolicy({ url: "https://site.example/a" }, a.deps)
    const b = host(() => res(ARTICLE), { cache, scope: "b" })
    await readWithPolicy({ url: "https://site.example/a" }, b.deps)
    expect(b.fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("re-evaluates the target guard before reading the cache", async () => {
    const cache = new FetchCache()
    const allowed = host(() => res(ARTICLE), { cache, allowPrivateHosts: true })
    await readWithPolicy({ url: "http://10.0.0.5/" }, allowed.deps)
    const denied = host(() => res(ARTICLE), { cache, allowPrivateHosts: false })
    expect(await readWithPolicy({ url: "http://10.0.0.5/" }, denied.deps)).toMatchObject({
      code: "blocked",
    })
  })

  it("never caches private targets or header-bearing requests", async () => {
    const cache = new FetchCache()
    const { deps } = host(() => res(ARTICLE), { cache, allowPrivateHosts: true })
    await readWithPolicy({ url: "http://10.0.0.5/" }, deps)
    await readWithPolicy({ url: "https://site.example/a", headers: { Cookie: "s=1" } }, deps)
    expect(cache.size).toBe(0)
  })

  it("does not serve a cached raw read once the distillation policy changes", async () => {
    const cache = new FetchCache()
    const open = host(() => res(ARTICLE), { cache })
    await readWithPolicy({ url: "https://site.example/a" }, open.deps)
    const strict = host(() => res(ARTICLE), {
      cache,
      policy: policy({ distillation: "required", revision: "strict" }),
    })
    expect(await readWithPolicy({ url: "https://site.example/a" }, strict.deps)).toMatchObject({
      reason: "distillation-unavailable",
    })
  })
})

describe("cancellation, limits and scope (AC10 / AC15)", () => {
  it("settles as cancelled and writes nothing after an abort", async () => {
    const cache = new FetchCache()
    const controller = new AbortController()
    const { deps, fetchImpl } = host(
      () => {
        controller.abort()
        throw new DOMException("Aborted", "AbortError")
      },
      {
        cache,
        signal: controller.signal,
        policy: policy({ enable: ["direct", "jina"], externalFallback: true }),
      }
    )
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      reason: "cancelled",
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(cache.size).toBe(0)
  })

  it("refuses an oversized body by declared length and by streamed bytes", async () => {
    const declared = host(() => res("x", { contentLength: 9_000_000 }))
    expect(await readWithPolicy({ url: "https://site.example/big" }, declared.deps)).toMatchObject({
      reason: "too-large",
    })
    const streamed = host(
      () =>
        ({
          ok: true,
          status: 200,
          headers: { get: () => "text/html" },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(64))
              controller.enqueue(new Uint8Array(64))
              controller.close()
            },
          }),
        }) as unknown as Response,
      { byteCeiling: 100 }
    )
    expect(await readWithPolicy({ url: "https://site.example/big" }, streamed.deps)).toMatchObject({
      reason: "too-large",
    })
  })

  it("returns a retryable rate limit when admission is full", async () => {
    const admission = new OperationAdmission({ search: 1, read: 1 }, 0)
    await admission.acquire("default", "read")
    const { deps } = host(() => res(ARTICLE), { admission })
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      code: "rate-limited",
      reason: "admission-full",
    })
  })

  it("discards a read whose scope changed in flight", async () => {
    let scope = "a"
    const cache = new FetchCache()
    const { deps } = host(
      () => {
        scope = "b"
        return res(ARTICLE)
      },
      { cache, scope: "a", activeScope: () => scope }
    )
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      reason: "scope-changed",
    })
    expect(cache.size).toBe(0)
  })

  it("discloses a host that cannot recall an in-flight request", async () => {
    const { deps } = host(() => res(ARTICLE), { transportCancels: false })
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      warnings: [expect.stringContaining("transport-cancellation")],
    })
  })

  it("forwards the operation signal to the transport", async () => {
    const { deps, fetchImpl } = host(() => res(ARTICLE))
    await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(fetchImpl.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
  })
})

describe("jina URL shape", () => {
  it("prefixes the reader endpoint", () => {
    expect(jinaUrl("https://a.example")).toBe("https://r.jina.ai/https://a.example")
  })
})

describe("adversarial review regressions", () => {
  function redirectTo(location: string, status = 302): Response {
    return {
      ok: false,
      status,
      headers: { get: (k: string) => (k.toLowerCase() === "location" ? location : null) },
      text: async () => "",
    } as unknown as Response
  }

  it("re-checks every redirect hop against the private-host guard", async () => {
    const { deps, fetchImpl } = host((url) =>
      url === "https://public.example/r"
        ? redirectTo("http://169.254.169.254/latest")
        : res(ARTICLE)
    )
    expect(await readWithPolicy({ url: "https://public.example/r" }, deps)).toMatchObject({
      ok: false,
      code: "blocked",
    })
    expect(fetchImpl.mock.calls.map((c) => String(c[0]))).toEqual(["https://public.example/r"])
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: "manual" })
  })

  it("follows a public redirect hop and drops credentials on a cross-origin hop", async () => {
    const { deps, fetchImpl } = host((url) =>
      url === "https://a.example/old" ? redirectTo("https://b.example/new", 301) : res(ARTICLE)
    )
    const r = await readWithPolicy(
      { url: "https://a.example/old", headers: { Authorization: "Bearer t", Accept: "text/html" } },
      deps
    )
    expect(r).toMatchObject({ ok: true, reader: "direct" })
    const second = fetchImpl.mock.calls[1][1] as RequestInit
    expect(String(fetchImpl.mock.calls[1][0])).toBe("https://b.example/new")
    expect(second.headers).toEqual({ Accept: "text/html" })
  })

  it("checks the final URL when the transport can only follow redirects itself", async () => {
    const { deps } = host((_url, init) =>
      init?.redirect === "manual"
        ? ({
            type: "opaqueredirect",
            status: 0,
            ok: false,
            headers: { get: () => null },
          } as unknown as Response)
        : (Object.assign(res(ARTICLE), { url: "http://10.0.0.5/admin" }) as Response)
    )
    expect(await readWithPolicy({ url: "https://public.example/r" }, deps)).toMatchObject({
      ok: false,
      code: "blocked",
    })
  })

  it("never lets a pinned platform reader reach FxTwitter for an X link", async () => {
    const { deps, fetchImpl } = host(() => res("{}", { contentType: "application/json" }))
    const r = await readWithPolicy({ url: "https://x.com/a/status/123", reader: "platform" }, deps)
    expect(r).toMatchObject({ ok: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("treats an auth-walled or missing PDF as terminal, never as a document for Jina", async () => {
    for (const status of [401, 404]) {
      const { deps, fetchImpl } = host(
        (url) =>
          url.startsWith("https://r.jina.ai/")
            ? res("# leaked")
            : res("", { status, contentType: "application/pdf" }),
        { policy: policy({ enable: ["direct", "jina"], externalFallback: true }) }
      )
      const r = await readWithPolicy({ url: "https://site.example/private.pdf" }, deps)
      expect(r).toMatchObject({ ok: false })
      expect(fetchImpl.mock.calls.some((c) => String(c[0]).startsWith("https://r.jina.ai/"))).toBe(
        false
      )
    }
  })

  it("treats a 200 sign-in wall as terminal instead of thin content for Jina", async () => {
    const { deps, fetchImpl } = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res("# leaked")
          : res("<html><body><p>Sign in to continue</p></body></html>"),
      { policy: policy({ enable: ["direct", "jina"], externalFallback: true }) }
    )
    expect(await readWithPolicy({ url: "https://site.example/account" }, deps)).toMatchObject({
      ok: false,
      reason: "auth-required",
    })
    expect(fetchImpl.mock.calls.some((c) => String(c[0]).startsWith("https://r.jina.ai/"))).toBe(
      false
    )
  })

  it("bounds a Jina response by the same byte ceiling", async () => {
    const { deps } = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res("# x".repeat(40), { contentLength: 9_000_000 })
          : res("<html><body></body></html>"),
      { policy: policy({ enable: ["direct", "jina"], externalFallback: true }), byteCeiling: 1000 }
    )
    expect(await readWithPolicy({ url: "https://spa.example/" }, deps)).toMatchObject({
      ok: false,
      reason: "too-large",
    })
  })

  it("does not serve a cached vendor read once its credential is gone, nor after cancellation", async () => {
    const cache = new FetchCache()
    let key: string | undefined = "k"
    readWithVendorMock.mockResolvedValue({
      kind: "content",
      reader: "tavily",
      source: "tavily",
      text: LONG_TEXT,
      contentType: "text/markdown",
      status: 200,
      statusSource: "reader-service",
      extraction: "markdown",
    })
    const { deps } = host(() => res(ARTICLE), {
      policy: policy({ enable: ["tavily"], defaultReader: "tavily" }),
      credentialFor: () => key,
      cache,
      scope: "s",
    })
    expect(await readWithPolicy({ url: "https://site.example/a" }, deps)).toMatchObject({
      ok: true,
    })
    const controller = new AbortController()
    controller.abort()
    expect(
      await readWithPolicy(
        { url: "https://site.example/a" },
        { ...deps, signal: controller.signal }
      )
    ).toMatchObject({ ok: false, reason: "cancelled" })
    key = undefined
    const r = await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(r).toMatchObject({ ok: false })
    expect((r as { cacheHit?: boolean }).cacheHit).toBeUndefined()
  })

  it("distills JSON and plain text under best-effort, not only under required", async () => {
    const summarize = jest.fn(async () => "the answer")
    const { deps } = host(() => res('{"a":1}', { contentType: "application/json" }), {
      policy: policy({ distillation: "best-effort" }),
      summarize,
    })
    const r = await readWithPolicy({ url: "https://api.example/data", prompt: "what is a?" }, deps)
    expect(summarize).toHaveBeenCalled()
    expect(r).toMatchObject({ ok: true, distilled: true })
  })

  it("counts time queued for a slot against the read budget", async () => {
    const admission = new OperationAdmission()
    const holds = [await admission.acquire("s", "read"), await admission.acquire("s", "read")]
    const { deps, fetchImpl } = host(() => res(ARTICLE), {
      admission,
      scope: "s",
      policy: policy({ timeoutMs: 30 }),
    })
    const r = await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(r).toMatchObject({ ok: false, reason: "timeout" })
    expect(fetchImpl).not.toHaveBeenCalled()
    holds.forEach((release) => release())
  })

  it("stops before the next reader once the authority changed mid-read", async () => {
    let authority = "s"
    const { deps, fetchImpl } = host(
      (url) => {
        if (url.startsWith("https://r.jina.ai/")) return res("# remote")
        authority = "revoked"
        return res("<html><body></body></html>")
      },
      {
        policy: policy({ enable: ["direct", "jina"], externalFallback: true }),
        scope: "s",
        activeScope: () => authority,
      }
    )
    expect(await readWithPolicy({ url: "https://spa.example/" }, deps)).toMatchObject({
      ok: false,
      reason: "scope-changed",
    })
    expect(fetchImpl.mock.calls.some((c) => String(c[0]).startsWith("https://r.jina.ai/"))).toBe(
      false
    )
  })
})

describe("generic distillation prompt (ADR-0236)", () => {
  afterEach(() => {
    __setPromptOverrideSnapshotForTests(null)
    __resetPromptVerdictsForTests()
  })

  function distillOverride(revisionId: string, body: string) {
    return buildPromptOverrideSnapshot("test-db", [
      {
        bindingId: "pob-reader",
        promptId: READER_DISTILL_PROMPT.id,
        scope: "account",
        targetId: "",
        revisionId,
        body,
        contractVersion: READER_DISTILL_PROMPT.contractVersion,
      },
    ])
  }

  it("asks the shipped question when the caller names none", async () => {
    const summarize = jest.fn(async () => "summary")
    const { deps } = host(() => res(ARTICLE), {
      policy: policy({ distillation: "best-effort" }),
      summarize,
    })
    await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(summarize).toHaveBeenCalledWith(
      expect.any(String),
      "Summarize the key facts, figures, names, dates, quotes, and conclusions on this page.",
      expect.any(Object)
    )
  })

  it("asks the published question and never serves a distillation made under the old one", async () => {
    const cache = new FetchCache()
    const summarize = jest.fn(async () => "summary")
    const first = host(() => res(ARTICLE), {
      cache,
      policy: policy({ distillation: "best-effort" }),
      summarize,
    })
    await readWithPolicy({ url: "https://site.example/a" }, first.deps)
    __setPromptOverrideSnapshotForTests(
      distillOverride("por-reader-question", "List only the dates on this page.")
    )
    const second = host(() => res(ARTICLE), {
      cache,
      policy: policy({ distillation: "best-effort" }),
      summarize,
    })
    const r = await readWithPolicy({ url: "https://site.example/a" }, second.deps)
    expect(second.fetchImpl).toHaveBeenCalledTimes(1)
    expect(r).not.toHaveProperty("cacheHit", true)
    expect(summarize).toHaveBeenLastCalledWith(
      expect.any(String),
      "List only the dates on this page.",
      expect.any(Object)
    )
  })

  it("keys a distilled read by the extractor's current instructions", async () => {
    const cache = new FetchCache()
    let instructions = "extract v1"
    const summarize = Object.assign(
      jest.fn(async () => "summary"),
      { instructions: () => instructions }
    ) as unknown as FetchSummarize & jest.Mock
    const make = () =>
      host(() => res(ARTICLE), {
        cache,
        policy: policy({ distillation: "best-effort" }),
        summarize,
      })
    await readWithPolicy({ url: "https://site.example/a", prompt: "who?" }, make().deps)
    const hit = await readWithPolicy({ url: "https://site.example/a", prompt: "who?" }, make().deps)
    expect(hit).toMatchObject({ cacheHit: true })
    instructions = "extract v2"
    const miss = make()
    await readWithPolicy({ url: "https://site.example/a", prompt: "who?" }, miss.deps)
    expect(miss.fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe("2026-11-30 adversarial audit fixes", () => {
  function redirectTo(location: string, status = 302): Response {
    return {
      ok: false,
      status,
      headers: { get: (k: string) => (k.toLowerCase() === "location" ? location : null) },
      text: async () => "",
    } as unknown as Response
  }

  it("#1 stops before starting model distillation when authority changes during fetch", async () => {
    let active = "account-a"
    const summarize = jest.fn(async () => "should not run")
    const { deps } = host(
      () => {
        active = "account-b"
        return res(ARTICLE)
      },
      {
        scope: "account-a",
        activeScope: () => active,
        policy: policy({ distillation: "best-effort" }),
        summarize,
      }
    )
    expect(
      await readWithPolicy({ url: "https://site.example/a", prompt: "facts" }, deps)
    ).toMatchObject({
      ok: false,
      reason: "scope-changed",
    })
    expect(summarize).not.toHaveBeenCalled()
  })

  it("#2/#3 refuses opaque redirects without replaying a POST or auto-following hops", async () => {
    const { deps, fetchImpl } = host(
      () =>
        ({
          type: "opaqueredirect",
          status: 0,
          ok: false,
          headers: { get: () => null },
        }) as unknown as Response
    )
    const out = await readWithPolicy(
      { url: "https://api.example/submit", method: "POST", body: '{"order":1}' },
      deps
    )
    expect(out).toMatchObject({ ok: false, code: "blocked" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("#2 refuses unverified automatic redirects when transportManualRedirects is false", async () => {
    const { deps } = host(
      () => Object.assign(res(ARTICLE), { url: "https://other.example/redirected" }) as Response,
      { transportManualRedirects: false }
    )
    expect(await readWithPolicy({ url: "https://site.example/start" }, deps)).toMatchObject({
      ok: false,
      code: "blocked",
    })
  })

  it("#4 enforces shared byteCeiling on platform scrapers (YouTube)", async () => {
    const player = { videoDetails: { title: "Big", shortDescription: "long description text" } }
    const html = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script></html>`
    const { deps } = host(() => res(html), {
      policy: policy({ enable: ["platform", "direct"] }),
      byteCeiling: 24,
    })
    expect(
      await readWithPolicy(
        { url: "https://www.youtube.com/watch?v=abc123", reader: "platform" },
        deps
      )
    ).toMatchObject({
      ok: false,
      reason: "too-large",
    })
  })

  it("#6 does not misreport HEAD 200 or GET 304 with large Content-Length as too-large", async () => {
    const headHost = host(() => res("", { status: 200, contentLength: 99_999_999 }), {
      byteCeiling: 1024,
    })
    expect(
      await readWithPolicy({ url: "https://site.example/big.bin", method: "HEAD" }, headHost.deps)
    ).toMatchObject({ ok: true, status: 200, body: "" })

    const notModifiedHost = host(() => res("", { status: 304, contentLength: 99_999_999 }), {
      byteCeiling: 1024,
    })
    expect(
      await readWithPolicy(
        { url: "https://site.example/big.bin", headers: { "If-None-Match": '"v1"' } },
        notModifiedHost.deps
      )
    ).toMatchObject({ ok: false, status: 304, body: "" })
  })

  it("#7 preserves HEAD across 301/302/303 redirects and rewrites only POST on 301/302", async () => {
    for (const status of [301, 302, 303]) {
      const { deps, fetchImpl } = host((url) =>
        url.endsWith("/old")
          ? redirectTo("https://site.example/new", status)
          : res("", { status: 200 })
      )
      await readWithPolicy({ url: "https://site.example/old", method: "HEAD" }, deps)
      expect(fetchImpl.mock.calls[1][1]).toMatchObject({ method: "HEAD" })
    }
    const postHost = host((url) =>
      url.endsWith("/old")
        ? redirectTo("https://site.example/new", 302)
        : res("done", { contentType: "text/plain" })
    )
    await readWithPolicy(
      { url: "https://site.example/old", method: "POST", body: "x=1" },
      postHost.deps
    )
    expect(postHost.fetchImpl.mock.calls[1][1]).toMatchObject({ method: "GET" })
    expect((postHost.fetchImpl.mock.calls[1][1] as RequestInit).body).toBeUndefined()
  })

  it("#8 decodes non-UTF-8 text losslessly and base64-encodes raw binary without U+FFFD corruption", async () => {
    const latin1Bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]) // "café" in ISO-8859-1
    const latin1Host = host(
      () =>
        new Response(latin1Bytes, {
          status: 200,
          headers: { "content-type": "text/plain; charset=iso-8859-1" },
        })
    )
    expect(
      await readWithPolicy(
        { url: "https://site.example/latin1.txt", format: "raw" },
        latin1Host.deps
      )
    ).toMatchObject({ ok: true, body: "café", encoding: "windows-1252" })

    const binBytes = new Uint8Array([0x00, 0xff, 0x80, 0x41])
    const binHost = host(
      () =>
        new Response(binBytes, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })
    )
    expect(
      await readWithPolicy({ url: "https://site.example/data.bin", format: "raw" }, binHost.deps)
    ).toMatchObject({ ok: true, binary: true, encoding: "base64", body: "AP+AQQ==" })
  })

  it("#9 preserves JSON and source code verbatim under format: text without HTML parsing", async () => {
    const payload = JSON.stringify({ snippet: "Array<string> &amp; <b>literal</b>" })
    const { deps } = host(() => res(payload, { contentType: "application/json" }))
    const out = await readWithPolicy({ url: "https://api.example/data.json", format: "text" }, deps)
    expect(out).toMatchObject({
      ok: true,
      text: payload,
      extraction: "json",
    })
  })

  it("#10 does not misclassify a short public article mentioning paywall as auth-required", async () => {
    const html =
      "<html><body><article><h1>Open Access</h1><p>This short note explains why removing a paywall and members only wall helps readers.</p></article></body></html>"
    const { deps } = host(() => res(html))
    const out = await readWithPolicy({ url: "https://blog.example/open" }, deps)
    expect(out).toMatchObject({ ok: true })
    expect(String((out as { text?: string }).text)).toContain("paywall")

    // Real paywall with structural CTA button still triggers auth-required.
    const realWall = host(() =>
      res(
        "<html><body><p>Members only content</p><button><span>Sign in</span></button></body></html>"
      )
    )
    expect(
      await readWithPolicy({ url: "https://blog.example/gated" }, realWall.deps)
    ).toMatchObject({
      ok: false,
      reason: "auth-required",
    })
  })

  it("#11 treats metadata-only Jina output as empty and continues fallback", async () => {
    const { deps } = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res("Title: Only Meta\nURL Source: https://spa.example\nMarkdown Content:\n   ", {
              contentType: "text/plain",
            })
          : res("<html><body></body></html>"),
      { policy: policy({ enable: ["direct", "jina"], externalFallback: true }) }
    )
    const out = await readWithPolicy({ url: "https://spa.example/", reader: "jina" }, deps)
    expect(out).toMatchObject({ ok: false, reason: "all-readers-failed" })
  })

  it("#12 does not pollute cache with a temporarily failed best-effort distillation", async () => {
    const cache = new FetchCache()
    let failModel = true
    const summarize = jest.fn(async () => {
      if (failModel) throw new Error("temporary 503")
      return "distilled answer"
    })
    const { deps } = host(() => res(ARTICLE), {
      cache,
      policy: policy({ distillation: "best-effort" }),
      summarize,
    })
    const first = await readWithPolicy({ url: "https://site.example/a", prompt: "key?" }, deps)
    expect(first).toMatchObject({ ok: true, distilled: false })
    failModel = false
    const second = await readWithPolicy({ url: "https://site.example/a", prompt: "key?" }, deps)
    expect(second).toMatchObject({ ok: true, distilled: true, text: "distilled answer" })
    expect(second).not.toHaveProperty("cacheHit", true)
  })

  it("#13 fails closed before issuing any network request when required distillation has no model", async () => {
    const { deps, fetchImpl } = host(() => res(ARTICLE), {
      policy: policy({ enable: ["direct", "jina"], distillation: "required" }),
    })
    const out = await readWithPolicy({ url: "https://site.example/a" }, deps)
    expect(out).toMatchObject({ ok: false, reason: "distillation-unavailable" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("#14 distinguishes transport timeouts from caller cancellation and rejects late adapter results", async () => {
    const timeoutHost = host(async () => {
      throw new DOMException("Transport timed out", "TimeoutError")
    })
    expect(
      await readWithPolicy({ url: "https://site.example/slow" }, timeoutHost.deps)
    ).toMatchObject({
      ok: false,
      reason: "timeout",
    })

    // Adapter ignores attempt.signal and resolves late after the 10ms attempt budget.
    let lateTimer: ReturnType<typeof setTimeout> | undefined
    const lateHost = host(
      () =>
        new Promise<Response>((resolve) => {
          lateTimer = setTimeout(() => resolve(res(ARTICLE)), 30)
        }),
      { attemptBudgetMs: 10 }
    )
    try {
      expect(
        await readWithPolicy({ url: "https://site.example/late" }, lateHost.deps)
      ).toMatchObject({
        ok: false,
        reason: "timeout",
      })
    } finally {
      if (lateTimer) clearTimeout(lateTimer)
    }

    // Hung adapter that ignores attempt.signal and never settles still times out promptly at attemptBudgetMs and falls back.
    const hungHost = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res("Title: OK\nMarkdown Content:\nFallback body", { contentType: "text/plain" })
          : new Promise<Response>(() => {}),
      {
        policy: policy({ enable: ["direct", "jina"], externalFallback: true }),
        attemptBudgetMs: 15,
      }
    )
    expect(await readWithPolicy({ url: "https://site.example/hung" }, hungHost.deps)).toMatchObject(
      {
        ok: true,
        reader: "jina",
        text: "Fallback body",
      }
    )
  })

  it("#15 preserves long YouTube transcripts for unified pagination with truncated: true and nextOffset", async () => {
    const longTranscript = "transcript segment ".repeat(2_600).trim()
    const player = {
      videoDetails: { title: "Long Talk", shortDescription: "desc" },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { baseUrl: "https://www.youtube.com/api/timedtext?v=long123", languageCode: "en" },
          ],
        },
      },
    }
    const watchHtml = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script></html>`
    const { deps } = host((url) =>
      url.includes("/api/timedtext") ? res(`<text>${longTranscript}</text>`) : res(watchHtml)
    )
    const out = (await readWithPolicy(
      { url: "https://www.youtube.com/watch?v=long123" },
      deps
    )) as Record<string, unknown>
    expect(out.ok).toBe(true)
    expect(out.truncated).toBe(true)
    expect(typeof out.nextOffset).toBe("number")
    expect(Number(out.totalLength)).toBeGreaterThan(45_000)
  })

  it("#16 surfaces platform HTTP failures with real status instead of collapsing to empty content", async () => {
    const { deps } = host(() => res("Too Many Requests", { status: 429 }), {
      policy: policy({ enable: ["platform"] }),
    })
    const out = await readWithPolicy(
      { url: "https://www.youtube.com/watch?v=rate429", reader: "platform" },
      deps
    )
    expect(out).toMatchObject({ ok: false, reason: "all-readers-failed" })
    expect(String((out as { error?: string }).error)).toContain("429")
  })

  it("#17 usableReaders excludes credentialed readers without stored keys", () => {
    const p = policy({ enable: ["direct", "tavily", "exa"] })
    expect(
      usableReaders({
        policy: p,
        credentialFor: (id) => (id === "exa" ? "exa-key" : undefined),
      })
    ).toEqual(["direct", "exa"])
  })

  it("#21 reports the final redirected URL while retaining requestedUrl", async () => {
    const { deps } = host((url) =>
      url.endsWith("/old") ? redirectTo("https://site.example/new", 302) : res(ARTICLE)
    )
    const out = await readWithPolicy({ url: "https://site.example/old" }, deps)
    expect(out).toMatchObject({
      ok: true,
      url: "https://site.example/new",
      requestedUrl: "https://site.example/old",
      finalUrl: "https://site.example/new",
    })
  })

  it("#22 clamps caller maxBytes to the shared default output ceiling", async () => {
    const body = "x".repeat(120_000)
    const { deps } = host(() => res(body, { contentType: "text/plain" }))
    const out = (await readWithPolicy(
      { url: "https://site.example/big.txt", format: "raw", maxBytes: 120_000 },
      deps
    )) as { body: string; truncated: boolean; readWindow: { cap: number } }
    expect(out.body.length).toBe(65_536)
    expect(out.readWindow.cap).toBe(65_536)
    expect(out.truncated).toBe(true)

    const tiny = (await readWithPolicy(
      { url: "https://site.example/big.txt", format: "raw", maxBytes: 0.5 },
      deps
    )) as { body: string; readWindow: { cap: number }; nextOffset: number }
    expect(tiny.body.length).toBe(1)
    expect(tiny.readWindow.cap).toBe(1)
    expect(tiny.nextOffset).toBe(1)
  })

  it("#23 detects page version change across cache expiry during offset paging", async () => {
    let now = 0
    let version = "ABCDEF"
    const cache = new FetchCache({ ttl: 100, now: () => now })
    const { deps } = host(() => res(version, { contentType: "text/plain" }), { cache, scope: "s" })

    const page1 = (await readWithPolicy(
      { url: "https://site.example/doc.txt", maxBytes: 3 },
      deps
    )) as { body: string; nextOffset: number; snapshotId: string }
    expect(page1.body).toBe("ABC")
    expect(page1.snapshotId).toBeTruthy()

    const page2 = (await readWithPolicy(
      {
        url: "https://site.example/doc.txt",
        offset: page1.nextOffset,
        maxBytes: 3,
        snapshotId: page1.snapshotId,
      },
      deps
    )) as { body: string; cacheHit: boolean }
    expect(page2).toMatchObject({ body: "DEF", cacheHit: true })

    // Advance past cache TTL and mutate source document.
    now = 500
    version = "UVWXYZ"
    // Both with AND without explicit snapshotId, stale offset paging detects the version change.
    expect(
      await readWithPolicy(
        {
          url: "https://site.example/doc.txt",
          offset: page1.nextOffset,
          maxBytes: 3,
          snapshotId: page1.snapshotId,
        },
        deps
      )
    ).toMatchObject({ ok: false, reason: "snapshot-changed" })

    expect(
      await readWithPolicy(
        { url: "https://site.example/doc.txt", offset: page1.nextOffset, maxBytes: 3 },
        deps
      )
    ).toMatchObject({ ok: false, reason: "snapshot-changed" })
  })

  it("#2/#21 does not misreport trailing-slash URL normalization as a redirect", async () => {
    const { deps } = host(
      () => Object.assign(res(ARTICLE), { url: "https://site.example/" }) as Response,
      { transportManualRedirects: false }
    )
    const out = (await readWithPolicy({ url: "https://site.example" }, deps)) as Record<
      string,
      unknown
    >
    expect(out.ok).toBe(true)
    expect(out.url).toBe("https://site.example")
    expect(out).not.toHaveProperty("finalUrl")
  })

  it("#2 blocks platform scraper caption redirects to private addresses", async () => {
    const player = {
      videoDetails: { title: "Talk", shortDescription: "desc" },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { baseUrl: "https://www.youtube.com/api/timedtext?v=hop123", languageCode: "en" },
          ],
        },
      },
    }
    const watchHtml = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script></html>`
    const { deps, fetchImpl } = host((url) =>
      url.includes("/api/timedtext")
        ? redirectTo("http://169.254.169.254/latest/meta-data/", 302)
        : res(watchHtml)
    )
    const out = await readWithPolicy(
      { url: "https://www.youtube.com/watch?v=hop123", reader: "platform" },
      deps
    )
    expect(out).toMatchObject({ ok: false, code: "blocked", reason: "blocked-target" })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("#10 ignores navbar Sign-in links and article slugs when classifying short public articles", async () => {
    const htmlWithNavbar = [
      "<html><body>",
      '<header><nav><a href="/login">Sign in</a><button>Subscribe</button></nav></header>',
      '<article><h1>Open Access</h1><p>We removed our paywall. See <a href="/blog/paywall-economics">our note</a>.</p></article>',
      "</body></html>",
    ].join("")
    const { deps } = host(() => res(htmlWithNavbar))
    const out = await readWithPolicy({ url: "https://blog.example/open-access" }, deps)
    expect(out).toMatchObject({ ok: true })
    expect(String((out as { text?: string }).text)).toContain("removed our paywall")

    const cliDocWithNavbar = [
      "<html><body>",
      '<header><a href="/signin">Sign in</a></header>',
      "<article><p>To authenticate the CLI, please sign in with cognia auth login.</p></article>",
      "</body></html>",
    ].join("")
    const cliHost = host(() => res(cliDocWithNavbar))
    expect(await readWithPolicy({ url: "https://docs.example/auth" }, cliHost.deps)).toMatchObject({
      ok: true,
    })
  })

  it("#16 falls back when a platform reader receives a >8 KiB Cloudflare 403 challenge page", async () => {
    const big403 = `<html><title>Just a moment...</title>${" ".repeat(12_000)}</html>`
    const { deps } = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res("Title: Video\nMarkdown Content:\nRecovered via Jina", {
              contentType: "text/plain",
            })
          : res(big403, { status: 403 }),
      { policy: policy({ enable: ["platform", "jina"], externalFallback: true }) }
    )
    const out = await readWithPolicy({ url: "https://www.youtube.com/watch?v=cf403" }, deps)
    expect(out).toMatchObject({ ok: true, reader: "jina", text: "Recovered via Jina" })
  })

  it("#23 warns snapshot-unverified on non-cacheable raw paging without snapshotId", async () => {
    const { deps } = host(() => res("ABCDEF", { contentType: "text/plain" }))
    const out = (await readWithPolicy(
      { url: "https://site.example/raw.txt", format: "raw", offset: 3, maxBytes: 3 },
      deps
    )) as { ok: boolean; body: string; warnings?: string[] }
    expect(out.ok).toBe(true)
    expect(out.body).toBe("DEF")
    expect(out.warnings?.some((w) => w.startsWith("snapshot-unverified"))).toBe(true)
  })

  it("#10 stays linear-time (no ReDoS), matches bare /login CTAs, strips nested chrome/footer/script, and catches article paywall stubs", async () => {
    // ReDoS regression: 60 space-separated SVG paths inside a button must run in milliseconds.
    const manyPaths = "<path d='M0 0'/> ".repeat(60)
    const svgHtml = `<html><body><article><p>Public paywall discussion.</p><button><svg>${manyPaths}</svg><span>Menu</span></button></article></body></html>`
    const t0 = Date.now()
    const svgOut = await readWithPolicy(
      { url: "https://site.example/svg" },
      host(() => res(svgHtml)).deps
    )
    expect(Date.now() - t0).toBeLessThan(200)
    expect(svgOut).toMatchObject({ ok: true })

    // Nested header + footer newsletter form must not false-positive on a public short article.
    const nestedChrome = [
      "<html><body>",
      '<header><header class="top">Site</header><a href="/login">Sign in</a></header>',
      "<article><p>We removed our paywall today.</p></article>",
      '<footer><form action="/subscribe"><input type="email"/></form></footer>',
      "</body></html>",
    ].join("")
    expect(
      await readWithPolicy(
        { url: "https://site.example/open2" },
        host(() => res(nestedChrome)).deps
      )
    ).toMatchObject({ ok: true })

    // Empty JS SPA with paywall/password tokens inside <script> must stay thin and fall back to Jina.
    const spaShell =
      '<html><body><div id="root"></div><script>const hasPaywall=false;const t="<input type=\\"password\\">";</script></body></html>'
    const spaHost = host(
      (url) =>
        url.startsWith("https://r.jina.ai/")
          ? res(
              "Title: SPA\nURL Source: https://spa.example/rendered\nMarkdown Content:\nRendered SPA content",
              {
                contentType: "text/plain",
              }
            )
          : res(spaShell),
      { policy: policy({ enable: ["direct", "jina"], externalFallback: true }) }
    )
    expect(await readWithPolicy({ url: "https://spa.example/" }, spaHost.deps)).toMatchObject({
      ok: true,
      reader: "jina",
      url: "https://spa.example/rendered",
      text: "Rendered SPA content",
    })

    // Bare href="/login" with non-literal CTA text + article paywall stub with /subscribe both trigger auth-required.
    const bareLoginHref =
      '<html><body><p>Members only content</p><a href="/login">Continue with Google</a></body></html>'
    expect(
      await readWithPolicy(
        { url: "https://site.example/bare-login" },
        host(() => res(bareLoginHref)).deps
      )
    ).toMatchObject({ ok: false, reason: "auth-required" })

    const articlePaywallStub =
      '<html><body><article><h1>Analysis</h1><p>This article is for members only. Subscription required.</p><a href="/subscribe">Unlock article</a></article></body></html>'
    expect(
      await readWithPolicy(
        { url: "https://site.example/article-wall" },
        host(() => res(articlePaywallStub)).deps
      )
    ).toMatchObject({ ok: false, reason: "auth-required" })
  })

  it("#2 strips custom credential headers cross-origin and blocks credentialed redirect targets", async () => {
    const seenHeaders: Array<Record<string, string> | undefined> = []
    const { deps } = host((url, init) => {
      seenHeaders.push(init?.headers as Record<string, string> | undefined)
      return url.includes("origin.example")
        ? redirectTo("https://other.example/final", 302)
        : res("done", { contentType: "text/plain" })
    })
    const out = await readWithPolicy(
      {
        url: "https://origin.example/start",
        headers: {
          "X-Api-Key": "secret",
          "X-Auth-Token": "tok",
          Referer: "https://origin.example/secret?token=1",
          Accept: "text/plain",
        },
      },
      deps
    )
    expect(out).toMatchObject({ ok: true, url: "https://other.example/final" })
    expect(seenHeaders[1]).toEqual({ Accept: "text/plain" })

    const credRedirect = host(() => redirectTo("https://user:pass@other.example/final", 302))
    expect(
      await readWithPolicy({ url: "https://origin.example/start" }, credRedirect.deps)
    ).toMatchObject({ ok: false, code: "blocked", reason: "blocked-target" })
  })

  it("#14 races a hung summarizer against caller abort/timeout instead of hanging", async () => {
    const controller = new AbortController()
    const hungSummarize = jest.fn(() => new Promise<string>(() => {}))
    const { deps } = host(() => res(ARTICLE), {
      signal: controller.signal,
      policy: policy({ distillation: "required" }),
      summarize: hungSummarize,
    })
    const pending = readWithPolicy({ url: "https://site.example/a", prompt: "facts" }, deps)
    setTimeout(() => controller.abort(), 15)
    expect(await pending).toMatchObject({ ok: false, reason: "cancelled" })
  })

  it("treats socket/DNS private-IP rejections as terminal blocked without external fallback", async () => {
    const fetchImpl = jest.fn(async () => {
      const cause = Object.assign(
        new Error("refusing to connect: rebind.test resolves to a non-public address (127.0.0.1)"),
        { code: "EPRIVATEADDRESS", name: "PrivateAddressError" }
      )
      throw new TypeError("fetch failed", { cause })
    })
    const { deps } = host(fetchImpl, {
      policy: policy({
        enabled: new Set(["direct", "jina", "tavily"]),
        externalFallback: true,
        externalOrder: ["jina", "tavily"],
      }),
      credentialFor: () => "tvly-key",
    })
    const out = await readWithPolicy({ url: "https://rebind.test/secret" }, deps)
    expect(out).toMatchObject({ ok: false, code: "blocked", reason: "blocked-target" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(readWithVendorMock).not.toHaveBeenCalled()
  })

  it("never triggers thin-content external fallback for short non-HTML format:'text' responses", async () => {
    const fetchImpl = jest.fn(async () =>
      res('{"status":"ok"}', { contentType: "application/json" })
    )
    const { deps } = host(fetchImpl, {
      policy: policy({
        enabled: new Set(["direct", "jina"]),
        externalFallback: true,
        externalOrder: ["jina"],
      }),
    })
    const out = await readWithPolicy({ url: "https://api.example/health", format: "text" }, deps)
    expect(out).toMatchObject({ ok: true, reader: "direct", text: '{"status":"ok"}' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("continues to Fallback #2 when Fallback #1 returns shorter text than direct thin HTML", async () => {
    const thinHtml = "<html><body><p>Loading app shell...</p></body></html>"
    const fetchImpl = jest.fn(async (url: string) => {
      if (url.startsWith("https://r.jina.ai/")) {
        return res("Title: T\nMarkdown Content:\nHi")
      }
      return res(thinHtml)
    })
    readWithVendorMock.mockResolvedValueOnce({
      kind: "content",
      reader: "tavily",
      source: "tavily",
      text: "Full rendered article body from Tavily extractor with plenty of content.".repeat(6),
      contentType: "text/markdown",
      status: 200,
      statusSource: "reader-service",
      extraction: "markdown",
    })
    const { deps } = host(fetchImpl, {
      policy: policy({
        enabled: new Set(["direct", "jina", "tavily"]),
        externalFallback: true,
        externalOrder: ["jina", "tavily"],
        maxAttempts: 3,
      }),
      credentialFor: () => "tvly-key",
    })
    const out = await readWithPolicy({ url: "https://spa.example/post" }, deps)
    expect(out).toMatchObject({ ok: true, reader: "tavily" })
    expect(readWithVendorMock).toHaveBeenCalledTimes(1)
  })

  it("classifies malformed URLs as invalid-arguments/invalid-url and rejects malformed LLM args", async () => {
    const { deps } = host(() => res(ARTICLE))
    expect(await readWithPolicy({ url: "not a url" }, deps)).toMatchObject({
      ok: false,
      code: "invalid-arguments",
      reason: "invalid-url",
    })
    expect(
      await readWithPolicy(
        { url: "https://site.example/a", method: 123 as unknown as string },
        deps
      )
    ).toMatchObject({ ok: false, code: "invalid-arguments", reason: "invalid-url" })
    expect(
      await readWithPolicy(
        {
          url: "https://site.example/a",
          headers: ["bad"] as unknown as Record<string, string>,
        },
        deps
      )
    ).toMatchObject({ ok: false, code: "invalid-arguments", reason: "invalid-url" })
    expect(
      await readWithPolicy(
        {
          url: "https://site.example/a",
          headers: { "X-Test": "ok\r\nInjected: 1" },
        },
        deps
      )
    ).toMatchObject({ ok: false, code: "invalid-arguments", reason: "invalid-url" })
    expect(
      await readWithPolicy(
        { url: "https://site.example/a", format: "markdown" as unknown as "auto" },
        deps
      )
    ).toMatchObject({ ok: false, code: "invalid-arguments", reason: "invalid-url" })
    expect(
      await readWithPolicy(
        { url: "https://site.example/a", prompt: ["bad"] as unknown as string },
        deps
      )
    ).toMatchObject({ ok: false, code: "invalid-arguments", reason: "invalid-url" })
  })

  it("serves in-memory cache hits even when concurrency admission slots are full", async () => {
    const cache = new FetchCache()
    const admission = new OperationAdmission({ search: 1, read: 1 }, 0)
    const { deps } = host(() => res(ARTICLE), { cache, admission })
    const first = await readWithPolicy({ url: "https://site.example/cached" }, deps)
    expect(first).toMatchObject({ ok: true })
    const hold = await admission.acquire("default", "read")
    try {
      const second = await readWithPolicy({ url: "https://site.example/cached", offset: 10 }, deps)
      expect(second).toMatchObject({ ok: true, cacheHit: true })
    } finally {
      hold()
    }
  })

  it("treats Office OpenXML archives (.docx) as binary rather than text", async () => {
    const { deps } = host(() =>
      res("PK\x03\x04binary", {
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      })
    )
    const out = await readWithPolicy({ url: "https://site.example/report.docx" }, deps)
    expect(out).toMatchObject({ ok: true, binary: true })
  })

  it("retries backup vendor API keys within a read on vendor-auth / vendor-rate-limit", async () => {
    const keys = ["key-bad", "key-good"]
    let idx = 0
    readWithVendorMock
      .mockResolvedValueOnce({
        kind: "failure",
        reader: "tavily",
        failure: "vendor-auth",
        detail: "401",
        status: 401,
        statusSource: "reader-service",
      })
      .mockResolvedValueOnce({
        kind: "content",
        reader: "tavily",
        source: "tavily",
        text: "Recovered with backup key",
        contentType: "text/markdown",
        status: 200,
        statusSource: "reader-service",
        extraction: "markdown",
      })
    const { deps } = host(() => res(ARTICLE), {
      policy: policy({
        enabled: new Set(["tavily"]),
        defaultReader: "tavily",
      }),
      credentialFor: (_id, options) => {
        if (!options?.advance) return keys[0]
        return keys[Math.min(idx++, keys.length - 1)]
      },
    })
    const out = await readWithPolicy({ url: "https://site.example/a", reader: "tavily" }, deps)
    expect(out).toMatchObject({ ok: true, reader: "tavily", text: "Recovered with backup key" })
    expect(readWithVendorMock).toHaveBeenCalledTimes(2)
    expect(readWithVendorMock.mock.calls[0][2]).toBe("key-bad")
    expect(readWithVendorMock.mock.calls[1][2]).toBe("key-good")
  })
})
