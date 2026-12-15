/**
 * One configured hook entry's record for one fire, as an agent-trace span
 * (ADR-0040, 2026-11-24 amendment, F09).
 *
 * Every runner reports each entry of a fired event — unmatched (and by which
 * selector), skipped (the handler could not run here) or ran — under the
 * entry's stable id (`hookEntryIds` in `@cognia/hooks-kernel`). The sidecar's
 * records arrive as `hook_audit` frames (`lib/chat/sdk-message-adapter.ts`);
 * the Host runner's — the Rust runner behind `run_agent_hook`, or an installed
 * host's plane — come back with the decision (`lib/ai/agent/external/agent-hooks.ts`).
 * Both land here, on the trace surface (`/logs` → Traces), so "why didn't my
 * hook fire?" has one answer whatever ran the hook.
 *
 * A span carries no hook output beyond the PII-gated block reason or warning
 * the sidecar attaches, and never the entry's origin path. Best-effort: a
 * telemetry failure must never affect the turn it describes.
 */

import { emitFinishedSpan } from "@cognia/agent-trace/emitter"
import {
  hookTimingsOf,
  type HookTimings,
  type HookEntryAudit,
} from "@cognia/hooks-kernel/entry-audit"
import { policyForEntry } from "@cognia/hooks-kernel/layers"

export interface HookAuditSpan extends HookTimings {
  handlerResult?: string
  finalResult?: "blocked"
  additionalEntryIds?: readonly string[]
  sessionId: string
  hookEvent: string
  /** What ran the entry: a sidecar runtime (`claude`, `ai-sdk`) or the Host bridge (`host`). */
  provider?: string
  entryId?: string
  stage?: string
  handlerType?: string
  source?: string
  policyClass?: string
  unmatchedBy?: string
  skippedBecause?: string
  result?: string
  failure?: string
  effect?: string
  startedAt?: number
  latencyMs?: number
  redacted?: boolean
  blockReason?: string
  error?: string
}

/** The span's attributes: every record field that is set, nothing else. */
function attributesOf(span: HookAuditSpan): Record<string, string | boolean | number> {
  const attributes: Record<string, string | boolean | number> = {}
  for (const key of [
    "entryId",
    "stage",
    "handlerType",
    "source",
    "policyClass",
    "provider",
    "unmatchedBy",
    "skippedBecause",
    "handlerResult",
    "finalResult",
    "result",
    "failure",
    "effect",
  ] as const) {
    const value = span[key]
    if (value) attributes[key] = value
  }
  if (span.redacted !== undefined) attributes.redacted = span.redacted
  return { ...attributes, ...hookTimingsOf(span) }
}

/** Land one entry's record as a finished span. */
export function emitHookAuditSpan(span: HookAuditSpan): void {
  writeHookSpan(span)
  if (span.stage === "unmatched" && Array.isArray(span.additionalEntryIds)) {
    for (const entryId of span.additionalEntryIds) {
      if (typeof entryId === "string") writeHookSpan({ ...span, entryId })
    }
  }
}

function writeHookSpan(span: HookAuditSpan): void {
  try {
    const latencyMs = Math.max(0, span.latencyMs ?? 0)
    const startTime = span.startedAt ?? Date.now() - latencyMs
    const blocked = span.result === "blocked" || span.blockReason !== undefined
    const failed = !blocked && (span.error !== undefined || span.result === "failed")
    const message = span.blockReason ?? span.error
    emitFinishedSpan({
      operationName: "execute_tool",
      providerName: "cognia.hook",
      sessionId: span.sessionId || "hook-runtime",
      surface: "plugin-hook",
      toolName: span.hookEvent || "hook",
      startTime,
      durationMs: latencyMs,
      status: blocked || failed ? "error" : "ok",
      ...(blocked || failed
        ? {
            errorType: blocked ? "hook_blocked" : "hook_error",
            ...(message ? { errorMessage: message } : {}),
          }
        : {}),
      events: [{ name: "hook.audit", at: startTime, attributes: attributesOf(span) }],
    })
  } catch {
    // Telemetry is never allowed to break the turn it describes.
  }
}

/**
 * The Host runner's records as spans. They carry no text (the decision's
 * reason is the turn's, not an entry's) and no origin path.
 */
export function emitHookEntrySpans(
  sessionId: string,
  provider: string,
  records: readonly HookEntryAudit[]
): void {
  for (const record of records) {
    emitHookAuditSpan({
      sessionId,
      provider,
      hookEvent: record.event,
      entryId: record.entryId,
      stage: record.stage,
      ...(record.finalResult ? { finalResult: record.finalResult } : {}),
      ...hookTimingsOf(record),
      ...(record.handlerResult ? { handlerResult: record.handlerResult } : {}),
      ...(record.handlerType ? { handlerType: record.handlerType } : {}),
      ...(record.source ? { source: record.source } : {}),
      policyClass: policyForEntry(record.source, undefined).policyClass,
      ...(record.unmatchedBy ? { unmatchedBy: record.unmatchedBy } : {}),
      ...(record.skippedBecause ? { skippedBecause: record.skippedBecause } : {}),
      ...(record.result ? { result: record.result } : {}),
      ...(record.failure ? { failure: record.failure } : {}),
      ...(record.effect ? { effect: record.effect } : {}),
      ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
      ...(record.latencyMs !== undefined ? { latencyMs: record.latencyMs } : {}),
    })
  }
}
