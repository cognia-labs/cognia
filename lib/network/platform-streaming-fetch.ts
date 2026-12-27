"use client"

/**
 * Streaming counterpart to [`createPlatformFetch`].
 *
 * `proxyFetch` is buffered: it resolves on the last byte. That is correct for
 * a JSON API call and useless for a body that never ends. Three shapes in this
 * app need bytes as they arrive —
 *
 *   - SSE subscriptions (`text/event-stream`), where a buffered transport
 *     delivers literally nothing;
 *   - long-lived NDJSON, where progress before the end is the point;
 *   - large downloads, which the buffered bridge caps at 64 MiB and holds in
 *     memory twice on each side of the IPC.
 *
 * Before this existed, each such caller either invented its own Rust command
 * (`server_ops_events_*`, `ollama_pull_model_stream`) or fell back to a
 * renderer `EventSource` — which cannot set `Authorization`, is blocked by the
 * packaged shell's `connect-src`, and never sees the configured proxy. This is
 * the generic seam so the next one needs neither.
 *
 * Returns a real `Response` whose body is a `ReadableStream`, so callers use
 * `response.body.getReader()`, `TextDecoderStream`, or any SSE parser exactly
 * as they would with `fetch`.
 *
 * **Not a replacement for the dedicated streams.** Ollama pull, Ops Controller
 * events and the TTS download each carry protocol-specific framing on the Rust
 * side and stay as they are; this serves callers that want HTTP semantics.
 *
 * Off Tauri it delegates to the platform `fetch`, whose body is a stream, with
 * one exception: in the Capacitor shell a `POST` goes through the native
 * bridge, which returns the whole body at once. `window.CapacitorWebFetch`
 * would stream it, but only from an endpoint that allows the app's origin, so
 * it cannot serve every caller here. External agents, which do stream from a
 * `POST`, run on the paired Host instead.
 */

import { Channel, invoke } from "@tauri-apps/api/core"
import { decodeBase64Bytes, isBodylessResponse } from "@cognia/web-search/bounded-response"

import { isTauri } from "@/lib/tauri"
import { instrumentHttpFetch } from "@/lib/network/platform-fetch"
import {
  bodyBase64,
  describeResponse,
  headerRecord,
  responseWithBody,
} from "@/lib/network/proxy-fetch"

export interface StreamingFetchOptions extends RequestInit {
  /**
   * Bounds everything up to the response *head*: connecting, redirects and
   * waiting for the status. A stream body is unbounded by design.
   */
  connectTimeout?: number
  /**
   * Maximum silence between body chunks, on every shell. Omit to leave the
   * stream open indefinitely — what a subscription wants. SSE callers should
   * set this above the origin's keep-alive interval so a dead peer is still
   * detected.
   */
  readTimeout?: number
  /** Reject private/loopback/link-local targets in the native boundary. */
  blockPrivateHosts?: boolean
}

export type PlatformStreamingFetch = (
  input: RequestInfo | URL,
  init?: StreamingFetchOptions
) => Promise<Response>

interface StreamOpenInput {
  requestId: string
  url: string
  method: string
  headers: Record<string, string>
  bodyBase64?: string
  connectTimeoutMs?: number
  readTimeoutMs?: number
  redirect: RequestRedirect
  blockPrivate?: boolean
}

interface StreamOpenOutput {
  requestId: string
  status: number
  /** The address that answered, after redirects. */
  url?: string
  headers: Record<string, string>
}

type StreamEvent =
  | { kind: "chunk"; seq: number; bodyBase64: string }
  | { kind: "error"; message: string }
  | { kind: "end" }

function requestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `proxy-stream-${Date.now()}-${Math.random()}`
}

function abortError(): Error {
  if (typeof DOMException !== "undefined")
    return new DOMException("The operation was aborted", "AbortError")
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}

/**
 * Received bytes the native side may be left waiting for before they are
 * acknowledged: half of `MAX_UNACKED_BYTES` in
 * `src-tauri/src/proxy_config/stream.rs`. Below it the native window is open
 * anyway, so a token stream costs no acknowledgement calls at all.
 */
export const ACK_THRESHOLD_BYTES = 2 * 1024 * 1024

/**
 * Above the threshold, consumed bytes are reported in batches this large, not
 * chunk by chunk: a reader working through a backlog would otherwise cost one
 * IPC call per read. The reader still has most of the window queued here, so it
 * never waits for a batch to fill.
 */
export const ACK_BATCH_BYTES = 256 * 1024

/**
 * Longest an incomplete batch is held back. The native side takes a full window
 * with no acknowledgement for `ACK_STALL_TIMEOUT` as a renderer that is gone, so
 * a reader slower than a batch a minute must still be heard.
 */
export const ACK_MAX_DELAY_MS = 1_000

/**
 * Bridge one native stream onto a `ReadableStream`.
 *
 * Build it before `proxy_http_stream_open` is invoked: the native side starts
 * sending as soon as it has the head, so chunks (and even the end) can arrive
 * before the command's own answer, and a channel without a handler drops them.
 *
 * Chunks arrive on the channel whether or not the consumer is reading, so they
 * queue here and count as acknowledged only once handed to the consumer. The
 * ack is the flow-control signal the Rust side pauses on — without it a fast
 * origin and a slow reader reproduce the buffered bridge's memory problem.
 */
function nativeBodyStream(
  id: string,
  onDone: () => void
): {
  channel: Channel<StreamEvent>
  stream: ReadableStream<Uint8Array>
  abort: (reason: Error) => void
} {
  const queue: Uint8Array[] = []
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let ended = false
  let failure: Error | undefined
  let cancelled = false

  /** Received and not yet acknowledged, and the part of it already handed over. */
  let outstanding = 0
  let handedOver = 0

  let ackTimer: ReturnType<typeof setTimeout> | undefined

  const ackNow = () => {
    clearTimeout(ackTimer)
    ackTimer = undefined
    void invoke("proxy_http_stream_ack", { requestId: id, bytes: handedOver }).catch(
      () => undefined
    )
    outstanding -= handedOver
    handedOver = 0
  }

  const ack = () => {
    // After the end nothing is left to resume.
    if (ended || handedOver === 0 || outstanding < ACK_THRESHOLD_BYTES) return
    if (handedOver >= ACK_BATCH_BYTES) ackNow()
    else ackTimer ??= setTimeout(ackNow, ACK_MAX_DELAY_MS)
  }

  /** The native side has ended or was cancelled: it takes no more reports. */
  const stopAcks = () => {
    clearTimeout(ackTimer)
    ackTimer = undefined
  }

  const drain = () => {
    if (!controller) return
    while (queue.length > 0 && (controller.desiredSize ?? 1) > 0) {
      const chunk = queue.shift()!
      controller.enqueue(chunk)
      handedOver += chunk.byteLength
    }
    ack()
    if (queue.length > 0 || !ended) return
    // Terminate only once the controller itself has nothing buffered.
    // `desiredSize > 0` is that signal, and it matters because `error()`
    // DISCARDS whatever the controller still holds — closing here while a
    // chunk sat unread would silently drop bytes the origin really sent. The
    // consumer's next read triggers `pull`, which brings us back with an
    // empty controller queue.
    if ((controller.desiredSize ?? 1) <= 0) return
    if (failure) controller.error(failure)
    else controller.close()
    controller = undefined
    onDone()
  }

  const channel = new Channel<StreamEvent>()
  channel.onmessage = (event) => {
    if (cancelled) return
    switch (event.kind) {
      case "chunk": {
        const chunk = decodeBase64Bytes(event.bodyBase64)
        queue.push(chunk)
        outstanding += chunk.byteLength
        drain()
        break
      }
      case "error":
        // Recorded, not raised: `end` always follows, and surfacing the error
        // there keeps termination on a single path.
        failure = new Error(event.message)
        break
      case "end":
        ended = true
        stopAcks()
        drain()
        break
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController
      drain()
    },
    pull() {
      drain()
    },
    cancel() {
      cancelled = true
      stopAcks()
      controller = undefined
      queue.length = 0
      void invoke("proxy_http_stream_cancel", { requestId: id }).catch(() => undefined)
      onDone()
    },
  })

  /**
   * Tear the stream down from outside — what an `AbortSignal` firing after the
   * head arrived must do. Erroring the body is the visible half: a consumer
   * awaiting `read()` has to observe the `AbortError`, not a clean close it
   * would read as "the server finished".
   */
  const abort = (reason: Error) => {
    if (cancelled) return
    cancelled = true
    stopAcks()
    queue.length = 0
    void invoke("proxy_http_stream_cancel", { requestId: id }).catch(() => undefined)
    if (controller) {
      controller.error(reason)
      controller = undefined
    }
    onDone()
  }

  return { channel, stream, abort }
}

async function tauriStreamingFetch(
  input: RequestInfo | URL,
  init: StreamingFetchOptions = {}
): Promise<Response> {
  const { connectTimeout, readTimeout, blockPrivateHosts, ...requestInit } = init
  const request = new Request(input, requestInit)
  if (request.signal.aborted) throw abortError()

  const id = requestId()
  const payload: StreamOpenInput = {
    requestId: id,
    url: request.url,
    method: request.method,
    headers: headerRecord(request.headers),
    bodyBase64: await bodyBase64(request),
    connectTimeoutMs: connectTimeout,
    readTimeoutMs: readTimeout,
    redirect: request.redirect,
    ...(blockPrivateHosts ? { blockPrivate: true } : {}),
  }
  if (request.signal.aborted) throw abortError()

  const detachAbort = () => request.signal.removeEventListener("abort", onAbort)
  const { channel, stream, abort } = nativeBodyStream(id, detachAbort)
  // Also cancels an open that has not answered yet: the native side remembers
  // a cancel that overtakes the open and then refuses to send the request.
  const onAbort = () => abort(abortError())
  request.signal.addEventListener("abort", onAbort, { once: true })

  let head: StreamOpenOutput
  try {
    head = await invoke<StreamOpenOutput>("proxy_http_stream_open", {
      input: payload,
      onEvent: channel,
    })
  } catch (error) {
    detachAbort()
    if (request.signal.aborted) throw abortError()
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Proxy stream failed: ${message}`, { cause: error })
  }
  if (request.signal.aborted) throw abortError()

  let body: ReadableStream<Uint8Array> | null = stream
  if (isBodylessResponse(head, request.method)) {
    // Nobody will read this body; release the native side instead of leaving a
    // task parked on it.
    void stream.cancel()
    body = null
  }
  const response = new Response(body, { status: head.status, headers: new Headers(head.headers) })
  return describeResponse(response, request.url, head.url)
}

/**
 * Fail a browser body that stays silent for `limitMs`, and stop the request.
 *
 * The clock runs only while a read is waiting on the network, so a consumer
 * that is slow to read is not mistaken for a silent server.
 */
function withReadTimeout(
  body: ReadableStream<Uint8Array>,
  limitMs: number
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const { done, value } = await Promise.race([
            reader.read(),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error("read body failed: the server went silent")),
                limitMs
              )
            }),
          ])
          if (done) controller.close()
          else controller.enqueue(value)
        } catch (error) {
          controller.error(error)
          void reader.cancel(error).catch(() => undefined)
        } finally {
          clearTimeout(timer)
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 }
  )
}

async function browserStreamingFetch(
  input: RequestInfo | URL,
  init: StreamingFetchOptions = {}
): Promise<Response> {
  const {
    connectTimeout,
    readTimeout,
    blockPrivateHosts: _blockPrivateHosts,
    ...requestInit
  } = init
  const response = await browserHead(input, requestInit, connectTimeout)
  if (!readTimeout || !response.body) return response
  return responseWithBody(response, withReadTimeout(response.body, readTimeout))
}

/**
 * The browser's own fetch. `connectTimeout` maps onto an abort because the
 * browser exposes no head-only deadline.
 */
async function browserHead(
  input: RequestInfo | URL,
  requestInit: RequestInit,
  connectTimeout: number | undefined
): Promise<Response> {
  if (!connectTimeout) return fetch(input, requestInit)

  const request = new Request(input, requestInit)
  if (request.signal.aborted) throw abortError()
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(abortError()), connectTimeout)
  let signal: AbortSignal
  let detachOnError: (() => void) | undefined
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    // Clearing `timer` once headers resolve leaves `request.signal` wired for
    // the entire body stream so mid-stream aborts cancel the underlying fetch.
    signal = AbortSignal.any([request.signal, timeoutController.signal])
  } else {
    const combined = new AbortController()
    const onRequestAbort = () => combined.abort(request.signal.reason ?? abortError())
    const onTimeoutAbort = () => combined.abort(timeoutController.signal.reason ?? abortError())
    request.signal.addEventListener("abort", onRequestAbort, { once: true })
    timeoutController.signal.addEventListener("abort", onTimeoutAbort, { once: true })
    detachOnError = () => {
      request.signal.removeEventListener("abort", onRequestAbort)
      timeoutController.signal.removeEventListener("abort", onTimeoutAbort)
    }
    signal = combined.signal
  }
  try {
    return await fetch(request, { signal })
  } catch (error) {
    detachOnError?.()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Create the canonical streaming fetch for this shell.
 *
 * `deps` exists so tests can pin a transport without a shell; production
 * passes nothing.
 */
export function createPlatformStreamingFetch(
  deps: { isTauri?: () => boolean } = {}
): PlatformStreamingFetch {
  const onTauri = deps.isTauri ?? isTauri
  return instrumentHttpFetch(
    "network.stream.open",
    "network.stream.body",
    (input, init) =>
      onTauri() ? tauriStreamingFetch(input, init) : browserStreamingFetch(input, init),
    { buffered: false }
  )
}

export const platformStreamingFetch = createPlatformStreamingFetch()
