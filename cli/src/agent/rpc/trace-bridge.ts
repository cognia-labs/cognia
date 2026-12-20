import {
  endSpan,
  getAgentTraceWriter,
  projectSpanContentDetailed,
  setAgentTraceWriter,
  spansToOtlp,
  startSpan,
  type AgentTraceSpan,
  type AgentTraceWriter,
  type StartSpanInput,
} from "@cognia/agent-trace"
import { hasNoLeakingPiiDeep } from "@cognia/redact"

/** How many finished spans stay available for `trace/export`. */
export const DEFAULT_SPAN_BUFFER = 2_048

export interface TraceBridge {
  /** Open a span. Returns the span id, or undefined when tracing is off. */
  begin(input: StartSpanInput): string | undefined
  /** Close a span. `content` is dropped unless the subscriber opted in. */
  finish(
    spanId: string | undefined,
    outcome: {
      errorType?: string
      errorMessage?: string
      outputPreview?: string
      metadata?: Record<string, unknown>
    }
  ): void
  /** Finished spans, newest last, optionally narrowed to one session. */
  export(options: { sessionId?: string; format?: string }): Record<string, unknown>
  onSpan(listener: (span: AgentTraceSpan) => void): () => void
  close(): void
}

/**
 * Redacted by default.
 *
 * Spans are the one substrate that would naturally carry prompt and tool text,
 * and `trace/subscribe` hands them to a client process. So every span goes
 * through the shared content contract (`projectSpanContentDetailed`): event
 * attributes, metadata, the error message and a handoff reason are projected
 * fail-closed whatever the subscriber asked for, and previews travel only when
 * a subscriber explicitly opted in — and even then through the same PII gate
 * every other outbound path uses. An explicit opt-in buys visibility of the
 * documented content fields, not an exemption for whatever a producer attached.
 */
export function redactSpan(span: AgentTraceSpan, includeContent: boolean): AgentTraceSpan {
  const projection = projectSpanContentDetailed(span, {
    previews: includeContent,
    maxPreviewChars: Number.POSITIVE_INFINITY,
    isSafeText: (text) => hasNoLeakingPiiDeep(text),
  })
  const safe = projection.span
  const markers: Record<string, unknown> = {}
  if (!includeContent) {
    markers.redacted = true
  } else {
    if (projection.inputPreviewWithheld) markers.inputPreviewBlocked = "pii-gate"
    if (projection.outputPreviewWithheld) markers.outputPreviewBlocked = "pii-gate"
  }
  // An error message is not a "preview", but a provider routinely echoes the
  // offending input back inside one, so it goes through the same gate — and
  // unconditionally, because a span is redacted by default precisely so that a
  // subscriber who asked for nothing receives nothing.
  if (projection.errorMessageWithheld) markers.errorMessageBlocked = "pii-gate"
  if (Object.keys(markers).length > 0) safe.metadata = { ...safe.metadata, ...markers }
  return safe
}

/**
 * Bridges `@cognia/agent-trace` into the RPC host.
 *
 * The host used to publish audit rows on `trace/event`, which are records of
 * which method ran, not spans: no trace id, no parent, no duration tree, and
 * nothing OTLP could consume. This installs a real writer, keeps a bounded ring
 * of finished spans for export, and hands both JSON and OTLP JSON to callers.
 */
export function createTraceBridge(options: { bufferSize?: number } = {}): TraceBridge {
  const bufferSize = Math.max(1, options.bufferSize ?? DEFAULT_SPAN_BUFFER)
  // Fixed-capacity circular ring avoids O(N) Array.prototype.shift() on every span once full.
  const ring: Array<AgentTraceSpan | undefined> = new Array(bufferSize)
  let ringHead = 0
  let ringSize = 0
  const listeners = new Set<(span: AgentTraceSpan) => void>()
  const previous = getAgentTraceWriter()
  let closed = false

  const snapshotFinished = (): AgentTraceSpan[] => {
    const out: AgentTraceSpan[] = []
    for (let i = 0; i < ringSize; i += 1) {
      const span = ring[(ringHead + i) % bufferSize]
      if (span) out.push(span)
    }
    return out
  }

  const writer: AgentTraceWriter = (span) => {
    if (closed) return
    if (ringSize < bufferSize) {
      ring[(ringHead + ringSize) % bufferSize] = span
      ringSize += 1
    } else {
      ring[ringHead] = span
      ringHead = (ringHead + 1) % bufferSize
    }
    for (const listener of [...listeners]) listener(span)
    previous?.(span)
  }
  setAgentTraceWriter(writer)

  return {
    begin(input) {
      if (closed) return undefined
      return startSpan(input).spanId
    },
    finish(spanId, outcome) {
      if (closed || spanId === undefined) return
      endSpan(spanId, outcome)
    },
    export({ sessionId, format = "json" }) {
      const all = snapshotFinished()
      const spans = sessionId ? all.filter((span) => span.sessionId === sessionId) : all
      // Never leak content through export; a subscriber opts in per stream, and
      // an export has no subscriber to have opted in.
      const redacted = spans.map((span) => redactSpan(span, false))
      if (format === "otlp-json") {
        return { format, ...spansToOtlp(redacted) } as unknown as Record<string, unknown>
      }
      return { format: "json", spans: redacted, redacted: true }
    },
    onSpan(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      if (closed) return
      closed = true
      listeners.clear()
      ring.fill(undefined)
      ringHead = 0
      ringSize = 0
      setAgentTraceWriter(previous)
    },
  }
}
