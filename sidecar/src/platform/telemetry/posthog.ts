// The PostHog AI observability destination: OTLP/HTTP to `<host>/i/v0/ai/otel`
// with the project token as a Bearer credential, carrying only AI spans.
//
// This is what `@posthog/ai/otel`'s `PostHogTraceExporter` does, rebuilt on the
// sidecar's own exporter (./otlp-exporter.ts) because that one extends the
// OpenTelemetry HTTP exporter, whose internal retries outlive a withdrawal.
// Its content redaction is not needed here: the privacy filter in front
// (./privacy.ts) has already reduced every span to allowlisted, content-free
// attributes before this exporter sees it.

import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base"

import type { PostHogDestination } from "./config.ts"
import { OtlpJsonSpanExporter, type DeliveryIssue } from "./otlp-exporter.ts"

type ExportCallback = Parameters<SpanExporter["export"]>[1]

/** `@posthog/ai/otel`'s `AI_SPAN_PREFIXES` (8.18.5). */
const AI_SPAN_PREFIXES = ["gen_ai.", "llm.", "ai.", "traceloop."] as const

/** An AI span by PostHog's rule: its name or one of its attribute keys has an AI prefix. */
export function isAiSpan(span: ReadableSpan): boolean {
  if (AI_SPAN_PREFIXES.some((prefix) => span.name?.startsWith(prefix))) return true
  return Object.keys(span.attributes ?? {}).some((key) =>
    AI_SPAN_PREFIXES.some((prefix) => key.startsWith(prefix))
  )
}

export function postHogAiEndpoint(host: string): string {
  return `${new URL(host).origin}/i/v0/ai/otel`
}

/** Passes only AI spans to `delegate`; a batch with none is acknowledged without a request. */
export class AiSpanFilteringExporter implements SpanExporter {
  readonly delegate: SpanExporter

  constructor(delegate: SpanExporter) {
    this.delegate = delegate
  }

  export(spans: ReadableSpan[], resultCallback: ExportCallback): void {
    const aiSpans = spans.filter(isAiSpan)
    if (aiSpans.length === 0) {
      resultCallback({ code: 0 })
      return
    }
    this.delegate.export(aiSpans, resultCallback)
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown()
  }

  forceFlush(): Promise<void> {
    return typeof this.delegate.forceFlush === "function"
      ? this.delegate.forceFlush()
      : Promise.resolve()
  }
}

export function createPostHogExporter(
  destination: PostHogDestination,
  options: { onIssue?: (issue: DeliveryIssue) => void; fetchImpl?: typeof fetch } = {}
): OtlpJsonSpanExporter {
  return new OtlpJsonSpanExporter({
    destination: `posthog:${destination.id}`,
    url: postHogAiEndpoint(destination.host),
    headers: { authorization: `Bearer ${destination.projectToken}` },
    onIssue: options.onIssue,
    fetchImpl: options.fetchImpl,
  })
}
