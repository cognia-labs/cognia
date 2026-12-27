/**
 * Which address a model or embedding request sends its key to.
 * `lib/twin/distill/llm.ts` and `@cognia/vector` build the clients; the test
 * holds this against the requests they make.
 */

import { VOYAGE_EMBEDDING_BASE_URL } from "@cognia/provider-embedding/embedding"
import { getBuiltInProviderDefaultBaseURL } from "@cognia/provider-types/built-in-provider-catalog"
import {
  normalizeProtocol,
  resolveProviderProtocol,
} from "@cognia/provider-types/provider-protocol"

export interface LlmEndpointConfig {
  provider: string
  protocol?: string
  model: string
  baseURL?: string
}

/** Protocol for a config: explicit, then by provider (and model), then the id itself. */
export function llmProtocol(config: LlmEndpointConfig): string {
  // CommandCode serves Claude models on the Anthropic wire and the rest on
  // OpenAI; the model decides, whatever a caller passed as `protocol`.
  if (config.provider === "commandcode") {
    return normalizeProtocol(resolveProviderProtocol(config.provider, config.model) ?? "openai")
  }
  return normalizeProtocol(
    config.protocol ?? resolveProviderProtocol(config.provider, config.model) ?? config.provider
  )
}

/**
 * The base URL each SDK client uses when it is given none, unless an environment
 * variable such as `ANTHROPIC_BASE_URL` names another.
 */
const SDK_URLS: Record<string, string> = {
  anthropic: "https://api.anthropic.com/v1",
  cohere: "https://api.cohere.com/v2",
  google: "https://generativelanguage.googleapis.com/v1beta",
  mistral: "https://api.mistral.ai/v1",
  openai: "https://api.openai.com/v1",
}

/**
 * The base URL of a config, or undefined when it names none and its provider has
 * no default one. Give the answer to the client as well: it keeps a variable of
 * the environment from sending the request elsewhere.
 */
export function llmRequestUrl(config: LlmEndpointConfig): string | undefined {
  if (config.baseURL) return config.baseURL
  const protocol = llmProtocol(config)
  const catalog =
    protocol === "openai" || config.provider === "commandcode"
      ? getBuiltInProviderDefaultBaseURL(config.provider)
      : undefined
  return catalog ?? SDK_URLS[protocol]
}

/** The same for an embedding, whose step names no address. */
export function embeddingRequestUrl(provider: string): string | undefined {
  if (provider === "voyage") return VOYAGE_EMBEDDING_BASE_URL
  return ["openai", "google", "cohere", "mistral"].includes(provider)
    ? SDK_URLS[provider]
    : undefined
}
