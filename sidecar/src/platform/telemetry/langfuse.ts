// The Langfuse destination. Unlike generic OTLP and PostHog it may record
// model and tool content, but only the classes the user consented to, each
// value PII-scanned and bounded, and the span dropped if anything still leaks.

import type { Context } from "@opentelemetry/api"
import type { ReadableSpan, Span, SpanExporter, SpanProcessor } from "@opentelemetry/sdk-trace-base"
import { hasNoLeakingPiiDeep } from "@cognia/redact"

import { overlay } from "../../shared/overlay.ts"
import type { LangfuseDestination } from "./config.ts"
import { OtlpJsonSpanExporter, type DeliveryIssue } from "./otlp-exporter.ts"
import { isPrivacySafeReadableSpan, sanitizeResource } from "./privacy.ts"
import { telemetrySession } from "./state.ts"

/** The default exporter timeout `@langfuse/otel` uses. */
const LANGFUSE_EXPORT_TIMEOUT_MS = 5_000

type ContentKind = "model" | "tool"

const LANGFUSE_CONTENT_ATTRIBUTE =
  /(?:^|[._])(?:input|output|inputs|outputs|prompt|completion|content|messages|instructions|arguments|result|tool_calls?)$/i

/** A JSON-like value with PII-bearing strings and keys removed; strings cut to `maxStringBytes`. */
export function sanitizeLangfuseValue(value: unknown, maxStringBytes = 512): unknown {
  if (typeof value === "string") {
    if (!hasNoLeakingPiiDeep(value)) return undefined
    return value.slice(0, maxStringBytes)
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "boolean") return value
  if (Array.isArray(value)) {
    return value
      .slice(0, 32)
      .map((item) => sanitizeLangfuseValue(item, maxStringBytes))
      .filter((item) => item !== undefined)
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 64)
        .flatMap(([key, item]): [string, unknown][] => {
          if (!hasNoLeakingPiiDeep(key)) return []
          const safe = sanitizeLangfuseValue(item, maxStringBytes)
          return safe === undefined ? [] : [[key, safe]]
        })
    )
  }
  return undefined
}

function contentAllowed(kind: ContentKind): boolean {
  return kind === "tool" ? telemetrySession.consent.tool : telemetrySession.consent.model
}

function semanticContentKind(
  value: unknown,
  inherited: ContentKind | undefined
): ContentKind | undefined {
  if (!value || typeof value !== "object") return inherited
  const part = value as { role?: unknown; type?: unknown }
  const role = String(part.role ?? "").toLowerCase()
  const type = String(part.type ?? "").toLowerCase()
  if (role === "tool" || type.includes("tool")) return "tool"
  if (["system", "user", "assistant"].includes(role)) return "model"
  if (/(?:text|reasoning|image|audio)/.test(type)) return "model"
  return inherited
}

function sanitizeSemanticContent(value: unknown, inheritedKind: ContentKind | undefined): unknown {
  const kind = semanticContentKind(value, inheritedKind)
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return kind && contentAllowed(kind) ? sanitizeLangfuseValue(value, 4096) : undefined
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 32)
      .map((item) => sanitizeSemanticContent(item, kind))
      .filter((item) => item !== undefined)
  }
  if (!value || typeof value !== "object") return undefined
  const safeObject = Object.fromEntries(
    Object.entries(value)
      .slice(0, 64)
      .flatMap(([key, item]): [string, unknown][] => {
        if (!hasNoLeakingPiiDeep(key)) return []
        const fieldKind: ContentKind | undefined =
          /(?:arguments?|args|results?|toolCallId|toolName)/i.test(key)
            ? "tool"
            : /(?:text|content|instructions?|prompt|completion)/i.test(key)
              ? (kind ?? "model")
              : kind
        const safe = sanitizeSemanticContent(item, fieldKind)
        return safe === undefined ? [] : [[key, safe]]
      })
  )
  return Object.keys(safeObject).length > 0 ? safeObject : undefined
}

function sanitizeMixedLangfuseContent(value: unknown): unknown {
  const { model, tool } = telemetrySession.consent
  let decoded = value
  let wasJsonString = false
  if (typeof value === "string") {
    try {
      decoded = JSON.parse(value)
      wasJsonString = true
    } catch {
      // An opaque input/output string cannot prove it excludes the other
      // consent class. Fail closed unless both classes were authorized.
      return model && tool ? sanitizeLangfuseValue(value, 4096) : undefined
    }
  }
  const safe = sanitizeSemanticContent(decoded, undefined)
  if (safe === undefined || !hasNoLeakingPiiDeep(safe)) return undefined
  return wasJsonString ? JSON.stringify(safe) : safe
}

function sanitizeLangfuseContentAttribute(
  key: string,
  value: unknown,
  isToolObservation: boolean
): unknown {
  const { model, tool } = telemetrySession.consent
  if (isToolObservation || /(?:arguments?|args|results?|tool_calls?)(?:$|\.)/i.test(key)) {
    return tool ? sanitizeLangfuseValue(value, 4096) : undefined
  }
  if (/(?:instructions?|prompt|completion)(?:$|\.)/i.test(key)) {
    return model ? sanitizeLangfuseValue(value, 4096) : undefined
  }
  return sanitizeMixedLangfuseContent(value)
}

/** The span as Langfuse may see it, or undefined when it cannot be made PII-free. */
export function sanitizeLangfuseReadableSpan(span: ReadableSpan): ReadableSpan | undefined {
  const { model, tool } = telemetrySession.consent
  const source = span.attributes ?? {}
  const observationType = String(source["langfuse.observation.type"] ?? "").toLowerCase()
  const operation = String(source["gen_ai.operation.name"] ?? "").toLowerCase()
  const isTool = observationType === "tool" || operation === "execute_tool"
  const captureContent = isTool ? tool : model
  const attributes = Object.fromEntries(
    Object.entries(source).flatMap(([key, value]): [string, unknown][] => {
      const isContent = LANGFUSE_CONTENT_ATTRIBUTE.test(key)
      if (isContent && !captureContent && !(model || tool)) return []
      const safe = isContent
        ? sanitizeLangfuseContentAttribute(key, value, isTool)
        : sanitizeLangfuseValue(value, 512)
      return safe === undefined ? [] : [[key, safe]]
    })
  )
  const sanitized = overlay(span, {
    name: sanitizeLangfuseValue(span.name, 128) ?? "llm.generate",
    attributes,
    resource: sanitizeResource(span.resource),
    status: span.status ? { code: span.status.code } : span.status,
    links: [],
    events: [],
    instrumentationScope: span.instrumentationScope
      ? {
          name: sanitizeLangfuseValue(span.instrumentationScope.name, 128) ?? "cognia.ai-sdk",
          version: sanitizeLangfuseValue(span.instrumentationScope.version, 64),
        }
      : span.instrumentationScope,
  })
  return isPrivacySafeReadableSpan(sanitized) ? sanitized : undefined
}

/**
 * The exporter `@langfuse/otel` would build for itself: Langfuse's public OTLP
 * ingestion endpoint, Basic auth, and the SDK name/version headers its server
 * uses to choose an ingestion path. It is built here on the sidecar's own
 * exporter (./otlp-exporter.ts) so a withdrawal cancels its request and its
 * retries, and so partial rejections are counted
 * (`LangfuseSpanProcessorParams.exporter` is the processor's seam for that).
 */
export async function createLangfuseExporter(
  destination: Pick<LangfuseDestination, "publicKey" | "secretKey" | "baseUrl">,
  options: { onIssue?: (issue: DeliveryIssue) => void; fetchImpl?: typeof fetch } = {}
): Promise<OtlpJsonSpanExporter> {
  const { LANGFUSE_SDK_NAME, LANGFUSE_SDK_VERSION } = await import("@langfuse/core")
  const credentials = Buffer.from(
    `${destination.publicKey}:${destination.secretKey}`,
    "utf8"
  ).toString("base64")
  return new OtlpJsonSpanExporter({
    destination: "langfuse",
    url: `${destination.baseUrl}/api/public/otel/v1/traces`,
    headers: {
      authorization: `Basic ${credentials}`,
      "x-langfuse-sdk-name": LANGFUSE_SDK_NAME,
      "x-langfuse-sdk-version": LANGFUSE_SDK_VERSION,
      "x-langfuse-public-key": destination.publicKey,
    },
    timeoutMillis: LANGFUSE_EXPORT_TIMEOUT_MS,
    onIssue: options.onIssue,
    fetchImpl: options.fetchImpl,
  })
}

/** Hands the Langfuse processor only spans `sanitizeLangfuseReadableSpan` cleared. */
class SanitizingSpanProcessor implements SpanProcessor {
  private readonly inner: SpanProcessor

  constructor(inner: SpanProcessor) {
    this.inner = inner
  }

  onStart(span: Span, parentContext: Context): void {
    this.inner.onStart(span, parentContext)
  }

  onEnd(span: ReadableSpan): void {
    const sanitized = sanitizeLangfuseReadableSpan(span)
    if (sanitized) this.inner.onEnd(sanitized)
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush()
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown()
  }
}

/**
 * The Langfuse span processor. `@langfuse/otel` is a sidecar-only dependency,
 * so it is imported only when a Langfuse destination is configured, and the
 * import is awaited here rather than behind every span: a broken install then
 * makes this destination unavailable (the caller reports it) instead of
 * reporting it live and rejecting once per span. `gate` is applied before the
 * processor exists, so a swap that follows can always discard what it queues.
 */
export async function createLangfuseSpanProcessor(
  destination: LangfuseDestination,
  gate: (exporter: SpanExporter, onDiscard: () => void) => SpanExporter,
  options: { onIssue?: (issue: DeliveryIssue) => void } = {}
): Promise<SpanProcessor> {
  const [{ LangfuseSpanProcessor }, exporter] = await Promise.all([
    import("@langfuse/otel"),
    createLangfuseExporter(destination, options),
  ])
  return new SanitizingSpanProcessor(
    new LangfuseSpanProcessor({
      publicKey: destination.publicKey,
      secretKey: destination.secretKey,
      baseUrl: destination.baseUrl,
      environment: destination.environment,
      release: destination.release,
      exporter: gate(exporter, () => exporter.abort()),
      exportMode: "batched",
      mediaUploadEnabled: false,
      mask: ({ data }) => sanitizeLangfuseValue(data, 4096),
    })
  )
}
