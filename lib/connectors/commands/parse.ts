/**
 * Pure parser for in-chat control commands (control-plane completion).
 *
 * An inbound IM message like `/model gpt-5` or `/mode auto` is intercepted by
 * the bus (`commands/dispatch.ts`) BEFORE the AI turn and applied as a control
 * action. This module only classifies the text — it has no I/O.
 *
 * Grammar: `^/<name>(\s+<arg>)?$` where `<name>` is `[A-Za-z][A-Za-z-]*`. The
 * leading-slash requirement plus the "whitespace-or-end after the name token"
 * rule means a file path like `/home/user/file` (slash mid-token, no
 * whitespace) is NOT a command — it parses as `not-a-command` and flows to the
 * AI as normal text. Command names are case-insensitive; the argument keeps
 * its original case (model ids / session titles are case-sensitive).
 */

import { CONTROL_COMMAND_SPECS, type ControlCommandName } from "./registry"

export type { ControlCommandName } from "./registry"

/**
 * Commands anyone may run regardless of the permission gate. `help` is here so
 * the dispatcher recognises it (then defers to the existing rich help-card
 * dispatcher), and `commands` lists the control commands as plain text.
 */
export const READONLY_COMMANDS: ReadonlySet<ControlCommandName> = new Set(
  CONTROL_COMMAND_SPECS.filter((spec) => spec.readonly).map((spec) => spec.name)
)

const KNOWN_COMMANDS: ReadonlySet<string> = new Set(CONTROL_COMMAND_SPECS.map((spec) => spec.name))

export interface KnownControlCommand {
  kind: "known"
  name: ControlCommandName
  /** Trimmed argument string after the command token; `""` when none. */
  arg: string
}

export type ParsedControlCommand =
  KnownControlCommand | { kind: "unknown"; name: string } | { kind: "not-a-command" }

const COMMAND_RE = /^\/([A-Za-z][A-Za-z-]*)(?:\s+([\s\S]*))?$/

/**
 * Classify an inbound message's plain text as a control command. Returns
 * `not-a-command` for anything that isn't a clean `/name [arg]` (including file
 * paths and bare slashes), `unknown` for an unrecognised command name, and
 * `known` with the lowercased name + trimmed arg otherwise.
 */
export function parseControlCommand(plainText: string): ParsedControlCommand {
  const trimmed = plainText.trimStart()
  if (!trimmed.startsWith("/")) return { kind: "not-a-command" }
  const m = trimmed.match(COMMAND_RE)
  if (!m) return { kind: "not-a-command" }
  const name = m[1].toLowerCase()
  const arg = (m[2] ?? "").trim()
  if (!KNOWN_COMMANDS.has(name)) return { kind: "unknown", name }
  return { kind: "known", name: name as ControlCommandName, arg }
}

/** True when the command may run without the state-change permission gate. */
export function isReadonlyCommand(name: ControlCommandName): boolean {
  return READONLY_COMMANDS.has(name)
}

const SAFETY_GOAL_SUBCOMMANDS = new Set(["stop", "pause", "cancel", "clear", "off"])
const SAFETY_MODE_SUBCOMMANDS = new Set(["silent", "manual", "draft", "off", "observe"])
const SAFETY_AUTOMATION_SUBCOMMANDS = new Set(["pause", "cancel", "stop", "off"])
const SAFETY_AGENT_SUBCOMMANDS = new Set(["off", "stop", "close"])
const SAFETY_TARGET_OFF_SUBCOMMANDS = new Set(["off", "stop"])
const BARE_STOP_RE = /^\/?(stop|cancel|停止|取消)$/i

/**
 * W04: Safety and lifecycle stop/pause/mute/handoff commands sent by a human
 * during an outage must NEVER be downgraded to `history_only` by the catch-up
 * age cutoff, execution cap, or topic expiry.
 */
export function isSafetyControlCommand(plainText: string): boolean {
  const trimmed = plainText.trim()
  if (!trimmed) return false
  if (BARE_STOP_RE.test(trimmed)) return true
  const parsed = parseControlCommand(trimmed)
  if (parsed.kind === "unknown") {
    return parsed.name === "stop" || parsed.name === "cancel"
  }
  if (parsed.kind !== "known") return false
  const head = parsed.arg.split(/\s+/)[0]?.toLowerCase() ?? ""
  switch (parsed.name) {
    case "goal":
      return SAFETY_GOAL_SUBCOMMANDS.has(head)
    case "mode":
      return SAFETY_MODE_SUBCOMMANDS.has(head)
    case "automation":
      return SAFETY_AUTOMATION_SUBCOMMANDS.has(head)
    case "agent":
      return SAFETY_AGENT_SUBCOMMANDS.has(head)
    case "team":
    case "workflow":
      return SAFETY_TARGET_OFF_SUBCOMMANDS.has(head)
    case "handoff":
      return true
    default:
      return false
  }
}
