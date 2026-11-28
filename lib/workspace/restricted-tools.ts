/**
 * Tools denied while the active workspace is in Restricted Mode (any root
 * untrusted). Everything that can mutate disk or drive the host. Read-only
 * tools (Read/Glob/Grep/WebFetch/WebSearch/TodoWrite) are intentionally omitted
 * so an untrusted workspace can still be inspected.
 *
 * DERIVED, NOT HAND-LISTED. The previous version enumerated five logical tools
 * by hand and therefore missed 23 mutators — `directory_delete`,
 * `shell_execute_advanced`, `terminal_repl_spawn`, `apply_patch`, `Monitor`,
 * every `file-ops` writer, and more — all of which stayed reachable from an
 * untrusted workspace and from an inbound IM message. The list is now computed
 * from the same `requiresApproval` metadata that drives the approval gate, so a
 * newly added mutator is covered automatically.
 */

import { listBuiltinTools, namespaced } from "@/lib/settings/builtin-tools"

import restrictedMode from "./restricted-mode.json"

/**
 * Claude Agent SDK native mutators. These are the SDK's own tools, not entries
 * in `builtin-tools-data.json`, so they cannot be derived; `restricted-mode.json`
 * lists them once for this module and the sidecar's per-call gate.
 */
const SDK_NATIVE_MUTATING_TOOLS: readonly string[] = restrictedMode.sdkNativeMutatingTools

/**
 * Every approval-gated built-in, in both spellings: the bare name (how the
 * ai-sdk bridge registers it) and the `mcp__cognia-tools__` form (the Anthropic
 * escape-hatch registration).
 */
function derivedMutatingBuiltins(): string[] {
  const bare = listBuiltinTools()
    .filter((t) => t.requiresApproval)
    .map((t) => t.name)
  return [...bare, ...bare.map(namespaced)]
}

/** Tools denied in Restricted Mode. Computed once at module load. */
export const RESTRICTED_MODE_DENIED_TOOLS: readonly string[] = Object.freeze([
  ...SDK_NATIVE_MUTATING_TOOLS,
  ...derivedMutatingBuiltins(),
])

/**
 * Plugin tools, Computer-Use surfaces (screenshot / mouse / keyboard / shell /
 * file edits) among them, ship under these prefixes — all side-effecting.
 */
const DENIED_PREFIXES: readonly string[] = restrictedMode.deniedToolPrefixes

/** Set form for O(1) membership — the derived list is ~60 entries. */
const DENIED_SET = new Set<string>(RESTRICTED_MODE_DENIED_TOOLS)

/** True when `tool` must be denied in Restricted Mode. */
export function isRestrictedTool(tool: string): boolean {
  return DENIED_SET.has(tool) || DENIED_PREFIXES.some((prefix) => tool.startsWith(prefix))
}

/**
 * Apply Restricted Mode to a tool allow/deny pair: every restricted tool is
 * denied, and none stays on the allow list. Idempotent, so a caller that layers
 * its own overrides on top of an already-restricted send (a scheduled run's
 * payload, an ad-hoc skill) re-applies it afterwards and cannot widen it.
 */
export function withRestrictedModeDenials<
  T extends { allowedTools?: string[]; disallowedTools?: string[] },
>(options: T): T {
  const denied = new Set(options.disallowedTools ?? [])
  for (const tool of RESTRICTED_MODE_DENIED_TOOLS) denied.add(tool)
  for (const tool of options.allowedTools ?? []) {
    if (isRestrictedTool(tool)) denied.add(tool)
  }
  return {
    ...options,
    disallowedTools: [...denied],
    ...(options.allowedTools
      ? { allowedTools: options.allowedTools.filter((tool) => !denied.has(tool)) }
      : {}),
  }
}
