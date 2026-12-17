import { ResponseTooLargeError } from "@cognia/web-search/bounded-response"
import { FetchTargetBlockedError } from "@/lib/web/fetch-guard"
import {
  fetchGuardedRedirects,
  isBlockedTargetError,
  isRedirectStatus,
  raceWithAbortSignal,
  sanitizeReportedFinalUrl,
} from "./guarded-http"

function makeResponse(
  body: string,
  init: { status?: number; headers?: Record<string, string>; url?: string; type?: string } = {}
): Response {
  const status = init.status ?? 200
  const headers = new Headers(init.headers ?? {})
  const r = {
    ok: status >= 200 && status < 300,
    status,
    type: init.type ?? "basic",
    url: init.url ?? "",
    headers,
    body: { cancel: jest.fn(async () => {}) },
    text: async () => body,
  } as unknown as Response
  return r
}

describe("guarded-http", () => {
  describe("isRedirectStatus", () => {
    it("matches only Fetch Standard redirect statuses (301, 302, 303, 307, 308)", () => {
      for (const s of [301, 302, 303, 307, 308]) {
        expect(isRedirectStatus(s)).toBe(true)
      }
      for (const s of [200, 300, 304, 305, 306, 400]) {
        expect(isRedirectStatus(s)).toBe(false)
      }
    })
  })

  describe("isBlockedTargetError", () => {
    it("detects FetchTargetBlockedError, CLI EPRIVATEADDRESS in cause chain, and Tauri private-host refusal", () => {
      expect(
        isBlockedTargetError(
          new FetchTargetBlockedError("http://127.0.0.1/", "127.0.0.1", "private-host")
        )
      ).toBe(true)

      const cliCause = Object.assign(
        new Error("refusing to connect: rebind.test resolves to a non-public address (10.0.0.1)"),
        { code: "EPRIVATEADDRESS", name: "PrivateAddressError" }
      )
      expect(isBlockedTargetError(new TypeError("fetch failed", { cause: cliCause }))).toBe(true)

      const tauriWrapped = new Error(
        "Proxy request failed: refusing to fetch a private/loopback address: http://169.254.169.254/"
      )
      expect(isBlockedTargetError(tauriWrapped)).toBe(true)

      const tauriDnsFailure = new Error(
        "Proxy request failed: refusing to fetch a private/loopback address: https://nope.invalid/ (DNS resolution failed)"
      )
      expect(isBlockedTargetError(tauriDnsFailure)).toBe(false)
      expect(isBlockedTargetError(new Error("private_host_blocked"))).toBe(true)
      expect(isBlockedTargetError(new Error("ECONNRESET"))).toBe(false)
    })
  })

  describe("sanitizeReportedFinalUrl", () => {
    it("accepts distinct public http(s) URLs and rejects javascript:, credentialed, private, or identical URLs", () => {
      expect(
        sanitizeReportedFinalUrl("https://docs.example.com/final", "https://example.com/start")
      ).toBe("https://docs.example.com/final")
      expect(
        sanitizeReportedFinalUrl("https://example.com/start#frag", "https://example.com/start")
      ).toBeUndefined()
      expect(
        sanitizeReportedFinalUrl("javascript:alert(1)", "https://example.com/start")
      ).toBeUndefined()
      expect(
        sanitizeReportedFinalUrl("file:///etc/passwd", "https://example.com/start")
      ).toBeUndefined()
      expect(
        sanitizeReportedFinalUrl("https://user:pass@example.com/a", "https://example.com/start")
      ).toBeUndefined()
      expect(
        sanitizeReportedFinalUrl("http://169.254.169.254/latest", "https://example.com/start")
      ).toBeUndefined()
    })
  })

  describe("fetchGuardedRedirects", () => {
    it("does NOT follow 304 or 300 responses even if a Location header is present", async () => {
      const fetchImpl = jest.fn(async () =>
        makeResponse("", {
          status: 304,
          headers: { location: "https://other.example.com/next" },
        })
      )
      const outcome = await fetchGuardedRedirects(
        { url: "https://example.com/page" },
        fetchImpl as unknown as typeof fetch
      )
      expect(outcome.ok).toBe(true)
      if (outcome.ok) expect(outcome.response.status).toBe(304)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it("strips cross-origin credentials and blocks private redirect targets", async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(
          makeResponse("", {
            status: 302,
            headers: { location: "https://cdn.example.net/article" },
          })
        )
        .mockResolvedValueOnce(makeResponse("ok", { status: 200 }))

      const outcome = await fetchGuardedRedirects(
        {
          url: "https://example.com/start",
          headers: { Authorization: "Bearer secret", Accept: "text/html" },
        },
        fetchImpl as unknown as typeof fetch
      )
      expect(outcome.ok).toBe(true)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect((fetchImpl.mock.calls[1][1] as RequestInit).headers).toEqual({ Accept: "text/html" })

      const privateFetch = jest.fn(async () =>
        makeResponse("", { status: 302, headers: { location: "http://127.0.0.1/admin" } })
      )
      const blocked = await fetchGuardedRedirects(
        { url: "https://example.com/start" },
        privateFetch as unknown as typeof fetch
      )
      expect(blocked).toMatchObject({ ok: false, reason: "blocked" })
    })

    it("classifies socket-level private-IP errors as terminal blocked and size overflow as too-large", async () => {
      const dnsBlockedFetch = jest.fn(async () => {
        const cause = Object.assign(new Error("rebind"), { code: "EPRIVATEADDRESS" })
        throw new TypeError("fetch failed", { cause })
      })
      const blocked = await fetchGuardedRedirects(
        { url: "https://rebind.example.com/" },
        dnsBlockedFetch as unknown as typeof fetch
      )
      expect(blocked).toMatchObject({ ok: false, reason: "blocked" })

      const largeFetch = jest.fn(async () => {
        throw new ResponseTooLargeError(1024)
      })
      const tooLarge = await fetchGuardedRedirects(
        { url: "https://example.com/big" },
        largeFetch as unknown as typeof fetch
      )
      expect(tooLarge).toMatchObject({ ok: false, reason: "too-large" })

      const abortedSocket = jest.fn(async () => {
        throw new Error("socket connection aborted by peer (ECONNABORTED)")
      })
      const netErr = await fetchGuardedRedirects(
        { url: "https://example.com/drop" },
        abortedSocket as unknown as typeof fetch
      )
      expect(netErr).toMatchObject({ ok: false, reason: "network" })

      const timeoutWordPrivateBlock = jest.fn(async () => {
        throw new Error(
          "Proxy request failed: refusing to fetch a private/loopback address: https://timeout.rebind.example/secret (DNS returned no public-only address set)"
        )
      })
      const stillBlocked = await fetchGuardedRedirects(
        { url: "https://timeout.rebind.example/secret" },
        timeoutWordPrivateBlock as unknown as typeof fetch
      )
      expect(stillBlocked).toMatchObject({ ok: false, reason: "blocked" })

      const credFinalRes = jest.fn(async () =>
        makeResponse("ok", { status: 200, url: "https://user:pass@other.example/page" })
      )
      const credBlocked = await fetchGuardedRedirects(
        { url: "https://example.com/start" },
        credFinalRes as unknown as typeof fetch
      )
      expect(credBlocked).toMatchObject({ ok: false, reason: "blocked" })
    })
  })

  describe("raceWithAbortSignal", () => {
    it("rejects promptly when signal aborts without leaving unhandled rejections", async () => {
      const controller = new AbortController()
      const hung = new Promise<string>(() => {})
      const p = raceWithAbortSignal(hung, controller.signal)
      controller.abort(new DOMException("stop", "AbortError"))
      await expect(p).rejects.toThrow("stop")
    })
  })
})
