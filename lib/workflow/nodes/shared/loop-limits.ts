/** How many rounds a `flow.loop` may run: the same answer for its runtime, its schema and its form. */

/** No loop runs more rounds than this, whatever its params say. */
export const MAX_LOOP_ROUNDS = 100_000
/** A condition may never turn false, so a `while` loop without a limit gets a lower one. */
const DEFAULT_WHILE_ROUNDS = 1_000

/** The limit of a loop whose author set none. */
export function defaultLoopRounds(mode: string): number {
  return mode === "while" ? DEFAULT_WHILE_ROUNDS : MAX_LOOP_ROUNDS
}
