/**
 * What a live voice call held in another window than its conversation says of
 * itself (`lib/voice/live/call.ts` is the rest of that contract). Both windows
 * check these at the door, so they live with the audio focus the call takes
 * rather than in the speech module, whose code neither side needs for it.
 */

export const LIVE_VOICE_CALL_FAILURES = [
  "device-permission",
  "device-unavailable",
  "authentication",
  "rate-limit",
  "connection-timeout",
  "network",
  "session-expired",
  "provider-error",
  "disabled",
  "no-deployments",
  "missing-credential",
  "none-eligible",
  // Another call runs.
  "busy",
  // The conversation was cleared, deleted or changed under the call.
  "conversation-changed",
] as const

/** Why a call did not start, or ended by itself. */
export type LiveVoiceCallFailure = (typeof LIVE_VOICE_CALL_FAILURES)[number]

const AVAILABILITIES = [
  "off",
  "ready",
  "no-deployments",
  "missing-credential",
  "none-eligible",
] as const

/** Whether a call can be offered, or what is missing: `off` while switched off. */
export type LiveVoiceCallAvailability = (typeof AVAILABILITIES)[number]

const PHASES = [
  "idle",
  "connecting",
  "reconnecting",
  "listening",
  "speaking",
  "thinking",
  "responding",
  "error",
] as const

/** Where a call is. `speaking` is the person, `responding` the pet or agent. */
export type LiveVoiceCallPhase = (typeof PHASES)[number]

/** Conversations somebody talks in now, in this window. */
const talkedIn = new Map<string, number>()

/**
 * A person is on a call in this conversation. Work it hands over can ask them,
 * so it does not run as if nobody were there (ADR-0290 §6). Returns the way out.
 */
export function enterLiveVoiceCall(conversationId: string): () => void {
  talkedIn.set(conversationId, (talkedIn.get(conversationId) ?? 0) + 1)
  let left = false
  return () => {
    if (left) return
    left = true
    const others = (talkedIn.get(conversationId) ?? 1) - 1
    if (others > 0) talkedIn.set(conversationId, others)
    else talkedIn.delete(conversationId)
  }
}

export function isOnLiveVoiceCall(conversationId: string): boolean {
  return talkedIn.has(conversationId)
}

const isOneOf =
  <T extends string>(words: readonly T[]) =>
  (value: unknown): value is T =>
    words.includes(value as T)

export const isLiveVoiceCallFailure = isOneOf(LIVE_VOICE_CALL_FAILURES)
export const isLiveVoiceCallAvailability = isOneOf(AVAILABILITIES)
export const isLiveVoiceCallPhase = isOneOf(PHASES)

export class LiveVoiceCallError extends Error {
  constructor(readonly code: LiveVoiceCallFailure) {
    super(`live voice call failed: ${code}`)
    this.name = "LiveVoiceCallError"
  }
}
