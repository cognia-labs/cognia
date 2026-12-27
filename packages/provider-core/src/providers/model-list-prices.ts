/**
 * Prices no provider entry in the bundled catalog states: models the entry
 * lists without a price, and retired models that saved usage still names.
 *
 * A price belongs in the provider's own catalog entry when it can live there.
 */

import type { ModelPricing } from "@cognia/provider-types/provider"

type ListPrice = Partial<ModelPricing>

const usd = (promptPer1M: number, completionPer1M: number): ListPrice => ({
  promptPer1M,
  completionPer1M,
})
const cny = (promptPer1M: number, completionPer1M: number): ListPrice => ({
  promptPer1M,
  completionPer1M,
  currency: "CNY",
})
const FREE = usd(0, 0)

const SILICONFLOW: Record<string, ListPrice> = {
  "deepseek-ai/DeepSeek-V3": cny(2, 8),
  "deepseek-ai/DeepSeek-V3.2": { ...cny(4, 6), cachedInputPer1M: 0.4 },
  "deepseek-ai/DeepSeek-R1": { ...cny(4, 16), cachedInputPer1M: 0.4 },
  "Qwen/Qwen3-235B-A22B": cny(2.5, 10),
  "Qwen/Qwen3-32B": cny(1, 4),
  "Qwen/Qwen3-14B": cny(0.5, 2),
  "Qwen/Qwen3-8B": FREE,
  "Qwen/QwQ-32B": cny(1, 4),
  "THUDM/GLM-4-32B-0414": cny(1.89, 1.89),
  "THUDM/GLM-Z1-32B-0414": cny(1, 4),
  "moonshotai/Kimi-K2-Instruct-0905": cny(4, 16),
  "moonshotai/Kimi-K2-Thinking": cny(4, 16),
}

/** What a provider itself charges. The only place here where a price may be zero. */
export const PROVIDER_LIST_PRICES: Record<string, Record<string, ListPrice> | undefined> = {
  siliconflow: SILICONFLOW,
  "siliconflow-anthropic": SILICONFLOW,
  openrouter: { "meta-llama/llama-4-maverick": { ...usd(0.35, 1), cachedInputPer1M: 0.17 } },
  moonshot: {
    "moonshot-v1-8k": usd(0.2, 2),
    "moonshot-v1-32k": usd(1, 3),
    "moonshot-v1-128k": usd(2, 5),
  },
  baichuan: {
    Baichuan4: cny(100, 100),
    "Baichuan3-Turbo": cny(12, 12),
    "Baichuan3-Turbo-128k": cny(24, 24),
  },
  ollama: {
    "llama3.2": FREE,
    "llama3.1": FREE,
    mistral: FREE,
    mixtral: FREE,
    "qwen2.5": FREE,
    qwen3: FREE,
    "deepseek-r1": FREE,
    "phi-4": FREE,
    gemma3: FREE,
  },
}

/**
 * List prices by model id alone, for models served under the same id by many
 * sellers. An id here has no price in any bundled provider entry, and none is
 * free: that one seller gives a model away says nothing about the next.
 */
export const MODEL_LIST_PRICES: Record<string, ListPrice | undefined> = {
  "o1-mini": usd(1.1, 4.4),
  "claude-3-5-sonnet-20241022": usd(3, 15),
  "claude-3-5-haiku-20241022": usd(0.8, 4),
  "gemini-1.5-pro": usd(1.25, 5),
  "gemini-1.5-flash": usd(0.075, 0.3),

  "deepseek-v3.1": cny(4, 12),
  "glm-4.6": cny(3.5, 14),
  "glm-4.6v": cny(1, 3),
  "glm-4.5v": cny(2, 6),
  "glm-4.5-air": cny(1, 6),
  "glm-z1-32b": cny(1, 4),
  "glm-z1-rumination-32b": cny(1, 4),
  "glm-4-32b": cny(1.89, 1.89),
  "glm-4v-plus": cny(10, 10),
  "qwen3-coder-480b-a35b": cny(8, 16),
  "qwen3-next-80b-a3b": cny(1, 4),
  "qwen3-235b-a22b": cny(2.5, 10),
  "qwen3-32b": cny(1, 4),
  "qwen3-30b-a3b": cny(0.7, 2.8),
  "qwen3-14b": cny(0.5, 2),
  "qwen3-coder-30b-a3b": cny(0.7, 2.8),
  "qwen3-vl-235b-a22b": cny(2.5, 10),
  "qwen3-vl-32b": cny(1, 4),
  "qwen3-vl-8b": cny(0.5, 2),
  "qwen3-omni-30b-a3b": cny(0.7, 2.8),
  "qwq-32b": cny(1, 4),
  "kimi-k2.5": cny(4, 21),
  "kimi-k2": cny(4, 16),
  "kimi-dev-72b": cny(2, 8),
  step3: cny(4, 10),
  "doubao-1.5-pro": cny(2, 9),
  "seed-oss-36b": cny(1.5, 4),
  "ernie-4.5-300b": cny(2, 8),
  "hunyuan-a13b": cny(1, 4),
  "ling-flash-2.0": cny(1, 4),
  "ling-mini-2.0": cny(0.5, 2),
}
