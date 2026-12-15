/**
 * `/fix [test command] [--rounds N]` — a bounded test-fix loop.
 *
 * Runs a test command; if it fails, feeds the failure to the agent to fix, then
 * re-runs — up to N rounds or until green. Pure handler: it parses and returns a
 * `fixRun` {@link CommandEffect}; the App drives the loop (streaming each fix turn
 * into the transcript) via `runFixStreaming`, reusing the same `runDrivenTurns`
 * pump behind `/goal` and `/loop`.
 *
 * CLI is English-only.
 */
import { parsePositiveIntFlag } from "./command-builders"
import type { CommandContext, CommandDescriptor, CommandEffect } from "./types"

export const FIX_DEFAULT_COMMAND = "pnpm test"
export const FIX_DEFAULT_ROUNDS = 4
export const FIX_MAX_ROUNDS = 20

const clampRounds = (n: number): number => Math.max(1, Math.min(FIX_MAX_ROUNDS, n))

export interface ParsedFix {
  testCommand: string
  maxRounds: number
  error?: string
}

/**
 * Parse `[test command] [--rounds N | --n N]`. Rejects non-integer flag values
 * explicitly instead of leaking them into the shell command (P41).
 */
export function parseFixArgs(args: string): ParsedFix {
  const tokens = args.trim().split(/\s+/).filter(Boolean)
  const { value, rest, error } = parsePositiveIntFlag(tokens, ["--rounds", "--n"], clampRounds)
  if (error) {
    return {
      testCommand: FIX_DEFAULT_COMMAND,
      maxRounds: value ?? FIX_DEFAULT_ROUNDS,
      error,
    }
  }
  const testCommand = rest.join(" ").trim() || FIX_DEFAULT_COMMAND
  return { testCommand, maxRounds: value ?? FIX_DEFAULT_ROUNDS }
}

function handle(ctx: CommandContext): CommandEffect {
  const parsed = parseFixArgs(ctx.args)
  if (parsed.error) return { kind: "notice", message: parsed.error }
  return { kind: "fixRun", testCommand: parsed.testCommand, maxRounds: parsed.maxRounds }
}

export const fixCommand: CommandDescriptor = {
  name: "fix",
  description: "run tests and let the agent fix failures until they pass (bounded)",
  category: "cognia",
  argumentHint: "[test command] [--rounds N]",
  handler: handle,
}
