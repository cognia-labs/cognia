import { isAbortLike } from "../operation-policy"
import { ProviderHttpError } from "../proxy-search-fetch"

/**
 * Re-throw a provider failure with a consistent `<prefix>: <detail>` message
 * while preserving `AbortError`/`TimeoutError`/`ProviderHttpError` identity
 * and keeping the original error as `cause`.
 */
export function rethrowProviderError(prefix: string, error: unknown): never {
  if (error instanceof ProviderHttpError || isAbortLike(error)) {
    throw error
  }
  const detail =
    error instanceof Error
      ? error.message || "Unknown error"
      : typeof error === "string" && error.length > 0
        ? error
        : "Unknown error"
  throw new Error(`${prefix}: ${detail}`, { cause: error })
}
