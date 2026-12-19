/**
 * Provenance of the user message a turn hands the Claude Agent SDK
 * (`SDKUserMessage.origin`).
 *
 * The SDK reads an absent origin as unattributed and fails closed at its
 * `isHuman()` trust gates (auto mode included), and its contract is that the
 * host wrapping keyboard input stamps `{ kind: "human" }` explicitly. So only
 * a turn carrying text a person typed into this host is human; automated,
 * derived, scheduled and replayed turns stay unattributed.
 *
 * The field rides `SendOptions.messageOrigin` on the wire to the sidecar.
 */
export type AgentMessageOrigin =
  | { kind: "human" }
  | { kind: "channel"; server: string }
  | { kind: "peer"; from: string; permission_class?: "bypass" | "prompting" }

/** The origin of keyboard input a person typed into this host. */
export const HUMAN_MESSAGE_ORIGIN: Readonly<{ kind: "human" }> = Object.freeze({ kind: "human" })

/** Send options that carry a turn's provenance. */
export interface MessageOriginCarrier {
  messageOrigin?: AgentMessageOrigin
}

/**
 * Stamp one turn's provenance onto send options, or clear the one an earlier
 * turn left. Send options are reused across turns, so an origin that is not
 * this turn's own must never survive into it.
 */
export function applyMessageOrigin(options: object, origin: AgentMessageOrigin | undefined): void {
  // Send options types that predate the field (the shared `SendOptions`)
  // still carry it on the wire.
  const carrier = options as MessageOriginCarrier
  if (origin) carrier.messageOrigin = origin
  else delete carrier.messageOrigin
}

/** A copy of `options` carrying exactly `origin` (none when absent). */
export function withMessageOrigin<T extends object>(
  options: T,
  origin: AgentMessageOrigin | undefined
): T & MessageOriginCarrier {
  const next: T & MessageOriginCarrier = { ...options }
  applyMessageOrigin(next, origin)
  return next
}
