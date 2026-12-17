/**
 * Canonical tool-kind taxonomy and runtime tool-name mapping for hook selectors.
 *
 * Classifies native agent tool names into normalized Agent Client Protocol
 * tool kinds (`read`, `edit`, `execute`, etc.) so `toolKinds` hook selectors
 * work uniformly across runtimes.
 */

import { HOOK_MATCH_FIELDS } from "./events"
import { matcherMatches } from "./matcher"

/**
 * The canonical kind of a tool call (ADR-0040, 2026-11-24 amendment, D18,
 * F29): the Agent Client Protocol's tool kinds. Every tool event's payload
 * carries it as `tool_kind`, so a guard asks what a call does instead of what
 * each agent calls it. User matchers keep testing the native `tool_name`; a
 * group's `toolKinds` selector tests `tool_kind`.
 *
 * `hooks/tool-kinds.json` is the cross-runner copy the Rust runner reads; the
 * kernel's suite asserts these constants equal it.
 */
export const HOOK_TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "other",
] as const

export type HookToolKind = (typeof HOOK_TOOL_KINDS)[number]

/** Compatibility kinds older adapters declare, read as the canonical kind. */
export const DECLARED_TOOL_KIND_ALIASES: Readonly<Record<string, HookToolKind>> = {
  file_read: "read",
  file_write: "edit",
  write: "edit",
  terminal: "execute",
  browser: "fetch",
  mcp: "other",
  switch_mode: "other",
}

/**
 * Native names of the tools whose events declare no kind, exact and
 * case-sensitive, with the runtimes that use each name.
 */
export const NATIVE_TOOL_KINDS: Readonly<
  Record<string, { kind: HookToolKind; runtimes: readonly string[] }>
> = {
  apply_patch: { kind: "edit", runtimes: ["cognia"] },
  ast_grep_replace: { kind: "edit", runtimes: ["cognia"] },
  ast_grep_search: { kind: "search", runtimes: ["cognia"] },
  Bash: { kind: "execute", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  bash: { kind: "execute", runtimes: ["opencode", "pi", "omp", "cognia"] },
  bash_output: { kind: "read", runtimes: ["cognia"] },
  BashOutput: { kind: "read", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  code_search: { kind: "search", runtimes: ["codebuff"] },
  Edit: { kind: "edit", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  edit: { kind: "edit", runtimes: ["opencode", "pi", "codex", "cognia"] },
  file_append: { kind: "edit", runtimes: ["cognia"] },
  file_binary_write: { kind: "edit", runtimes: ["cognia"] },
  file_copy: { kind: "edit", runtimes: ["cognia"] },
  file_diff: { kind: "read", runtimes: ["cognia"] },
  file_exists: { kind: "read", runtimes: ["cognia"] },
  file_hash: { kind: "read", runtimes: ["cognia"] },
  file_info: { kind: "read", runtimes: ["cognia"] },
  file_move: { kind: "move", runtimes: ["cognia"] },
  file_rename: { kind: "move", runtimes: ["cognia"] },
  file_search: { kind: "search", runtimes: ["cognia"] },
  find: { kind: "search", runtimes: ["pi"] },
  find_files: { kind: "search", runtimes: ["codebuff"] },
  Glob: { kind: "search", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  glob: { kind: "search", runtimes: ["opencode", "cognia"] },
  Grep: { kind: "search", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  grep: { kind: "search", runtimes: ["opencode", "pi", "cognia"] },
  list: { kind: "search", runtimes: ["opencode"] },
  local_shell: { kind: "execute", runtimes: ["codex"] },
  LS: { kind: "search", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  ls: { kind: "search", runtimes: ["pi", "cognia"] },
  multi_edit: { kind: "edit", runtimes: ["cognia"] },
  MultiEdit: { kind: "edit", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  multiedit: { kind: "edit", runtimes: ["opencode"] },
  NotebookEdit: { kind: "edit", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  patch: { kind: "edit", runtimes: ["opencode"] },
  Read: { kind: "read", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  read: { kind: "read", runtimes: ["opencode", "pi", "cognia"] },
  read_files: { kind: "read", runtimes: ["codebuff"] },
  run_terminal_command: { kind: "execute", runtimes: ["codebuff"] },
  shell: { kind: "execute", runtimes: ["codex"] },
  shell_execute_advanced: { kind: "execute", runtimes: ["cognia"] },
  start_process: { kind: "execute", runtimes: ["cognia"] },
  str_replace: { kind: "edit", runtimes: ["codebuff"] },
  terminal_repl_read: { kind: "read", runtimes: ["cognia"] },
  terminal_repl_write: { kind: "execute", runtimes: ["cognia"] },
  web_clone: { kind: "fetch", runtimes: ["cognia"] },
  web_search: { kind: "fetch", runtimes: ["codex"] },
  WebFetch: { kind: "fetch", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  webfetch: { kind: "fetch", runtimes: ["opencode"] },
  WebSearch: { kind: "fetch", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  websearch: { kind: "fetch", runtimes: ["opencode"] },
  Write: { kind: "edit", runtimes: ["claude-agent-sdk", "claude-code", "ai-sdk"] },
  write: { kind: "edit", runtimes: ["opencode", "pi", "cognia"] },
  write_file: { kind: "edit", runtimes: ["codebuff"] },
}

/**
 * The prefix Cognia's own tools carry on the Claude Agent SDK rail
 * (`mcp__cognia-tools__bash`); the name after it is looked up.
 */
export const BUILTIN_TOOL_PREFIX = "mcp__cognia-tools__"

const KNOWN_KINDS: ReadonlySet<string> = new Set(HOOK_TOOL_KINDS)

function declaredKind(declared: string | undefined | null): HookToolKind | undefined {
  if (typeof declared !== "string") return undefined
  if (KNOWN_KINDS.has(declared)) return declared as HookToolKind
  return DECLARED_TOOL_KIND_ALIASES[declared]
}

/**
 * A call's kind: what the agent's own event declares, unless that is `other`
 * or unknown; then the native name's entry (a Cognia tool by its name after
 * {@link BUILTIN_TOOL_PREFIX}); then `other`.
 */
export function hookToolKind(
  toolName: string | undefined | null,
  declared?: string | null
): HookToolKind {
  const stated = declaredKind(declared)
  if (stated && stated !== "other") return stated
  if (typeof toolName !== "string") return "other"
  const name = toolName.startsWith(BUILTIN_TOOL_PREFIX)
    ? toolName.slice(BUILTIN_TOOL_PREFIX.length)
    : toolName
  return (
    (Object.hasOwn(NATIVE_TOOL_KINDS, name) ? NATIVE_TOOL_KINDS[name]?.kind : undefined) ?? "other"
  )
}

/**
 * Test a group's `toolKinds` selector (matcher syntax) against a fire's
 * `tool_kind`. An absent, empty or `*` selector matches every fire; a present
 * one never matches a fire without a kind, as `agents` never matches an
 * unidentified one.
 */
export function toolKindsMatch(selector: unknown, toolKind: unknown): boolean {
  if (selector == null) return true
  const sel = String(selector).trim()
  if (sel === "" || sel === "*") return true
  return typeof toolKind === "string" && toolKind.length > 0 && matcherMatches(sel, toolKind)
}

/** Whether `eventName` is about one tool call (its matcher reads `tool_name`). */
export function isToolHookEvent(eventName: string): boolean {
  return HOOK_MATCH_FIELDS[eventName] === "tool_name"
}

/**
 * `payload` with the `tool_kind` a tool event carries, decided from its
 * `tool_name` and the kind the agent declared. A kind the caller already set is
 * kept; any other event's payload is returned as is.
 */
export function withToolKind<T extends Record<string, unknown>>(
  eventName: string,
  payload: T,
  declared?: string | null
): T & { tool_kind?: HookToolKind } {
  if (!isToolHookEvent(eventName) || typeof payload.tool_kind === "string") return payload
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : undefined
  return { ...payload, tool_kind: hookToolKind(toolName, declared) }
}
