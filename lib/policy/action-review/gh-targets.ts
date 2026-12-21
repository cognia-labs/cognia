/**
 * Where the `gh` (GitHub CLI) writes in a shell command land (ADR-0239
 * phase 2).
 *
 * Every segment counts, including ones inside `$(…)` and behind `sudo` /
 * `env` wrappers; each is classified by
 * `@cognia/plugin-contract/lib/claude/permissions/gh-command`. A write becomes
 * a `repository` target with the PR or issue it goes to as its `thread`, or
 * {@link unknownGithubTarget} when no repository can be named. A write that
 * names none lands on the checkout: the caller passes the checkout's `origin`
 * remote as `localRepository`, unless the command changes directory or sets
 * `GH_REPO` / `GH_HOST` in a way only the shell can evaluate.
 *
 * Pure, so the CLI tool host can use it. The sidecar decides the same
 * write-or-not question for its always-ask with its own copy
 * (`sidecar/src/policy/shell/gh-writes.ts`), pinned by
 * `gh-targets.sidecar-parity.test.ts`.
 */

import { splitCommandSegments } from "@cognia/plugin-contract/lib/claude/permissions/command-parse"
import { extractCommand } from "@/lib/ai/agent/execution/permissions/command-from-tool"
import { peelCommandWrappers } from "@cognia/plugin-contract/lib/claude/permissions/command-safety"
import { normalizeToolId, SHELL_TOOL_IDS } from "@/lib/policy/risk/outbound-tools"
import {
  classifyGhArgs,
  type GhEnvironment,
  type GhInvocation,
} from "@cognia/plugin-contract/lib/claude/permissions/gh-command"

import { repositoryTarget, unknownGithubTarget, type OutboundTarget } from "./outbound-targets"

/** Assignments written before a command's head: `GH_REPO=o/r gh pr create`. */
const LEADING_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S*))\s+/

function leadingAssignments(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  let rest = raw.trimStart()
  for (let match = LEADING_ASSIGNMENT.exec(rest); match; match = LEADING_ASSIGNMENT.exec(rest)) {
    out[match[1]] = match[2] ?? match[3] ?? match[4] ?? ""
    rest = rest.slice(match[0].length)
  }
  return out
}

function ghEnvironment(assignments: Record<string, string>): GhEnvironment {
  return {
    ...(assignments.GH_REPO ? { GH_REPO: assignments.GH_REPO } : {}),
    ...(assignments.GH_HOST ? { GH_HOST: assignments.GH_HOST } : {}),
  }
}

/** Every `gh` invocation in a command line, in order, with its classification. */
export function ghInvocations(command: string): GhInvocation[] {
  const out: GhInvocation[] = []
  for (const segment of splitCommandSegments(command)) {
    const peeled = peelCommandWrappers(segment.head, segment.args)
    if (!peeled || peeled.head !== "gh") continue
    const env = ghEnvironment({ ...leadingAssignments(segment.raw), ...peeled.assignments })
    out.push(classifyGhArgs(peeled.args, env))
  }
  return out
}

/** True when some segment of the command writes to GitHub with `gh`. */
export function commandHasGhWrite(command: string): boolean {
  return ghInvocations(command).some((invocation) => invocation.kind === "write")
}

export interface GhTargetContext {
  /**
   * The checkout's `origin` remote, for a write that names no repository.
   * Ignored for a command that changes directory (`cd`, `pushd`) unless the
   * caller resolved the target directory on disk and verified it belongs to
   * this exact repository (`verifiedDirectoryChange: true`).
   */
  localRepository?: string
  /**
   * Set ONLY by a host caller that resolved {@link singleDeterministicCdDirectory}
   * on the real filesystem and verified its git remote matches `localRepository`
   * (defeating symlinks, submodules, and cross-repo `cd`).
   */
  verifiedDirectoryChange?: boolean
}

const DIRECTORY_CHANGERS: ReadonlySet<string> = new Set(["cd", "pushd", "popd"])

/** Heads that can set any variable for the commands after them. */
const ENVIRONMENT_CHANGERS: ReadonlySet<string> = new Set(["source", ".", "eval"])

/** A mention of `GH_REPO` / `GH_HOST`: an assignment, export or unset. */
const GH_ENVIRONMENT_NAME = /\bGH_(?:REPO|HOST)\b/g

/**
 * Git / shell directory variables that redirect where `gh` resolves its
 * repository even when written directly before `gh` (`GIT_DIR=/other/.git gh pr create`)
 * or when `cd` resolves a relative path (`CDPATH`).
 */
const GIT_OR_CD_ENVIRONMENT_NAME =
  /\b(?:GIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG(?:_[A-Z0-9_]+)?)|CDPATH)\b/

function ghEnvironmentMentions(text: string): number {
  return text.match(GH_ENVIRONMENT_NAME)?.length ?? 0
}

/**
 * True when some segment other than a `gh` invocation's own leading
 * `GH_REPO`/`GH_HOST` assignments may change where a later `gh` writes:
 * `export GH_REPO=o/r`, a bare `GH_REPO=o/r;`, `unset GH_HOST`, any
 * `GIT_DIR`/`GIT_WORK_TREE`/`GIT_CONFIG_*`/`CDPATH` reference, or a
 * `source`/`eval` that could set any of them.
 */
export function commandChangesGhEnvironment(command: string): boolean {
  if (GIT_OR_CD_ENVIRONMENT_NAME.test(command)) return true
  let inGh = 0
  for (const segment of splitCommandSegments(command)) {
    const peeled = peelCommandWrappers(segment.head, segment.args)
    const head = (peeled?.head ?? segment.head).toLowerCase()
    if (ENVIRONMENT_CHANGERS.has(head)) return true
    if (head === "gh") inGh += ghEnvironmentMentions(segment.raw)
  }
  // Counted on the whole line: a segment that is only an assignment
  // (`GH_REPO=o/r;`) is not a command, so it has no segment of its own.
  return ghEnvironmentMentions(command) > inGh
}

/** True when some segment of the command changes the working directory. */
export function commandChangesDirectory(command: string): boolean {
  return splitCommandSegments(command).some((segment) => {
    const peeled = peelCommandWrappers(segment.head, segment.args)
    return DIRECTORY_CHANGERS.has((peeled?.head ?? segment.head).toLowerCase())
  })
}

/**
 * Split a simple `&&`-only shell pipeline into raw segments, returning `null`
 * if any ambiguous operator (`||`, `;`, `|`, background `&`, newline, subshell
 * parens, or command substitution) appears outside single/double quotes.
 */
function splitStrictAndChain(command: string): string[] | null {
  const parts: string[] = []
  let cur = ""
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    const next = command[i + 1]
    if (inSingle) {
      cur += c
      if (c === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (c === "\\" && i + 1 < command.length) {
        cur += c + next
        i++
        continue
      }
      if (c === "$" || c === "`") return null
      cur += c
      if (c === '"') inDouble = false
      continue
    }
    if (c === "'") {
      inSingle = true
      cur += c
      continue
    }
    if (c === '"') {
      inDouble = true
      cur += c
      continue
    }
    if (c === "\\" && i + 1 < command.length) {
      cur += c + next
      i++
      continue
    }
    if (c === "&" && next === "&") {
      parts.push(cur.trim())
      cur = ""
      i++
      continue
    }
    if (
      c === ";" ||
      c === "|" ||
      c === "&" ||
      c === "\n" ||
      c === "(" ||
      c === ")" ||
      c === "`" ||
      c === "$"
    ) {
      return null
    }
    cur += c
  }
  if (inSingle || inDouble) return null
  if (cur.trim()) parts.push(cur.trim())
  return parts.length >= 2 ? parts : null
}

/**
 * Extract the single literal directory argument from a strict `cd <dir> && …`
 * command line, or `null` whenever control flow, multiple `cd`s, `pushd`/`popd`,
 * variables, globs, tilde, `cd -`, or environment overrides make the working
 * directory non-deterministic. Callers MUST still verify the resolved path on
 * disk via real git discovery (never trust lexical path prefixes alone).
 */
export function singleDeterministicCdDirectory(command: string): string | null {
  if (commandChangesGhEnvironment(command)) return null
  const chain = splitStrictAndChain(command)
  if (!chain) return null
  const firstSegs = splitCommandSegments(chain[0]!)
  if (firstSegs.length !== 1) return null
  const first = firstSegs[0]!
  if (first.head.toLowerCase() !== "cd" || first.redirects.length > 0) return null
  const args = first.args[0] === "--" ? first.args.slice(1) : first.args
  if (args.length !== 1) return null
  const target = args[0]!
  if (
    !target ||
    target === "-" ||
    target.startsWith("-") ||
    target.startsWith("~") ||
    /[$`*?[\]\n\r]/.test(target)
  ) {
    return null
  }
  for (const rest of chain.slice(1)) {
    if (commandChangesDirectory(rest)) return null
  }
  return target
}

/** Each target once, a repository with different threads kept apart. */
export function dedupeGithubTargets(targets: OutboundTarget[]): OutboundTarget[] {
  const seen = new Set<string>()
  return targets.filter((target) => {
    const key = `${target.channel}|${target.recipient}|${target.thread ?? ""}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function invocationTargets(invocation: GhInvocation, context: GhTargetContext): OutboundTarget[] {
  const named =
    invocation.repositories.length > 0
      ? invocation.repositories
      : invocation.usesLocalRepository && context.localRepository
        ? [context.localRepository]
        : []
  if (named.length === 0) return [unknownGithubTarget()]
  // A thread belongs to one repository; with two named, it is no one's.
  const thread = named.length === 1 ? invocation.thread : undefined
  return named.map((spec) => repositoryTarget(spec, thread) ?? unknownGithubTarget())
}

/** Where a command's `gh` writes land, deduplicated. `[]` when it writes nothing. */
export function ghWriteTargets(command: string, context: GhTargetContext = {}): OutboundTarget[] {
  const writes = ghInvocations(command).filter((invocation) => invocation.kind === "write")
  if (writes.length === 0) return []
  // Another checkout, or a repository set where this parser cannot read it:
  // a write that names none then names no one, rather than the checkout.
  const directoryUnsafe = commandChangesDirectory(command) && !context.verifiedDirectoryChange
  const effective = directoryUnsafe || commandChangesGhEnvironment(command) ? {} : context
  return dedupeGithubTargets(
    writes.flatMap((invocation) => invocationTargets(invocation, effective))
  )
}

/** Shell tools by registered name, mapped to the input shape `extractCommand` reads. */
const SHELL_TOOLS: Readonly<Record<string, string>> = {
  bash: "Bash",
  sandbox_bash: "Bash",
  shell_execute_advanced: "shell_execute_advanced",
  start_process: "start_process",
}

/**
 * The tool names whose calls run a shell command, by registered name: the
 * shared list in `outbound-tools.ts`, each with its input shape above.
 */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = SHELL_TOOL_IDS

/** The command line a shell tool call runs, or null for any other tool. */
export function shellCommandOf(toolName: string, input: unknown): string | null {
  const shape = SHELL_TOOLS[normalizeToolId(toolName)]
  return shape ? extractCommand(shape, input) : null
}
