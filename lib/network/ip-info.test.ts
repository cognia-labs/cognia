/**
 * @jest-environment node
 */

const proxyFetch = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: (...args: [RequestInfo | URL, Record<string, unknown>?]) => proxyFetch(...args),
}))
jest.mock("@cognia/logging", () => ({
  loggers: { network: { warn: jest.fn(), debug: jest.fn() } },
}))

import {
  CLOUDFLARE_TRACE_URL,
  fetchDualRouteIpInfo,
  fetchIpInfo,
  IP_INFO_URL,
  IP_SB_URL,
  parseCloudflareTrace,
  parseIpSbGeoip,
  resetIpInfoCache,
} from "./ip-info"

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
      timeout: 15_000,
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

  it("does not poison cache if resetIpInfoCache fires while a prior request is in flight", async () => {
    let resolveFirst: ((v: unknown) => void) | undefined
    proxyFetch.mockReturnValueOnce(
      new Promise((r) => {
        resolveFirst = r
      })
    )
    const firstPromise = fetchIpInfo()
    // Proxy changes mid-flight -> bumps cacheEpoch & clears inFlight
    resetIpInfoCache()
    proxyFetch.mockResolvedValueOnce({
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ ip: "198.51.100.88", country: "SG" })),
    })
    const second = await fetchIpInfo()
    expect(second).toMatchObject({ ok: true, info: { ip: "198.51.100.88" } })
    // Now stale first response arrives; it must NOT overwrite cache.
    if (resolveFirst) resolveFirst({ status: 200, text: () => Promise.resolve(RAW) })
    await firstPromise
    const third = await fetchIpInfo()
    expect(third).toMatchObject({ ok: true, info: { ip: "198.51.100.88" } })
  })

  it("supports dual-route proxied vs direct comparison (N5)", async () => {
    proxyFetch.mockImplementation((_url: string, opts?: { bypassProxy?: boolean }) =>
      Promise.resolve({
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              ip: opts?.bypassProxy ? "198.51.100.10" : "203.0.113.7",
              country: opts?.bypassProxy ? "CN" : "JP",
            })
          ),
      })
    )

    const dual = await fetchDualRouteIpInfo({ includeDirect: true })
    expect(dual.proxied).toMatchObject({ ok: true, info: { ip: "203.0.113.7", country: "JP" } })
    expect(dual.direct).toMatchObject({ ok: true, info: { ip: "198.51.100.10", country: "CN" } })
  })

  it("reports primary error when all providers fail", async () => {
    respond(429, "")
    expect(await fetchIpInfo()).toEqual({ ok: false, error: "HTTP 429", provider: "ipinfo.io" })
  })

  it("reports an error for invalid JSON", async () => {
    respond(200, "not json")
    expect(await fetchIpInfo({ disableFallback: true })).toEqual({
      ok: false,
      error: "invalid JSON response",
      provider: "ipinfo.io",
    })
  })

  it("reports an error when the payload has no ip", async () => {
    respond(200, JSON.stringify({ city: "x" }))
    expect(await fetchIpInfo({ disableFallback: true })).toEqual({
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
