export interface ProviderCoreProxyFetchOptions extends RequestInit {
  timeout?: number
}

export type ProviderCoreProxyFetch = (
  input: RequestInfo | URL,
  init?: ProviderCoreProxyFetchOptions
) => Promise<Response>

export interface ProviderCoreLogger {
  debug(message: string, data?: Record<string, unknown>): void
  info(message: string, data?: Record<string, unknown>): void
  warn(message: string, data?: Record<string, unknown>): void
  error(message: string, error?: Error | unknown, data?: Record<string, unknown>): void
}

/** Only the generation estimate crosses this port. Credentials stay with the transport. */
export type GenerationProbe = (
  input: { providerId: string; modelId: string; prompt: string; signal?: AbortSignal },
  send: () => Promise<Response>
) => Promise<Response>

export interface ProviderCoreRuntimeAdapters {
  generationProbe?: GenerationProbe
  isTauri?: () => boolean
  proxyFetch?: ProviderCoreProxyFetch
  loggers?: {
    ai?: Partial<ProviderCoreLogger>
  }
}

function defaultIsTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
}

async function defaultProxyFetch(
  input: RequestInfo | URL,
  init?: ProviderCoreProxyFetchOptions
): Promise<Response> {
  const { timeout, ...fetchInit } = init || {}
  if (timeout) {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), timeout)
    try {
      return await fetch(input, { ...fetchInit, signal: controller.signal })
    } finally {
      clearTimeout(timeoutId)
    }
  }
  return fetch(input, fetchInit)
}

let adapters: Required<Pick<ProviderCoreRuntimeAdapters, "isTauri" | "proxyFetch">> &
  Pick<ProviderCoreRuntimeAdapters, "loggers" | "generationProbe"> = {
  isTauri: defaultIsTauri,
  proxyFetch: defaultProxyFetch,
  loggers: {},
}

export function setProviderCoreRuntimeAdapters(next: ProviderCoreRuntimeAdapters): void {
  adapters = {
    generationProbe: next.generationProbe ?? adapters.generationProbe,
    isTauri: next.isTauri ?? adapters.isTauri,
    proxyFetch: next.proxyFetch ?? adapters.proxyFetch,
    loggers: {
      ...adapters.loggers,
      ...next.loggers,
    },
  }
}

export function resetProviderCoreRuntimeAdaptersForTesting(): void {
  adapters = {
    isTauri: defaultIsTauri,
    proxyFetch: defaultProxyFetch,
    loggers: {},
  }
}

export function isTauri(): boolean {
  return adapters.isTauri()
}

export const runGenerationProbe: GenerationProbe = (input, send) =>
  adapters.generationProbe ? adapters.generationProbe(input, send) : send()

export function proxyFetch(
  input: RequestInfo | URL,
  init?: ProviderCoreProxyFetchOptions
): Promise<Response> {
  return adapters.proxyFetch(input, init)
}

/** Reads the wired logger on every call, so a module may keep the result before the host wires one. */
export function getProviderCoreLogger(scope: "ai" = "ai"): ProviderCoreLogger {
  const logger = () => adapters.loggers?.[scope]
  return {
    debug: (message, data) => logger()?.debug?.(message, data),
    info: (message, data) => logger()?.info?.(message, data),
    warn: (message, data) => logger()?.warn?.(message, data),
    error: (message, error, data) => logger()?.error?.(message, error, data),
  }
}
