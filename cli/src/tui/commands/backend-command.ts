/**
 * `/backend` — switch the agent that answers, without restarting the command.
 *
 *   /backend                 open the picker
 *   /backend builtin         Cognia's own sidecar agent
 *   /backend codex           host the Codex CLI
 *   /backend claude-code     host Claude Code
 *
 * The backend used to be chosen once at launch, before the TUI mounted, so
 * `config set agentBackend` needed a restart and the connect-failure page had
 * nowhere to fall back to. Switching is a real lifecycle event — the live
 * session is dropped and the new backend is connected through the same staged
 * startup flow — so the handler returns an effect rather than mutating config.
 *
 * Pure handler; the App owns the drop/connect.
 */
import { getPresetConfig, getRunnablePresets } from "@/lib/ai/agent/external/config/presets"

import { createEnumPickerHandler } from "./command-builders"
import type { CommandDescriptor } from "./types"

/** The built-in sidecar's id, offered alongside the external presets. */
export const BUILTIN_BACKEND_ID = "builtin"

/** One-line description per backend, shown as the picker hint. */
const HINTS: Record<string, string> = {
  builtin: "Cognia's own agent (full feature set)",
  codex: "host the Codex CLI",
  "codex-acp": "host Codex explicitly over ACP",
  "codex-app-server": "host Codex over its app-server protocol",
  "claude-code": "host Claude Code over ACP",
  "opencode-v2-service": "connect to the local OpenCode V2 service over HTTP/SSE",
  "deepseek-harness-readonly": "Cognia-managed DeepSeek Harness (read-only SDK)",
  "deepseek-harness-workspace": "Cognia-managed DeepSeek Harness (workspace-write SDK)",
  "deepseek-harness-acp": "Cognia-managed DeepSeek Harness (interactive ACP)",
}

/**
 * Presets whose provider credentials the CLI injects from
 * `~/.cognia/credentials.json`. Mirrors `externalAgentCredentialEnv` in
 * `agent/external-agent-session.ts` — kept as a local set rather than imported
 * so this pure command module doesn't pull the ~200KB external-agent stack into
 * the eagerly-loaded command registry. Any preset NOT here relies on the
 * agent's own prior `login`, which the hint says out loud.
 */
const CREDENTIAL_INJECTED = new Set(["codex", "codex-acp", "codex-app-server", "claude-code"])

function baseBackendHint(id: string): string {
  const blurb = HINTS[id] ?? "external agent"
  const needsLogin = id !== BUILTIN_BACKEND_ID && !CREDENTIAL_INJECTED.has(id)
  return needsLogin ? `${blurb} — log in with its own CLI first` : blurb
}

/** The picker hint for a backend, marking the one currently in use, and warning
 * when the backend needs its own login. Every row gets some text — a blank hint
 * reads as a broken entry. */
export function backendHint(id: string, current: string): string {
  const base = baseBackendHint(id)
  return id === current ? `current — ${base}` : base
}

function isSelectableBackendPreset(id: string): boolean {
  const preset = getPresetConfig(id)
  if (!preset || preset.supportTier === "documented-only") return false
  return Boolean(
    preset.process?.command ||
    preset.metadata?.requiresManagedRuntime === true ||
    preset.metadata?.localServiceDiscovery === true
  )
}

/**
 * Selectable backend ids: the built-in agent plus every executable preset the
 * CLI host can start or discover — including process-command presets,
 * Cognia-managed runtimes (DeepSeek Harness, whose command resolves at connect),
 * and locally discovered services (OpenCode V2). Documented-only remote presets
 * (e.g. `opencode-remote`) remain excluded.
 */
export function backendChoices(presets: readonly string[] = getRunnablePresets()): string[] {
  const selectable = presets.filter(isSelectableBackendPreset)
  return [BUILTIN_BACKEND_ID, ...selectable]
}

const handle = createEnumPickerHandler<string>({
  modes: () => backendChoices(),
  title: "Agent backend",
  noun: "backend",
  onSelectCommand: "backend",
  getCurrent: (ctx) => ctx.config.agentBackend ?? BUILTIN_BACKEND_ID,
  hints: (id) => baseBackendHint(id),
  alreadyOnCurrentNotice: (current) => `Already on ${current}.`,
  effect: (backend) => ({ kind: "backend", backend }),
})

export const backendCommand: CommandDescriptor = {
  name: "backend",
  description: "switch the agent backend (builtin / codex / claude-code / …)",
  category: "config",
  argumentHint: "[builtin | codex | claude-code | … — run /backend to list]",
  handler: handle,
}
