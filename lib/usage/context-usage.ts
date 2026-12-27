/**
 * Helpers for surfacing token / context-window usage in the UI.
 *
 * The Claude Agent SDK delivers usage numbers on a result message; the
 * adapter at `lib/chat/sdk-message-adapter.ts` already attaches them as
 * `metadata.usage` (shape = `UsageInfo`) on the most recent assistant
 * message. The composer's bottom toolbar reads from there.
 *
 * This module is the SINGLE source of truth for context-window occupancy. The
 * window of a model nobody declared one for comes from
 * `@cognia/provider-types/context-window`, which the router shares.
 *
 * IMPORTANT: that table and {@link AUTO_COMPACT_FRACTION} are MIRRORED in
 * `sidecar/src/context/compaction.ts` (the sidecar cannot import `lib/`). They
 * are kept in lock-step by `lib/usage/context-usage.compaction-parity.test.ts`
 * — update both sides together or that test goes red.
 */

import type { UIMessage } from "ai"
import type { SdkContextUsage } from "@cognia/agent-config-types"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import type { ContextLevel } from "@cognia/plugin-contract/lib/claude/usage"
import { getModelContextWindow } from "@cognia/provider-types/context-window"
export type { ContextLevel } from "@cognia/plugin-contract/lib/claude/usage"
export {
  DEFAULT_CONTEXT_WINDOW,
  getModelContextWindow,
} from "@cognia/provider-types/context-window"

/**
 * Fraction of the window at which Claude Code auto-compacts the conversation
 * (~83.5%). Drawn as the threshold marker on the indicator and reported by the
 * `/context` slash command. Exported so callers and tests share one constant.
 */
export const AUTO_COMPACT_FRACTION = 0.835

function hasUsableUsageFields(usage: UsageInfo | undefined): usage is UsageInfo {
  if (!usage) return false
  return (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.cacheReadInputTokens !== undefined ||
    usage.cacheCreationInputTokens !== undefined ||
    usage.contextTokens !== undefined ||
    usage.contextInputTokens !== undefined
  )
}

/**
 * Pull the latest *context-window occupancy* `UsageInfo` from the message log.
 * Walks from the tail so:
 *  - a trailing `compact-boundary` or `context-pruned` system marker with
 *    `metadata.projectionUsage` immediately resets the displayed occupancy;
 *  - an in-flight streaming assistant message with live `metadata.stepUsage`
 *    refreshes ctx% mid-turn without polluting settled turn billing totals.
 */
export function getLatestWindowUsage(messages: UIMessage[]): UsageInfo | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    const meta = (msg as { metadata?: Record<string, unknown> }).metadata
    if (msg.role === "system") {
      const projected = meta?.projectionUsage as UsageInfo | undefined
      if (
        typeof projected?.contextTokens === "number" &&
        Number.isSafeInteger(projected.contextTokens) &&
        projected.contextTokens >= 0
      )
        return projected
    }
    if (msg.role !== "assistant") continue
    if (!meta) continue
    const usage = (meta.usage ?? meta.stepUsage) as UsageInfo | undefined
    if (hasUsableUsageFields(usage)) return usage
  }
  return null
}

/**
 * Pull the latest *settled billed turn* `UsageInfo` from the message log.
 * Ignores system projection markers (`compact-boundary` / `context-pruned`)
 * and transient `stepUsage`, so "Latest turn Input / Output / Cached" readouts
 * stay populated after pruning or compaction.
 */
export function getLatestBilledTurnUsage(messages: UIMessage[]): UsageInfo | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== "assistant") continue
    const meta = (msg as { metadata?: Record<string, unknown> }).metadata
    const usage = meta?.usage as UsageInfo | undefined
    if (hasUsableUsageFields(usage)) return usage
  }
  return null
}

/** Alias of {@link getLatestWindowUsage} kept for existing callers and tests. */
export function getLatestUsage(messages: UIMessage[]): UsageInfo | null {
  return getLatestWindowUsage(messages)
}

/**
 * The model id that actually served the newest assistant turn (`metadata.run.modelId`),
 * or `null` when none is stamped. Mirrors {@link getLatestRunProviderId}.
 */
export function getLatestRunModelId(messages: UIMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== "assistant") continue
    const meta = (msg as { metadata?: Record<string, unknown> }).metadata
    const run = meta?.run as { modelId?: unknown } | undefined
    return typeof run?.modelId === "string" && run.modelId.trim() ? run.modelId : null
  }
  return null
}

/**
 * Which execution lane produced the newest assistant turn, from the `run`
 * metadata `use-agent-chat-controller` stamps on it (`"external"` for an
 * external agent, the provider id for the built-in path). `null` before any
 * assistant turn, and `null` when the newest one carries no lane.
 *
 * The context read-out needs this to avoid asserting the built-in sidecar's
 * compaction policy over a turn the sidecar never ran.
 *
 * It answers for the NEWEST assistant message and stops there — it does not
 * keep walking back for the most recent message that happens to carry a lane.
 * Doing so let a finished external turn speak for the turn after it whenever
 * that one had not been stamped yet (still streaming, or a send that aborted
 * before `attachRunMetadataToLastAssistant` ran), so the read-out said
 * "compaction is managed by the agent" and disabled "Compact now" on a session
 * the sidecar does run. An unstamped newest turn is an UNKNOWN lane, and every
 * caller already has a defined answer for null.
 */
export function getLatestRunProviderId(messages: UIMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== "assistant") continue
    const meta = (msg as { metadata?: Record<string, unknown> }).metadata
    const run = meta?.run as { providerId?: unknown } | undefined
    return typeof run?.providerId === "string" ? run.providerId : null
  }
  return null
}

/**
 * Tokens occupying the *active* context window after a turn.
 *
 * Everything the model saw on the latest turn counts: the fresh input, the
 * tokens read back from the prompt cache, AND the tokens written into the
 * cache (they were part of this turn's prompt), plus the assistant output
 * (which becomes part of the next turn's prompt). This matches how Claude
 * Code and Codex report current context occupancy.
 */
export function tokensInWindow(usage: UsageInfo): number {
  if (usage.contextTokens !== undefined) return usage.contextTokens
  // `contextInputTokens` is ALREADY the full last-step prompt including cache
  // read/write tokens — never re-add `cacheReadInputTokens` or
  // `cacheCreationInputTokens` on top of it (which double-counted cache).
  if (usage.contextInputTokens !== undefined && usage.contextInputTokens > 0) {
    return usage.contextInputTokens + (usage.outputTokens ?? 0)
  }
  const input = usage.inputTokens ?? 0
  const output = usage.outputTokens ?? 0
  const cacheRead = usage.cacheReadInputTokens ?? 0
  const cacheCreation = usage.cacheCreationInputTokens ?? 0
  return input + output + cacheRead + cacheCreation
}

/**
 * Cumulative billed usage across an entire session.
 *
 * Distinct from {@link tokensInWindow} (which reports the *current* window
 * occupancy = latest turn only). Here every assistant turn is summed, because
 * an API bill re-charges the full prompt on every turn — so the session total
 * is what the user actually pays. `turns` is the number of assistant turns
 * that carried usage metadata.
 */
export interface SessionUsageTotals {
  inputTokens: number
  outputTokens: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
  totalCostUsd: number
  turns: number
}

/**
 * Sum usage across every assistant turn in the message log. A turn counts when
 * its assistant message carries a `usage` metadata object — even one with only
 * a cost and no token counts (the SDK result can be cost-only).
 */
export function sumSessionUsage(messages: UIMessage[]): SessionUsageTotals {
  const total: SessionUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    totalCostUsd: 0,
    turns: 0,
  }
  for (const msg of messages) {
    if (msg.role !== "assistant") continue
    const meta = (msg as { metadata?: Record<string, unknown> }).metadata
    const usage = meta?.usage as UsageInfo | undefined
    if (!usage) continue
    total.inputTokens += usage.inputTokens ?? 0
    total.outputTokens += usage.outputTokens ?? 0
    total.cacheCreationInputTokens += usage.cacheCreationInputTokens ?? 0
    total.cacheReadInputTokens += usage.cacheReadInputTokens ?? 0
    total.totalCostUsd += usage.totalCostUsd ?? 0
    total.turns += 1
  }
  return total
}

/**
 * Map a fill fraction to a severity level. `crit` is reached at the
 * auto-compact threshold; `warn` covers the run-up to it.
 */
export function contextLevel(fraction: number, threshold = AUTO_COMPACT_FRACTION): ContextLevel {
  if (fraction >= threshold) return "crit"
  if (fraction >= 0.6) return "warn"
  return "ok"
}

/** Fully-resolved context-window occupancy for the indicator + slash commands. */
export interface ContextWindowUsage {
  /** Tokens currently in the window (latest turn). */
  used: number
  /** Window size for the model. */
  max: number
  /** `used / max`, clamped to [0, 1]. */
  fraction: number
  /** Tokens of headroom before the window is full. */
  remaining: number
  /** Severity bucket for coloring. */
  level: ContextLevel
  /** Absolute token count at which auto-compaction triggers. */
  compactThresholdTokens: number
  /**
   * Whether `used` came from real usage data. `false` means the runtime
   * reported nothing — the occupancy is UNKNOWN, not zero.
   */
  reported: boolean
  /** Which tier supplied `max` — the agent itself, a caller pin, or the table. */
  windowSource: "agent" | "override" | "catalog"
}

/**
 * Compute window occupancy from a single turn's usage. `usage` is the latest
 * turn (or null for a fresh session → 0 used). `maxOverride` lets callers pin
 * a window size (e.g. tests, or a non-default deployment).
 *
 * Window sizing has three tiers, most authoritative first:
 *
 * 1. `usage.contextWindow` — the size the *agent itself* reported for the live
 *    model (ACP `usage_update.size`, Codex `modelContextWindow`, pi-rpc
 *    `contextUsage.contextWindow`). An external agent may run a model this
 *    build has never heard of, so its own figure always wins.
 * 2. `maxOverride` — a caller-pinned window.
 * 3. The model table / conservative default.
 *
 * `reported` says whether occupancy came from real data at all. Callers must
 * not render `0%` when it is false: a session whose runtime publishes no usage
 * has an *unknown* window occupancy, not an empty one, and the system prompt
 * alone makes "empty" untrue.
 */
export function computeContextWindowUsage(
  usage: UsageInfo | null,
  modelId: string | undefined,
  maxOverride?: number
): ContextWindowUsage {
  const agentWindow =
    usage?.contextWindow !== undefined && usage.contextWindow > 0 ? usage.contextWindow : undefined
  const max = agentWindow ?? maxOverride ?? getModelContextWindow(modelId)
  const used = usage ? tokensInWindow(usage) : 0
  const fraction = max > 0 ? Math.min(1, used / max) : 0
  const threshold = usage?.autoCompactThreshold ?? AUTO_COMPACT_FRACTION
  return {
    used,
    max,
    fraction,
    remaining: Math.max(0, max - used),
    level: contextLevel(fraction, threshold),
    compactThresholdTokens: Math.round(max * threshold),
    reported: usage !== null,
    windowSource: agentWindow ? "agent" : maxOverride ? "override" : "catalog",
  }
}

/**
 * {@link computeContextWindowUsage}, preferring the SDK's authoritative live
 * reading when the runtime supplied one.
 *
 * The live `getContextUsage()` snapshot knows the TRUE window size and
 * occupancy, including the system prompt, tool schemas and memory a
 * message-derived estimate cannot see, so it wins whenever it reports a window.
 * Every surface that draws the window (the composer's ring, the conversation's
 * Usage & context panel) resolves it here, so they cannot disagree.
 */
export function resolveContextWindowUsage(
  sdkUsage: SdkContextUsage | null | undefined,
  usage: UsageInfo | null,
  modelId: string | undefined,
  maxOverride?: number
): ContextWindowUsage {
  if (sdkUsage && sdkUsage.maxTokens > 0) {
    const max = sdkUsage.maxTokens
    const used = sdkUsage.totalTokens
    const fraction = Math.min(1, Math.max(0, used / max))
    const autoCompactEnabled = sdkUsage.isAutoCompactEnabled ?? true
    const rawThreshold = sdkUsage.autoCompactThreshold
    // Handle both fraction (0..1] and absolute token count (> 1) thresholds.
    const thresholdFraction =
      rawThreshold === undefined || rawThreshold <= 0
        ? (usage?.autoCompactThreshold ?? AUTO_COMPACT_FRACTION)
        : rawThreshold > 1
          ? Math.min(1, rawThreshold / max)
          : rawThreshold
    const compactThresholdTokens = autoCompactEnabled ? Math.round(max * thresholdFraction) : 0
    return {
      used,
      max,
      fraction,
      remaining: Math.max(0, max - used),
      level: contextLevel(fraction, autoCompactEnabled ? thresholdFraction : AUTO_COMPACT_FRACTION),
      compactThresholdTokens,
      reported: true,
      windowSource: "agent",
    }
  }
  return computeContextWindowUsage(usage, modelId, maxOverride)
}
