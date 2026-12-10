/**
 * The one content contract every span sink applies.
 *
 * A span carries two kinds of payload. The previews (`inputPreview` /
 * `outputPreview`) are content by definition, and a destination's content
 * consent decides whether they travel. Everything else — event attributes,
 * metadata, the error text, a handoff reason — is supposed to hold codes, ids,
 * counts and flags. "Supposed to" is not a contract: the external-agent bridge
 * wrote every raw event object (text deltas, tool input, thinking) into event
 * attributes, and the sinks that honoured "content off" only ever deleted the
 * two preview fields, so the text reached the local store and a CLI export
 * labelled `redacted: true`.
 *
 * So the structured fields are projected here, fail-closed, whatever the
 * consent: a value survives only when it is a finite number, a boolean, null,
 * or a short printable-ASCII token with no whitespace that does not look like
 * a path or a URL and passes the PII gate. Containers keep only token keys and
 * are bounded in depth, width and length. Free text that has a legitimate
 * diagnostic use (an error message, a handoff reason) is kept only through the
 * PII gate and a length cap. Content consent widens the previews and nothing
 * else: an opt-in buys the documented fields, not every string a producer
 * happened to attach.
 *
 * Pure and dependency-free: the PII predicate is injected so the package does
 * not take a dependency on the redaction package.
 */

import type { AgentTraceSpan, SpanEvent } from "./types"

/**
 * Span metadata keys used strictly for local evaluation/routing bookkeeping.
 * Stripped by default on every projection leaving the local store (manual
 * export, CLI trace export/subscribe, plugin Logs API); only the local Dexie
 * sink opts into retaining them (`keepLocalScoringMetadata: true`).
 */
export const LOCAL_SCORING_METADATA_KEYS: ReadonlySet<string> = new Set([
  "argsGroup",
  "argsDigest",
  "argsEmpty",
])

export interface SpanContentPolicy {
  /** Keep `inputPreview` / `outputPreview`, each truncated and PII-gated. */
  previews: boolean
  /** Per-preview character cap when previews are kept. */
  maxPreviewChars: number
  /** Whether a string may be kept. Every kept string passes through it. */
  isSafeText: (text: string) => boolean
  /** Keep local-only evaluation keys (`argsGroup`, `argsEmpty`). Default false. */
  keepLocalScoringMetadata?: boolean
}

/** Longest token kept inside event attributes or metadata. */
export const MAX_SPAN_TOKEN_CHARS = 128
/** Longest error message / handoff reason kept. */
export const MAX_SPAN_DIAGNOSTIC_CHARS = 1024

const MAX_DEPTH = 4
const MAX_ARRAY_ITEMS = 64
const MAX_OBJECT_KEYS = 64
const MAX_EVENTS = 256

const TOKEN_PATTERN = /^[\x21-\x7E]+$/
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/

/** Event name used when a producer's name is not a safe token. */
export const REDACTED_SPAN_EVENT_NAME = "event"

/**
 * Whether `value` is a token a sink may keep: printable ASCII, no whitespace,
 * bounded, not a filesystem path or URL. Model ids (`org/model`), codes,
 * enum values and opaque ids pass; prose, CJK text, absolute and relative
 * paths, URLs and anything the PII gate flags do not.
 */
export function isSafeSpanToken(value: string, isSafeText: (text: string) => boolean): boolean {
  if (value.length === 0 || value.length > MAX_SPAN_TOKEN_CHARS) return false
  if (!TOKEN_PATTERN.test(value)) return false
  if (value.includes("://") || value.includes("\\")) return false
  if (/^[/~.]/.test(value) || /^[A-Za-z]:\//.test(value)) return false
  return isSafeText(value)
}

/**
 * Fail-closed projection of a structured value (event attributes, metadata).
 * Returns `undefined` when nothing safe remains.
 */
export function projectSpanAttributes(
  value: unknown,
  isSafeText: (text: string) => boolean,
  depth = 0
): unknown {
  if (value === null) return null
  if (typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string") return isSafeSpanToken(value, isSafeText) ? value : undefined
  if (depth >= MAX_DEPTH || typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    const kept: unknown[] = []
    for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
      const projected = projectSpanAttributes(item, isSafeText, depth + 1)
      if (projected !== undefined) kept.push(projected)
    }
    return kept.length > 0 ? kept : undefined
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return undefined
  const kept: Record<string, unknown> = {}
  let count = 0
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_OBJECT_KEYS) break
    if (!KEY_PATTERN.test(key)) continue
    const projected = projectSpanAttributes(item, isSafeText, depth + 1)
    if (projected === undefined) continue
    kept[key] = projected
    count += 1
  }
  return count > 0 ? kept : undefined
}

function projectRecord(
  value: Record<string, unknown> | undefined,
  isSafeText: (text: string) => boolean
): Record<string, unknown> | undefined {
  if (!value) return undefined
  const projected = projectSpanAttributes(value, isSafeText)
  return projected && typeof projected === "object" && !Array.isArray(projected)
    ? (projected as Record<string, unknown>)
    : undefined
}

function projectEvents(
  events: readonly SpanEvent[] | undefined,
  isSafeText: (text: string) => boolean
): SpanEvent[] | undefined {
  if (!events || events.length === 0) return undefined
  const out: SpanEvent[] = []
  for (const event of events.slice(0, MAX_EVENTS)) {
    if (!event || typeof event !== "object") continue
    const name =
      typeof event.name === "string" && isSafeSpanToken(event.name, isSafeText)
        ? event.name
        : REDACTED_SPAN_EVENT_NAME
    const at = typeof event.at === "number" && Number.isFinite(event.at) ? event.at : 0
    const attributes = projectRecord(event.attributes, isSafeText)
    out.push(attributes ? { name, at, attributes } : { name, at })
  }
  return out.length > 0 ? out : undefined
}

function gateDiagnostic(
  text: string | undefined,
  isSafeText: (text: string) => boolean
): string | undefined {
  if (typeof text !== "string" || text.length === 0) return undefined
  const capped =
    text.length > MAX_SPAN_DIAGNOSTIC_CHARS ? text.slice(0, MAX_SPAN_DIAGNOSTIC_CHARS) : text
  return isSafeText(capped) ? capped : undefined
}

function gatePreview(text: string | undefined, policy: SpanContentPolicy): string | undefined {
  if (typeof text !== "string" || text.length === 0) return undefined
  const capped = text.length > policy.maxPreviewChars ? text.slice(0, policy.maxPreviewChars) : text
  return policy.isSafeText(capped) ? capped : undefined
}

/** Which fields {@link projectSpanContent} withheld, for a sink that reports it. */
export interface SpanContentProjection {
  span: AgentTraceSpan
  /** The input preview existed and was dropped (consent off or the PII gate). */
  inputPreviewWithheld: boolean
  /** The output preview existed and was dropped (consent off or the PII gate). */
  outputPreviewWithheld: boolean
  /** An error message existed and the PII gate dropped it. */
  errorMessageWithheld: boolean
}

/**
 * Project a span for a sink. The result never shares a mutable container
 * with the input, so a sink may annotate it freely.
 */
export function projectSpanContentDetailed(
  span: AgentTraceSpan,
  policy: SpanContentPolicy
): SpanContentProjection {
  const { isSafeText } = policy
  const out: AgentTraceSpan = { ...span }

  const events = projectEvents(span.events, isSafeText)
  if (events) out.events = events
  else delete out.events

  const rawMetadata =
    span.metadata && !policy.keepLocalScoringMetadata
      ? Object.fromEntries(
          Object.entries(span.metadata).filter(([key]) => !LOCAL_SCORING_METADATA_KEYS.has(key))
        )
      : span.metadata
  const metadata = projectRecord(rawMetadata, isSafeText)
  if (metadata) out.metadata = metadata
  else delete out.metadata

  // Top-level token fields (model ids, error codes, finish reasons) must also
  // satisfy the safe-token contract so proxy prose or paths cannot leak out.
  if (span.errorType !== undefined) {
    if (typeof span.errorType === "string" && isSafeSpanToken(span.errorType, isSafeText)) {
      out.errorType = span.errorType
    } else {
      delete out.errorType
    }
  }
  if (span.requestModel !== undefined) {
    if (typeof span.requestModel === "string" && isSafeSpanToken(span.requestModel, isSafeText)) {
      out.requestModel = span.requestModel
    } else {
      delete out.requestModel
    }
  }
  if (span.responseModel !== undefined) {
    if (typeof span.responseModel === "string" && isSafeSpanToken(span.responseModel, isSafeText)) {
      out.responseModel = span.responseModel
    } else {
      delete out.responseModel
    }
  }

  const errorMessage = gateDiagnostic(span.errorMessage, isSafeText)
  if (errorMessage !== undefined) out.errorMessage = errorMessage
  else delete out.errorMessage

  if (span.handoff) {
    const reason = gateDiagnostic(span.handoff.reason, isSafeText)
    out.handoff = {
      fromAgent: span.handoff.fromAgent,
      toAgent: span.handoff.toAgent,
      ...(reason !== undefined ? { reason } : {}),
    }
  }

  if (span.usage) out.usage = { ...span.usage }
  if (span.finishReasons) {
    const safeReasons = span.finishReasons.filter(
      (reason) => typeof reason === "string" && isSafeSpanToken(reason, isSafeText)
    )
    if (safeReasons.length > 0) out.finishReasons = safeReasons
    else delete out.finishReasons
  }

  const input = policy.previews ? gatePreview(span.inputPreview, policy) : undefined
  const output = policy.previews ? gatePreview(span.outputPreview, policy) : undefined
  if (input !== undefined) out.inputPreview = input
  else delete out.inputPreview
  if (output !== undefined) out.outputPreview = output
  else delete out.outputPreview

  return {
    span: out,
    inputPreviewWithheld: isNonEmpty(span.inputPreview) && input === undefined,
    outputPreviewWithheld: isNonEmpty(span.outputPreview) && output === undefined,
    errorMessageWithheld: isNonEmpty(span.errorMessage) && errorMessage === undefined,
  }
}

/** {@link projectSpanContentDetailed} when the sink only needs the span. */
export function projectSpanContent(
  span: AgentTraceSpan,
  policy: SpanContentPolicy
): AgentTraceSpan {
  return projectSpanContentDetailed(span, policy).span
}

function isNonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0
}

/** Strip local-only scoring metadata before exposing spans to plugins or external readers. */
export function stripLocalScoringMetadata(span: AgentTraceSpan): AgentTraceSpan {
  if (!span.metadata) return span
  let changed = false
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(span.metadata)) {
    if (LOCAL_SCORING_METADATA_KEYS.has(key)) {
      changed = true
      continue
    }
    kept[key] = value
  }
  if (!changed) return span
  const next: AgentTraceSpan = { ...span }
  if (Object.keys(kept).length > 0) next.metadata = kept
  else delete next.metadata
  return next
}
