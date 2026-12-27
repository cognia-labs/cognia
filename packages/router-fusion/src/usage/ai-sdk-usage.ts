/**
 * Unified AI SDK usage extraction for Router + Fusion billing (ADR-0188).
 *
 * Keeps the renderer role-call adapter and the sidecar call-ledger gate on the
 * exact same billing contract:
 *  - Missing usage stays `null` (so a succeeded call without provider usage is
 *    booked at its conservative reservation as `estimated`, never `actual: 0`).
 *  - Anthropic's 5m vs 1h cache-write TTL split survives from `usage.raw` or
 *    `providerMetadata.anthropic` instead of collapsing into flat 5m writes.
 *  - Reasoning tokens and server-tool per-call charges are preserved when reported.
 */

import type { RawUsage } from "./normalize"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function firstNumber(...values: unknown[]): number | undefined {
  let sawZero = false
  for (const value of values) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      if (value > 0) return value
      sawZero = true
    }
  }
  return sawZero ? 0 : undefined
}

function hasInvalidNumericField(...values: unknown[]): boolean {
  return values.some((v) => typeof v === "number" && (!Number.isSafeInteger(v) || v < 0))
}

/**
 * Extract normalized `RawUsage` from an AI SDK v6/v7 `usage` object and
 * optional `providerMetadata`. Returns `null` when the provider reported
 * neither input nor output token counts (or malformed non-integer/negative counts).
 */
export function rawUsageFromAiSdk(value: unknown, providerMetadata?: unknown): RawUsage | null {
  if (!value || typeof value !== "object") return null
  const usage = record(value)
  const inputCandidates = [record(usage.inputTokens).total, usage.inputTokens, usage.promptTokens]
  const outputCandidates = [
    record(usage.outputTokens).total,
    usage.outputTokens,
    usage.completionTokens,
  ]
  if (hasInvalidNumericField(...inputCandidates, ...outputCandidates)) return null
  const input = firstNumber(...inputCandidates)
  const output = firstNumber(...outputCandidates)
  if (input === undefined && output === undefined) return null

  const anthropicMeta = record(record(providerMetadata).anthropic)
  const cacheRead = firstNumber(
    record(usage.inputTokens).cacheRead,
    usage.cachedInputTokens,
    usage.cacheReadInputTokens,
    usage.promptCacheHitTokens,
    record(usage.inputTokenDetails).cacheReadTokens
  )
  const cacheWrite = firstNumber(
    anthropicMeta.cacheCreationInputTokens,
    record(usage.inputTokens).cacheWrite,
    usage.cacheCreationInputTokens,
    record(usage.inputTokenDetails).cacheWriteTokens
  )
  const reasoning = firstNumber(
    record(usage.outputTokens).reasoning,
    record(usage.outputTokenDetails).reasoningTokens,
    usage.reasoningTokens
  )

  // AI SDK v7 preserves Anthropic's provider usage block under `usage.raw`;
  // older or custom wrappers may also place the split under `providerMetadata.anthropic`.
  const providerRaw = record(usage.raw)
  const rawSplit = record(providerRaw.cache_creation)
  const metaSplit = record(anthropicMeta.cacheCreation ?? anthropicMeta.cache_creation)
  const split5m =
    firstNumber(
      rawSplit.ephemeral_5m_input_tokens,
      metaSplit.ephemeral5mInputTokens,
      metaSplit.ephemeral_5m_input_tokens
    ) ?? 0
  const split1h =
    firstNumber(
      rawSplit.ephemeral_1h_input_tokens,
      metaSplit.ephemeral1hInputTokens,
      metaSplit.ephemeral_1h_input_tokens
    ) ?? 0

  const perCall: Record<string, number> = {}
  const serverToolUse = record(providerRaw.server_tool_use)
  for (const [tool, count] of Object.entries(serverToolUse)) {
    if (typeof count === "number" && Number.isFinite(count) && count > 0) {
      perCall[tool.replace(/_requests$/, "")] = count
    }
  }

  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(split5m > 0 || split1h > 0
      ? { cacheWrite5mTokens: split5m, cacheWrite1hTokens: split1h }
      : cacheWrite !== undefined && cacheWrite > 0
        ? { cacheWriteTokens: cacheWrite }
        : {}),
    ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    ...(Object.keys(perCall).length > 0 ? { perCall } : {}),
  }
}
