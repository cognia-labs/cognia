/**
 * Online-evaluation transport — the seam that lets a finished production trace
 * become evaluation work.
 *
 * Why a transport: it is registered with `addTransport` so its health and drop
 * counts show beside every other sink. Work stays off the user's response path:
 * what runs here is a selector match over cheap fields and one Dexie put, after
 * a batch was already committed, and the put is never awaited.
 *
 * Four rules the shape enforces:
 *
 *  - Work is offered on PERSISTENCE, not on emission. The worker reads the
 *    trace back out of `agentTraces`, so a root enqueued as it was emitted could
 *    be scored before the transport committed it — the worker found a pending
 *    root and no tools, wrote `totalCalls: 0` and settled the row `done` (audit
 *    A12). `log()` therefore ignores the span fan-out; the agent-trace
 *    transport hands each COMMITTED batch to {@link EvalOnlineTransport.observePersisted}.
 *    With the agent-trace store off nothing is persisted and nothing is
 *    queued, which is the consent pairing the bootstrap always intended.
 *  - Only ROOT spans (no `parentSpanId`) in a terminal status are considered,
 *    and only roots of the kind a policy evaluates: an agent turn by default,
 *    another operation only when the policy names it (audit F02). A trace is
 *    finished when its root closes; enqueueing on every child span would queue
 *    the same trace a dozen times.
 *  - Selection reads ids, surface and model — never message bodies. Reading
 *    content here would put PII handling on the completion path.
 *  - With no enabled policy the transport returns immediately, so an unused
 *    feature costs one map lookup per finished trace.
 */

import type { StructuredLogEntry, Transport, TransportHealthSnapshot } from "@/types/logging"
import { recordDrop, type LogDropCounts, type LogDropReason } from "@cognia/logging/types/transport"
import { buildSpanTags } from "@cognia/agent-trace/span-to-log-entry"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import {
  matchesOnlineEvalPolicy,
  type OnlineEvalCandidate,
  type OnlineEvalPolicyV1,
} from "@cognia/eval-core"
import { isAgentTurnRoot } from "@/lib/observability/span-semantics"

/** What the transport needs, injected so tests never touch Dexie. */
export interface EvalOnlineTransportDependencies {
  /** Enabled policies for the active workspace. Cached by the caller. */
  loadPolicies: () => readonly OnlineEvalPolicyV1[]
  enqueue: (input: {
    id: string
    policyId: string
    policyVersionId: string
    traceId: string
    now: number
  }) => Promise<unknown>
  now?: () => number
  newId?: (policyVersionId: string, traceId: string) => string
}

/**
 * A root span that ended, of a kind `policy` evaluates. `pending` is excluded
 * on purpose: a span still open has no verdict to score, and `incomplete` (the
 * stale-span reaper) means the turn was abandoned rather than answered.
 *
 * The kind: an agent turn (`isAgentTurnRoot`) unless the policy's selector
 * names operations, in which case exactly those. A standalone retrieval or MCP
 * call is a root too, and a policy that never asked for one must not score it
 * as if it were a conversation. Without a policy the default applies.
 */
export function isScorableRootSpan(span: AgentTraceSpan, policy?: OnlineEvalPolicyV1): boolean {
  if (span.parentSpanId) return false
  if (span.status !== "ok" && span.status !== "error") return false
  const operations = policy?.selector.operations
  if (operations && operations.length > 0) return operations.includes(span.operationName)
  return isAgentTurnRoot(span)
}

/** Cheap fields only — deliberately no message content. */
export function candidateFromSpan(span: AgentTraceSpan): OnlineEvalCandidate {
  // projectId is the owning workspace on the AgentTraceSpan contract.
  // Use the same structural tags as the trace viewer and the producer tags
  // that survived the content projection. Never derive tags from previews.
  const workspaceId = span.projectId
  const tags = span.metadata?.tags
  return {
    traceId: span.traceId,
    ...(workspaceId ? { workspaceId } : {}),
    tags: [
      ...buildSpanTags(span),
      ...(Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : []),
    ],
    ...(span.projectId !== undefined ? { projectId: span.projectId } : {}),
    surface: span.surface,
    ...((span.responseModel ?? span.requestModel)
      ? { model: span.responseModel ?? span.requestModel }
      : {}),
    operation: span.operationName,
    // An errored turn is the one most worth a judge's attention, so it jumps
    // the sampling rate — while still being held to the budget.
    ...(span.status === "error" ? { priority: true } : {}),
  }
}

export class EvalOnlineTransport implements Transport {
  name = "eval-online"
  private deps: EvalOnlineTransportDependencies
  private enqueued = 0
  private droppedEntries = 0
  private droppedByReason: LogDropCounts = {}
  private lastSuccessAt: string | undefined
  private lastFailureAt: string | undefined
  private lastError: string | undefined

  constructor(deps: EvalOnlineTransportDependencies) {
    this.deps = deps
  }

  private recordDropped(reason: LogDropReason, count: number): void {
    if (!Number.isFinite(count) || count <= 0) return
    this.droppedEntries += count
    recordDrop(this.droppedByReason, reason, count)
  }

  /**
   * The span fan-out. Ignored on purpose — see the module header: a span that
   * was emitted is not yet a span the worker can read back.
   */
  log(_entry: StructuredLogEntry): void {}

  /**
   * Spans the agent-trace transport just COMMITTED to `agentTraces`. Each
   * terminal root among them is offered to every enabled policy that evaluates
   * its kind.
   */
  observePersisted(spans: readonly AgentTraceSpan[]): void {
    const roots = spans.filter((span) => !span.parentSpanId)
    if (roots.length === 0) return
    const policies = this.deps.loadPolicies()
    if (policies.length === 0) return
    for (const root of roots) this.offer(root, policies)
  }

  private offer(span: AgentTraceSpan, policies: readonly OnlineEvalPolicyV1[]): void {
    const candidate = candidateFromSpan(span)
    const now = this.deps.now?.() ?? Date.now()
    for (const policy of policies) {
      if (!isScorableRootSpan(span, policy)) continue
      if (!matchesOnlineEvalPolicy(policy, candidate)) continue
      const id = this.deps.newId
        ? this.deps.newId(policy.versionId, span.traceId)
        : `oev_${policy.versionId}_${span.traceId}`
      // Fire and forget: this runs on the trace-completion path, and a slow or
      // failed enqueue must never propagate into the turn that produced it.
      void this.deps
        .enqueue({
          id,
          policyId: policy.id,
          policyVersionId: policy.versionId,
          traceId: span.traceId,
          now,
        })
        .then(() => {
          this.enqueued += 1
          this.lastSuccessAt = new Date().toISOString()
          this.lastError = undefined
        })
        .catch((error: unknown) => {
          this.recordDropped("ship-failed", 1)
          this.lastFailureAt = new Date().toISOString()
          this.lastError = error instanceof Error ? error.message : String(error)
        })
    }
  }

  getHealth(): TransportHealthSnapshot {
    return {
      transport: this.name,
      status: this.lastError ? "degraded" : "healthy",
      queueDepth: 0,
      retryCount: 0,
      droppedEntries: this.droppedEntries,
      droppedByReason: this.droppedByReason,
      ...(this.lastSuccessAt ? { lastSuccessAt: this.lastSuccessAt } : {}),
      ...(this.lastFailureAt ? { lastFailureAt: this.lastFailureAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      updatedAt: new Date().toISOString(),
    }
  }

  /** Enqueued traces since construction. Exposed for the settings surface. */
  getEnqueuedCount(): number {
    return this.enqueued
  }
}

export function createEvalOnlineTransport(
  deps: EvalOnlineTransportDependencies
): EvalOnlineTransport {
  return new EvalOnlineTransport(deps)
}
