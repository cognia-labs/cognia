/**
 * Pure parser + formatters for the LIVE Anthropic API rate-limit headers.
 *
 * The sidecar's `src/platform/net/fetch-interceptor.ts` captures every `anthropic-ratelimit-*`
 * response header from `api.anthropic.com` and writes it to stdout as a
 * `usage_headers` message. The TUI subscribes to that channel
 * (`useAgentSession`) and folds the headers into a {@link RateLimitSnapshot}
 * here, which the `/limits` panel renders as a live "API rate limits" block and
 * the optional `ratelimit` footer segment summarizes.
 *
 * This is a DIFFERENT data source from the subscription/account windows in
 * `runtime/limits-data.ts`: those answer "how much of my plan have I used"; these
 * answer "how close is this API key to a per-window 429". Both render as bars but
 * never share a number, so they stay separate types.
 *
 * Kept pure (clock injected) so the reset math stays deterministic + tested.
 */
import { formatResetCountdown, meterColor, type MeterColorToken } from "./limits"
import type { LimitsMeterStatus } from "@cognia/plugin-contract/types/subscription/index"

/** The four per-window quotas Anthropic reports on a response. */
export type RateLimitKind = "requests" | "tokens" | "input-tokens" | "output-tokens"

/** One live quota window parsed from the response headers. */
export interface RateLimitMeter {
  kind: RateLimitKind
  /** English display label (the Ink TUI is English). */
  label: string
  /** Short unit suffix for the right-aligned figure ("req" | "tok"). */
  unit: string
  limit: number
  remaining: number
  /** Consumed share of the window, 0-100 (clamped). */
  usedPct: number
  /** Epoch ms the window resets, or null when the header was unparseable. */
  resetAt: number | null
}

/** The latest live rate-limit reading captured from the API. */
export interface RateLimitSnapshot {
  meters: RateLimitMeter[]
  /** Epoch ms the headers were observed (drives "as of" staleness, if shown). */
  capturedAt: number
}

const KINDS: { kind: RateLimitKind; label: string; unit: string }[] = [
  { kind: "requests", label: "Requests", unit: "req" },
  { kind: "tokens", label: "Tokens", unit: "tok" },
  { kind: "input-tokens", label: "Input tokens", unit: "tok" },
  { kind: "output-tokens", label: "Output tokens", unit: "tok" },
]

/** Finite-number coercion: returns null for missing / non-numeric headers. */
function num(value: string | undefined): number | null {
  if (value == null) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** Parse a Go/OpenAI-style duration string like `"1m30s"`, `"500ms"`, `"2h15m"`. */
function parseDurationMs(value: string): number | null {
  const re = /(\d+(?:\.\d+)?)(ms|d|h|m|s)/gi
  let total = 0
  let consumed = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(value)) !== null) {
    if (match.index !== consumed) return null
    consumed += match[0].length
    const amount = Number(match[1])
    const unit = match[2].toLowerCase()
    if (!Number.isFinite(amount)) return null
    if (unit === "ms") total += amount
    else if (unit === "s") total += amount * 1_000
    else if (unit === "m") total += amount * 60_000
    else if (unit === "h") total += amount * 3_600_000
    else if (unit === "d") total += amount * 86_400_000
  }
  return consumed > 0 && consumed === value.length ? Math.round(total) : null
}

/**
 * Parse a `*-reset` header into epoch ms:
 *  1. Pure numeric seconds (`"0"`, `"5"`, `"60"`, `"3600"`) → `now + secs * 1000`
 *     (checked BEFORE `Date.parse`, because V8 parses `"60"` as 1959-12-31!).
 *  2. Duration strings (`"1m30s"`, `"500ms"`, OpenAI `x-ratelimit-reset-*`) → `now + ms`.
 *  3. RFC-3339 / HTTP-date strings → `Date.parse`.
 */
export function parseResetAt(value: string | undefined, now: number): number | null {
  if (value == null) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed)
    return Number.isFinite(secs) ? now + secs * 1000 : null
  }
  const durationMs = parseDurationMs(trimmed)
  if (durationMs !== null) return now + durationMs
  const iso = Date.parse(trimmed)
  return Number.isFinite(iso) ? iso : null
}

/** usedPct = (limit - remaining) / limit, clamped to 0-100 (limit 0 → 0). */
function usedPctOf(limit: number, remaining: number): number {
  if (limit <= 0) return 0
  const pct = ((limit - remaining) / limit) * 100
  return Math.max(0, Math.min(100, Math.round(pct)))
}

/**
 * Fold captured API rate-limit headers into a snapshot. Supports:
 *  - Anthropic `anthropic-ratelimit-<kind>-{limit,remaining,reset}`
 *  - OpenAI / OpenRouter `x-ratelimit-{limit,remaining,reset}-{requests,tokens}`
 *  - Standard IETF `ratelimit-{limit,remaining,reset}`
 */
export function parseRateLimitHeaders(
  headers: Record<string, string>,
  now: number
): RateLimitSnapshot | null {
  const lower: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  const meters: RateLimitMeter[] = []
  for (const { kind, label, unit } of KINDS) {
    const prefix = `anthropic-ratelimit-${kind}-`
    const limit = num(lower[`${prefix}limit`])
    const remaining = num(lower[`${prefix}remaining`])
    if (limit == null || remaining == null) continue
    meters.push({
      kind,
      label,
      unit,
      limit,
      remaining,
      usedPct: usedPctOf(limit, remaining),
      resetAt: parseResetAt(lower[`${prefix}reset`], now),
    })
  }
  if (meters.length === 0) {
    // OpenAI / OpenRouter `x-ratelimit-{limit,remaining,reset}-{requests,tokens}`
    for (const { kind, label, unit } of KINDS.slice(0, 2)) {
      const limit = num(lower[`x-ratelimit-limit-${kind}`])
      const remaining = num(lower[`x-ratelimit-remaining-${kind}`])
      if (limit == null || remaining == null) continue
      meters.push({
        kind,
        label,
        unit,
        limit,
        remaining,
        usedPct: usedPctOf(limit, remaining),
        resetAt: parseResetAt(lower[`x-ratelimit-reset-${kind}`], now),
      })
    }
  }
  if (meters.length === 0) {
    // IETF standard `ratelimit-{limit,remaining,reset}`
    const limit = num(lower["ratelimit-limit"] ?? lower["x-ratelimit-limit"])
    const remaining = num(lower["ratelimit-remaining"] ?? lower["x-ratelimit-remaining"])
    if (limit != null && remaining != null) {
      meters.push({
        kind: "requests",
        label: "Requests",
        unit: "req",
        limit,
        remaining,
        usedPct: usedPctOf(limit, remaining),
        resetAt: parseResetAt(lower["ratelimit-reset"] ?? lower["x-ratelimit-reset"], now),
      })
    }
  }
  if (meters.length === 0) return null
  return { meters, capturedAt: now }
}

/** Severity from consumed share — mirrors the subscription meter thresholds. */
export function rateLimitSeverity(usedPct: number): LimitsMeterStatus {
  if (usedPct >= 100) return "exceeded"
  if (usedPct >= 90) return "crit"
  if (usedPct >= 75) return "warn"
  return "ok"
}

/** Theme palette token for a meter's bar fill, reusing the subscription mapping. */
export function rateLimitColor(usedPct: number): MeterColorToken {
  return meterColor(rateLimitSeverity(usedPct))
}

/** A toast-worthy rate-limit warning, derived from the worst meter in a snapshot. */
export interface RateLimitWarning {
  severity: "warn" | "error"
  message: string
  hint: string
  /** The bucket that triggered it — used by the caller to de-dupe repeats. */
  level: "crit" | "exceeded"
}

/**
 * Turn a live snapshot into a warning when the worst meter is crit (≥90%) or
 * exceeded (≥100%), else null. Pure; the caller de-dupes so a stream of headers
 * near the limit doesn't spam a toast every response.
 */
export function rateLimitWarning(snapshot: RateLimitSnapshot): RateLimitWarning | null {
  let worst: RateLimitMeter | null = null
  for (const m of snapshot.meters) {
    if (!worst || m.usedPct > worst.usedPct) worst = m
  }
  if (!worst) return null
  const sev = rateLimitSeverity(worst.usedPct)
  const pct = Math.round(worst.usedPct)
  if (sev === "exceeded") {
    return {
      severity: "error",
      message: `Rate limit reached — ${worst.label} at ${pct}%`,
      hint: "Requests may fail until the window resets — see /limits.",
      level: "exceeded",
    }
  }
  if (sev === "crit") {
    return {
      severity: "warn",
      message: `Approaching rate limit — ${worst.label} at ${pct}%`,
      hint: "Slow down or check the reset window with /limits.",
      level: "crit",
    }
  }
  return null
}

/** Reset subtitle for a live meter, or null when there's no parseable reset. */
export function rateLimitResetText(resetAt: number | null, now: number): string | null {
  return formatResetCountdown(resetAt, now)
}

/** Right-aligned figure: "1,234 tok left" (uses the meter's own unit). */
export function rateLimitRightLabel(m: RateLimitMeter): string {
  return `${m.remaining.toLocaleString("en-US")} ${m.unit} left`
}

/**
 * The tightest remaining headroom across all windows, as a whole percent — the
 * footer's one-glyph "how close to a 429" summary. null when no meter has a
 * positive limit. Lower = closer to throttling.
 */
export function tightestRemainingPct(snapshot: RateLimitSnapshot): number | null {
  let min: number | null = null
  for (const m of snapshot.meters) {
    if (m.limit <= 0) continue
    const remPct = Math.max(0, Math.min(100, Math.round((m.remaining / m.limit) * 100)))
    if (min == null || remPct < min) min = remPct
  }
  return min
}
