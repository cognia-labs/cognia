import type { AgentEventEnvelope } from "../../shared/wire/outbound.ts"
import type { TurnRef } from "../sessions/types.ts"
import type { CanonicalEvent, SdkMappingState } from "./canonical/index.ts"
export interface EnvelopeParams {
  sessionId: string
  /** Identity of the first turn; a `turnRef` carrying `identity` overrides it per turn. */
  runId: string
  attemptId: string
  parentRunId?: string
  hostRef: string
  runtime?: string
  turnRef?: TurnRef
  expectStructuredOutput?: boolean
  emit: (message: { type: string; [key: string]: unknown }) => void
}
// Canonical agent-event envelope emitter (ADR-0090 Phase 3, plan §3.5).
//
// Wraps the raw dispatcher messages the host already emits into
// `AgentEventEnvelope` frames (`{ type: "agent_event", envelope }`) with
// monotonic per-attempt sequencing and idempotency-keyed event ids. The raw
// wire messages keep flowing unchanged — envelope emission is ADDITIVE.
//
// The envelope field shape is pinned against the TS side
// (`@cognia/agent-config-types/agent-execution`) by the shared fixture in
// `host/events/envelope.test.ts` / `lib/ai/agent/execution/event-envelope.test.ts`.

import { canonicalEventsFromSdkMessage, createSdkMappingState } from "./canonical/index.ts"
import { terminalEventsFromSessionEnded } from "./canonical/result.ts"

/**
 * Map one raw sidecar wire message to zero or more CanonicalAgentEvents.
 * Messages with no canonical projection (protocol plumbing like
 * `plugin_tool_exec` round-trips) return an empty array and are not enveloped.
 *
 * `type: "event"` carries a raw `SDKMessage` and delegates to the exhaustive
 * 39-member mapping in `host/events/canonical/index.ts`; one SDK message can yield
 * several canonical events, which is why this returns a list.
 *
 * @param {any} msg
 * @param {{ sawStreamEvents: boolean, activeStreamMessageId?: string, streamedMessageIds?: Set<string> }} [state] per-attempt SDK mapping state
 */
export function canonicalEventsFromWireMessage(
  value: unknown,
  state?: SdkMappingState
): CanonicalEvent[] {
  if (!value || typeof value !== "object") return []
  const msg = value as Record<string, unknown>
  switch (msg.type) {
    case "event": {
      const event = msg.event
      if (!event || typeof event !== "object") return []
      return canonicalEventsFromSdkMessage(event, state ?? createSdkMappingState())
    }
    case "permission_request":
      return [
        {
          kind: "permission-request",
          requestId: msg.requestId,
          toolName: msg.toolName,
          input: msg.input,
          ...(typeof msg.defaultToNo === "boolean" ? { defaultToNo: msg.defaultToNo } : {}),
          ...(typeof msg.suppressAlwaysAllowRule === "boolean"
            ? { suppressAlwaysAllowRule: msg.suppressAlwaysAllowRule }
            : {}),
        },
      ]
    case "permission_interrupted":
      return [
        {
          kind: "warning",
          code: "permission_interrupted",
          message: String(msg.reason ?? "permission waiter interrupted"),
        },
      ]
    case "runtime_warning":
      // A runtime adjusted the turn on the user's behalf (for example capping
      // the tool surface a provider would otherwise reject).
      return [
        {
          kind: "warning",
          code: String(msg.code ?? "runtime_warning"),
          message: String(msg.message ?? ""),
        },
      ]
    case "session_ended":
      // The turn's one terminal event: see `terminalEventsFromSessionEnded`.
      return terminalEventsFromSessionEnded(msg, state)
    case "capability_error":
      return [{ kind: "capability-error", capability: msg.capability, command: msg.command }]
    default:
      return []
  }
}

/**
 * Single-event convenience wrapper kept for callers that only ever look at the
 * first projection. Returns null when there is none.
 *
 * @param {any} msg
 * @param {{ sawStreamEvents: boolean, activeStreamMessageId?: string, streamedMessageIds?: Set<string> }} [state]
 */
export function canonicalEventFromWireMessage(msg: unknown, state?: SdkMappingState) {
  return canonicalEventsFromWireMessage(msg, state)[0] ?? null
}

/**
 * Create an envelope-emitting wrapper. Returns `wrap(rawEmit)` composition:
 * every message flows through unchanged, and messages with a canonical
 * projection ALSO emit `{ type: "agent_event", envelope }`.
 *
 * The run, turn and attempt are read from `turnRef` at each event, because a
 * retained loop serves several sends and each brings its own identity. The
 * sequence restarts at 0 whenever the (turn, attempt) changes: consumers order
 * envelopes per session/turn/attempt (`createEnvelopeOrderTracker`), so a
 * second turn that continued the first one's count read as a gap.
 *
 * @param {{
 *   sessionId: string,
 *   runId: string,
 *   attemptId: string,
 *   parentRunId?: string,
 *   hostRef: string,
 *   runtime: string,
 *   turnRef?: TurnRef,
 *   expectStructuredOutput?: boolean,
 *   emit: (msg: any) => void,
 * }} params
 */
export function createEnvelopeEmitter(params: EnvelopeParams) {
  let sequence = 0
  let scope: string | undefined
  const { sessionId, hostRef, runtime, turnRef, expectStructuredOutput, emit } = params
  // Per-attempt, because both flags are properties of THIS attempt's options,
  // not of the process: whether partials stream, and whether a json_schema was
  // requested. The Claude rail rebuilds the session per send, so an attempt is
  // also a turn here.
  const sdkState = createSdkMappingState({ expectStructuredOutput })

  return function emitWithEnvelope(msg: { type: string; [key: string]: unknown }) {
    emit(msg)
    for (const event of canonicalEventsFromWireMessage(msg, sdkState)) {
      const turnId = String(turnRef?.id ?? msg?.turnId ?? "turn-unbound")
      const identity = turnRef?.identity
      // The same defaults `envelopeEmitterParams` applies to the first send.
      const runId = identity ? identity.runId || sessionId : params.runId
      const attemptId = identity ? (identity.attemptId ?? "a1") : params.attemptId
      const parentRunId = identity ? identity.parentRunId : params.parentRunId
      const eventScope = `${turnId}\u001f${attemptId}`
      if (eventScope !== scope) {
        scope = eventScope
        sequence = 0
      }
      const envelope: AgentEventEnvelope = {
        schemaVersion: 1,
        eventId: `${sessionId}:${turnId}:${attemptId}:${sequence}`,
        sequence,
        sessionId,
        runId,
        turnId,
        attemptId,
        ...(parentRunId ? { parentRunId } : {}),
        hostRef,
        runtime,
        timestamp: new Date().toISOString(),
        event,
      }
      sequence += 1
      emit({ type: "agent_event", sessionId, envelope })
    }
  }
}
