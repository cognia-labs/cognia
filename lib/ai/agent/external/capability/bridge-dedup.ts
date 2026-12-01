import type { BuiltinToolsConfig } from "@cognia/agent-config-types"
import { isCapabilityUsable, type ExternalAgentCapabilityProfileV1 } from "@cognia/agent-contracts"

/**
 * Built-in tool categories that overlap 1:1 with an external coding agent's own
 * native file, shell, git, and environment tools (Claude Code, Codex, OpenCode,
 * Pi, Aider, etc.). Stripping these by default when the external agent already
 * advertises usable native ordinary tools removes 45-55 duplicate schemas per
 * turn while preserving Cognia-unique capabilities (`codeGraph`, `lsp`,
 * `astGrep`, `dependencyResearch`, `webclone`, and `cognia-plugin-tools`).
 */
export const OVERLAPPING_EXTERNAL_BUILTIN_CATEGORIES = [
  "coreFiles",
  "fileExtras",
  "git",
  "environment",
] as const

export type OverlappingExternalBuiltinCategory =
  (typeof OVERLAPPING_EXTERNAL_BUILTIN_CATEGORIES)[number]

export type ExternalBridgeCapabilitySignal =
  ExternalAgentCapabilityProfileV1 | { toolExecution?: boolean }

/**
 * Deduplicate Cognia's bridged `builtinTools` for a local external-agent MCP
 * bridge. Returns a new object (never mutating input) with overlapping
 * categories disabled when the external agent already provides native ordinary
 * tools and `fullBridge` is not explicitly opted in.
 */
export function deduplicateExternalBridgeBuiltins(
  builtinTools: BuiltinToolsConfig | undefined,
  profile: ExternalBridgeCapabilitySignal | undefined,
  fullBridge = false
): BuiltinToolsConfig | undefined {
  if (!builtinTools || fullBridge || !profile) return builtinTools
  const nativeOrdinary =
    "effective" in profile
      ? isCapabilityUsable(profile.effective["tools.ordinary"]?.level ?? "unknown")
      : profile.toolExecution === true
  if (!nativeOrdinary) return builtinTools
  const deduped: BuiltinToolsConfig = { ...builtinTools }
  for (const category of OVERLAPPING_EXTERNAL_BUILTIN_CATEGORIES) {
    deduped[category] = false
  }
  return deduped
}
