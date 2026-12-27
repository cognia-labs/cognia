/**
 * OpenRouter API Service
 * Provides methods for key management, credits and models
 * https://openrouter.ai/docs
 */

import type {
  OpenRouterApiKey,
  OpenRouterApiKeyCreate,
  OpenRouterApiKeyUpdate,
  OpenRouterApiKeyResponse,
  OpenRouterApiKeyCreateResponse,
  OpenRouterCredits,
  OpenRouterModel,
  OpenRouterModelsResponse,
  OpenRouterUsageEntry,
  OpenRouterUsageResponse,
} from "@cognia/provider-types/openrouter"
import type { ModelPricing } from "@cognia/provider-types/provider"
import { proxyFetch } from "./runtime-adapters"

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"

// ============================================================================
// Error Handling
// ============================================================================

export class OpenRouterError extends Error {
  code: number
  metadata?: Record<string, unknown>

  constructor(message: string, code: number, metadata?: Record<string, unknown>) {
    super(message)
    this.name = "OpenRouterError"
    this.code = code
    this.metadata = metadata
  }
}

async function handleResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let errorMessage = "OpenRouter API error"
    let errorCode = response.status
    let metadata: Record<string, unknown> | undefined

    try {
      const errorData = await response.json()
      if (errorData.error) {
        errorMessage = errorData.error.message || errorMessage
        errorCode = errorData.error.code || errorCode
        metadata = errorData.error.metadata
      }
    } catch {
      errorMessage = `HTTP ${response.status}: ${response.statusText}`
    }

    throw new OpenRouterError(errorMessage, errorCode, metadata)
  }

  return response.json()
}

// ============================================================================
// API Key Management (Provisioning API)
// https://openrouter.ai/docs/guides/overview/auth/provisioning-api-keys
// ============================================================================

export async function listApiKeys(
  provisioningKey: string,
  offset = 0
): Promise<OpenRouterApiKey[]> {
  const url = new URL(`${OPENROUTER_BASE_URL}/keys`)
  if (offset > 0) {
    url.searchParams.set("offset", offset.toString())
  }

  const response = await proxyFetch(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${provisioningKey}`,
      "Content-Type": "application/json",
    },
  })

  const data = await handleResponse<OpenRouterApiKeyResponse>(response)
  return data.data
}

export async function createApiKey(
  provisioningKey: string,
  config: OpenRouterApiKeyCreate
): Promise<OpenRouterApiKeyCreateResponse["data"]> {
  const response = await proxyFetch(`${OPENROUTER_BASE_URL}/keys`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${provisioningKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(config),
  })

  const data = await handleResponse<OpenRouterApiKeyCreateResponse>(response)
  return data.data
}

export async function getApiKey(
  provisioningKey: string,
  keyHash: string
): Promise<OpenRouterApiKey> {
  const response = await proxyFetch(`${OPENROUTER_BASE_URL}/keys/${keyHash}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${provisioningKey}`,
      "Content-Type": "application/json",
    },
  })

  const data = await handleResponse<{ data: OpenRouterApiKey }>(response)
  return data.data
}

export async function updateApiKey(
  provisioningKey: string,
  keyHash: string,
  updates: OpenRouterApiKeyUpdate
): Promise<OpenRouterApiKey> {
  const response = await proxyFetch(`${OPENROUTER_BASE_URL}/keys/${keyHash}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${provisioningKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(updates),
  })

  const data = await handleResponse<{ data: OpenRouterApiKey }>(response)
  return data.data
}

export async function deleteApiKey(provisioningKey: string, keyHash: string): Promise<void> {
  const response = await proxyFetch(`${OPENROUTER_BASE_URL}/keys/${keyHash}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${provisioningKey}`,
      "Content-Type": "application/json",
    },
  })

  if (!response.ok) {
    await handleResponse(response)
  }
}

// ============================================================================
// Credits & Usage
// ============================================================================

export async function getCredits(apiKey: string): Promise<OpenRouterCredits> {
  const response = await proxyFetch(`${OPENROUTER_BASE_URL}/credits`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
  })

  const data = await handleResponse<{
    data: {
      total_credits?: number
      total_usage?: number
      credits?: number
      credits_used?: number
      credits_remaining?: number
    }
  }>(response)

  const totalCredits = data.data.total_credits ?? data.data.credits ?? 0
  const totalUsage = data.data.total_usage ?? data.data.credits_used ?? 0
  const creditsRemaining = data.data.credits_remaining ?? Math.max(totalCredits - totalUsage, 0)

  return {
    credits: totalCredits,
    credits_used: totalUsage,
    credits_remaining: creditsRemaining,
  }
}

export interface UsageHistoryOptions {
  /** Number of entries to return (default: 100) */
  limit?: number
  /** Offset for pagination (default: 0) */
  offset?: number
}

/**
 * Get usage history for an API key
 * https://openrouter.ai/docs/api-reference/get-api-key-usage
 */
export async function getUsageHistory(
  apiKey: string,
  options: UsageHistoryOptions = {}
): Promise<OpenRouterUsageResponse> {
  const { limit = 100, offset = 0 } = options

  const url = new URL(`${OPENROUTER_BASE_URL}/auth/key/usage`)
  if (limit !== 100) {
    url.searchParams.set("limit", limit.toString())
  }
  if (offset > 0) {
    url.searchParams.set("offset", offset.toString())
  }

  // `proxyFetch`, like every other call in this file: a bare `fetch` here was
  // the one request that skipped the host transport, so usage history was the
  // single OpenRouter surface the packaged shell's CSP blocked.
  const response = await proxyFetch(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
  })

  return handleResponse<OpenRouterUsageResponse>(response)
}

/**
 * Get all usage entries by paginating through results
 */
export async function getAllUsageHistory(
  apiKey: string,
  maxEntries: number = 1000
): Promise<OpenRouterUsageEntry[]> {
  const allEntries: OpenRouterUsageEntry[] = []
  let offset = 0
  const limit = 100

  while (allEntries.length < maxEntries) {
    const response = await getUsageHistory(apiKey, { limit, offset })
    allEntries.push(...response.data)

    // If we got fewer entries than the limit, we've reached the end
    if (response.data.length < limit) {
      break
    }

    offset += limit
  }

  return allEntries.slice(0, maxEntries)
}

// ============================================================================
// Models
// ============================================================================

export async function listModels(apiKey?: string): Promise<OpenRouterModel[]> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  }

  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`
  }

  const response = await proxyFetch(`${OPENROUTER_BASE_URL}/models`, {
    method: "GET",
    headers,
  })

  const data = await handleResponse<OpenRouterModelsResponse>(response)
  return data.data
}

export async function getModel(modelId: string, apiKey?: string): Promise<OpenRouterModel | null> {
  const models = await listModels(apiKey)
  return models.find((m) => m.id === modelId) || null
}

// ============================================================================
// Validation Helpers
// ============================================================================

export function isValidOpenRouterKey(key: string): boolean {
  // OpenRouter keys start with "sk-or-" for OAuth keys
  // or can be other formats for provisioning keys
  return key.length > 10 && (key.startsWith("sk-or-") || key.startsWith("sk-"))
}

export function isProvisioningKey(key: string): boolean {
  // Provisioning keys have a specific format
  // They cannot be used for completions, only for key management
  return key.startsWith("sk-or-v1-")
}

export function maskApiKey(key: string): string {
  if (key.length <= 12) {
    return "****"
  }
  return `${key.slice(0, 8)}...${key.slice(-4)}`
}

// ============================================================================
// Credit Formatting
// ============================================================================

export function formatCredits(credits: number): string {
  if (credits >= 1) {
    return `$${credits.toFixed(2)}`
  }
  if (credits >= 0.01) {
    return `$${credits.toFixed(4)}`
  }
  return `$${credits.toFixed(6)}`
}

export function formatUsage(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}K`
  }
  return tokens.toString()
}

// ============================================================================
// Model Helpers
// ============================================================================

/**
 * The rates OpenRouter lists for a model, per million tokens. A model without a
 * fixed price (the `openrouter/auto` router) is listed at -1, and has none here.
 */
export function parseModelPricing({ pricing }: OpenRouterModel): Partial<ModelPricing> {
  const perMillion = (perToken: string | undefined) => {
    const rate = Number.parseFloat(perToken ?? "")
    return rate >= 0 ? rate * 1_000_000 : undefined
  }
  return {
    promptPer1M: perMillion(pricing.prompt),
    completionPer1M: perMillion(pricing.completion),
    cachedInputPer1M: perMillion(pricing.input_cache_read),
    cacheCreationPer1M: perMillion(pricing.input_cache_write),
  }
}

export function getModelProvider(modelId: string): string {
  // OpenRouter model IDs are formatted as "provider/model-name"
  const parts = modelId.split("/")
  return parts[0] || "unknown"
}

export function sortModelsByProvider(models: OpenRouterModel[]): OpenRouterModel[] {
  return [...models].sort((a, b) => {
    const providerA = getModelProvider(a.id)
    const providerB = getModelProvider(b.id)
    if (providerA !== providerB) {
      return providerA.localeCompare(providerB)
    }
    return a.name.localeCompare(b.name)
  })
}

export function groupModelsByProvider(
  models: OpenRouterModel[]
): Record<string, OpenRouterModel[]> {
  return models.reduce(
    (acc, model) => {
      const provider = getModelProvider(model.id)
      if (!acc[provider]) {
        acc[provider] = []
      }
      acc[provider].push(model)
      return acc
    },
    {} as Record<string, OpenRouterModel[]>
  )
}
