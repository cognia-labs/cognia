/**
 * Sequential/parallel group runner and audit record builder for settings lifecycle hooks.
 */

import {
  policyForEntry,
  hookTimingsOf,
  redactHookText,
  runHookGroups,
  type HookEntryAudit,
  type HookOutcome,
} from "@cognia/hooks-kernel"
import type { HookAudit, HookGroup, HookDeps, HookDecision } from "./kernel/types.ts"
import { runHandler } from "./handlers/index.ts"

export { groupsForEvent } from "@cognia/hooks-kernel"

function auditOutcome(outcome: HookOutcome) {
  if (outcome?.block !== undefined) return "blocked"
  if (outcome?.warning || outcome?.failure) return "warning"
  if (outcome?.additionalContext) return "context"
  return "allowed"
}

/** Handler kinds whose payload leaves the sidecar redacted. */
const REDACTED_HANDLER_TYPES = new Set(["http", "webhook", "prompt", "agent", "mcp_tool", "plugin"])

/**
 * One entry's record as the audit frame carries it: every entry of the
 * event, under its stable id; the text of an entry that applied is redacted as
 * it settles, independently of the aggregate decision's PII gate.
 */
export function hookAuditOf(
  deps: HookDeps,
  record: HookEntryAudit,
  outcome?: HookOutcome
): HookAudit {
  const handlerType = record.handlerType ?? "unknown"
  return {
    ...hookTimingsOf(record),
    ...(record.finalResult ? { finalResult: record.finalResult } : {}),
    ...(record.handlerResult ? { handlerResult: record.handlerResult } : {}),
    entryId: record.entryId,
    hookEvent: record.event || deps.eventName || "unknown",
    stage: record.stage,
    provider: deps.provider ?? "unknown",
    handlerType,
    ...(record.source ? { source: record.source } : {}),
    // Decided by where the entry came from, as the runner decided it.
    policyClass: policyForEntry(record.source, undefined).policyClass,
    ...(record.unmatchedBy ? { unmatchedBy: record.unmatchedBy } : {}),
    ...(record.skippedBecause ? { skippedBecause: record.skippedBecause } : {}),
    ...(record.result ? { result: record.result } : {}),
    ...(record.failure ? { failure: record.failure } : {}),
    ...(record.effect ? { effect: record.effect } : {}),
    ...(outcome ? { outcome: auditOutcome(outcome) } : {}),
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    latencyMs: record.latencyMs ?? 0,
    redacted: REDACTED_HANDLER_TYPES.has(handlerType),
    ...(outcome?.block !== undefined ? { blockReason: redactHookText(outcome.block) } : {}),
    ...(outcome?.warning !== undefined ? { error: redactHookText(outcome.warning) } : {}),
  }
}

/**
 * Run every matching handler for an event, folding into one decision — the
 * shared kernel's runner, with the sidecar's handler kinds (plugin and
 * model-backed hooks, the personal-egress fence) and its audit envelope.
 */
export function runGroups(
  groups: readonly (HookGroup | null)[],
  target: string | null,
  payloadJson: string,
  signal?: AbortSignal,
  cwd?: string,
  deps: HookDeps = {}
): Promise<HookDecision> {
  let toolName: string | undefined
  let toolInput: unknown
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown> | null
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.tool_name === "string" && parsed.tool_name) toolName = parsed.tool_name
      toolInput = parsed.tool_input
    }
  } catch {
    /* invalid payload JSON falls back to undefined tool metadata */
  }
  return runHookGroups({
    eventName: deps.eventName ?? "",
    entryIds: deps.entryIds,
    supportsDefer: deps.supportsDefer,
    finalizeDecision: deps.finalizeDecision,
    groups,
    target,
    identity: deps.agentIdentity,
    ...(deps.toolKind ? { toolKind: deps.toolKind } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolInput !== undefined ? { toolInput } : {}),
    execute: (handler, { group, policy, entryId, timings }) =>
      runHandler(handler, payloadJson, signal, cwd, {
        ...deps,
        timings,
        handlerPolicy: policy,
        ...(entryId ? { entryId } : {}),
        ...(group.source ? { entrySource: group.source } : {}),
      }),
    // The Host's merge tagged every group with its source; a file
    // cannot raise its own authority.
    policyOf: (handler, group) => policyForEntry(group.source, handler),
    ...(deps.onAudit
      ? { onEntry: (record, outcome) => deps.onAudit!(hookAuditOf(deps, record, outcome)) }
      : {}),
  })
}
