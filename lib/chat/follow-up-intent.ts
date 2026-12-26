/**
 * What a message sent while a turn is still running does (audit F05).
 *
 * The person picks it for each message: `steer` hands it to the running turn,
 * `queue` holds it as its own next turn. Enter takes the default
 * (`composerBehavior.followUpDefault`, `steer` unless changed), ⌥/Alt+Enter
 * and the send button's menu take the other one. Where the running turn is
 * known to take no live input, steering is offered as unavailable with the
 * reason, and the default falls to `queue`.
 *
 * Pure: the composers gather the facts and the send paths act on the intent.
 */

import type { FollowUpIntent, SteerFallbackReason } from "@/lib/chat/steer"

export type { FollowUpIntent } from "@/lib/chat/steer"

/**
 * Why a running turn cannot take a live steer, known before anything is sent.
 * A {@link SteerFallbackReason}, or `host`: the Host this device is attached
 * to takes no steering from it (an org member's partition), and runs a
 * message sent mid-turn after the turn itself.
 */
export type LiveSteerBlock = SteerFallbackReason | "host"

/** The person's default intent while a turn runs. */
export function followUpDefaultOf(
  behavior: { followUpDefault?: FollowUpIntent | undefined } | null | undefined
): FollowUpIntent {
  return behavior?.followUpDefault === "queue" ? "queue" : "steer"
}

/** The intent the other key and the other menu item send. */
export function otherFollowUpIntent(intent: FollowUpIntent): FollowUpIntent {
  return intent === "steer" ? "queue" : "steer"
}

/** What is known, before sending, about the running turn's live input. */
export interface LiveSteerFacts {
  /** A team room: its turns take no live input, follow-ups wait for the next round. */
  room?: boolean
  /** The turn is still waiting to start (its working tree, its admission). */
  turnQueued?: boolean
  /** A Cascade or Panel run (ADR-0188). */
  fusionTurn?: boolean
  /** The Host takes `turn.steer` from this device; `false` only when it is known not to. */
  hostTakesSteer?: boolean
}

/** Why a live steer cannot reach the running turn, or `null` when it may. */
export function liveSteerBlockOf(facts: LiveSteerFacts): LiveSteerBlock | null {
  if (facts.hostTakesSteer === false) return "host"
  if (facts.room) return "runtime"
  if (facts.fusionTurn) return "fusion"
  if (facts.turnQueued) return "notStarted"
  return null
}

/** The choice a composer offers while a turn runs. */
export interface FollowUpChoice {
  /** What Enter and the main button send. */
  primary: FollowUpIntent
  /** What ⌥/Alt+Enter sends. Equal to `primary` when steering is unavailable. */
  alternate: FollowUpIntent
  /** Why `steer` is unavailable here, when it is. */
  steerBlock: LiveSteerBlock | null
}

/** Resolve the default and the alternate for the running turn. */
export function followUpChoiceOf(
  defaultIntent: FollowUpIntent,
  steerBlock: LiveSteerBlock | null
): FollowUpChoice {
  if (steerBlock) return { primary: "queue", alternate: "queue", steerBlock }
  return { primary: defaultIntent, alternate: otherFollowUpIntent(defaultIntent), steerBlock: null }
}

/** The intent a send carries: the one asked for, unless steering is known unavailable. */
export function effectiveFollowUpIntent(
  requested: FollowUpIntent,
  steerBlock: LiveSteerBlock | null
): FollowUpIntent {
  return steerBlock ? "queue" : requested
}

/**
 * How long the notice after a Stop offers to send the queued follow-ups in
 * order: long enough to read it and decide. A plain notice is gone in four
 * seconds.
 */
export const SEND_IN_ORDER_OFFER_MS = 15_000
