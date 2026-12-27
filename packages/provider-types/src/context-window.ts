/**
 * How much a model usually takes, judged by its id. For models whose window
 * nothing declares: a relay's, a custom provider's, a local engine's.
 *
 * It is a guess. A declared window always wins over it, and a caller that may
 * refuse a model the user named has to know which of the two it holds.
 *
 * No provider data is imported here: the chat composer loads this module.
 * `sidecar/src/context/compaction.ts` mirrors the table, kept in step by
 * `lib/usage/context-usage.compaction-parity.test.ts`.
 */

/**
 * Default context-window size for an unknown / unrecognised model id. 128k is a
 * conservative floor: many local / OpenAI-compatible engines expose only 128k,
 * and under-reporting the window is the safe direction (the auto-compact trigger
 * fires early rather than overflowing a genuinely-128k model — `0.835 × 200k`
 * would exceed a real 128k window before compaction ever ran).
 */
export const DEFAULT_CONTEXT_WINDOW = 128_000

/**
 * Context-window sizes keyed by model id. Order matters — the first match
 * wins, so the explicit `[1m]` / `-1m` build suffix is checked before the
 * family defaults, and the 1M-tier Claude 4.6+ families before the generic
 * Claude fallback.
 *
 * Sources: Anthropic model docs (Opus/Sonnet 4.6+ = 1M; Sonnet 4.5 / Haiku 4.5
 * / Opus 4 / 4.1 / Claude 3.x = 200k); OpenAI (GPT-4o = 128k, GPT-4.1 = 1M,
 * o-series = 200k); Google (Gemini 1.5 / 2.5 / 3 = 1M).
 */
const MODEL_CONTEXT_WINDOWS: Array<{ pattern: RegExp; window: number }> = [
  // Explicit 1M build markers win regardless of family — `claude-opus-4-7[1m]`,
  // `claude-sonnet-4-6.1m`, `claude-sonnet-4-5-1m`.
  { pattern: /\[1m\]/i, window: 1_000_000 },
  { pattern: /[-._]1m(\b|$)/i, window: 1_000_000 },
  // Claude 4.6+ Opus / Sonnet — 1M context tier (matches both `-4-6` and `-4.6`).
  { pattern: /claude-opus-4[-.](6|7|8)/i, window: 1_000_000 },
  { pattern: /claude-sonnet-4[-.](6|7|8)/i, window: 1_000_000 },
  // Claude 5 — 1M for Opus / Sonnet / Fable. This row has to come BEFORE the
  // generic Claude fallback below, which would otherwise match `claude-sonnet-5`
  // and answer 200k — a 5x under-report — while `claude-fable-5` matched nothing
  // at all and fell to the 128k default. Haiku 4.5 stays 200k via the fallback.
  { pattern: /claude-(opus|sonnet|fable)-5|claude-haiku-5[-.]5/i, window: 1_000_000 },
  // Every other Claude (Opus 4 / 4.1, Sonnet 4.5, Haiku 4.x, and all Claude
  // 3.x) — 200k. The optional `(-[\d.]+)*` segment matches BOTH the family-first
  // ids (`claude-sonnet-4-5`) and the version-first 3.x ids (`claude-3-5-sonnet`,
  // `claude-3-opus`). The 1M-tier patterns above win first, so 4.6+ is unaffected.
  { pattern: /claude(-[\d.]+)*-(opus|sonnet|haiku)/i, window: 200_000 },
  // OpenAI GPT-5 tiers: 5.4 (non-mini/nano), 5.5, 5.6 = 1.05M; 5 / 5.1-5.3 /
  // 5-mini / 5-nano / 5.4-mini / 5.4-nano / 5-codex / 5-pro = 400k.
  { pattern: /gpt-5\.(?:5|6)\b/i, window: 1_050_000 },
  { pattern: /gpt-5\.4(?![-_](?:mini|nano))\b/i, window: 1_050_000 },
  {
    pattern: /gpt-5(?:\.(?:1|2|3|4[-_](?:mini|nano))|[-_](?:mini|nano|codex|pro))(?:\b|$)/i,
    window: 400_000,
  },
  { pattern: /gpt-5(?:$|[-_]\d{4})/i, window: 400_000 },
  { pattern: /gpt-6\b/i, window: 1_050_000 },
  // OpenAI GPT-3.5 and GPT-4 / o-series. The dated GPT-4 builds of 2023 have
  // four digits; `gpt-4-1106-preview` and later ones take 128k.
  { pattern: /gpt-3\.5/i, window: 16_385 },
  { pattern: /gpt-4-32k/i, window: 32_768 },
  { pattern: /gpt-4(?:-\d{4})?$/i, window: 8_192 },
  { pattern: /gpt-4o/i, window: 128_000 },
  { pattern: /gpt-4\.1/i, window: 1_000_000 },
  { pattern: /(^|[^a-z])o[134]([^a-z]|$)/i, window: 200_000 },
  // Google Gemini long-context tiers (1.5 / 2.0 / 2.5 / 3 / 4).
  { pattern: /gemini-(1\.5|2\.0|2\.5|3|4)/i, window: 1_000_000 },
  // DeepSeek V4 and `deepseek-flash`, which names the newest Flash — 1M.
  { pattern: /deepseek-(v4|flash)/i, window: 1_000_000 },
  // DeepSeek V3 / V3.1 (deepseek-chat, deepseek-reasoner) — 128k context.
  { pattern: /deepseek/i, window: 128_000 },
]

export function getModelContextWindow(modelId: string | undefined): number {
  if (!modelId) return DEFAULT_CONTEXT_WINDOW
  for (const { pattern, window } of MODEL_CONTEXT_WINDOWS) {
    if (pattern.test(modelId)) return window
  }
  return DEFAULT_CONTEXT_WINDOW
}
