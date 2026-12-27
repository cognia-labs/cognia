/**
 * CLIProxyAPI Provider Integration
 * Self-hosted AI proxy aggregating multiple providers
 * https://help.router-for.me
 *
 * Every management call goes through `proxyFetch` (the Rust proxy command on
 * the desktop, plain fetch elsewhere): the packaged desktop CSP has no `http:`
 * in `connect-src`, so a bare `fetch("http://localhost:8317/…")` was blocked in
 * the shipped app and every probe failed instantly.
 */

import { proxyFetch } from "./runtime-adapters"

export interface CLIProxyAPIModel {
  id: string
  name: string
  provider?: string
  contextLength?: number
}

export class CLIProxyAPIError extends Error {
  constructor(
    message: string,
    public status?: number,
    public code?: string,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = "CLIProxyAPIError"
  }
}

const DEFAULT_API_URL = "http://localhost:8317/v1"

/** The address requests go to, or null when the base URL is not a URL. */
function parseBaseURL(baseURL: string | undefined): URL | null {
  try {
    return new URL(baseURL?.trim() || DEFAULT_API_URL)
  } catch {
    return null
  }
}

/** The host and port a provider's base URL points at. */
export function getServerAddress(baseURL?: string): { host: string; port: number } | null {
  const url = parseBaseURL(baseURL)
  return (
    url && {
      host: url.hostname,
      port: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
    }
  )
}

/** The base URL with another host or port; its scheme and path stay. */
export function withServerAddress(
  baseURL: string | undefined,
  change: { host?: string; port?: number }
): string {
  const url = parseBaseURL(baseURL) ?? new URL(DEFAULT_API_URL)
  if (change.host) url.host = change.host
  if (change.port) url.port = String(change.port)
  if (url.pathname === "/") url.pathname = "/v1"
  return url.href
}

/** The management page of the server a base URL points at. */
export function getWebUIURL(baseURL?: string): string | null {
  const url = parseBaseURL(baseURL)
  return url && new URL("/management.html", url).href
}

function modelsRequest(apiKey: string, baseURL?: string): Promise<Response> {
  return proxyFetch(`${(baseURL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "")}/models`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
  })
}

/** Test the connection to the server a base URL points at. */
export async function testConnection(
  apiKey: string,
  baseURL?: string
): Promise<{ success: boolean; message: string; latency?: number }> {
  const startTime = Date.now()

  try {
    const response = await modelsRequest(apiKey, baseURL)

    const latency = Date.now() - startTime

    if (!response.ok) {
      const errorText = await response.text()
      return {
        success: false,
        message: `Server returned ${response.status}: ${errorText}`,
        latency,
      }
    }

    return {
      success: true,
      message: "Connected to CLIProxyAPI server",
      latency,
    }
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error ? error.message : "Connection failed",
    }
  }
}

/**
 * Fetch available models from CLIProxyAPI server
 */
export async function fetchModels(apiKey: string, baseURL?: string): Promise<CLIProxyAPIModel[]> {
  try {
    const response = await modelsRequest(apiKey, baseURL)

    if (!response.ok) {
      throw new CLIProxyAPIError(`Failed to fetch models: ${response.statusText}`, response.status)
    }

    const data = await response.json()

    // OpenAI-compatible response format
    if (data.data && Array.isArray(data.data)) {
      return data.data.map((model: { id: string; object?: string; owned_by?: string }) => ({
        id: model.id,
        name: model.id,
        provider: model.owned_by,
      }))
    }

    return []
  } catch (error) {
    if (error instanceof CLIProxyAPIError) {
      throw error
    }
    throw new CLIProxyAPIError(
      error instanceof Error ? error.message : "Failed to fetch models",
      undefined,
      undefined,
      { cause: error }
    )
  }
}

/**
 * Format API key for display (mask middle portion)
 * Named differently from openrouter.ts to avoid export conflict
 */
export function maskCLIProxyApiKey(apiKey: string): string {
  if (!apiKey || apiKey.length < 8) return "****"
  return `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}`
}

/**
 * Parse model ID to extract provider prefix if present
 * CLIProxyAPI supports format: "prefix/model-name"
 */
export function parseCLIProxyModelId(modelId: string): { prefix?: string; model: string } {
  const slashIndex = modelId.indexOf("/")
  if (slashIndex > 0) {
    return {
      prefix: modelId.slice(0, slashIndex),
      model: modelId.slice(slashIndex + 1),
    }
  }
  return { model: modelId }
}

/**
 * Build model ID with optional prefix
 */
export function buildModelId(model: string, prefix?: string): string {
  if (prefix) {
    return `${prefix}/${model}`
  }
  return model
}

/**
 * Common model aliases used in CLIProxyAPI
 */
export const COMMON_MODEL_ALIASES: Record<string, string> = {
  "gemini-flash": "gemini-2.5-flash",
  "gemini-pro": "gemini-2.5-pro",
  "claude-sonnet": "claude-sonnet-4-20250514",
  "claude-opus": "claude-opus-4-20250514",
  gpt4o: "gpt-4o",
  deepseek: "deepseek-v4-flash",
}
