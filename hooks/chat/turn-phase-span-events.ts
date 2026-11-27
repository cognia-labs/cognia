/**
 * Turn phases on the chat turn's root span (audit F07).
 *
 * The chat turn recorder (`lib/perf/chat-turn-performance.ts`) writes a User
 * Timing measure when a turn is admitted, dispatched, streams its first text
 * and paints it. This module puts the same instants on the turn's
 * `invoke_agent` root span as span events, so the local waterfall and a remote
 * trace show where a slow turn spent its time without a second clock that could
 * disagree with the latency distributions.
 *
 * The turn is admitted before its root span exists (the span opens once the
 * send options are resolved), so phases wait per session until
 * `bindTurnPhaseSpan` names the span, and are then recorded at their original
 * instants. Each phase is recorded once per turn: a fallback re-entering send,
 * a second bind or a late frame never adds a copy, and a phase of an earlier
 * turn never lands on a later turn's span. Events carry only the phase and
 * the milliseconds since submit; never content.
 */

import { recordEvent } from "@cognia/agent-trace/emitter"
import {
  chatTurnPerformance,
  type ChatTurnMilestone,
  type ChatTurnMilestoneEvent,
  type ChatTurnPerformanceRecorder,
} from "@/lib/perf/chat-turn-performance"

/** Span event name for each turn phase. */
export const TURN_PHASE_SPAN_EVENTS = {
  admitted: "turn.admitted",
  dispatched: "turn.dispatched",
  first_text: "turn.first_text",
  first_visible: "turn.first_visible",
} as const satisfies Record<Exclude<ChatTurnMilestone, "settled">, string>

type TurnPhase = keyof typeof TURN_PHASE_SPAN_EVENTS

export type RecordTurnPhaseSpanEvent = (
  spanId: string,
  event: { name: string; at: number; attributes: { sinceSubmitMs: number } }
) => unknown

interface TurnPhaseEntry {
  /** The recorder's ordinal of the turn these phases belong to. */
  turn: number
  spanId: string | null
  pending: ChatTurnMilestoneEvent[]
  recorded: Set<TurnPhase>
  settled: boolean
}

/**
 * Settled turns are kept so a first-paint frame that lands just after the
 * turn settled still reaches a span that is open; beyond this many sessions
 * the settled ones are dropped.
 */
const MAX_TRACKED_SESSIONS = 64

export interface TurnPhaseSpanEvents {
  /** Feed one recorder milestone. */
  observe(event: ChatTurnMilestoneEvent): void
  /** Name the root span of the session's current turn and record its phases so far. */
  bind(sessionId: string, spanId: string): void
  /** Drop all state. */
  reset(): void
}

export function createTurnPhaseSpanEvents(
  record: RecordTurnPhaseSpanEvent = recordEvent
): TurnPhaseSpanEvents {
  const turns = new Map<string, TurnPhaseEntry>()

  const write = (entry: TurnPhaseEntry, event: ChatTurnMilestoneEvent): void => {
    if (event.milestone === "settled" || !entry.spanId) return
    const phase = event.milestone
    if (entry.recorded.has(phase)) return
    entry.recorded.add(phase)
    try {
      record(entry.spanId, {
        name: TURN_PHASE_SPAN_EVENTS[phase],
        at: event.at,
        attributes: { sinceSubmitMs: event.sinceSubmitMs },
      })
    } catch {
      // A trace write must never cost the turn its stream.
    }
  }

  const pruneSettled = (): void => {
    if (turns.size <= MAX_TRACKED_SESSIONS) return
    for (const [sessionId, entry] of turns) {
      if (turns.size <= MAX_TRACKED_SESSIONS) return
      if (entry.settled) turns.delete(sessionId)
    }
  }

  return {
    observe(event) {
      if (event.milestone === "admitted") {
        turns.set(event.sessionId, {
          turn: event.turn,
          spanId: null,
          pending: [event],
          recorded: new Set(),
          settled: false,
        })
        pruneSettled()
        return
      }
      const entry = turns.get(event.sessionId)
      // A phase of a turn this module never saw admitted, or of an earlier
      // turn whose frame landed after the next one began, has no span here.
      if (!entry || entry.turn !== event.turn) return
      if (event.milestone === "settled") {
        entry.settled = true
        entry.pending = []
        // Nothing can bind a turn that already settled without a root span
        // (a Squad, Router + Fusion or external-agent turn opens its own).
        if (!entry.spanId) turns.delete(event.sessionId)
        return
      }
      if (entry.spanId) write(entry, event)
      else if (!entry.pending.some((p) => p.milestone === event.milestone)) {
        entry.pending.push(event)
      }
    },
    bind(sessionId, spanId) {
      if (!sessionId || !spanId) return
      const entry = turns.get(sessionId)
      if (!entry || entry.settled || entry.spanId === spanId) return
      // A fallback attempt that opened a fresh root keeps the phases already
      // recorded on the first one and records the rest on its own.
      entry.spanId = spanId
      const pending = entry.pending
      entry.pending = []
      for (const event of pending) write(entry, event)
    },
    reset() {
      turns.clear()
    },
  }
}

const turnPhaseSpanEvents = createTurnPhaseSpanEvents()
let unsubscribe: (() => void) | null = null

/** Start feeding the recorder's milestones to the root-span events. Idempotent. */
export function installTurnPhaseSpanEvents(
  recorder: Pick<ChatTurnPerformanceRecorder, "observeMilestones"> = chatTurnPerformance
): void {
  if (unsubscribe) return
  unsubscribe = recorder.observeMilestones((event) => turnPhaseSpanEvents.observe(event))
}

/**
 * The session's current turn runs under `spanId`: record the phases it has
 * reached on that span, and later ones as they happen.
 */
export function bindTurnPhaseSpan(sessionId: string, spanId: string): void {
  installTurnPhaseSpanEvents()
  turnPhaseSpanEvents.bind(sessionId, spanId)
}

installTurnPhaseSpanEvents()

/** Test-only: forget every turn and detach from the recorder. */
export function __resetTurnPhaseSpanEventsForTesting(): void {
  unsubscribe?.()
  unsubscribe = null
  turnPhaseSpanEvents.reset()
}
