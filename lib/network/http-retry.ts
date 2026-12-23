/**
 * One HTTP request, retried through transient failures.
 *
 * Network errors and 408 / 425 / 429 / 500 / 502 / 503 / 504 answers are
 * retried with exponential backoff and jitter; an abort never is. A server's
 * `Retry-After` is the least it waits, and a wait that does not fit the budget
 * ends the attempts. When every attempt was transient, the last answer is
 * returned as it came, so the caller reports it like any other non-ok
 * response, and a final network error is thrown.
 *
 * Shared by the share blob transfer (ADR-0222 §6.3) and the team-files
 * uploader and downloader (ADR-0262). Nothing here imports the app, so the
 * standalone share viewer can bundle it.
 */

import { parseRetryAfter } from "./retry-after"

export const HTTP_RETRY_MAX_ATTEMPTS = 4
const HTTP_RETRY_BASE_DELAY_MS = 500
/** Longest time one request spends waiting between its attempts, in all. */
export const HTTP_RETRY_MAX_WAIT_MS = 60_000

export interface HttpRetryOptions {
  signal?: AbortSignal
  /** Base backoff; doubled per attempt. Tests pass 0. */
  retryDelayMs?: number
  /** Attempts in all, the first included. */
  maxAttempts?: number
  /** Jitter source, 0 to 1. */
  random?: () => number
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
  return [408, 425, 429, 500, 502, 503, 504].includes(status)
}

/** Run `request` until it answers with a non-transient status, or attempts run out. */
export async function withHttpRetry(
  request: () => Promise<Response>,
  options: HttpRetryOptions = {}
): Promise<Response> {
  const base = options.retryDelayMs ?? HTTP_RETRY_BASE_DELAY_MS
  const attempts = Math.max(1, options.maxAttempts ?? HTTP_RETRY_MAX_ATTEMPTS)
  const random = options.random ?? Math.random
  let budget = HTTP_RETRY_MAX_WAIT_MS
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(options.signal)
    let answer: { response: Response } | { error: unknown }
    try {
      answer = { response: await request() }
    } catch (error) {
      if (options.signal?.aborted || (error as Error)?.name === "AbortError") throw error
      answer = { error }
    }
    throwIfAborted(options.signal)
    if ("response" in answer && !isTransientHttpStatus(answer.response.status)) {
      return answer.response
    }

    const asked =
      "response" in answer
        ? (parseRetryAfter(answer.response.headers.get("retry-after"), Date.now()) ?? 0)
        : 0
    // Half of the ramp is random, so clients that failed together do not all
    // come back together, not even when the server gave them the same hint.
    const ramp = base * 2 ** (attempt - 1)
    const wait = Math.max(asked, ramp / 2) + (random() * ramp) / 2
    if (attempt >= attempts || wait > budget) {
      if ("error" in answer) throw answer.error
      return answer.response
    }
    budget -= wait
    if ("response" in answer) {
      // Nobody reads this answer; an unread body would hold its connection.
      void answer.response.body?.cancel().catch(() => undefined)
    }
    await sleepUnlessAborted(wait, options.signal)
  }
}
