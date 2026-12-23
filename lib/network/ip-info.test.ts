/**
 * @jest-environment node
 */

const proxyFetch = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: (...args: [RequestInfo | URL, Record<string, unknown>?]) => proxyFetch(...args),
}))
const networkListeners = new Set<() => void>()
jest.mock("@/lib/capacitor/network", () => ({
  subscribe: async (listener: () => void) => {
    networkListeners.add(listener)
    return () => networkListeners.delete(listener)
  },
}))
jest.mock("@cognia/logging", () => ({
  loggers: { network: { warn: jest.fn(), debug: jest.fn() } },
}))

import {
  CLOUDFLARE_TRACE_URL,
  fetchIpInfo,
  IP_INFO_URL,
  IP_SB_URL,
  onIpInfoReset,
  parseCloudflareTrace,
  parseIpSbGeoip,
  resetIpInfoCache,
} from "./ip-info"
import { NETWORK_PROXY_APPLIED_EVENT } from "./proxy-events"

const RAW = JSON.stringify({
  ip: "203.0.113.7",
  city: "Berlin",
  region: "Berlin",
  country: "DE",
  loc: "52.52,13.40",
  org: "AS3320 Deutsche Telekom AG",
  postal: "10115",
  timezone: "Europe/Berlin",
  hostname: "host.example",
})

function respond(status: number, body: string): void {
  proxyFetch.mockResolvedValue({ status, text: () => Promise.resolve(body) })
}

beforeEach(() => {
  proxyFetch.mockReset()
  resetIpInfoCache()
})

describe("fetchIpInfo", () => {
  it("goes through the shared proxy transport with the lookup timeout", async () => {
    respond(200, RAW)

    const res = await fetchIpInfo()

    expect(proxyFetch).toHaveBeenCalledWith(IP_INFO_URL, {
      headers: { Accept: "application/json" },
      timeout: 8_000,
      maxResponseBytes: 64 * 1024,
      signal: expect.any(AbortSignal),
    })
    expect(res).toMatchObject({
      ok: true,
      provider: "ipinfo.io",
      info: {
        ip: "203.0.113.7",
        city: "Berlin",
        region: "Berlin",
        country: "DE",
        loc: "52.52,13.40",
        org: "AS3320 Deutsche Telekom AG",
        postal: "10115",
        timezone: "Europe/Berlin",
        hostname: "host.example",
      },
    })
  })

  it("falls back to Cloudflare trace and ip.sb when ipinfo.io returns 429 (N3)", async () => {
    proxyFetch
      .mockResolvedValueOnce({ status: 429, text: () => Promise.resolve("") })
      .mockResolvedValueOnce({
        status: 200,
        text: () => Promise.resolve("fl=12f\nip=198.51.100.22\nloc=JP\n"),
      })

    const res = await fetchIpInfo()
    expect(proxyFetch).toHaveBeenNthCalledWith(1, IP_INFO_URL, expect.any(Object))
    expect(proxyFetch).toHaveBeenNthCalledWith(2, CLOUDFLARE_TRACE_URL, expect.any(Object))
    expect(res).toMatchObject({
      ok: true,
      provider: "cloudflare-trace",
      info: { ip: "198.51.100.22", country: "JP" },
    })
  })

  it("falls back to ip.sb when both ipinfo.io and Cloudflare trace fail (N3)", async () => {
    proxyFetch
      .mockResolvedValueOnce({ status: 429, text: () => Promise.resolve("") })
      .mockRejectedValueOnce(new Error("cf timeout"))
      .mockResolvedValueOnce({
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              ip: "203.0.113.99",
              country_code: "US",
              city: "San Jose",
              asn: 13335,
              asn_organization: "Cloudflare, Inc.",
              timezone: "America/Los_Angeles",
            })
          ),
      })

    const res = await fetchIpInfo()
    expect(proxyFetch).toHaveBeenNthCalledWith(3, IP_SB_URL, expect.any(Object))
    expect(res).toMatchObject({
      ok: true,
      provider: "ip.sb",
      info: {
        ip: "203.0.113.99",
        country: "US",
        city: "San Jose",
        org: "AS13335 Cloudflare, Inc.",
        timezone: "America/Los_Angeles",
      },
    })
  })

  it("caches successful responses for 60s and deduplicates concurrent callers (N3)", async () => {
    respond(200, RAW)
    const [a, b] = await Promise.all([fetchIpInfo(), fetchIpInfo()])
    expect(a).toEqual(b)
    expect(proxyFetch).toHaveBeenCalledTimes(1)

    const c = await fetchIpInfo()
    expect(c).toEqual(a)
    expect(proxyFetch).toHaveBeenCalledTimes(1)

    await fetchIpInfo({ forceRefresh: true })
    expect(proxyFetch).toHaveBeenCalledTimes(2)
  })

  /** Requests the providers have not answered yet, in the order they were sent. */
  const hold = () => {
    const requests: { url: string; signal: AbortSignal; answer: (ip: string) => void }[] = []
    proxyFetch.mockImplementation(
      (url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason))
          requests.push({
            url,
            signal,
            answer: (ip) =>
              resolve({ status: 200, text: () => Promise.resolve(JSON.stringify({ ip })) }),
          })
        })
    )
    return requests
  }

  it("asks no further provider once the network it was started on is gone (D02)", async () => {
    const requests = hold()
    const direct = fetchIpInfo({ bypassProxy: true })
    resetIpInfoCache()
    expect(await direct).toMatchObject({ ok: false })
    expect(requests.map(({ url }) => url)).toEqual([IP_INFO_URL])

    // And the next caller starts over instead of joining the dead lookup.
    const next = fetchIpInfo({ bypassProxy: true })
    requests[1]!.answer("198.51.100.88")
    expect(await next).toMatchObject({ ok: true, info: { ip: "198.51.100.88" } })
  })

  it("ends a lookup with its last caller, not with the first to leave (D02)", async () => {
    const requests = hold()
    const page = new AbortController()
    const banner = new AbortController()
    const first = fetchIpInfo({ signal: page.signal })
    const second = fetchIpInfo({ signal: banner.signal })
    expect(requests).toHaveLength(1)
    page.abort()
    expect(requests[0]!.signal.aborted).toBe(false)
    banner.abort()
    expect(requests[0]!.signal.aborted).toBe(true)
    await Promise.all([first, second])
    expect(requests).toHaveLength(1)
    expect(await fetchIpInfo({ signal: page.signal })).toEqual({ ok: false, error: "cancelled" })
    expect(requests).toHaveLength(1)
  })

  it("keeps the newest answer when an older lookup finishes after it (D04)", async () => {
    const requests = hold()
    const older = fetchIpInfo()
    const newer = fetchIpInfo({ forceRefresh: true })
    requests[1]!.answer("192.0.2.2")
    await newer
    requests[0]!.answer("192.0.2.1")
    expect(await older).toMatchObject({ info: { ip: "192.0.2.1" } })
    expect(await fetchIpInfo()).toMatchObject({ info: { ip: "192.0.2.2" } })
    expect(requests).toHaveLength(2)
  })

  it("does not let an older answer stand in for a refresh that failed (D04)", async () => {
    const requests = hold()
    const older = fetchIpInfo()
    const refresh = new AbortController()
    const newer = fetchIpInfo({ forceRefresh: true, signal: refresh.signal })
    refresh.abort()
    await newer
    requests[0]!.answer("192.0.2.1")
    await older
    void fetchIpInfo()
    expect(requests).toHaveLength(3)
    resetIpInfoCache()
  })

  it("bounds the whole lookup, however slow each provider is (D03)", async () => {
    jest.useFakeTimers()
    try {
      const urls: string[] = []
      // The transport's part: it ends a request at its own timeout.
      proxyFetch.mockImplementation(
        (url: string, { signal, timeout }: { signal: AbortSignal; timeout: number }) =>
          new Promise((_resolve, reject) => {
            urls.push(url)
            setTimeout(() => reject(new Error("timed out")), timeout)
            signal.addEventListener("abort", () => reject(signal.reason))
          })
      )
      let result: unknown
      void fetchIpInfo().then((next) => (result = next))
      await jest.advanceTimersByTimeAsync(8_000)
      expect(urls).toEqual([IP_INFO_URL, CLOUDFLARE_TRACE_URL])
      await jest.advanceTimersByTimeAsync(7_000)
      expect(result).toMatchObject({ ok: false, error: "timed out" })
      expect(urls).toHaveLength(2)
    } finally {
      jest.useRealTimers()
    }
  })

  it("leaves no timer behind once a lookup has answered", async () => {
    jest.useFakeTimers()
    try {
      respond(200, RAW)
      await fetchIpInfo()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it("keeps the direct answer apart from the one through the proxy (N5)", async () => {
    proxyFetch.mockImplementation((_url: string, opts?: { bypassProxy?: boolean }) =>
      Promise.resolve({
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({ ip: opts?.bypassProxy ? "198.51.100.10" : "203.0.113.7" })
          ),
      })
    )
    expect(await fetchIpInfo()).toMatchObject({ info: { ip: "203.0.113.7" } })
    expect(await fetchIpInfo({ bypassProxy: true })).toMatchObject({
      info: { ip: "198.51.100.10" },
    })
    expect(await fetchIpInfo()).toMatchObject({ info: { ip: "203.0.113.7" } })
  })

  it("tells its readers when the connection changes", () => {
    const events = new EventTarget()
    Object.assign(globalThis, { window: events })
    try {
      const listener = jest.fn()
      const stop = onIpInfoReset(listener)
      for (const changed of networkListeners) changed()
      expect(listener).toHaveBeenCalledTimes(1)
      events.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
      expect(listener).toHaveBeenCalledTimes(2)
      stop()
      events.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
      expect(listener).toHaveBeenCalledTimes(2)
    } finally {
      delete (globalThis as { window?: unknown }).window
    }
  })

  it("reports primary error when all providers fail", async () => {
    respond(429, "")
    expect(await fetchIpInfo()).toEqual({ ok: false, error: "HTTP 429", provider: "ipinfo.io" })
  })

  it("reports an error for invalid JSON", async () => {
    respond(200, "not json")
    expect(await fetchIpInfo()).toEqual({
      ok: false,
      error: "invalid JSON response",
      provider: "ipinfo.io",
    })
  })

  it("reports an error when the payload has no ip", async () => {
    respond(200, JSON.stringify({ city: "x" }))
    expect(await fetchIpInfo()).toEqual({
      ok: false,
      error: "no IP in response",
      provider: "ipinfo.io",
    })
  })

  it("drops blank/non-string optional fields", async () => {
    respond(200, JSON.stringify({ ip: "1.1.1.1", city: "  ", region: 5, org: "AS13335" }))
    expect(await fetchIpInfo()).toMatchObject({
      ok: true,
      info: { ip: "1.1.1.1", org: "AS13335" },
    })
  })

  it("resolves to an error result when the transport rejects", async () => {
    proxyFetch.mockRejectedValue(new Error("Proxy request failed: boom"))
    expect(await fetchIpInfo()).toEqual({
      ok: false,
      error: "Proxy request failed: boom",
      provider: "ipinfo.io",
    })
  })
})

describe("parsers", () => {
  it("parses Cloudflare trace and ip.sb payloads cleanly", () => {
    expect(parseCloudflareTrace("ip=203.0.113.1\nloc=XX\n")).toEqual({
      ip: "203.0.113.1",
      country: undefined,
    })
    expect(
      parseIpSbGeoip({
        ip: "198.51.100.5",
        country_code: "SG",
        latitude: 1.35,
        longitude: 103.82,
      })
    ).toEqual({
      ip: "198.51.100.5",
      country: "SG",
      loc: "1.35,103.82",
      city: undefined,
      region: undefined,
      org: undefined,
      postal: undefined,
      timezone: undefined,
    })
  })
})
