/**
 * The one HTTP helper the provider-neutral handlers share: an authenticated
 * JSON request through the app's proxy-aware fetch, with the provider's
 * static headers applied and a typed failure on a non-2xx answer.
 */

import { ProviderOperationFailureError } from "../failure"
import { failureForStatus } from "@/lib/provider-diagnostics/probe"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { sameProviderServer } from "@cognia/provider-core/providers/endpoint-origin"
import type { ResolvedProvider } from "@/lib/ai/provider-consumption"

export interface ProviderHttpRequest {
  method?: "GET" | "POST" | "DELETE"
  path: string
  body?: unknown
  /** A pre-encoded body (multipart/related and friends) with its own content type. */
  rawBody?: { body: BodyInit; contentType: string }
  /** Override the provider base URL (some surfaces live on another host). */
  baseURL?: string
  headers?: Record<string, string>
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/** Auth header for the provider's protocol. Anthropic uses x-api-key. */
/** Azure OpenAI resources take the key in `api-key`, whatever protocol the row says. */
export function isAzureOpenAiHost(baseURL: string | undefined): boolean {
  if (!baseURL) return false
  try {
    return new URL(baseURL).hostname.endsWith(".openai.azure.com")
  } catch {
    return false
  }
}

/** REST bases for the vendors whose catalog entry carries none (the SDK knows them). */
const DEFAULT_REST_BASES: Partial<Record<ResolvedProvider["protocol"], string>> = {
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
}

export function authHeaders(
  provider: Pick<ResolvedProvider, "protocol" | "apiKey" | "headers"> & { baseURL?: string }
): Record<string, string> {
  const headers: Record<string, string> = { ...(provider.headers ?? {}) }
  if (provider.apiKey) {
    if (provider.protocol === "anthropic") {
      headers["x-api-key"] = provider.apiKey
      headers["anthropic-version"] ??= "2023-06-01"
    } else if (provider.protocol === "google") {
      headers["x-goog-api-key"] = provider.apiKey
    } else if (provider.protocol === "azure" || isAzureOpenAiHost(provider.baseURL)) {
      headers["api-key"] = provider.apiKey
    } else {
      headers.authorization = `Bearer ${provider.apiKey}`
    }
  }
  return headers
}

export function joinUrl(baseURL: string, path: string): string {
  if (!path) return baseURL
  return `${baseURL.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`
}

/** The base every REST path hangs off. The Anthropic wire lives under `/v1`. */
export function restBaseOf(
  provider: Pick<ResolvedProvider, "protocol" | "baseURL">,
  override?: string
): string | undefined {
  const base = override ?? provider.baseURL ?? DEFAULT_REST_BASES[provider.protocol]
  if (!base) return undefined
  if (provider.protocol === "anthropic" && !/\/v1\/?$/.test(base)) return joinUrl(base, "v1")
  return base
}

type RequestingProvider = Pick<
  ResolvedProvider,
  "providerId" | "protocol" | "apiKey" | "headers" | "baseURL"
>

/**
 * The provider's key and headers for a request to `target`, and none for a
 * server they were not entered for. A handler can name another base, and an
 * answer can name a file on another host.
 */
function credentialsFor(provider: RequestingProvider, target: string): Record<string, string> {
  return sameProviderServer(provider.providerId, restBaseOf(provider), target)
    ? authHeaders(provider)
    : {}
}

export interface ProviderHttpResponse<T = unknown> {
  status: number
  headers: Headers
  json: T
  text: string
}

export async function providerRequest<T = unknown>(
  provider: RequestingProvider,
  request: ProviderHttpRequest
): Promise<ProviderHttpResponse<T>> {
  const baseURL = restBaseOf(provider, request.baseURL)
  if (!baseURL) {
    throw new ProviderOperationFailureError({
      code: "capability-unsupported",
      retryable: false,
      message: "provider has no base URL to call",
    })
  }
  const doFetch = request.fetchImpl ?? proxyFetch
  const hasBody = request.body !== undefined || request.rawBody !== undefined
  const headers: Record<string, string> = {
    ...credentialsFor(provider, baseURL),
    ...(request.rawBody
      ? { "content-type": request.rawBody.contentType }
      : request.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    ...(request.headers ?? {}),
  }
  const response = await doFetch(joinUrl(baseURL, request.path), {
    method: request.method ?? (hasBody ? "POST" : "GET"),
    headers,
    ...(request.rawBody
      ? { body: request.rawBody.body }
      : request.body !== undefined
        ? { body: JSON.stringify(request.body) }
        : {}),
    ...(request.signal ? { signal: request.signal } : {}),
  })
  const text = await response.text()
  if (!response.ok) {
    const failure = failureForStatus(response.status)
    throw new ProviderOperationFailureError({
      ...failure,
      message: `${failure.message}: ${text.slice(0, 300)}`,
    })
  }
  let json: T
  try {
    json = (text ? JSON.parse(text) : {}) as T
  } catch {
    throw new ProviderOperationFailureError({
      code: "invalid-response",
      retryable: false,
      message: "provider returned a non-JSON body",
    })
  }
  return { status: response.status, headers: response.headers, json, text }
}

export interface ProviderUploadRequest {
  path: string
  /** Multipart fields. A `Blob` value is sent as a file part. */
  form: FormData
  baseURL?: string
  headers?: Record<string, string>
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

/** A multipart upload with the same auth, base and failure mapping as `providerRequest`. */
export async function providerUpload<T = unknown>(
  provider: RequestingProvider,
  request: ProviderUploadRequest
): Promise<ProviderHttpResponse<T>> {
  const baseURL = restBaseOf(provider, request.baseURL)
  if (!baseURL) {
    throw new ProviderOperationFailureError({
      code: "capability-unsupported",
      retryable: false,
      message: "provider has no base URL to upload to",
    })
  }
  const doFetch = request.fetchImpl ?? proxyFetch
  // No content-type here: fetch sets the multipart boundary itself.
  const response = await doFetch(joinUrl(baseURL, request.path), {
    method: "POST",
    headers: { ...credentialsFor(provider, baseURL), ...(request.headers ?? {}) },
    body: request.form,
    ...(request.signal ? { signal: request.signal } : {}),
  })
  const text = await response.text()
  if (!response.ok) {
    const failure = failureForStatus(response.status)
    throw new ProviderOperationFailureError({
      ...failure,
      message: `${failure.message}: ${text.slice(0, 300)}`,
    })
  }
  let json: T
  try {
    json = (text ? JSON.parse(text) : {}) as T
  } catch {
    throw new ProviderOperationFailureError({
      code: "invalid-response",
      retryable: false,
      message: "provider returned a non-JSON body",
    })
  }
  return { status: response.status, headers: response.headers, json, text }
}

/** A raw GET whose body is bytes, not JSON (file content, batch output). */
export async function providerDownload(
  provider: RequestingProvider,
  request: Omit<ProviderHttpRequest, "body" | "method">
): Promise<{ bytes: Uint8Array; mimeType?: string }> {
  const baseURL = restBaseOf(provider, request.baseURL)
  if (!baseURL) {
    throw new ProviderOperationFailureError({
      code: "capability-unsupported",
      retryable: false,
      message: "provider has no base URL to download from",
    })
  }
  const doFetch = request.fetchImpl ?? proxyFetch
  const response = await doFetch(joinUrl(baseURL, request.path), {
    method: "GET",
    headers: { ...credentialsFor(provider, baseURL), ...(request.headers ?? {}) },
    ...(request.signal ? { signal: request.signal } : {}),
  })
  if (!response.ok) {
    const failure = failureForStatus(response.status)
    const text = await response.text()
    throw new ProviderOperationFailureError({
      ...failure,
      message: `${failure.message}: ${text.slice(0, 300)}`,
    })
  }
  const mimeType = response.headers.get("content-type") ?? undefined
  return { bytes: new Uint8Array(await response.arrayBuffer()), ...(mimeType ? { mimeType } : {}) }
}
