/**
 * How Cognia runs an official engine (ADR-0268 §2): Claude Code on the Agent
 * SDK rail, and Codex on its app-server.
 *
 * - `enhanced`: the engine's own prompt with Cognia's sections appended, the
 *   trusted project's settings loaded natively, and none of Cognia's tools
 *   that duplicate native ones.
 * - `pure`: nothing of Cognia's is added and the person's user-level settings
 *   load too, so the engine behaves as its CLI does.
 *
 * The default is per engine (Claude Code's runtime preferences, a Codex
 * configuration's options); a thread can override it.
 */

export type EngineMode = "enhanced" | "pure"

export const ENGINE_MODES: readonly EngineMode[] = Object.freeze(["enhanced", "pure"])

/** The mode an engine runs in when neither it nor the thread names one. */
export const DEFAULT_ENGINE_MODE: EngineMode = "enhanced"

export function isEngineMode(value: unknown): value is EngineMode {
  return value === "enhanced" || value === "pure"
}

/**
 * The mode a thread's next turn runs in: the thread's own pick, else the
 * engine's default, else {@link DEFAULT_ENGINE_MODE}. A value that is not a
 * mode (a row written by a newer build) counts as absent.
 */
export function resolveEngineMode(threadMode: unknown, engineDefault: unknown): EngineMode {
  if (isEngineMode(threadMode)) return threadMode
  if (isEngineMode(engineDefault)) return engineDefault
  return DEFAULT_ENGINE_MODE
}
