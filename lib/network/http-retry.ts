/**
 * One HTTP request, retried through transient failures.
 *
 * Network errors and 408 / 425 / 429 / 500–504 answers are retried with
 * exponential backoff; an abort never is. When every attempt was transient,
 * the last answer is returned as it came, so the caller reports it like any
 * other non-ok response, and a final network error is thrown.
 *
 * Shared by the share blob transfer (ADR-0222 §6.3) and the team-files
 * uploader and downloader (ADR-0262). Nothing here imports the app, so the
 * standalone share viewer can bundle it.
 */

export const HTTP_RETRY_MAX_ATTEMPTS = 4
const HTTP_RETRY_BASE_DELAY_MS = 500

export interface HttpRetryOptions {
  signal?: AbortSignal
  /** Base backoff; doubled per attempt. Tests pass 0. */
  retryDelayMs?: number
  /** Attempts in all, the first included. */
  maxAttempts?: number
}

/** The `AbortError` a cancelled transfer rejects with. */
export function abortError(): Error {
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

/** Wait `ms`, or reject with an `AbortError` as soon as `signal` fires. */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError())
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** An answer worth asking again: a timeout, rate limit or server hiccup. */
export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 504)
}

/** Run `request` until it answers with a non-transient status, or attempts run out. */
export async function withHttpRetry(
  request: () => Promise<Response>,
  options: HttpRetryOptions = {}
): Promise<Response> {
  const base = options.retryDelayMs ?? HTTP_RETRY_BASE_DELAY_MS
  const attempts = Math.max(1, options.maxAttempts ?? HTTP_RETRY_MAX_ATTEMPTS)
  let last: { response: Response } | { error: unknown } | undefined
  for (let attempt = 0; attempt < attempts; attempt++) {
    throwIfAborted(options.signal)
    if (attempt > 0) await sleepUnlessAborted(base * 2 ** (attempt - 1), options.signal)
    let response: Response
    try {
      response = await request()
    } catch (error) {
      if (options.signal?.aborted || (error as Error)?.name === "AbortError") throw error
      last = { error }
      continue
    }
    throwIfAborted(options.signal)
    if (!isTransientHttpStatus(response.status)) return response
    last = { response }
  }
  if (last && "response" in last) return last.response
  throw last?.error ?? new Error("request failed")
}
