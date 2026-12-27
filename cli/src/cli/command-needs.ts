import { parseArgv, type ParsedArgs } from "./args"
import { KNOWN_COMMANDS } from "./known-commands"

/**
 * Commands that load nothing needing the host runtime (./host-runtime), or start it
 * themselves once their input is known to be sound (`run`, `worker`).
 */
const SELF_PREPARED_COMMANDS = new Set([
  "api",
  "attach",
  "auth",
  "completions",
  "config",
  "detach",
  "durability",
  "files",
  "host",
  "run",
  "sync",
  "update",
  "worker",
])

/** Commands that choose the proxy for their own requests, from their flags and config. */
const OWN_PROXY_COMMANDS = new Set(["x"])

/**
 * Whether the entry follows the environment's proxy for this command line. Not
 * for a command that chooses: `x --proxy off` must work although the inherited
 * value is one that nothing could use.
 */
export function followsEnvironmentProxy(argv: readonly string[]): boolean {
  try {
    const { command } = parseArgv([...argv])
    return command === undefined || !OWN_PROXY_COMMANDS.has(command)
  } catch {
    return true
  }
}

/**
 * What the entry prepares before a command line runs:
 *
 * - `nothing`: the answer is in the command line (help, the version).
 * - `network`: it may reach the network. A name that is no command of ours is a
 *   group of the companion API, or a mistake; neither needs more.
 * - `host-runtime`: the database, React and the agent hosts too.
 */
export function commandNeeds(
  argv: readonly string[],
  isTty: boolean
): "nothing" | "network" | "host-runtime" {
  let args: ParsedArgs
  try {
    args = parseArgv([...argv])
  } catch {
    return "nothing" // `main` reports it
  }
  const { command } = args
  if (args.help || args.version || command === "help" || command === "version") return "nothing"
  // Bare `cognia-agent` opens the chat on a terminal and prints the help elsewhere.
  if (command === undefined && args.flags.print !== true) return isTty ? "host-runtime" : "nothing"
  if (command === undefined || !KNOWN_COMMANDS.has(command)) return "network"
  return SELF_PREPARED_COMMANDS.has(command) ? "network" : "host-runtime"
}
