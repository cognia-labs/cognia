// Tauri-side wrappers around the Rust `read_claude_*_settings` commands and the
// one field-level writer, `patch_claude_settings`. Reads return `null` when the
// file is missing rather than throwing — most callers want to merge present
// scopes and fall through silently when none exist.

import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { defaultLifecycleFirer } from "@/lib/ai/agent/execution/hooks/lifecycle-firer"
import type { HookDiagnostic, HookSource } from "@cognia/hooks-kernel"
import type { HookEvent } from "./hooks/types"

/**
 * Fire the `ConfigChange` lifecycle hook after a settings write (ADR-0040
 * follow-up — lights up a previously-dormant event). Best-effort + fire-and-
 * forget: observational only, never blocks or fails the write. No-ops on web.
 */
function fireConfigChange(scope: "user" | "project" | "local", cwd?: string): void {
  void defaultLifecycleFirer(
    "ConfigChange",
    { agentId: "settings", agentKind: "system", sessionId: scope, cwd },
    {
      payload: { scope },
    }
  )
}

/**
 * Subset of `~/.claude/settings.json` fields we explicitly model. Anything
 * else lands in `extra` so future Claude Code releases don't break the reader.
 *
 * The shape mirrors the Rust `ClaudeSettings` struct, with camelCased fields.
 */
export interface ClaudeSettings {
  model?: string
  effortLevel?: string
  outputStyle?: string
  /** Permissions block (allow/ask/deny/additionalDirectories/defaultMode). */
  permissions?: Record<string, unknown>
  /** Hooks keyed by event name. */
  hooks?: Record<string, unknown>
  /** MCP server map keyed by server name. */
  mcpServers?: Record<string, unknown>
  /** Anything we don't model. */
  extra?: Record<string, unknown>
}

export interface EffectiveSettings {
  user: ClaudeSettings | null
  project: ClaudeSettings | null
  local: ClaudeSettings | null
  /**
   * Shallow per-key merge: local > project > user. Permissions / mcpServers
   * are NOT deep-merged — consumers do that with their own semantics. The
   * hooks that run are combined by the Host (every scope added per event,
   * each group tagged with its source), not by this read.
   */
  merged: ClaudeSettings
  /** Why a scope or hook entry was skipped while the Host combined the hooks. */
  hookDiagnostics: HookDiagnostic[]
}

export interface HookPreviewEntry {
  entryId: string
  source: HookSource
  origin: string | null
  matcher: string | null
  agents: string | null
  toolKinds: string | null
  if?: string | null
  handlerType: string
  failClosed: boolean
  detached: boolean
}

export interface HookPreview {
  entries: HookPreviewEntry[]
  projectTrusted: boolean
  diagnostics: HookDiagnostic[]
}

/** The sample stays in the renderer. Only the Host resolves the saved sources. */
export async function readHookPreview(event: HookEvent, cwd?: string): Promise<HookPreview> {
  const { hookPreview, hookDiagnostics } = await invoke<{
    hookPreview: Omit<HookPreview, "diagnostics">
    hookDiagnostics: HookDiagnostic[]
  }>("read_claude_effective_settings", { cwd: cwd ?? null, hookPreviewEvent: event })
  if (!hookPreview) throw new Error("Host does not support hook preview")
  return { ...hookPreview, diagnostics: hookDiagnostics }
}

export async function readClaudeUserSettings(): Promise<ClaudeSettings | null> {
  return invoke<ClaudeSettings | null>("read_claude_user_settings")
}

export async function readClaudeProjectSettings(cwd: string): Promise<ClaudeSettings | null> {
  return invoke<ClaudeSettings | null>("read_claude_project_settings", { cwd })
}

export async function readClaudeLocalSettings(cwd: string): Promise<ClaudeSettings | null> {
  return invoke<ClaudeSettings | null>("read_claude_local_settings", { cwd })
}

export async function readClaudeEffectiveSettings(
  cwd?: string | null,
  options?: { hookDiagnostics?: boolean }
): Promise<EffectiveSettings> {
  return invoke<EffectiveSettings>("read_claude_effective_settings", {
    cwd: cwd ?? null,
    ...(options?.hookDiagnostics ? { hookDiagnostics: true } : {}),
  })
}

/** Which of the three Claude Code settings files. */
export type ClaudeSettingsScope = "user" | "project" | "local"

/**
 * One field a settings patch may change. Mirrors
 * `cognia_hooks::settings_patch::SettingsField`.
 */
export type ClaudeSettingsField =
  { kind: "hookEvent"; event: string } | { kind: "builtinHookOverride"; id: string }

/** One field change: what this caller saw, and what it wants. */
export interface ClaudeSettingsFieldPatch {
  field: ClaudeSettingsField
  /** The field exactly as this caller last read it; `null` when it was not set. */
  expected: unknown
  /** The new value; `null` (or an empty list of hook groups) removes the field. */
  value: unknown
}

/** What a successful patch wrote. */
export interface ClaudeSettingsPatchResult {
  path: string
  /** The previous version set aside (`settings.json.bak.<ts>`), when one existed. */
  backupPath?: string | null
  /** The file as written: the baseline for this caller's next patch. */
  settings: ClaudeSettings
}

/** Prefix of the error a field changed since it was read returns. */
export const CLAUDE_SETTINGS_CONFLICT_TAG = "settings_conflict"
/** Prefix of the error returned while another Cognia process is writing the file. */
export const CLAUDE_SETTINGS_BUSY_TAG = "settings_busy"

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a patch was refused because the file changed since it was read. */
export function isClaudeSettingsConflict(error: unknown): boolean {
  return errorText(error).startsWith(CLAUDE_SETTINGS_CONFLICT_TAG)
}

/** Whether a patch gave up because another Cognia process held the file. */
export function isClaudeSettingsBusy(error: unknown): boolean {
  return errorText(error).startsWith(CLAUDE_SETTINGS_BUSY_TAG)
}

/**
 * Change only the named fields of one settings file (ADR-0040, 2026-11-24
 * amendment, D15). The Host re-reads the file under a process lock and a file
 * lock: every other field stays as it is on disk, and a field whose value is
 * no longer `expected` refuses the whole patch (`isClaudeSettingsConflict`),
 * so a stale view can never overwrite someone else's change. The user scope
 * refuses to create `~/.claude/`; the project and local scopes need `cwd`.
 */
export async function patchClaudeSettings(request: {
  scope: ClaudeSettingsScope
  cwd?: string | null
  patches: ClaudeSettingsFieldPatch[]
}): Promise<ClaudeSettingsPatchResult> {
  const cwd = request.cwd ?? null
  const result = await invoke<ClaudeSettingsPatchResult>("patch_claude_settings", {
    scope: request.scope,
    cwd,
    patches: request.patches,
  })
  fireConfigChange(request.scope, cwd ?? undefined)
  return result
}

function hasGroups(value: unknown): boolean {
  return value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0)
}

/**
 * The patches that turn the `current` hooks block into `next`: one per event
 * whose groups differ, each expecting the value exactly as read. An event with
 * no groups and an absent event count as the same, so clearing an event that
 * was never set writes nothing.
 */
export function hookEventPatches(
  current: Record<string, unknown> | null | undefined,
  next: Record<string, unknown> | null | undefined
): ClaudeSettingsFieldPatch[] {
  const events = new Set([...Object.keys(current ?? {}), ...Object.keys(next ?? {})])
  const patches: ClaudeSettingsFieldPatch[] = []
  for (const event of [...events].sort()) {
    const before = current?.[event]
    const after = next?.[event]
    if (!hasGroups(before) && !hasGroups(after)) continue
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    patches.push({
      field: { kind: "hookEvent", event },
      expected: before ?? null,
      value: hasGroups(after) ? after : null,
    })
  }
  return patches
}

/**
 * Subscribe to settings-file changes emitted by the Rust patch command.
 * Useful for in-process caches (e.g., Hooks Editor's pending-state guard) to
 * invalidate after a successful write.
 *
 * Returns an unsubscriber. The Tauri event name is intentionally generic —
 * the payload carries which scope changed.
 */
export interface ClaudeSettingsChangedEvent {
  scope: "user" | "project" | "local"
  path: string
}

export async function subscribeClaudeSettings(
  handler: (evt: ClaudeSettingsChangedEvent) => void
): Promise<UnlistenFn> {
  const off = await listen<ClaudeSettingsChangedEvent>("claude-settings-changed", (e) =>
    handler(e.payload)
  )
  return () => safeUnlisten(off)
}
