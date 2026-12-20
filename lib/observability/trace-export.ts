/**
 * Serializers for taking one agent trace out of the app.
 *
 * A trace you can only look at is a trace you cannot escalate. These two
 * formats cover the realistic destinations:
 *
 *  - **JSON** — the raw `AgentTraceSpan[]` exactly as persisted. Round-trips
 *    into a bug report, a fixture, or a script.
 *  - **OTLP** — the same spans through `spansToOtlp`, the converter the
 *    `otlp-http` transport already uses. Drops straight into Jaeger, Tempo,
 *    Honeycomb, or anything else that speaks OTLP/HTTP JSON.
 *
 * Pure: no DOM, no filesystem, no `Date.now()`. The caller supplies the
 * timestamp for filenames so exports stay deterministic under test.
 *
 * Every span leaves through the shared content contract
 * (`@cognia/agent-trace/content-projection`): event attributes, metadata, the
 * error message and a handoff reason are projected fail-closed, exactly as the
 * local store now projects them. Applying it here too is what covers rows
 * persisted before the store did, when an external agent's streamed text sat
 * in event attributes. Content previews (`inputPreview` / `outputPreview`)
 * travel as persisted — they only exist when the user enabled content capture
 * and the redaction gate passed. `redactPreviews` strips them as well, for an
 * export that leaves the machine.
 */

import { projectSpanContent } from "@cognia/agent-trace/content-projection"
import { spansToOtlp } from "@cognia/agent-trace/span-to-otlp"
import { hasNoLeakingPii } from "@cognia/redact"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import type {
  TraceExportFormat,
  TraceExportOptions,
} from "@cognia/plugin-contract/lib/observability/trace-export"
export type {
  TraceExportFormat,
  TraceExportOptions,
} from "@cognia/plugin-contract/lib/observability/trace-export"

export const TRACE_EXPORT_FORMATS: readonly TraceExportFormat[] = ["json", "otlp"]

const MIME_TYPES: Record<TraceExportFormat, string> = {
  json: "application/json",
  otlp: "application/json",
}

/** MIME type for a format, for `saveExport` and clipboard writes. */
export function traceExportMimeType(format: TraceExportFormat): string {
  return MIME_TYPES[format]
}

function projectForExport(spans: AgentTraceSpan[], redactPreviews: boolean): AgentTraceSpan[] {
  return spans.map((span) =>
    projectSpanContent(span, {
      previews: !redactPreviews,
      maxPreviewChars: Number.POSITIVE_INFINITY,
      isSafeText: hasNoLeakingPii,
    })
  )
}

/**
 * Serialize a trace. Spans are emitted chronologically regardless of the
 * order the caller holds them in, so two exports of the same trace are
 * byte-identical.
 */
export function serializeTrace(
  spans: AgentTraceSpan[],
  format: TraceExportFormat,
  options: TraceExportOptions = {}
): string {
  const ordered = [...spans].sort(
    (a, b) => a.startTime - b.startTime || a.spanId.localeCompare(b.spanId)
  )
  const payload = projectForExport(ordered, options.redactPreviews === true)
  return format === "otlp"
    ? JSON.stringify(spansToOtlp(payload), null, 2)
    : JSON.stringify(payload, null, 2)
}

/**
 * Filename for a trace export. `at` is injected rather than read from the
 * clock so the name is reproducible; the trace id is truncated because a
 * 32-hex id plus a timestamp overflows some file pickers.
 */
export function traceExportFilename(
  traceId: string,
  format: TraceExportFormat,
  at: number
): string {
  const stamp = new Date(at).toISOString().slice(0, 19).replace(/[:T]/g, "-")
  const id = (traceId || "trace").slice(0, 12).replace(/[^a-zA-Z0-9_-]/g, "")
  const suffix = format === "otlp" ? "otlp.json" : "json"
  return `cognia-trace-${id || "trace"}-${stamp}.${suffix}`
}
