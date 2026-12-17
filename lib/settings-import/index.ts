/**
 * Entry point for previewing settings imported from external coding agents.
 *
 * Dispatches to vendor-specific adapters (Claude Code, Codex, OpenCode, Pi)
 * and re-exports the shared settings-import types and safety helpers.
 */

import type { AgentReadResult } from "@/lib/native/agent-config"
import type { EffectiveSettings } from "@/lib/ai/agent/execution/claude-settings"
import { settingsFromClaudeCode } from "./adapters/claude-code"
import { settingsFromCodex } from "./adapters/codex"
import { settingsFromOpencode } from "./adapters/opencode"
import { settingsFromPi } from "./adapters/pi"
import type { SettingsImportDraft, SettingsSnapshot, SettingsSourceId } from "./types"

/** Injectable readers for current Cognia settings and external agent config files. */
export interface SettingsImportPreviewDeps {
  currentSettings: () => SettingsSnapshot
  readAgentConfig: (agent: "codex" | "opencode" | "pi") => Promise<Pick<AgentReadResult, "parsed">>
  readClaudeEffectiveSettings: () => Promise<Pick<EffectiveSettings, "merged">>
}

async function defaultDeps(): Promise<SettingsImportPreviewDeps> {
  const [{ useSettingsStore }, agentConfig, claudeSettings] = await Promise.all([
    import("@/stores/settings/settings-store"),
    import("@/lib/native/agent-config"),
    import("@/lib/ai/agent/execution/claude-settings"),
  ])
  return {
    currentSettings: () => useSettingsStore.getState().settings ?? {},
    readAgentConfig: agentConfig.readAgentConfig,
    readClaudeEffectiveSettings: claudeSettings.readClaudeEffectiveSettings,
  }
}

/** Read an external agent's configuration and return previewable import drafts. */
export async function previewSettingsImport(
  source: SettingsSourceId,
  deps?: SettingsImportPreviewDeps
): Promise<SettingsImportDraft[]> {
  const resolved = deps ?? (await defaultDeps())
  const current = resolved.currentSettings()
  if (source === "claude-code") {
    const effective = await resolved.readClaudeEffectiveSettings()
    return settingsFromClaudeCode(current, effective.merged)
  }
  const config = await resolved.readAgentConfig(source)
  if (source === "codex") return settingsFromCodex(current, config.parsed)
  if (source === "pi") return settingsFromPi(current, config.parsed)
  return settingsFromOpencode(current, config.parsed)
}

export * from "./types"
