/**
 * The built-in tools a member's turn goes without (ADR-0278). Each tool it
 * keeps is described to the model again on every one of its calls.
 */
import { getBuiltinToolCategory, namespaced } from "@/lib/settings/builtin-tools"

/**
 * An agent's private to-do list. Members took it for the Squad's plan, which it
 * never shows, and nobody reads it after the turn. `TodoWrite` stays for notes.
 */
const PRIVATE_LIST = ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"]

/** They run commands. Reading needs that too: a test run, a build, a log. */
const RUN_COMMANDS = new Set(["bash", "kill_shell", "verification_batch", "Monitor"])

const FILE_CATEGORIES = ["coreFiles", "fileExtras", "git", "astGrep"] as const

/** The Claude engine's own names for them, which the built-in list does not hold. */
const NATIVE_FILE_WRITERS = ["Edit", "Write", "MultiEdit"]

const FILE_WRITERS = FILE_CATEGORIES.flatMap((id) => getBuiltinToolCategory(id)?.tools ?? [])
  .filter((tool) => tool.requiresApproval && !RUN_COMMANDS.has(tool.name))
  .map((tool) => tool.name)

const bothSpellings = (names: readonly string[]) => [...names, ...names.map(namespaced)]

/**
 * @param readOnly The plan says the task changes nothing, and the Squad holds
 *   its members to the plan (an autonomous one).
 */
export function memberToolDenials({ readOnly }: { readOnly: boolean }): string[] {
  return [
    ...bothSpellings(PRIVATE_LIST),
    ...(readOnly ? [...NATIVE_FILE_WRITERS, ...bothSpellings(FILE_WRITERS)] : []),
  ]
}
