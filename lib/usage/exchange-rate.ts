/**
 * Optional display-currency exchange rate management (USD canonical storage).
 *
 * All usage costs stay persisted in USD; display conversion multiplies by the
 * active rate. Automatic refresh is strictly opt-in (default: manual static
 * rate from `CURRENCIES.CNY.rateFromUSD`) and caches successful fetches for
 * 12 hours, keeping the last valid rate on network failure.
 *
 * Requests route through Cognia's shared `proxyFetch` so desktop Tauri builds
 * honor the user's proxy policy and stay within the WebView CSP.
 */

import { proxyFetch } from "@/lib/network/proxy-fetch"
import { UNKNOWN_COST } from "@/lib/usage/session-analytics"
import { CURRENCIES, type CurrencyCode } from "@/types/system/usage"

export type ExchangeRateSourceMode = "manual" | "auto"

export interface ExchangeRateState {
  currency: CurrencyCode
  mode: ExchangeRateSourceMode
  /** USD → CNY rate (1 USD = X CNY). */
  cnyPerUsd: number
  fetchedAt: number | null
  provider: "static" | "open.er-api.com" | "floatrates.com"
}

export const EXCHANGE_RATE_TTL_MS = 12 * 60 * 60 * 1000
const STORAGE_KEY = "cognia:usage-exchange-rate:v1"

export const DEFAULT_EXCHANGE_RATE_STATE: ExchangeRateState = {
  currency: "USD",
  mode: "manual",
  cnyPerUsd: CURRENCIES.CNY.rateFromUSD,
  fetchedAt: null,
  provider: "static",
}

export function loadExchangeRateState(): ExchangeRateState {
  if (typeof window === "undefined") return DEFAULT_EXCHANGE_RATE_STATE
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_EXCHANGE_RATE_STATE
    const parsed = JSON.parse(raw) as Partial<ExchangeRateState>
    const currency: CurrencyCode = parsed.currency === "CNY" ? "CNY" : "USD"
    const mode: ExchangeRateSourceMode = parsed.mode === "auto" ? "auto" : "manual"
    const cnyPerUsd =
      typeof parsed.cnyPerUsd === "number" &&
      Number.isFinite(parsed.cnyPerUsd) &&
      parsed.cnyPerUsd > 0 &&
      parsed.cnyPerUsd < 1000
        ? parsed.cnyPerUsd
        : CURRENCIES.CNY.rateFromUSD
    const provider =
      parsed.provider === "open.er-api.com" || parsed.provider === "floatrates.com"
        ? parsed.provider
        : "static"
    return {
      currency,
      mode,
      cnyPerUsd,
      fetchedAt: typeof parsed.fetchedAt === "number" ? parsed.fetchedAt : null,
      provider,
    }
  } catch {
    return DEFAULT_EXCHANGE_RATE_STATE
  }
}

export function saveExchangeRateState(state: ExchangeRateState): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Storage quota or private browsing; ignore.
  }
}

export function isExchangeRateStale(
  state: Pick<ExchangeRateState, "mode" | "fetchedAt">,
  now: number = Date.now()
): boolean {
  if (state.mode !== "auto") return false
  if (state.fetchedAt == null) return true
  return now - state.fetchedAt >= EXCHANGE_RATE_TTL_MS
}

export function formatUsdInDisplayCurrency(
  amountUsd: number,
  currency: CurrencyCode,
  cnyPerUsd: number = CURRENCIES.CNY.rateFromUSD,
  freeLabel?: string
): string {
  const rate = currency === "CNY" ? cnyPerUsd : 1
  const config = CURRENCIES[currency]
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return freeLabel ?? config.freeLabel
  }
  const converted = amountUsd * rate
  if (converted < 0.0001) return `< ${config.symbol}0.0001`
  if (converted < 0.01) return `${config.symbol}${converted.toFixed(4)}`
  return `${config.symbol}${converted.toFixed(config.decimals)}`
}

/**
 * Shared bucket cost formatter honoring ADR-0253 §10 (all unpriced → "—",
 * partially unpriced → "≥ <cost>", zero → UI-locale freeLabel) in the chosen
 * display currency.
 */
export function formatBucketInDisplayCurrency(
  costUsd: number,
  unpricedTurns: number,
  turns: number,
  currency: CurrencyCode,
  cnyPerUsd: number = CURRENCIES.CNY.rateFromUSD,
  freeLabel?: string
): string {
  if (turns > 0 && unpricedTurns >= turns) return UNKNOWN_COST
  if (unpricedTurns === 0) {
    return formatUsdInDisplayCurrency(costUsd, currency, cnyPerUsd, freeLabel)
  }
  if (costUsd > 0) {
    return `≥ ${formatUsdInDisplayCurrency(costUsd, currency, cnyPerUsd, freeLabel)}`
  }
  const config = CURRENCIES[currency]
  const zero = (0).toFixed(config.decimals)
  return `≥ ${config.symbolPosition === "prefix" ? `${config.symbol}${zero}` : `${zero}${config.symbol}`}`
}

export type FetchJson = (url: string, signal?: AbortSignal) => Promise<unknown>

async function defaultFetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const response = await proxyFetch(url, {
    headers: { Accept: "application/json" },
    timeout: 8_000,
    signal,
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

/**
 * Fetch the live USD → CNY rate from `open.er-api.com`, falling back to
 * `floatrates.com`. Throws only when both providers fail so callers retain the
 * last cached or manual rate.
 */
export async function fetchLiveCnyRate(
  fetchJson: FetchJson = defaultFetchJson,
  now: number = Date.now(),
  signal?: AbortSignal
): Promise<{
  cnyPerUsd: number
  provider: "open.er-api.com" | "floatrates.com"
  fetchedAt: number
}> {
  const withTimeout = async (url: string): Promise<unknown> => {
    const controller = new AbortController()
    const onParentAbort = () => controller.abort()
    if (signal?.aborted) {
      controller.abort()
    } else {
      signal?.addEventListener("abort", onParentAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      return await fetchJson(url, controller.signal)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onParentAbort)
    }
  }

  try {
    const body = (await withTimeout("https://open.er-api.com/v6/latest/USD")) as {
      rates?: { CNY?: unknown }
    }
    const rate = Number(body?.rates?.CNY)
    if (Number.isFinite(rate) && rate > 0 && rate < 1000) {
      return { cnyPerUsd: rate, provider: "open.er-api.com", fetchedAt: now }
    }
  } catch {
    if (signal?.aborted) throw new Error("aborted")
    // Fall through to secondary source.
  }

  if (signal?.aborted) throw new Error("aborted")
  const body = (await withTimeout("https://www.floatrates.com/daily/usd.json")) as {
    cny?: { rate?: unknown }
  }
  const rate = Number(body?.cny?.rate)
  if (Number.isFinite(rate) && rate > 0 && rate < 1000) {
    return { cnyPerUsd: rate, provider: "floatrates.com", fetchedAt: now }
  }
  throw new Error("exchange rate unavailable from both providers")
}
