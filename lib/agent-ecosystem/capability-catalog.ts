/**
 * Capability rows owned by integration packages (ADR-0217).
 *
 * `protocol/agent-capabilities.json` is the ADR-0090 capability manifest the
 * renderer, CLI, TUI and gates read. A protocol implemented by an integration
 * package has its row (and its presets' refinements) authored in that
 * package's `./manifest` as an `AgentCapabilityContribution`;
 * `scripts/build/gen-agent-capabilities.mjs` writes them into the file and
 * `--check` fails on drift. Rows nobody contributes stay authored in the file.
 */

import { A2A_CAPABILITIES } from "@cognia/agent-a2a/manifest"
import { ACP_CAPABILITIES } from "@cognia/agent-acp/manifest"
import { AIDER_CAPABILITIES } from "@cognia/agent-aider/manifest"
import { CLAUDE_CODE_CAPABILITIES } from "@cognia/agent-claude-code/manifest"
import { CODEX_CAPABILITIES } from "@cognia/agent-codex/manifest"
import type {
  AgentCapabilityContribution,
  AgentPresetCapabilityRefinement,
  AgentProtocolCapabilityRow,
} from "@cognia/agent-contracts/ecosystem"
import type { ExternalAgentCapabilityCell } from "@cognia/agent-contracts/external-agent-capability"
import { DSH_CAPABILITIES } from "@cognia/agent-dsh/manifest"
import { OPENCODE_CAPABILITIES } from "@cognia/agent-opencode/manifest"
import { PI_CAPABILITIES } from "@cognia/agent-pi/manifest"
import { OPENCLAUDE_CAPABILITIES } from "@cognia/agent-openclaude/manifest"
import { CRUSH_CAPABILITIES } from "@cognia/agent-crush/manifest"
import { CONTINUE_CAPABILITIES } from "@cognia/agent-continue/manifest"
import { ROVO_CAPABILITIES } from "@cognia/agent-rovo/manifest"
import { CODEBUFF_CAPABILITIES } from "@cognia/agent-codebuff/manifest"
import { AGENT_CAPABILITY_IDS } from "@cognia/agent-contracts/capability-ids"
import type { HookEntryPointEffects } from "@cognia/agent-contracts/hook-effects"

/** Every package's capability contribution. */
export const INTEGRATION_CAPABILITIES: readonly AgentCapabilityContribution[] = [
  ACP_CAPABILITIES,
  CODEX_CAPABILITIES,
  DSH_CAPABILITIES,
  PI_CAPABILITIES,
  OPENCODE_CAPABILITIES,
  A2A_CAPABILITIES,
  AIDER_CAPABILITIES,
  OPENCLAUDE_CAPABILITIES,
  CRUSH_CAPABILITIES,
  CONTINUE_CAPABILITIES,
  ROVO_CAPABILITIES,
  CODEBUFF_CAPABILITIES,
  CLAUDE_CODE_CAPABILITIES,
]

/** The persisted manifest; only the contributed sections are typed here. */
export interface CapabilityManifestFile {
  protocols: Record<string, AgentProtocolCapabilityRow>
  presetRefinements: Record<string, AgentPresetCapabilityRefinement>
  /** The hook rows of Cognia's own runtimes (`lib/ai/agent/execution/hooks/entry-point-effects.ts`). */
  hookEntryPoints?: Record<string, HookEntryPointEffects>
  /** How a hook payload's `tool_kind` is decided (`hooks/tool-kinds.json`). */
  hookToolKinds?: HookToolKindFacts
  /**
   * The pinned version of the SDK each of Cognia's runtimes runs hooks on
   * (`sidecar/package.json`), so what Settings names is the build's (F08).
   */
  hookRuntimeVersions?: Record<string, string>
  [section: string]: unknown
}

/** The generated sections beside the package-owned rows. */
export interface GeneratedCapabilitySections {
  hookEntryPoints?: Readonly<Record<string, HookEntryPointEffects>>
  hookToolKinds?: HookToolKindFacts
  hookRuntimeVersions?: Readonly<Record<string, string>>
}

function mergeSection<T>(
  current: Record<string, T>,
  contributed: Map<string, T>
): Record<string, T> {
  const out: Record<string, T> = {}
  for (const [key, value] of Object.entries(current)) {
    out[key] = structuredClone(contributed.get(key) ?? value)
  }
  for (const [key, value] of contributed) {
    if (!(key in out)) out[key] = structuredClone(value)
  }
  return out
}

/**
 * How a hook payload's `tool_kind` is decided (ADR-0040, D18), as the fact
 * table records it: each runtime's native tool names and the kind each has,
 * the compatibility kinds adapters declare, and the prefix Cognia's own tools
 * carry. A call's display title never reaches `tool_name`, so no matcher
 * tests it.
 */
export interface HookToolKindFacts {
  builtinToolPrefix: string
  aliases: Readonly<Record<string, string>>
  tools: Readonly<Record<string, { kind: string; runtimes: readonly string[] }>>
}

/**
 * The manifest with every contributed protocol row and preset refinement
 * taken from its package, and the generated sections (the runtimes' hook
 * rows, the tool-kind table, the runtimes' SDK versions) when given.
 * Existing keys keep their position; new ones are appended. Throws when two
 * packages contribute one key, or a refinement names a protocol that has no
 * row.
 */
export function mergeIntegrationCapabilityRows(
  manifest: CapabilityManifestFile,
  contributions: readonly AgentCapabilityContribution[],
  generated: GeneratedCapabilitySections = {}
): CapabilityManifestFile {
  const { hookEntryPoints, hookToolKinds, hookRuntimeVersions } = generated
  const protocols = new Map<string, AgentProtocolCapabilityRow>()
  const refinements = new Map<string, AgentPresetCapabilityRefinement>()
  for (const contribution of contributions) {
    for (const [protocol, row] of Object.entries(contribution.protocols ?? {})) {
      if (protocols.has(protocol)) throw new Error(`protocol ${protocol} has two capability rows`)
      protocols.set(protocol, row)
    }
    for (const [preset, refinement] of Object.entries(contribution.presetRefinements ?? {})) {
      if (refinements.has(preset))
        throw new Error(`preset ${preset} has two capability refinements`)
      refinements.set(preset, refinement)
    }
  }
  const merged: CapabilityManifestFile = {
    ...manifest,
    protocols: mergeSection(manifest.protocols, protocols),
    presetRefinements: mergeSection(manifest.presetRefinements, refinements),
    ...(hookEntryPoints ? { hookEntryPoints: structuredClone({ ...hookEntryPoints }) } : {}),
    ...(hookToolKinds ? { hookToolKinds: structuredClone(hookToolKinds) } : {}),
    ...(hookRuntimeVersions ? { hookRuntimeVersions: { ...hookRuntimeVersions } } : {}),
  }
  // New portable capabilities carry no evidence for an integration until its
  // adapter declares support. Complete rows must survive vocabulary growth.
  const capabilityIds = [
    ...new Set([
      ...(Array.isArray(manifest.capabilityIds) ? (manifest.capabilityIds as string[]) : []),
      ...AGENT_CAPABILITY_IDS,
    ]),
  ]
  merged.capabilityIds = capabilityIds
  for (const row of Object.values(merged.protocols)) {
    const capabilities: Record<string, ExternalAgentCapabilityCell | undefined> = row.capabilities
    for (const id of capabilityIds) {
      capabilities[id] ??= { level: "unknown", evidence: "none" }
    }
  }
  for (const [protocol, row] of Object.entries(merged.protocols)) {
    if (!row.hooks) throw new Error(`protocol ${protocol} declares no hook row`)
  }
  for (const [preset, refinement] of refinements) {
    if (!(refinement.protocol in merged.protocols)) {
      throw new Error(
        `preset ${preset} refines ${refinement.protocol}, which has no capability row`
      )
    }
  }
  return merged
}
