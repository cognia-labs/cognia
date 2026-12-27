/**
 * Token Usage types and utilities
 *
 * Unified token usage tracking across the application.
 * Field naming follows AI SDK convention (inputTokens/outputTokens)
 * with aliases for backward compatibility (prompt/completion).
 */

import { CNY_PER_USD } from "@cognia/provider-types/currency"

export interface TokenUsage {
  /** Input/prompt tokens */
  prompt: number
  /** Output/completion tokens */
  completion: number
  /** Total tokens (prompt + completion) */
  total: number
  /** Alias for prompt tokens (AI SDK naming) */
  inputTokens?: number
  /** Alias for completion tokens (AI SDK naming) */
  outputTokens?: number
  /**
   * Reasoning / "thinking" tokens, when the provider reports them separately
   * (OpenAI o-series/gpt-5 via `reasoningTokens`, AI SDK v6 usage). These are
   * a SUBSET of output tokens — already billed at the output rate — surfaced
   * for observability, not added to the cost again. `undefined` when the
   * provider doesn't break them out (e.g. native Anthropic bundles thinking
   * into output_tokens).
   */
  reasoningTokens?: number
}

/** Request status for tracking success/error states */
export type UsageRecordStatus = "success" | "error" | "timeout" | "cancelled"

export interface UsageRecord {
  id: string
  sessionId: string
  messageId: string
  provider: string
  model: string
  tokens: TokenUsage
  cost: number
  createdAt: Date
  /** Response latency in milliseconds */
  latency?: number
  /** Request status for error tracking */
  status?: UsageRecordStatus
  /** Error message if status is 'error' */
  errorMessage?: string
  /** Time to first token in milliseconds (streaming) */
  timeToFirstToken?: number
}

export interface DailyUsage {
  date: string
  tokens: number
  /** Priced spend; a request no price is known for adds nothing here. */
  cost: number
  requests: number
  /**
   * Requests whose cost is unknown (ADR-0253 §10): when non-zero, `cost` is a
   * lower bound, and when it equals `requests` the day has no price at all.
   */
  unpricedRequests?: number
}

export interface ProviderUsage {
  provider: string
  tokens: number
  cost: number
  requests: number
}

/**
 * Normalize token usage to standard format
 */
export function normalizeTokenUsage(usage: {
  prompt?: number
  completion?: number
  inputTokens?: number
  outputTokens?: number
  total?: number
}): TokenUsage {
  const prompt = usage.prompt ?? usage.inputTokens ?? 0
  const completion = usage.completion ?? usage.outputTokens ?? 0
  return {
    prompt,
    completion,
    total: usage.total ?? prompt + completion,
    inputTokens: prompt,
    outputTokens: completion,
  }
}

/**
 * The one compact token figure every surface shows (ADR-0253): 950 →
 * "950", 1_234 → "1.2K", 1_000_000 → "1M", 2_500_000_000 → "2.5B". One decimal,
 * a trailing ".0" dropped; nothing (no count, or not a number) reads "—", and
 * zero or less reads "0". `lib/observability/format-utils.ts` re-exports it.
 */
export function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "—"
  if (tokens <= 0) return "0"
  if (tokens < 1_000) return String(Math.round(tokens))
  if (tokens < 999_950) return `${oneDecimal(tokens / 1_000)}K`
  if (tokens < 999_950_000) return `${oneDecimal(tokens / 1_000_000)}M`
  return `${oneDecimal(tokens / 1_000_000_000)}B`
}

function oneDecimal(value: number): string {
  const fixed = value.toFixed(1)
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed
}

/**
 * Output-token throughput in tokens/second across a turn or a summed window
 * (`outputTokens` ÷ `durationMs`). Returns `null` when there is no timed
 * generation to divide by — a non-SDK turn that reported `durationMs: 0`, or no
 * output — so callers can render a "—" placeholder instead of a bogus
 * `Infinity`/`0`.
 */
/**
 * Ceiling above which a measured tok/s figure is treated as a relay-buffered
 * burst artifact rather than genuine streaming generation speed.
 */
export const MAX_PLAUSIBLE_TOKENS_PER_SEC = 10_000

export function tokensPerSecond(outputTokens: number, durationMs: number): number | null {
  if (!Number.isFinite(outputTokens) || !Number.isFinite(durationMs)) return null
  if (outputTokens <= 0 || durationMs <= 0) return null
  const rate = outputTokens / (durationMs / 1000)
  if (!Number.isFinite(rate) || rate > MAX_PLAUSIBLE_TOKENS_PER_SEC) return null
  return rate
}

/**
 * Format a tokens/second value for display (no unit — callers append a
 * localized "tok/s"). Compact above 1K ("1.2K"); whole numbers at ≥ 10; one
 * decimal below. Returns "0" for non-positive / non-finite input.
 */
export function formatTokensPerSec(tokPerSec: number): string {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return "0"
  if (tokPerSec >= 1000) return `${(tokPerSec / 1000).toFixed(1)}K`
  if (tokPerSec >= 10) return String(Math.round(tokPerSec))
  return tokPerSec.toFixed(1)
}

/**
 * Prompt-cache hit rate = cacheRead ÷ (cacheRead + cacheWrite), in [0, 1]. "Of
 * the cache-eligible prompt tokens, what fraction were served cheaply from the
 * cache rather than freshly written at full price." Returns 0 when there was no
 * cache activity at all. Distinct from the session-report `cacheEfficiency`
 * assessment (a read÷write *ratio* that can exceed 1).
 */
export function cacheHitRate(cacheReadTokens: number, cacheCreationTokens: number): number {
  const read = Number.isFinite(cacheReadTokens) ? Math.max(0, cacheReadTokens) : 0
  const write = Number.isFinite(cacheCreationTokens) ? Math.max(0, cacheCreationTokens) : 0
  const denom = read + write
  return denom > 0 ? read / denom : 0
}

/** Format a [0, 1] fraction as an integer percent string, clamped: 0.383 → "38%". */
export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return "0%"
  return `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`
}

/**
 * Compact human duration from milliseconds: "820ms", "3.1s", "1m 03s",
 * "1h 02m". Returns "0s" for non-positive / non-finite input.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  if (ms < 1000) return `${Math.round(ms)}ms`
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) {
    const s = ms / 1000
    return `${s >= 10 ? String(Math.round(s)) : s.toFixed(1)}s`
  }
  const totalMin = Math.floor(totalSec / 60)
  const secRem = totalSec % 60
  if (totalMin < 60) return `${totalMin}m ${String(secRem).padStart(2, "0")}s`
  const hours = Math.floor(totalMin / 60)
  const minRem = totalMin % 60
  return `${hours}h ${String(minRem).padStart(2, "0")}m`
}

/**
 * Supported currency codes
 */
export type CurrencyCode = "USD" | "CNY"

/**
 * Currency configuration
 */
export interface CurrencyConfig {
  code: CurrencyCode
  symbol: string
  name: string
  locale: string
  /** Exchange rate relative to USD (1 USD = X units) */
  rateFromUSD: number
  /** Decimal places for display */
  decimals: number
  /** Label for "free" in this locale */
  freeLabel: string
  /** Position of symbol: 'prefix' or 'suffix' */
  symbolPosition: "prefix" | "suffix"
}

/**
 * Supported currencies with exchange rates
 * Rates are approximate and should be updated periodically
 */
export const CURRENCIES: Record<CurrencyCode, CurrencyConfig> = {
  USD: {
    code: "USD",
    symbol: "$",
    name: "US Dollar",
    locale: "en",
    rateFromUSD: 1,
    decimals: 2,
    freeLabel: "Free",
    symbolPosition: "prefix",
  },
  CNY: {
    code: "CNY",
    rateFromUSD: CNY_PER_USD,
    symbol: "¥",
    name: "人民币",
    locale: "zh-CN",
    decimals: 2,
    freeLabel: "免费",
    symbolPosition: "prefix",
  },
}

/**
 * Map language setting to default currency
 */
export const LOCALE_CURRENCY_MAP: Record<string, CurrencyCode> = {
  en: "USD",
  "zh-CN": "CNY",
}

/**
 * Get the default currency for a given language/locale
 */
export function getCurrencyForLocale(locale: string): CurrencyCode {
  return LOCALE_CURRENCY_MAP[locale] || "USD"
}

/**
 * Convert a USD amount to another currency
 */
export function convertCurrency(amountUSD: number, targetCurrency: CurrencyCode): number {
  const config = CURRENCIES[targetCurrency]
  return amountUSD * config.rateFromUSD
}

/**
 * Format cost in a specific currency
 */
export function formatCostInCurrency(costUSD: number, currency: CurrencyCode = "USD"): string {
  const config = CURRENCIES[currency]

  if (costUSD === 0) return config.freeLabel

  const converted = convertCurrency(costUSD, currency)

  if (converted < Math.pow(10, -config.decimals)) {
    return config.symbolPosition === "prefix"
      ? `<${config.symbol}${Math.pow(10, -config.decimals).toFixed(config.decimals)}`
      : `<${Math.pow(10, -config.decimals).toFixed(config.decimals)}${config.symbol}`
  }

  const formatted = converted.toFixed(config.decimals)
  return config.symbolPosition === "prefix"
    ? `${config.symbol}${formatted}`
    : `${formatted}${config.symbol}`
}

/**
 * Format cost (backward-compatible, USD only)
 */
export function formatCost(cost: number): string {
  return formatCostInCurrency(cost, "USD")
}
