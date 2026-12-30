/**
 * Host-neutral HTTP for the remote backup destinations (GitHub / Google).
 *
 *   - Tauri desktop → `connectors_http_request` (reqwest) so the WebView's
 *     CORS policy never gets in the way and TLS is the OS trust store;
 *   - every other host (the headless Node backend, tests) → global `fetch`.
 *
 * Bodies are text (the encrypted envelope is JSON; multipart uploads are
 * text parts), so a single `{status, headers, body}` shape covers both paths.
 */

import type { IntervalBackupPermit } from "@/lib/data/backup-interval"
import { isTauri } from "@/lib/platform/detect"
import { connectorsHttpRequest } from "@/lib/connectors/tauri/commands"
import { lowerHeaders } from "@/lib/utils/headers"

export interface BackupHttpRequest {
  url: string
  method: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

export interface BackupHttpResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export type BackupHttpFn = (request: BackupHttpRequest) => Promise<BackupHttpResponse>

export type BackupWriteHttp = (
  request: BackupHttpRequest,
  permit?: IntervalBackupPermit
) => Promise<BackupHttpResponse>

const DEFAULT_TIMEOUT_MS = 60_000

async function fetchTransport(request: BackupHttpRequest): Promise<BackupHttpResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
    })
    return {
      status: response.status,
      headers: lowerHeaders(response.headers as unknown as Iterable<[string, string]>),
      body: await response.text(),
    }
  } finally {
    clearTimeout(timer)
  }
}

async function tauriTransport(request: BackupHttpRequest): Promise<BackupHttpResponse> {
  const response = await connectorsHttpRequest({
    url: request.url,
    method: request.method,
    headers: request.headers,
    body: request.body,
    timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  })
  return {
    status: response.status,
    headers: lowerHeaders(response.headers ?? {}),
    body: response.body ?? "",
  }
}

/** Pick the transport for the local host. */
export function resolveBackupHttp(): BackupHttpFn {
  return isTauri() ? tauriTransport : fetchTransport
}

/** Convenience: run one request through the resolved transport. */
export function backupHttpRequest(request: BackupHttpRequest): Promise<BackupHttpResponse> {
  return resolveBackupHttp()(request)
}

/** Parse a JSON body defensively (returns `null` for non-JSON). */
export function parseJsonBody<T>(body: string): T | null {
  if (!body) return null
  try {
    return JSON.parse(body) as T
  } catch {
    return null
  }
}

const BASE64_CHUNK_SIZE = 0x4000

/** UTF-8 → base64 (GitHub contents API expects base64 file content). */
export function toBase64Utf8(text: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(text, "utf8").toString("base64")
  const bytes = new TextEncoder().encode(text)
  const parts: string[] = []
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE)
    parts.push(String.fromCharCode.apply(null, slice as unknown as number[]))
  }
  return btoa(parts.join(""))
}
