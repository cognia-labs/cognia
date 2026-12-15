/**
 * Product-bundled built-in hooks registry.
 *
 * cognia ships a small, curated set of lifecycle hooks (the same System-B
 * settings.json command-hook contract users author by hand) so the agent
 * arrives with useful behavior out of the box. This mirrors the repo's other
 * "built-in X" registries (e.g. `lib/plugin/core/browser-builtin-registry.ts`):
 * a hand-maintained static list resolved into runnable hook groups.
 *
 * The groups run **after** every settings and plugin scope, and every entry is
 * individually overridable via `builtinHookOverrides` (id → enabled); which
 * scope may switch one on or off is the shared merge's rule
 * (`@cognia/hooks-kernel` `mergeHookLayers`, D05). Every entry is a guard and
 * defaults to OFF, so a fresh install never unexpectedly blocks a turn, and
 * its groups carry `source: "builtin"`, so an enabled one fails closed. Project text
 * reaches the agent through the instruction files, never through a built-in
 * hook (ADR-0040, 2026-11-24 amendment), and spend is capped by the run-tree
 * budget ledger rather than a hook (ADR-0243).
 *
 * Scripts live in `hooks/builtin/*.mjs` (self-contained Node, no `lib/`
 * imports) so they run as spawned command hooks in both the desktop (Rust) and
 * CLI runtimes. `baseDir` is the resolved absolute path to that directory in
 * the current shell's install; the CLI resolves it in
 * `cli/src/hooks/builtin-hooks-dir.ts`.
 */

import type { HookEvent, HookGroup, HooksConfig } from "@/lib/ai/agent/execution/hooks/types"
import type { HookDiagnostic } from "@cognia/hooks-kernel"

/** A Host-only failure entry cannot be authored in settings.json. */
type RuntimeHandler = HookGroup["hooks"][number] | { type: "builtin-unavailable"; reason: string }
type RuntimeGroup = Omit<HookGroup, "hooks"> & { hooks: RuntimeHandler[] }
type RuntimeHooks = Partial<Record<HookEvent, RuntimeGroup[]>>

/** One bundled hook contribution. */
export interface BuiltinHookDef {
  /** Stable id used by `builtinHookOverrides` and the settings UI. */
  id: string
  /** Lifecycle event this hook fires on. */
  event: HookEvent
  /** Optional tool-name matcher (for tool-scoped events). */
  matcher?: string
  /**
   * Optional tool-kind selector (`hooks/tool-kinds.json`): a built-in guard
   * names what a call does, never one agent's tool names (D18).
   */
  toolKinds?: string
  /** Script filename within the bundled `hooks/builtin/` dir. */
  script: string
  /** i18n-independent short description (the UI shows a translated label). */
  description: string
  /** Whether this hook runs without an explicit user opt-in. */
  defaultEnabled: boolean
}

/** The curated catalog. Order is stable for deterministic merge + UI listing. */
export const BUILTIN_HOOKS: readonly BuiltinHookDef[] = [
  {
    id: "pii-safety-guard",
    event: "UserPromptSubmit",
    script: "pii-safety-guard.mjs",
    description: "Block a prompt that carries obvious PII / credentials.",
    defaultEnabled: false,
  },
  {
    id: "pii-safety-guard-tool",
    event: "PreToolUse",
    script: "pii-safety-guard.mjs",
    description: "Block a tool call whose input carries obvious PII / credentials.",
    defaultEnabled: false,
  },
  {
    id: "tool-provenance-guard",
    event: "PreToolUse",
    script: "tool-provenance-guard.mjs",
    description:
      "Deny a tool call by which surface declared it — selectors in COGNIA_DENY_TOOL_PROVENANCE.",
    defaultEnabled: false,
  },
  {
    id: "command-auth-gate",
    event: "PreToolUse",
    // Every agent's shell, whatever it calls it: `Bash`, `shell`, `bash`, …
    toolKinds: "execute",
    script: "command-auth-gate.mjs",
    description:
      "Deny a shell command when its rule's `ensure` credential check fails — rules in .cognia/command-auth.json / COGNIA_COMMAND_AUTH_RULES.",
    defaultEnabled: false,
  },
] as const

/** Per-id enable/disable overrides (id → enabled). */
export type BuiltinHookOverrides = Record<string, boolean>

/** Whether the user's own overrides turn one built-in on (the settings toggle). */
export function isBuiltinHookEnabled(
  def: BuiltinHookDef,
  overrides: BuiltinHookOverrides
): boolean {
  return overrides[def.id] ?? def.defaultEnabled
}

/**
 * Quote one argv word for the shell command hooks run through: `/bin/sh -c` on
 * POSIX (single quotes, so `$`, backticks and `\` stay literal) and `cmd /c` on
 * Windows (doubled quotes, doubled `%`). The same rules as the Rust registry's
 * `quote` (`crates/cognia-hooks/src/builtin.rs`).
 */
export function quoteHookArg(value: string, platform: string): string {
  if (platform === "win32") return `"${value.replace(/%/g, "%%").replace(/"/g, '""')}"`
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/** Each distinct script the registry runs, in registry order. */
export function builtinHookScripts(): string[] {
  return [...new Set(BUILTIN_HOOKS.map((def) => def.script))]
}

function currentPlatform(): string {
  return typeof process !== "undefined" && typeof process.platform === "string"
    ? process.platform
    : "linux"
}

/** Join a base dir + script name into an absolute path (POSIX-normalized join). */
function joinPath(baseDir: string, script: string): string {
  const trimmed = baseDir.replace(/[\\/]+$/, "")
  return `${trimmed}/${script}`
}

/**
 * Build the runnable hook groups of the `enabled` built-ins (the ids
 * `mergeHookLayers` returned), keyed by event, in registry order; an id the
 * registry does not ship is ignored. `baseDir` is the absolute path to the
 * bundled `hooks/builtin/` dir. `launcher` is the argv that runs one script
 * with the shell's own JavaScript runtime, the script path appended last —
 * never a bare `node` looked up on PATH, which a machine may not have.
 */
export function buildBuiltinHookGroups(opts: {
  baseDir: string | null
  /** Probe individual scripts if no complete installation was found. */
  scriptExists?: (path: string) => boolean
  onDiagnostic?: (diagnostic: HookDiagnostic) => void
  enabled: readonly string[]
  launcher: readonly string[]
  /** Shell quoting target; defaults to the running platform. */
  platform?: string
}): RuntimeHooks {
  const enabled = new Set(opts.enabled)
  const platform = opts.platform ?? currentPlatform()
  const out: RuntimeHooks = {}
  for (const def of BUILTIN_HOOKS) {
    if (!enabled.has(def.id)) continue
    const origin = `builtin:${def.id}`
    const script = opts.baseDir && joinPath(opts.baseDir, def.script)
    let handler: RuntimeHandler
    if (!script || (opts.scriptExists && !opts.scriptExists(script))) {
      const reason = `Built-in hook script is missing: ${def.script}`
      opts.onDiagnostic?.({
        code: "builtin-unavailable",
        severity: "error",
        source: "builtin",
        origin,
        event: def.event,
        detail: reason,
      })
      handler = { type: "builtin-unavailable", reason }
    } else {
      const command = [...opts.launcher, script]
        .map((word) => quoteHookArg(word, platform))
        .join(" ")
      handler = { type: "command", command }
    }
    const group: RuntimeGroup = {
      ...(def.matcher ? { matcher: def.matcher } : {}),
      ...(def.toolKinds ? { toolKinds: def.toolKinds } : {}),
      source: "builtin",
      origin,
      hooks: [handler],
    }
    ;(out[def.event] ??= []).push(group)
  }
  return out
}

/**
 * Append built-in hook groups after an existing config's: for each event the
 * settings and plugin groups run first, then the built-in groups. Pure.
 */
export function mergeBuiltinUnder(base: HooksConfig, builtin: RuntimeHooks): RuntimeHooks {
  const merged: RuntimeHooks = {}
  const events = new Set<HookEvent>([
    ...(Object.keys(base) as HookEvent[]),
    ...(Object.keys(builtin) as HookEvent[]),
  ])
  for (const event of events) {
    const groups = [...(base[event] ?? []), ...(builtin[event] ?? [])]
    if (groups.length > 0) merged[event] = groups
  }
  return merged
}
