/**
 * @jest-environment jsdom
 */

const proxyFetchMock = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: (...args: unknown[]) => proxyFetchMock(...args),
}))

import {
  DEFAULT_EXCHANGE_RATE_STATE,
  EXCHANGE_RATE_TTL_MS,
  fetchLiveCnyRate,
  formatBucketInDisplayCurrency,
  formatUsdInDisplayCurrency,
  isExchangeRateStale,
  loadExchangeRateState,
  saveExchangeRateState,
} from "./exchange-rate"

describe("exchange-rate", () => {
  beforeEach(() => {
    window.localStorage.clear()
    proxyFetchMock.mockReset()
  })

  it("formats USD and CNY using the active conversion rate and optional UI-locale freeLabel", () => {
    expect(formatUsdInDisplayCurrency(2, "USD", 7.2)).toBe("$2.00")
    expect(formatUsdInDisplayCurrency(2, "CNY", 7.2)).toBe("¥14.40")
    expect(formatUsdInDisplayCurrency(0, "CNY", 7.2)).toBe("免费")
    expect(formatUsdInDisplayCurrency(0, "CNY", 7.2, "Free")).toBe("Free")
    expect(formatUsdInDisplayCurrency(0.00001, "CNY", 7.2)).toBe("< ¥0.0001")
    expect(formatUsdInDisplayCurrency(0.001, "CNY", 7.2)).toBe("¥0.0072")
  })

  it("formats buckets honoring ADR-0253 §10 unpriced lower bounds in USD and CNY", () => {
    expect(formatBucketInDisplayCurrency(0, 2, 2, "CNY", 7.2, "Free")).toBe("—")
    expect(formatBucketInDisplayCurrency(1, 1, 2, "CNY", 7.2, "Free")).toBe("≥ ¥7.20")
    expect(formatBucketInDisplayCurrency(0, 1, 2, "CNY", 7.2, "Free")).toBe("≥ ¥0.00")
    expect(formatBucketInDisplayCurrency(0, 1, 2, "USD", 7.2, "Free")).toBe("≥ $0.00")
    expect(formatBucketInDisplayCurrency(0, 0, 1, "CNY", 7.2, "Free")).toBe("Free")
    expect(formatBucketInDisplayCurrency(2, 0, 2, "CNY", 7.2, "Free")).toBe("¥14.40")
  })

  it("persists and sanitizes exchange-rate state in localStorage", () => {
    expect(loadExchangeRateState()).toEqual(DEFAULT_EXCHANGE_RATE_STATE)
    saveExchangeRateState({
      currency: "CNY",
      mode: "auto",
      cnyPerUsd: 7.31,
      fetchedAt: 123_456,
      provider: "open.er-api.com",
    })
    expect(loadExchangeRateState()).toEqual({
      currency: "CNY",
      mode: "auto",
      cnyPerUsd: 7.31,
      fetchedAt: 123_456,
      provider: "open.er-api.com",
    })

    // Out-of-range rate or unknown provider falls back safely.
    window.localStorage.setItem(
      "cognia:usage-exchange-rate:v1",
      JSON.stringify({ currency: "CNY", mode: "auto", cnyPerUsd: -5, provider: "evil" })
    )
    expect(loadExchangeRateState()).toEqual({
      currency: "CNY",
      mode: "auto",
      cnyPerUsd: DEFAULT_EXCHANGE_RATE_STATE.cnyPerUsd,
      fetchedAt: null,
      provider: "static",
    })

    window.localStorage.setItem("cognia:usage-exchange-rate:v1", "{bad-json")
    expect(loadExchangeRateState()).toEqual(DEFAULT_EXCHANGE_RATE_STATE)
  })

  it("treats manual mode as never stale and auto mode as stale after 12h", () => {
    expect(isExchangeRateStale(DEFAULT_EXCHANGE_RATE_STATE, 1_000)).toBe(false)
    expect(
      isExchangeRateStale({ ...DEFAULT_EXCHANGE_RATE_STATE, mode: "auto", fetchedAt: null }, 1_000)
    ).toBe(true)
    expect(
      isExchangeRateStale(
        { ...DEFAULT_EXCHANGE_RATE_STATE, mode: "auto", fetchedAt: 1_000 },
        1_000 + EXCHANGE_RATE_TTL_MS - 1
      )
    ).toBe(false)
    expect(
      isExchangeRateStale(
        { ...DEFAULT_EXCHANGE_RATE_STATE, mode: "auto", fetchedAt: 1_000 },
        1_000 + EXCHANGE_RATE_TTL_MS
      )
    ).toBe(true)
  })

  it("routes default fetches through proxyFetch and respects AbortSignal", async () => {
    proxyFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ rates: { CNY: 7.19 } }),
    })
    const res = await fetchLiveCnyRate(undefined, 777)
    expect(res).toEqual({ cnyPerUsd: 7.19, provider: "open.er-api.com", fetchedAt: 777 })
    expect(proxyFetchMock).toHaveBeenCalledWith(
      "https://open.er-api.com/v6/latest/USD",
      expect.objectContaining({ timeout: 8_000 })
    )

    const controller = new AbortController()
    controller.abort()
    let calls = 0
    await expect(
      fetchLiveCnyRate(
        async (_url, sig) => {
          calls += 1
          if (sig?.aborted) throw new Error("aborted")
          return { rates: { CNY: 7.2 } }
        },
        888,
        controller.signal
      )
    ).rejects.toThrow("aborted")
    // Must not fall through to secondary source after caller aborts.
    expect(calls).toBe(1)
  })

  it("uses open.er-api.com first, falls back to floatrates.com, and throws if both fail", async () => {
    const primary = await fetchLiveCnyRate(async () => ({ rates: { CNY: 7.18 } }), 500)
    expect(primary).toEqual({ cnyPerUsd: 7.18, provider: "open.er-api.com", fetchedAt: 500 })

    let calls = 0
    const fallback = await fetchLiveCnyRate(async (url) => {
      calls += 1
      if (url.includes("open.er-api.com")) throw new Error("timeout")
      return { cny: { rate: 7.21 } }
    }, 900)
    expect(calls).toBe(2)
    expect(fallback).toEqual({ cnyPerUsd: 7.21, provider: "floatrates.com", fetchedAt: 900 })

    await expect(
      fetchLiveCnyRate(async () => ({ rates: { CNY: 0 }, cny: { rate: -1 } }), 1_000)
    ).rejects.toThrow("exchange rate unavailable")
  })
})
