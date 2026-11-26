/**
 * Langfuse v4 AI-trace transport.
 *
 * It accepts only Cognia AgentTraceSpan log envelopes, pins the destination to
 * Langfuse's OTLP traces endpoint, and relies on the host fetch adapter to add
 * Basic Auth without exposing the secret key to the renderer.
 */

import type { AgentTraceBatchV1 } from "@cognia/agent-trace"
import type { AgentTraceSpan } from "@/types/agent-trace/span"

import { OtlpHttpTransport, type OtlpHttpTransportOptions } from "./otlp-http-transport"

export interface LangfuseTransportOptions {
  enabled: boolean
  baseUrl: string
  publicKey: string
  /** Write-only secret status; the value itself stays in the host secret store. */
  secretKeyConfigured: boolean
  environment: string
  release?: string
  captureModelContent: boolean
  captureToolContent: boolean
  bufferSize?: number
  flushInterval?: number
  maxRetries?: number
  retryBaseMs?: number
  maxPreviewBytes?: number
  requestTimeoutMs?: number
  maxRequestBytes?: number
  spanFilter?: (span: AgentTraceSpan) => boolean
  /** Route a sanitized AgentTraceBatchV1 through the authenticated Cognia Host. */
  hostIngest: (batch: AgentTraceBatchV1) => Promise<LangfuseHostIngestAnswer>
}

/** What the Host answered for one batch (`langfuse_trace_ingest`). */
export interface LangfuseHostIngestAnswer {
  status: number
  /** Spans Langfuse accepted. Absent from a stub that only reports a status. */
  acceptedSpans?: number
  /** Spans the Host had already delivered. */
  duplicateSpans?: number
}

/**
 * The options that decide where a queued span goes and what it may carry. A
 * transport is built for exactly one of these; when any of them changes the
 * old transport's queue is discarded rather than delivered, because the Host
 * resolves the destination when a batch arrives (audit A03).
 */
export function langfuseTransportBinding(
  options: Pick<
    LangfuseTransportOptions,
    | "baseUrl"
    | "publicKey"
    | "secretKeyConfigured"
    | "environment"
    | "release"
    | "captureModelContent"
    | "captureToolContent"
    | "maxPreviewBytes"
  >
): string {
  return JSON.stringify([
    options.baseUrl.trim(),
    options.publicKey.trim(),
    options.secretKeyConfigured,
    options.environment,
    options.release ?? "",
    options.captureModelContent,
    options.captureToolContent,
    options.maxPreviewBytes ?? null,
  ])
}

export class LangfuseTransport extends OtlpHttpTransport {
  /** {@link langfuseTransportBinding} of the options this transport was built with. */
  readonly binding: string

  constructor(options: LangfuseTransportOptions) {
    const configured =
      options.enabled &&
      options.publicKey.trim().length > 0 &&
      options.secretKeyConfigured &&
      options.baseUrl.trim().length > 0
    // This address is an internal transport sentinel. `createHostIngestFetch`
    // ignores it and calls the authenticated Cognia Host; only Rust resolves
    // the configured Langfuse URL and pins the v4 traces path/headers.
    const endpoint = configured ? "cognia-host://langfuse_trace_ingest" : ""
    const otlpOptions: OtlpHttpTransportOptions = {
      transportName: "langfuse",
      destinationFingerprint: `${endpoint}|${options.publicKey}`,
      endpoint,
      headers: { "x-langfuse-ingestion-version": "4" },
      resource: {
        serviceName: "cognia-ai",
        environment: options.environment || undefined,
        serviceVersion: options.release,
      },
      bufferSize: options.bufferSize,
      flushInterval: options.flushInterval,
      maxRetries: options.maxRetries,
      retryBaseMs: options.retryBaseMs,
      captureContent: false,
      spanContentPolicy: (span) => {
        if (span.operationName === "execute_tool") return options.captureToolContent
        if (
          span.operationName === "chat" ||
          span.operationName === "invoke_agent" ||
          span.operationName === "invoke_workflow"
        ) {
          return options.captureModelContent
        }
        return false
      },
      spanFilter: options.spanFilter,
      serializeBatch: (spans) =>
        ({
          schemaVersion: 1,
          spans,
          destination: { baseUrl: options.baseUrl.trim(), publicKey: options.publicKey.trim() },
        }) satisfies AgentTraceBatchV1,
      deduplicateSpanIds: true,
      maxPreviewBytes: options.maxPreviewBytes,
      requestTimeoutMs: options.requestTimeoutMs,
      maxRequestBytes: options.maxRequestBytes,
      fetchImpl: createHostIngestFetch(options.hostIngest),
    }
    super(otlpOptions)
    this.binding = langfuseTransportBinding(options)
  }
}

/**
 * The transport's `fetch`, answered by the Host instead of a network peer.
 *
 * - It honours the request's abort signal. The transport aborts a request on
 *   its timeout and when the queue is discarded; an IPC call that ignored it
 *   held the single drain (and its in-flight spans) for as long as the Host
 *   took, so neither a timeout nor a withdrawal could release it (audit A03).
 *   The Host finishes or refuses the call on its own; a late answer is dropped.
 * - A 2xx in which Langfuse accepted fewer spans than were sent is reported as
 *   an OTLP partial success, so the remainder counts as rejected instead of
 *   delivered (audit A06).
 */
function createHostIngestFetch(
  ingest: NonNullable<LangfuseTransportOptions["hostIngest"]>
): typeof fetch {
  return (async (_input, init) => {
    if (typeof init?.body !== "string") throw new Error("Langfuse Host batch is missing")
    const batch = JSON.parse(init.body) as AgentTraceBatchV1
    const result = await abortable(ingest(batch), init.signal ?? undefined)
    const ok = result.status >= 200 && result.status < 300
    const rejected =
      ok && typeof result.acceptedSpans === "number"
        ? Math.max(0, batch.spans.length - result.acceptedSpans - (result.duplicateSpans ?? 0))
        : 0
    const body =
      rejected > 0
        ? JSON.stringify({
            partialSuccess: {
              rejectedSpans: rejected,
              errorMessage: "Langfuse rejected part of the batch",
            },
          })
        : ""
    return {
      ok,
      status: result.status,
      headers: {
        get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null),
      },
      text: async () => body,
    } as unknown as Response
  }) as typeof fetch
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error("The Langfuse Host request was aborted")
  error.name = "AbortError"
  return error
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

export function createLangfuseTransport(options: LangfuseTransportOptions): LangfuseTransport {
  return new LangfuseTransport(options)
}
