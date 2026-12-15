import {
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  type Options,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk"
import { stableAppendSystemPrompt } from "@cognia/agent-contracts/session-operations"
import type { SendOptions } from "../../shared/wire/inbound.ts"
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
      // A preset's `append` is one string the CLI never splits at the dynamic
      // boundary, so the marker would reach the model as text: drop it.
      const text = Array.isArray(folded)
        ? folded.filter((part) => part !== SYSTEM_PROMPT_DYNAMIC_BOUNDARY).join("\n\n")
        : folded
      return {
        ...(base as Extract<NonNullable<Options["systemPrompt"]>, { type: "preset" }>),
        ...(text === undefined ? {} : { append: text }),
      }
    }
  }
  const prompt = foldPromptParts(base, append, dynamicTail)
  return prompt === undefined ? undefined : { type: "custom", prompt, snapshot: false }
}

/**
 * The SDK prompt a send runs on (ADR-0268 §2). A caller's own SDK prompt
 * (`claudeAgentSdk.systemPrompt`) wins. Enhanced Claude Code runs on the
 * `claude_code` preset with Cognia's whole prompt (its base, sections and
 * per-turn tail) appended, unrecorded because the append changes every turn;
 * pure runs on the preset alone. A send without a mode runs on Cognia's own
 * prompt.
 */
export function sendSystemPrompt(
  sendOptions: Pick<
    SendOptions,
    "claudeAgentSdk" | "engineMode" | "systemPrompt" | "appendSystemPrompt" | "dynamicSystemPrompt"
  >
): Options["systemPrompt"] {
  const { appendSystemPrompt, dynamicSystemPrompt } = sendOptions
  if (sendOptions.claudeAgentSdk?.systemPrompt !== undefined)
    return foldSystemPrompt(
      sendOptions.claudeAgentSdk.systemPrompt,
      appendSystemPrompt,
      dynamicSystemPrompt
    )
  if (sendOptions.engineMode === "pure") return { type: "preset", preset: "claude_code" }
  if (sendOptions.engineMode === "enhanced") {
    const appended = [sendOptions.systemPrompt, appendSystemPrompt]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join("\n\n")
    return foldSystemPrompt(
      { type: "preset", preset: "claude_code", snapshot: false },
      appended,
      dynamicSystemPrompt
    )
  }
  return foldSystemPrompt(sendOptions.systemPrompt, appendSystemPrompt, dynamicSystemPrompt)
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

/** A pure run keeps the Claude Code preset. Restored text is user context. */
export function withClaudeHistory(
  prompt: SDKUserMessage["message"]["content"],
  options: Pick<
    SendOptions,
    "engineMode" | "initialConversation" | "resumeSessionId" | "forkFromSessionId"
  >
): SDKUserMessage["message"]["content"] {
  if (options.engineMode !== "pure" || options.resumeSessionId || options.forkFromSessionId)
    return prompt
  const history = options.initialConversation?.[0]
  if (history?.role !== "user" || typeof history.content !== "string") return prompt
  const text = "[Conversation history]\n\n" + history.content + "\n\n"
  return typeof prompt === "string" ? text + prompt : [{ type: "text", text }, ...prompt]
}
