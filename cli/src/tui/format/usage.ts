/**
 * Pure formatters for the status footer + usage panel: token/cost humanizers and
 * context-window occupancy. Reuses the desktop's per-model context-window table
 * (`getModelContextWindow`) so the CLI and app agree.
 */
import { createCliTranslator, type CliLocale } from "../i18n"
import { getModelContextWindow, tokensInWindow } from "@/lib/usage/context-usage"
import { costFromTokensUsd } from "@/lib/usage/pricing"
import { UNKNOWN_COST } from "@/lib/usage/session-analytics"
import type { ModelPricing } from "@cognia/provider-types/provider"

import type { SessionTotals, UsageInfo } from "../state/types"

/** A zeroed session-totals accumulator. */
export function emptySessionTotals(): SessionTotals {
  return {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    durationMs: 0,
    turns: 0,
    unpricedTurns: 0,
  }
}

/**
 * Estimate USD saved by prompt-cache reads versus paying the full input rate
 *. Returns `null` when pricing lacks a base prompt rate or no cache reads
 * occurred.
 */
export function cacheSavingsUsd(
  cacheReadTokens: number | undefined,
  pricing?: Partial<ModelPricing>
): number | null {
  if (!cacheReadTokens || cacheReadTokens <= 0) return null
  const promptRate = pricing?.promptPer1M
  if (typeof promptRate !== "number" || promptRate <= 0) return null
  const cacheReadRate =
    typeof pricing?.cachedInputPer1M === "number" ? pricing.cachedInputPer1M : promptRate * 0.1
  const saved = (cacheReadTokens / 1_000_000) * Math.max(0, promptRate - cacheReadRate)
  return saved > 0 ? saved : null
}

/** Unified token total (fresh input + cache read + cache creation + output),
 * matching `modelUsageRows` so footer and usage panel never disagree. */
export function totalUsageTokens(usage: UsageInfo | undefined): number {
  if (!usage) return 0
  return (
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cacheReadInputTokens ?? 0) +
    (usage.cacheCreationInputTokens ?? 0)
  )
}

/** Unified session token total (fresh input + cache read + cache write + output, P39). */
export function totalSessionTokens(totals: SessionTotals): number {
  return (
    totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheCreationTokens
  )
}

/**
 * Price one turn's tokens from per-1M-token rates. Used as the cost fallback
 * when the SDK didn't report a `totalCostUsd` — the ai-sdk dispatch path always
 * emits `total_cost_usd: 0` for non-Anthropic providers, so without this the
 * footer's cost segment would stay "$0.00" while tokens climb. Delegates to the
 * shared {@link costFromTokensUsd} so the CLI and the desktop price an identical
 * turn identically: explicit cache rates win, otherwise cache reads/writes fall
 * back to the Anthropic input-rate multipliers (0.1× / 1.25×) — not the full
 * input rate, which used to over-charge cached reads ~10×. Returns 0 when no
 * usable rate is known.
 */
export function costFromUsage(usage: UsageInfo, pricing?: Partial<ModelPricing>): number {
  return costFromTokensUsd(
    {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
    },
    pricing ?? null
  )
}

/**
 * One turn's USD cost: the SDK-reported figure when present (paid API), else the
 * priced-from-tokens estimate (ai-sdk / subscription paths report `0`). Shared by
 * the session-total accumulator and the cost-trend sparkline so they never drift.
 */
export function turnCostUsd(usage: UsageInfo, pricing?: Partial<ModelPricing>): number {
  return usage.totalCostUsd && usage.totalCostUsd > 0
    ? usage.totalCostUsd
    : costFromUsage(usage, pricing)
}

/**
 * One turn's USD cost, or `null` when nothing priced it: the SDK reported no
 * positive figure and no base rate is known for the model. The same rule
 * {@link formatCostKnown} applies, per turn — a `0` from an unpriced model is
 * "unknown", never "free" (ADR-0253 §10). Feeds the cost-trend history.
 */
export function knownTurnCostUsd(usage: UsageInfo, pricing?: Partial<ModelPricing>): number | null {
  const cost = turnCostUsd(usage, pricing)
  return cost > 0 || hasBaseRate(pricing) ? cost : null
}

/**
 * Fold one turn's usage into the running session totals (pure). When `usage`
 * carries no positive `totalCostUsd` (the common case for ai-sdk / subscription
 * providers) the cost is estimated from `pricing` so the footer keeps in sync;
 * a turn nothing priced counts in `unpricedTurns` instead of as free.
 */
export function accumulateUsage(
  totals: SessionTotals,
  usage: UsageInfo,
  pricing?: Partial<ModelPricing>
): SessionTotals {
  const turnCost = knownTurnCostUsd(usage, pricing)
  const providerCost = usage.providerCost
  const providerCosts =
    providerCost && providerCost.currency
      ? {
          ...totals.providerCosts,
          [providerCost.currency]:
            (totals.providerCosts?.[providerCost.currency] ?? 0) + providerCost.amount,
        }
      : totals.providerCosts
  const nextReasoning = (totals.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0)
  return {
    costUsd: totals.costUsd + (turnCost ?? 0),
    inputTokens: totals.inputTokens + (usage.inputTokens ?? 0),
    outputTokens: totals.outputTokens + (usage.outputTokens ?? 0),
    cacheReadTokens: totals.cacheReadTokens + (usage.cacheReadInputTokens ?? 0),
    cacheCreationTokens: totals.cacheCreationTokens + (usage.cacheCreationInputTokens ?? 0),
    ...(nextReasoning > 0 ? { reasoningTokens: nextReasoning } : {}),
    durationMs: totals.durationMs + (usage.durationMs ?? 0),
    turns: totals.turns + 1,
    unpricedTurns: totals.unpricedTurns + (turnCost === null ? 1 : 0),
    ...(providerCosts === undefined ? {} : { providerCosts }),
  }
}

/**
 * Fold one turn's usage into the per-model totals map, attributing it to the
 * model that ran the turn. Empty/blank `modelId` is bucketed under "default" so a
 * turn is never dropped. Pure — returns a new map.
 */
export function accumulateModelTotals(
  modelTotals: Record<string, SessionTotals>,
  modelId: string,
  usage: UsageInfo,
  pricing?: Partial<ModelPricing>
): Record<string, SessionTotals> {
  const key = modelId || "default"
  const prev = modelTotals[key] ?? emptySessionTotals()
  return { ...modelTotals, [key]: accumulateUsage(prev, usage, pricing) }
}

/** Average reported output tokens per wall-clock second of the latest turn.
 * Includes tool/approval time in the provider duration; not model decode speed.
 * Missing telemetry is unknown, rather than an estimated character count. */
export function outputTokensPerSecond(usage: UsageInfo | undefined): number | null {
  const tokens = usage?.outputTokens
  const duration = usage?.durationMs
  if (
    tokens === undefined ||
    !Number.isFinite(tokens) ||
    tokens < 0 ||
    duration === undefined ||
    !Number.isFinite(duration) ||
    duration <= 0
  )
    return null
  const rate = tokens / (duration / 1000)
  return Number.isFinite(rate) ? rate : null
}

/** Tokens currently occupying the context window (the prompt side of a turn). */
export function contextTokens(usage: UsageInfo | undefined): number {
  return usage ? tokensInWindow(usage) : 0
}

/**
 * Context occupancy as a 0–100 integer percentage. `windowOverride` (the
 * per-model window resolved from the models.dev catalog) wins when positive;
 * otherwise the pattern-table window for `modelId` is used.
 */
export function contextPercent(
  usage: UsageInfo | undefined,
  modelId: string | undefined,
  windowOverride?: number
): number {
  const window =
    windowOverride && windowOverride > 0 ? windowOverride : getModelContextWindow(modelId)
  if (window <= 0) return 0
  const pct = Math.round((contextTokens(usage) / window) * 100)
  return Math.max(0, Math.min(100, pct))
}

/** Whether the provider explicitly reported prefix-cache usage for this turn. */
export function hasCacheTelemetry(usage: UsageInfo | undefined): boolean {
  return usage?.cacheReadInputTokens !== undefined || usage?.cacheCreationInputTokens !== undefined
}

/** Prompt-side cache efficiency, shared by turn and session presentations. */
export interface CacheSummary {
  promptTokens: number
  reusedTokens: number
  createdTokens: number
  freshTokens: number
  hitRate: number
  writeRate: number
  freshRate: number
}

function buildCacheSummary(fresh: number, reused: number, created: number): CacheSummary {
  const freshTokens = Math.max(0, fresh)
  const reusedTokens = Math.max(0, reused)
  const createdTokens = Math.max(0, created)
  const promptTokens = freshTokens + reusedTokens + createdTokens
  const ratio = (tokens: number) => (promptTokens > 0 ? tokens / promptTokens : 0)
  return {
    promptTokens,
    reusedTokens,
    createdTokens,
    freshTokens,
    hitRate: ratio(reusedTokens),
    writeRate: ratio(createdTokens),
    freshRate: ratio(freshTokens),
  }
}

/** Cache counters span every call in a turn. Pair them only with the
 * turn's uncached input. contextInputTokens includes cache and is last-call only. */
export function cacheSummary(usage: UsageInfo | undefined): CacheSummary {
  return buildCacheSummary(
    usage?.inputTokens ?? 0,
    usage?.cacheReadInputTokens ?? 0,
    usage?.cacheCreationInputTokens ?? 0
  )
}

/** Summarize the cumulative prompt cache composition for a session. */
export function sessionCacheSummary(totals: SessionTotals): CacheSummary {
  return buildCacheSummary(totals.inputTokens, totals.cacheReadTokens, totals.cacheCreationTokens)
}

/**
 * Fraction (0–1) of the prompt served from the prefix cache — the prefix-cache
 * hit rate the harness-design notes call out as the key cost lever. 0 when the
 * prompt side is empty.
 */
export function cacheHitRatio(usage: UsageInfo | undefined): number {
  return cacheSummary(usage).hitRate
}

/** Token breakdown of a turn for the composition bar (prompt side + output). */
export interface ContextComposition {
  /** Reused prefix-cache tokens. */
  cacheRead: number
  /** Newly written cache tokens. */
  cacheCreation: number
  /** Fresh (uncached) input tokens. */
  fresh: number
  /** Output (completion) tokens. */
  output: number
}

/** Decompose a turn's usage into reused / new-cache / fresh / output tokens. */
export function contextComposition(usage: UsageInfo | undefined): ContextComposition {
  return {
    cacheRead: usage?.cacheReadInputTokens ?? 0,
    cacheCreation: usage?.cacheCreationInputTokens ?? 0,
    fresh: usage?.inputTokens ?? 0,
    output: usage?.outputTokens ?? 0,
  }
}

/** Humanize a token count: 1234 → "1.2k", 1_200_000 → "1.2M". */
export function formatTokens(n: number | undefined): string {
  if (!n || n <= 0) return "0"
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/**
 * Compact elapsed-time label for the live "working" indicator (Codex-style):
 * `< 1m → "47s"`, `< 1h → "4m 07s"`, `≥ 1h → "1h 02m 09s"`. Sub-minute shows bare
 * seconds; minutes/hours zero-pad the trailing fields so the width stays steady
 * as the timer ticks. Negative / NaN inputs clamp to "0s".
 */
export function formatElapsed(ms: number | undefined): string {
  const totalSec = Math.max(0, Math.floor((ms ?? 0) / 1000))
  if (!Number.isFinite(totalSec)) return "0s"
  if (totalSec < 60) return `${totalSec}s`
  const s = totalSec % 60
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return `${totalMin}m ${String(s).padStart(2, "0")}s`
  const m = totalMin % 60
  const h = Math.floor(totalMin / 60)
  return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`
}

/** Humanize a USD cost. Sub-cent costs keep 4 decimals; otherwise 2–3. */
export function formatCost(usd: number | undefined): string {
  if (!usd || usd <= 0) return "$0.00"
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}

/** Whether a pricing record carries a usable base (prompt or completion) rate. */
function hasBaseRate(pricing?: Partial<ModelPricing>): boolean {
  return (
    !!pricing &&
    (typeof pricing.promptPer1M === "number" || typeof pricing.completionPer1M === "number")
  )
}

/**
 * Format a cost while distinguishing a genuinely-free `$0` from "pricing
 * unknown": shows the dollar figure when the cost is positive or the model's
 * price is known, otherwise "—" so an unpriced model isn't read as free.
 */
export function formatCostKnown(usd: number | undefined, known: boolean): string {
  if ((usd ?? 0) > 0 || known) return formatCost(usd)
  return UNKNOWN_COST
}

/**
 * Cost of a bucket of turns, honest about the unpriced ones — the CLI's
 * rendering of the shared `formatBucketCost` rule (ADR-0253 §10), kept in the
 * CLI's own number format ({@link formatCost}: "$0.00", 4 decimals sub-cent)
 * rather than the app's currency formatter ("Free", "<$0.01"). Every turn
 * unpriced → "—"; some unpriced → "≥ $X" (the sum is a lower bound); none
 * unpriced (or no turns yet) → the plain figure.
 */
export function formatCostBucket(usd: number, unpricedTurns: number, turns: number): string {
  if (turns > 0 && unpricedTurns >= turns) return UNKNOWN_COST
  if (unpricedTurns <= 0) return formatCost(usd)
  return `≥ ${formatCost(usd)}`
}

/** Humanize a provider-denominated cost (Devin's ACU, plan credits, …). */
export function formatProviderCost(amount: number, currency: string): string {
  return `${Number(amount.toFixed(2))} ${currency}`
}

/**
 * Session-cost display: USD when a dollar figure is known (a lower bound "≥ $X"
 * when some turns were unpriced), otherwise the provider's own units
 * ("1.2 ACU"), otherwise "—". Never relabels. `known` (the active model's
 * pricing) only decides the empty session, before any turn has been counted.
 */
export function formatSessionCost(totals: SessionTotals, known: boolean): string {
  const usd =
    totals.turns > 0
      ? formatCostBucket(totals.costUsd, totals.unpricedTurns, totals.turns)
      : formatCostKnown(totals.costUsd, known)
  if (usd !== UNKNOWN_COST) return usd
  const parts = Object.entries(totals.providerCosts ?? {}).map(([currency, amount]) =>
    formatProviderCost(amount, currency)
  )
  return parts.length > 0 ? parts.join(" + ") : UNKNOWN_COST
}

/**
 * The footer's cost read-out: the session bucket when totals are tracked, else
 * the latest turn's own figure — which, carrying no price, is known only when
 * the SDK reported a positive amount.
 */
export function footerCost(totals?: SessionTotals, usage?: UsageInfo): string {
  if (totals) return formatCostBucket(totals.costUsd, totals.unpricedTurns, totals.turns)
  return usage ? formatCostKnown(usage.totalCostUsd, false) : formatCost(0)
}

/** Shorten a long absolute path for the footer: keep the last two segments. */
export function shortenCwd(cwd: string, max = 40): string {
  if (cwd.length <= max) return cwd
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return "…" + cwd.slice(-(max - 1))
  return "…/" + parts.slice(-2).join("/")
}

export interface UsageRow {
  label: string
  value: string
}

/**
 * Detailed rows for the expandable usage panel. The Input/Output/Cache/Context
 * rows describe the latest turn; when `totals` is supplied the panel also shows
 * the cumulative session cost + token count.
 */
export function usagePanelRows(
  usage: UsageInfo | undefined,
  modelId: string | undefined,
  totals?: SessionTotals,
  windowOverride?: number,
  pricing?: Partial<ModelPricing>,
  locale?: CliLocale
): UsageRow[] {
  const t = createCliTranslator(locale, "cliUiContext")
  const u = usage ?? {}
  const window =
    windowOverride && windowOverride > 0 ? windowOverride : getModelContextWindow(modelId)
  const costKnown = hasBaseRate(pricing)
  const cacheReported = hasCacheTelemetry(usage)
  const outputRate = outputTokensPerSecond(usage)
  const rows: UsageRow[] = [
    { label: t("usage.model"), value: modelId || t("usage.default") },
    { label: t("usage.input"), value: formatTokens(u.inputTokens) },
    { label: t("usage.output"), value: formatTokens(u.outputTokens) },
    ...(outputRate === null
      ? []
      : [{ label: t("usage.outputRateTurnAvg"), value: `${outputRate.toFixed(1)} tok/s` }]),
    // Reasoning tokens are a subset of output (already billed at the output
    // rate) — shown only when the provider broke them out, for observability.
    ...(u.reasoningTokens && u.reasoningTokens > 0
      ? [{ label: t("usage.reasoning"), value: formatTokens(u.reasoningTokens) }]
      : []),
    {
      label: t("usage.total"),
      value: formatTokens(totalUsageTokens(u)),
    },
    {
      label: t("usage.cacheRead"),
      value:
        u.cacheReadInputTokens !== undefined
          ? formatTokens(u.cacheReadInputTokens)
          : t("usage.unknown"),
    },
    {
      label: t("usage.cacheWrite"),
      value:
        u.cacheCreationInputTokens !== undefined
          ? formatTokens(u.cacheCreationInputTokens)
          : t("usage.unknown"),
    },
    {
      label: t("usage.cacheHit"),
      value:
        cacheReported && u.inputTokens !== undefined
          ? `${Math.round(cacheHitRatio(usage) * 100)}%`
          : t("usage.unknown"),
    },
    {
      label: t("usage.context"),
      value: t("usage.occupancy", {
        percent: contextPercent(usage, modelId, window),
        limit: formatTokens(window),
      }),
    },
  ]
  if (totals) {
    const sessionCache = sessionCacheSummary(totals)
    const sessionCacheReported =
      cacheReported || totals.cacheReadTokens > 0 || totals.cacheCreationTokens > 0
    const saved = cacheSavingsUsd(totals.cacheReadTokens, pricing)
    rows.push(
      { label: t("usage.sessionInput"), value: formatTokens(totals.inputTokens) },
      { label: t("usage.sessionOutput"), value: formatTokens(totals.outputTokens) },
      ...(totals.reasoningTokens && totals.reasoningTokens > 0
        ? [{ label: t("usage.sessionReasoning"), value: formatTokens(totals.reasoningTokens) }]
        : []),
      {
        label: t("usage.sessionCacheR"),
        value: sessionCacheReported ? formatTokens(totals.cacheReadTokens) : t("usage.unknown"),
      },
      {
        label: t("usage.sessionCacheW"),
        value: sessionCacheReported ? formatTokens(totals.cacheCreationTokens) : t("usage.unknown"),
      },
      ...(sessionCacheReported
        ? [
            { label: t("usage.sessionPrompt"), value: formatTokens(sessionCache.promptTokens) },
            {
              label: t("usage.sessionCacheHit"),
              value: `${Math.round(sessionCache.hitRate * 100)}%`,
            },
          ]
        : []),
      ...(saved !== null ? [{ label: t("usage.cacheSavings"), value: formatCost(saved) }] : []),
      { label: t("usage.sessionTokens"), value: formatTokens(totalSessionTokens(totals)) },
      { label: t("usage.sessionCost"), value: formatSessionCost(totals, costKnown) },
      {
        label: t("usage.duration"),
        value: totals.durationMs ? `${(totals.durationMs / 1000).toFixed(1)}s` : "—",
      }
    )
  } else {
    const turnCost = formatCostKnown(u.totalCostUsd, costKnown)
    rows.push(
      {
        label: t("usage.cost"),
        value:
          turnCost !== UNKNOWN_COST
            ? turnCost
            : u.providerCost?.currency
              ? formatProviderCost(u.providerCost.amount, u.providerCost.currency)
              : UNKNOWN_COST,
      },
      {
        label: t("usage.duration"),
        value: u.durationMs ? `${(u.durationMs / 1000).toFixed(1)}s` : "—",
      }
    )
  }
  return rows
}

/** One model's cumulative usage, humanized for the "Usage by model" table. */
export interface ModelUsageRow {
  /** Model id (the bucket key; "default" when the turn carried no model). */
  model: string
  input: string
  output: string
  cacheRead: string
  cacheWrite: string
  cacheHit: string
  cost: string
  /** Raw cost for sorting/sharing — heaviest model first. */
  costUsd: number
  /** Raw total tokens (in+out) for sorting when costs tie (all-unpriced). */
  totalTokens: number
}

/**
 * Build the per-model usage rows for the panel's "Usage by model" section,
 * mirroring Claude Code's `/usage` breakdown (input / output / cache read /
 * cache write + cost per model). Rows are sorted heaviest-first: by cost, then
 * by total tokens (so an all-unpriced session still ranks sensibly), then by
 * model id for a stable order. Models that contributed no tokens are dropped.
 */
export function modelUsageRows(modelTotals: Record<string, SessionTotals>): ModelUsageRow[] {
  return Object.entries(modelTotals)
    .map(([model, t]) => {
      const cache = sessionCacheSummary(t)
      return {
        model,
        input: formatTokens(t.inputTokens),
        output: formatTokens(t.outputTokens),
        cacheRead: formatTokens(t.cacheReadTokens),
        cacheWrite: formatTokens(t.cacheCreationTokens),
        cacheHit:
          t.cacheReadTokens > 0 || t.cacheCreationTokens > 0
            ? `${Math.round(cache.hitRate * 100)}%`
            : "—",
        cost: formatSessionCost(t, false),
        costUsd: t.costUsd,
        totalTokens: totalSessionTokens(t),
      }
    })
    .filter((r) => r.totalTokens > 0)
    .sort(
      (a, b) =>
        b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)
    )
}
