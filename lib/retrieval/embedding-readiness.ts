/**
 * Whether the retrieval embedding can run (ADR-0115 §12.4): a model, an API
 * key for a cloud provider, a base URL for a local engine. Not ready means
 * every domain indexes and searches by keyword only.
 */

import {
  embeddingProviderRequiresApiKey,
  embeddingProviderRequiresBaseURL,
} from "@cognia/provider-embedding/embedding-catalog"
import type { RetrievalEmbeddingSettings } from "@/types/retrieval/settings"

export function isRetrievalEmbeddingReady(config: RetrievalEmbeddingSettings): boolean {
  if (!config.model.trim()) return false
  if (embeddingProviderRequiresApiKey(config.provider) && !config.apiKey.trim()) return false
  if (embeddingProviderRequiresBaseURL(config.provider) && !config.baseURL?.trim()) return false
  return true
}
