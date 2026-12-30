/**
 * Instructions for adapters whose engine takes them as plain text.
 *
 * A host names its instructions when it creates the session and again on every
 * turn, so the adapter, which knows what the engine already holds, decides what
 * is new. Only text the host itself sent as instructions is compared here; what
 * the user typed never is.
 */

import type { SessionCreateOptions } from "@cognia/agent-contracts/adapter"

/** The instruction fields that session creation and a turn share. */
export type InstructionSources = Pick<
  SessionCreateOptions,
  "systemPrompt" | "instructionEnvelope" | "briefMode"
>

function joinDistinct(sources: Array<string | undefined>): string {
  return [...new Set(sources.filter((source) => source?.trim()))].join("\n\n")
}

/**
 * The instruction text `sources` name, each source once: a host fills
 * `systemPrompt` and `developerInstructions` with the same text for engines
 * that read only one of the two.
 */
export function composeInstructions(sources: InstructionSources): string {
  const envelope = sources.instructionEnvelope
  return joinDistinct([
    sources.systemPrompt,
    envelope?.developerInstructions,
    envelope?.customInstructions,
    envelope?.projectContextSummary,
    envelope?.skillsSummary,
    sources.briefMode ? "Answer concisely." : undefined,
  ])
}

/**
 * The instructions a turn runs under, given the text its session is `bound` to.
 * A system prompt or an envelope named by the turn replaces the bound text; a
 * turn that names neither keeps it and only adds to it.
 */
export function turnInstructions(bound: string, turn: InstructionSources): string {
  const named = composeInstructions(turn)
  if (turn.systemPrompt !== undefined || turn.instructionEnvelope !== undefined) return named
  // The bound text may end with the same addition: `briefMode` set on both.
  return bound.split("\n\n").includes(named) ? bound : joinDistinct([bound, named])
}
