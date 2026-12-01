import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY, type Options } from "@anthropic-ai/claude-agent-sdk"
import { stableAppendSystemPrompt } from "@cognia/agent-contracts/session-operations"
// Translators from cognia's sidecar-protocol prompt/thinking fields into the
// *typed* `@anthropic-ai/claude-agent-sdk` `query()` Options shape.
//
// Why this exists: the SDK 0.3.x public `Options` type no longer carries a
// top-level `appendSystemPrompt` field — it lives only on the internal control
// protocol now. Rather than rely on the runtime still tolerating the untyped
// field, we fold the stable base prompt and the dynamic appended sections into
// the typed custom-prompt form with snapshot:false. When a per-turn
// `dynamicSystemPrompt` suffix is declared, we split it off and insert
// `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` so the bundled Claude CLI caches everything
// above the boundary and only streams the volatile tail uncached.
// Likewise the deprecated `maxThinkingTokens` option is translated into the
// typed `thinking` config (`ThinkingEnabled`).

/**
 * Fold a base system prompt, an appended block, and an optional declared
 * dynamic suffix into the typed `systemPrompt` shape. Emptiness is judged after
 * trimming, but the original (untrimmed) content is preserved. Returns:
 *   - `undefined`      when neither part has content (SDK keeps its default),
 *   - a custom prompt with snapshot:false for Cognia-generated instructions,
 *   - an explicit SDK custom/preset object preserving its snapshot policy.
 */
export function foldSystemPrompt(
  base: unknown,
  append?: unknown,
  dynamicTail?: unknown
): Options["systemPrompt"] {
  if (base && typeof base === "object" && !Array.isArray(base)) {
    if ((base as { type?: unknown }).type === "custom")
      return {
        ...(base as Extract<NonNullable<Options["systemPrompt"]>, { type: "custom" }>),
        prompt: foldPromptParts((base as { prompt?: unknown }).prompt, append, dynamicTail) ?? "",
      }
    if ((base as { type?: unknown }).type === "preset") {
      const folded = foldPromptParts((base as { append?: unknown }).append, append, dynamicTail)
      return {
        ...(base as Extract<NonNullable<Options["systemPrompt"]>, { type: "preset" }>),
        ...(folded === undefined
          ? {}
          : { append: Array.isArray(folded) ? folded.join("\n\n") : folded }),
      }
    }
  }
  const prompt = foldPromptParts(base, append, dynamicTail)
  return prompt === undefined ? undefined : { type: "custom", prompt, snapshot: false }
}

function foldPromptParts(
  base: unknown,
  append?: unknown,
  dynamicTail?: unknown
): string | string[] | undefined {
  const b = Array.isArray(base)
    ? base.filter((part) => typeof part === "string" && part.trim().length > 0)
    : typeof base === "string" && base.trim().length > 0
      ? [base]
      : []
  const a = typeof append === "string" ? append : ""
  const dyn = typeof dynamicTail === "string" ? dynamicTail.trim() : ""

  if (dyn) {
    const trimmedAppend = a.trim()
    if (trimmedAppend.length === 0) {
      return [...b, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, dyn]
    }
    if (trimmedAppend === dyn) {
      return [...b, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, a]
    }
    if (trimmedAppend.length > dyn.length && trimmedAppend.endsWith(dyn)) {
      const stableHead = stableAppendSystemPrompt(a, dyn)
      const staticParts = [...b, ...(stableHead ? [stableHead] : [])]
      return [...staticParts, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, dyn]
    }
    return [...b, a, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, dyn]
  }

  const parts = [...b, ...(a.trim().length > 0 ? [a] : [])]
  if (parts.length === 0) return undefined
  if (parts.length === 1) return parts[0]
  return parts
}

/**
 * Translate the deprecated `maxThinkingTokens` budget into the typed `thinking`
 * config. Zero requests disabled thinking; SDK 0.3.300+ uses adaptive thinking
 * on models that cannot disable it. Invalid or omitted budgets leave the
 * model default intact.
 *
 */
export function thinkingFromBudget(maxThinkingTokens: unknown): Options["thinking"] {
  if (maxThinkingTokens === 0) return { type: "disabled" }
  if (
    typeof maxThinkingTokens === "number" &&
    Number.isInteger(maxThinkingTokens) &&
    maxThinkingTokens > 0
  ) {
    return { type: "enabled", budgetTokens: maxThinkingTokens }
  }
  return undefined
}
