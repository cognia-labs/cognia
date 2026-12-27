/**
 * OpenRouter-specific type definitions
 * Supports OAuth and the Provisioning API
 * https://openrouter.ai/docs
 */

// ============================================================================
// API Key Management Types (Provisioning API)
// https://openrouter.ai/docs/guides/overview/auth/provisioning-api-keys
// ============================================================================

export type LimitResetPeriod = "daily" | "weekly" | "monthly" | null

export interface OpenRouterApiKey {
  created_at: string
  updated_at: string
  hash: string
  label: string
  name: string
  disabled: boolean
  limit: number | null
  limit_remaining: number | null
  limit_reset: LimitResetPeriod
  include_byok_in_limit: boolean
  usage: number
  usage_daily: number
  usage_weekly: number
  usage_monthly: number
  byok_usage: number
  byok_usage_daily: number
  byok_usage_weekly: number
  byok_usage_monthly: number
}

export interface OpenRouterApiKeyCreate {
  name: string
  limit?: number
  limit_reset?: LimitResetPeriod
}

export interface OpenRouterApiKeyUpdate {
  name?: string
  disabled?: boolean
  limit?: number | null
  limit_reset?: LimitResetPeriod
  includeByokInLimit?: boolean
}

export interface OpenRouterApiKeyResponse {
  data: OpenRouterApiKey[]
}

export interface OpenRouterApiKeyCreateResponse {
  data: OpenRouterApiKey & {
    key: string // Full API key only returned on creation
  }
}

// ============================================================================
// Credits & Usage Types
// ============================================================================

export interface OpenRouterCredits {
  credits: number
  credits_used: number
  credits_remaining: number
  total_credits?: number
  total_usage?: number
}

export interface OpenRouterUsageEntry {
  id: string
  model: string
  provider: string
  tokens_prompt: number
  tokens_completion: number
  cost: number
  created_at: string
  is_byok: boolean
}

export interface OpenRouterUsageResponse {
  data: OpenRouterUsageEntry[]
  total_cost: number
  total_tokens: number
}

// ============================================================================
// Model Types
// ============================================================================

export interface OpenRouterModel {
  id: string
  name: string
  description?: string
  context_length: number
  pricing: {
    prompt: string // Cost per token (string format)
    completion: string
    image?: string
    input_cache_read?: string
    input_cache_write?: string
  }
  top_provider?: {
    max_completion_tokens?: number
    is_moderated?: boolean
  }
  per_request_limits?: {
    prompt_tokens?: number
    completion_tokens?: number
  }
  architecture?: {
    /** Older form of the two lists below: "text+image->text". */
    modality?: string
    input_modalities?: string[]
    output_modalities?: string[]
    tokenizer: string
    instruct_type?: string
  }
  /** Request parameters the model accepts, for example "tools" or "reasoning". */
  supported_parameters?: string[]
}

export interface OpenRouterModelsResponse {
  data: OpenRouterModel[]
}
