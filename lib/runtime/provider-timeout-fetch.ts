// Provider `fetch` wrapper enforcing the two timeouts a stalled LLM request
// needs: a headers (TTFB) bound and an idle-chunk bound on the streamed body.
// Neither the AI SDK nor the platform fetch applies either one, so a provider
// that accepts the request and then goes silent would hang the turn forever —
// the only exit was the user's abort. Modeled on opencode's provider timeouts
// (v1.18.27): five-minute defaults, `false` disables each independently.
//
// Wired at `createFeatureProviderModel` — the single seam every webview-side
// provider call passes through (standalone BYOK chat, plugin/provider
// operations). The sidecar dispatch path enforces the same idle bound in its
// own event loop (`sidecar/src/providers/stream-watchdog.ts`); it cannot import
// this module because `sidecar/` is a separate Node project.

import { responseWithBody } from "@/lib/network/proxy-fetch"

export const PROVIDER_HEADERS_TIMEOUT_MS = 5 * 60_000
export const PROVIDER_CHUNK_TIMEOUT_MS = 5 * 60_000

export type ProviderTimeoutKind = "headers" | "idle-chunk"

export class ProviderTimeoutError extends Error {
  readonly kind: ProviderTimeoutKind
  readonly timeoutMs: number

  constructor(kind: ProviderTimeoutKind, timeoutMs: number) {
    super(
      kind === "headers"
        ? `Provider did not send response headers within ${timeoutMs}ms`
        : `Provider stream produced no chunks for ${timeoutMs}ms`
    )
    this.name = "ProviderTimeoutError"
    this.kind = kind
    this.timeoutMs = timeoutMs
  }
}

export interface ProviderTimeoutOptions {
  /** Max wait for response headers. `false` disables. Default 5 min. */
  headersMs?: number | false
  /** Max gap between streamed body chunks. `false` disables. Default 5 min. */
  chunkMs?: number | false
}

/**
 * Re-emit `body` with an idle-gap bound: every `read()` on the source reader
 * is raced against `timeoutMs`. On timeout the source is cancelled and the
 * replacement stream errors with {@link ProviderTimeoutError}, so a stalled
 * SSE body fails the read loop instead of parking it.
 */
function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
}

function wrapBodyWithIdleTimeout(
  body: ReadableStream<Uint8Array>,
  timeoutMs: number | false,
  options: { signal?: AbortSignal | null; onDone?: () => void } = {}
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  const signal = options.signal ?? null
  let timer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const finish = () => {
    if (finished) return
    finished = true
    clear()
    options.onDone?.()
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal?.aborted) {
        const reason = abortReasonOf(signal)
        finish()
        reader.cancel(reason).catch(() => undefined)
        controller.error(reason)
        return
      }
      const next = reader.read()
      // The losing `next` may still settle after a timeout/abort rejects below;
      // give it a handled rejection branch so a late failure is not unhandled.
      next.catch(() => undefined)
      let onPullAbort: (() => void) | undefined
      try {
        const racers: Array<Promise<ReadableStreamReadResult<Uint8Array>>> = [next]
        if (timeoutMs !== false) {
          racers.push(
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new ProviderTimeoutError("idle-chunk", timeoutMs)),
                timeoutMs
              )
              // The timeout must not pin the event loop on its own (Node tests).
              ;(timer as { unref?: () => void }).unref?.()
            })
          )
        }
        if (signal) {
          racers.push(
            new Promise<never>((_, reject) => {
              onPullAbort = () => reject(abortReasonOf(signal))
              if (signal.aborted) onPullAbort()
              else signal.addEventListener("abort", onPullAbort, { once: true })
            })
          )
        }
        const result = await Promise.race(racers)
        clear()
        if (onPullAbort) signal?.removeEventListener("abort", onPullAbort)
        if (result.done) {
          finish()
          controller.close()
          return
        }
        controller.enqueue(result.value)
      } catch (err) {
        clear()
        if (onPullAbort) signal?.removeEventListener("abort", onPullAbort)
        finish()
        // Fire-and-forget: a reader stuck in a never-settling read() does not
        // answer cancel() either — awaiting it would hang the error path.
        reader.cancel(err).catch(() => undefined)
        controller.error(err)
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  })
}

/**
 * Wrap a `fetch` so the response-headers wait and the per-chunk idle gap are
 * both bounded. The caller's signal still governs — a user abort wins
 * over (and is distinct from) either timeout. Bodies that are not streams
 * (null body, fully-buffered responses) pass through unwrapped.
 */
export function withProviderTimeouts(
  fetchImpl: typeof globalThis.fetch,
  options: ProviderTimeoutOptions = {}
): typeof globalThis.fetch {
  const headersMs = options.headersMs ?? PROVIDER_HEADERS_TIMEOUT_MS
  const chunkMs = options.chunkMs ?? PROVIDER_CHUNK_TIMEOUT_MS

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    // As `fetch` reads its input: an `init.signal`, even null, replaces the
    // request's own.
    const callerSignal =
      init?.signal !== undefined
        ? init.signal
        : typeof Request !== "undefined" && input instanceof Request
          ? input.signal
          : null
    if (callerSignal?.aborted) {
      throw abortReasonOf(callerSignal)
    }
    const ctrl = new AbortController()
    // Rejects when the caller aborts — a signal-aware fetch would settle on its
    // own, but this guard makes abort work even against a fetch that ignores
    // the signal entirely.
    let rejectOnCallerAbort: ((reason?: unknown) => void) | undefined
    const callerAborted = new Promise<never>((_, reject) => {
      rejectOnCallerAbort = reject
    })
    callerAborted.catch(() => undefined)
    const onAbort = () => {
      const reason = callerSignal ? abortReasonOf(callerSignal) : undefined
      ctrl.abort(reason)
      rejectOnCallerAbort?.(reason)
    }
    const detachAbort = () => {
      callerSignal?.removeEventListener("abort", onAbort)
    }
    if (callerSignal) {
      callerSignal.addEventListener("abort", onAbort, { once: true })
    }

    let keepAbortAttached = false
    try {
      const request = fetchImpl(input, { ...init, signal: ctrl.signal })
      // Same late-rejection guard as the chunk race: when a timeout or caller
      // abort wins, the underlying fetch still settles (aborted) later.
      request.catch(() => undefined)

      let response: Response
      let timer: ReturnType<typeof setTimeout> | undefined
      const guards: Array<Promise<never>> = [callerAborted]
      if (headersMs !== false) {
        guards.push(
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new ProviderTimeoutError("headers", headersMs)
              ctrl.abort(err)
              reject(err)
            }, headersMs)
            ;(timer as { unref?: () => void }).unref?.()
          })
        )
      }
      try {
        response = await Promise.race([request, ...guards])
      } finally {
        clearTimeout(timer)
      }
      if (!response.body || (chunkMs === false && !callerSignal)) return response
      // Keep forwarding `callerSignal` to `ctrl` while the body is read so
      // `response.text()` / `response.json()` and stalled readers still abort.
      keepAbortAttached = Boolean(callerSignal)
      return responseWithBody(
        response,
        wrapBodyWithIdleTimeout(response.body, chunkMs, {
          signal: callerSignal,
          onDone: detachAbort,
        })
      )
    } finally {
      if (!keepAbortAttached) detachAbort()
    }
  }) as typeof globalThis.fetch
}
