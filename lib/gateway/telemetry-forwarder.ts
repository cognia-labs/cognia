/**
 * Forward `gateway://request-outcome` events into the shared provider
 * telemetry sink, so traffic served through the inbound gateway trains the
 * same health / circuit-breaker / cost stores the chat plane reads.
 *
 * Pure mapping function + a thin event-listener wirer; the
 * `gateway-provider` component owns the Tauri event subscription lifecycle.
 */

import { singleSavedKey } from "@/lib/ai/routing/provider-credential"
import { recordProviderOutcome, type ProviderOutcome } from "@/lib/claude/provider-telemetry"
import { activeDatabaseName } from "@/lib/db/schema"
import { recordSurfaceUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import { useSettingsStore } from "@/stores/settings"
import type { GatewayRequestOutcome } from "@/types/gateway"

import {
  announceGatewayTaskCall,
  gatewayTaskConversation,
  gatewayTaskProjectId,
} from "./task-attribution"

/** Map a gateway outcome onto the chat-plane `ProviderOutcome` shape. */
export function gatewayOutcomeToProviderOutcome(o: GatewayRequestOutcome): ProviderOutcome {
  const tokensUsed =
    o.inputTokens != null || o.outputTokens != null
      ? (o.inputTokens ?? 0) + (o.outputTokens ?? 0)
      : undefined
  // The gateway rests each key of a pool and each account by itself, and names
  // none of them here.
  const key = singleSavedKey(useSettingsStore.getState().settings, o.providerId)
  return {
    providerId: o.providerId,
    modelId: o.modelId,
    ok: o.ok,
    ...(key ? { credential: { key } } : {}),
    ...(o.cancelled ? { cancelled: true } : {}),
    latencyMs: o.latencyMs,
    ...(o.errorMessage ? { errorMessage: o.errorMessage } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    // Forward the token breakdown so the telemetry sink can estimate cost
    // (the gateway outcome carries no SDK cost figure of its own).
    ...(o.inputTokens != null ? { inputTokens: o.inputTokens } : {}),
    ...(o.outputTokens != null ? { outputTokens: o.outputTokens } : {}),
    // W1.3: threading the session key lets a successful gateway turn pin the
    // deployment (affinity routing) and a permanent failure release it — the
    // same machinery the chat plane uses.
    ...(o.sessionId ? { sessionId: o.sessionId } : {}),
    // W1.1: the upstream-derived cooldown window feeds the breaker's dynamic
    // cooldown (previously only the chat/sidecar path supplied it).
    ...(o.retryAfterMs != null ? { retryAfterMs: o.retryAfterMs } : {}),
  }
}

/**
 * Ledger key for one gateway outcome: the request it answers. Two requests in
 * the same millisecond stay two rows, and a redelivered outcome lands on the
 * row it already wrote. An outcome that names no request (none this
 * Host's gateway sends) falls back to its identity and arrival clock.
 */
export function gatewayUsageOperationId(o: GatewayRequestOutcome, at: number): string {
  if (o.requestId) return `gw:${o.requestId}`
  const session = o.sessionId ?? "anon"
  return `gw:${o.providerId}:${o.modelId}:${session}:${at}`
}

/**
 * Record one gateway outcome into the telemetry stores AND the usage ledger.
 *
 * The ledger write is what keeps gateway traffic in the budget projection.
 * Before ADR-0165 this path reached `providerCostDaily` through the telemetry
 * sink's own rollup, which no longer exists: `sessionUsage` is the money and
 * the rollup is derived from it, so a turn that writes no ledger row is a turn
 * that does not exist.
 *
 * A request the Passthrough Ledger booked is its row, not this one: writing
 * both counted the request twice, at two price tables. A failed request
 * that still reports tokens (a stream that stalled after the provider started
 * answering) was billed for them, so it is booked like a success.
 *
 * A request an external agent made on a Cognia model is that conversation's
 * spend, and this row is the only record of it (the agent's own turn books no
 * row), so it is filed under the conversation and takes its workspace for
 * per-workspace limits.
 */
export function forwardGatewayOutcome(o: GatewayRequestOutcome, now: number = Date.now()): void {
  // Client-initiated cancellations still record RPM/TPM usage inside
  // `recordProviderOutcome` while skipping health metrics and circuit breakers.
  recordProviderOutcome(gatewayOutcomeToProviderOutcome(o))
  // Whoever books the money, the run that made the request accounts for it.
  announceGatewayTaskCall(o.sessionId, {
    id: o.attemptId || gatewayUsageOperationId(o, now),
    providerId: o.providerId,
    modelId: o.modelId,
    endedAt: now,
    latencyMs: o.latencyMs,
    outcome: o.cancelled ? "incomplete" : o.ok ? "ok" : "error",
    ...(o.inputTokens != null ? { inputTokens: o.inputTokens } : {}),
    ...(o.outputTokens != null ? { outputTokens: o.outputTokens } : {}),
  })
  if (o.ledgered) return
  const inputTokens = o.inputTokens ?? 0
  const outputTokens = o.outputTokens ?? 0
  if (inputTokens === 0 && outputTokens === 0) return
  const operationId = gatewayUsageOperationId(o, now)
  // The event was accepted for the account open now; reading the workspace
  // must not let the row land in another one opened meanwhile.
  const database = activeDatabaseName()
  swallowUsageWrite(
    (async () => {
      const conversation = gatewayTaskConversation(o.sessionId)
      const projectId = await gatewayTaskProjectId(o.sessionId)
      if (activeDatabaseName() !== database) return null
      return recordSurfaceUsage({
        surface: "gateway",
        operationId,
        scopeId: o.sessionId ?? o.providerId,
        ...(conversation ? { sessionId: conversation } : {}),
        usage: {
          inputTokens,
          outputTokens,
          durationMs: o.latencyMs,
          model: o.modelId,
          providerId: o.providerId,
          ...(projectId ? { projectId } : {}),
          // The gateway reports tokens the upstream returned but never a cost,
          // so the ledger prices them locally and says so.
          usageBasis: "provider-reported",
        },
        at: now,
      })
    })()
  )
}
