/**
 * Composition resolution for the send path, with the send path's error policy
 * (ADR-0117).
 *
 * `build-options.ts` never fails a send over spec stamping, so this wrapper
 * swallows and returns `undefined` — which the sidecar reads as `native`, the
 * pre-composition behaviour. That is the safe direction: the failure mode of a
 * missing composition is "the model gets the tool surface it always got", not
 * "the model gets a surface nobody authorised".
 *
 * It is also where the send path asks the execution Host whether it can run
 * `run_code`: a turn whose selection asks for Code or Both resolves against
 * the Host's own report (`claude_sidecar_status`), so the composition the
 * sidecar is told matches what that sidecar can register.
 *
 * Kept out of `build-options.ts` itself so the degradation is directly
 * testable; that file is 3,700 lines and this decision is worth asserting on
 * its own.
 */

import {
  resolveTurnComposition,
  toolSurfaceFromNames,
} from "@/lib/agent/composition/resolve-turn-composition"
import type { SendOptions } from "@cognia/agent-config-types"
import { BUILTIN_SERVER_VERSION } from "@/lib/settings/builtin-tools"
import type { PromptSurface, ToolSurfaceEntry } from "@/lib/agent/composition/digest"
import { readCodeHostToolPresentations } from "@/lib/ai/code-mode/host-capability"
import type {
  AgentCompositionSelectionV1,
  AgentPresetDefinitionV1,
  ResolvedAgentCompositionV1,
  ToolPresentationMode,
} from "@cognia/agent-config-types/agent-composition"

export interface SafeTurnCompositionInput {
  sessionId?: string
  /** Every prompt field of the send, so append-only and overlay changes reach the digest. */
  prompt?: PromptSurface
  /** Host projection. Live discovery and deferred loading are measured separately per SDK call. */
  surface?: Pick<
    SendOptions,
    | "toolSurface"
    | "allowedTools"
    | "disallowedTools"
    | "pluginTools"
    | "mcpServers"
    | "mcpCachedTools"
    | "mcpToolAllowlist"
    | "builtinTools"
    | "alwaysLoadTools"
    | "toolSearchMode"
  >
  toolNames?: readonly string[]
  executionFingerprint?: string
  /**
   * Pre-resolved selection. When absent `resolveTurnComposition` reads the
   * session store, which is right for direct chat and wrong for any surface
   * that owns its own configuration (the IM connector).
   */
  selection?: AgentCompositionSelectionV1
  presets?: readonly AgentPresetDefinitionV1[]
  effectiveAuthority?: import("@cognia/agent-config-types").AgentPermissionMode
  supportedOrchestrations?: import("./resolve-composition").ResolveCompositionInput["supportedOrchestrations"]
  /** The Host query; tests inject one. Production asks the execution Host. */
  hostToolPresentations?: () => Promise<readonly ToolPresentationMode[]>
}

/** Only names, schemas and tool policy enter this digest. No MCP connection data. */
function projectedTools(
  surface: NonNullable<SafeTurnCompositionInput["surface"]>
): ToolSurfaceEntry[] {
  if (surface.toolSurface === "none") return []
  const { allowedTools, disallowedTools } = surface
  const denied = new Set(disallowedTools)
  const allow = allowedTools && new Set(allowedTools)
  const visible = (name: string, full: string) =>
    !denied.has(name) &&
    !denied.has(full) &&
    (!allow || allow.has("*") || allow.has(name) || allow.has(full))
  const tools = toolSurfaceFromNames(allowedTools ?? [])
  // An unrestricted policy and an empty tool set must never share an identity.
  tools.push({
    name: "$host",
    visibility: "native",
    schema: {
      version: BUILTIN_SERVER_VERSION,
      builtin: surface.builtinTools ?? null,
      deny: disallowedTools ?? [],
      unrestricted: !allow,
      search: surface.toolSearchMode ?? null,
      always: surface.alwaysLoadTools ?? [],
    },
  })
  for (const tool of surface.pluginTools ?? []) {
    if (visible(tool.name, "mcp__cognia-plugin-tools__" + tool.name))
      tools.push({ name: tool.name, schema: tool.jsonSchema, visibility: "native" })
  }
  for (const server of Object.keys(surface.mcpServers ?? {})) {
    const cached = surface.mcpCachedTools?.[server]
    const selected = surface.mcpToolAllowlist?.[server]
    const schemas = new Map(cached?.map((t) => [t.name, t.inputSchema]))
    const prefix = "mcp__" + server + "__"
    if (!cached && !selected) tools.push({ name: prefix + "*", schema: null, visibility: "native" })
    for (const name of selected ?? schemas.keys()) {
      if (visible(name, prefix + name))
        tools.push({ name: prefix + name, schema: schemas.get(name) ?? null, visibility: "native" })
    }
  }
  return tools
}

export async function resolveTurnCompositionSafely(
  input: SafeTurnCompositionInput
): Promise<ResolvedAgentCompositionV1 | undefined> {
  try {
    let reason: import("@/lib/ai/code-mode/availability").CodeModeUnavailableReason | undefined
    const queryHost = async () => {
      const host = await readCodeHostToolPresentations()
      if (host.unavailableReason && host.unavailableReason !== "probing")
        reason = host.unavailableReason
      return host.presentations
    }
    const resolved = await resolveTurnComposition({
      sessionId: input.sessionId,
      prompt: input.prompt,
      tools: input.surface
        ? projectedTools(input.surface)
        : toolSurfaceFromNames(input.toolNames ?? []),
      executionFingerprint: input.executionFingerprint,
      selection: input.selection,
      ...(input.effectiveAuthority ? { effectiveAuthority: input.effectiveAuthority } : {}),
      ...(input.presets ? { presets: input.presets } : {}),
      ...(input.supportedOrchestrations
        ? { supportedOrchestrations: input.supportedOrchestrations }
        : {}),
      supportedToolPresentations: input.hostToolPresentations ?? queryHost,
    })
    if (reason) {
      // Warnings describe the decision and are excluded from the composition digest.
      const warning = resolved.warnings.find((w) => w.reason === "presentation-unavailable")
      if (warning) warning.codeUnavailableReason = reason
    }
    return resolved
  } catch {
    return undefined
  }
}
