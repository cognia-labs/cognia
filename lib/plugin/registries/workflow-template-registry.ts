/**
 * Workflow Template Registry — dynamic overlay for plugin-contributed visual
 * workflow blueprints (ADR-0032 parity for the Visual Workflows subsystem).
 *
 * Plugins shipping the `workflow-template` capability call
 * `registerWorkflowTemplate` on enable via the `OVERLAY_REGISTRY_CAPABILITIES`
 * dispatch loop, and `unregisterWorkflowTemplatesByPlugin` on disable. Per-
 * template `requires` validation mirrors `agent-team-template-registry`:
 * missing cross-capability dependencies become non-blocking warnings the
 * Settings UI surfaces.
 *
 * Entries are keyed `<pluginId>:<id>`, the id the same template has in the
 * template catalog, which is where the Settings UI lists it from.
 */

import type { PluginWorkflowTemplateDef } from "@cognia/plugin-contract/types/plugin/plugin-workflow-template"
import { createValidatingOverlayRegistry } from "./createValidatingOverlayRegistry"
import { listSkillIds } from "./skill-registry"
import { listMcpServerPresetIds } from "./mcp-server-preset-registry"
import { listNativeAnthropicToolIds } from "./native-anthropic-tool-registry"
import { knownSubagentIds } from "@/lib/agent/builtin-catalog/projection"
import { getPluginCatalogSnapshot, subscribePluginCatalog } from "@/lib/workflow/nodes/catalog"
import type {
  PluginWorkflowTemplateWarning,
  WorkflowTemplateValidationResult,
} from "@cognia/plugin-contract/lib/plugin/registries/workflow-template-registry"
export type {
  PluginWorkflowTemplateWarning,
  PluginWorkflowTemplateWarningCode,
  WorkflowTemplateValidationResult,
} from "@cognia/plugin-contract/lib/plugin/registries/workflow-template-registry"

const registry = createValidatingOverlayRegistry<
  PluginWorkflowTemplateDef,
  PluginWorkflowTemplateWarning
>({
  name: "workflow-template",
  keyFn: (id, _template, opts) => (opts?.pluginId ? `${opts.pluginId}:${id}` : id),
  validate: (template) => validateWorkflowTemplateRequires(template).warnings,
})
// A plugin that brings or takes away a node kind changes what is missing.
subscribePluginCatalog(registry.refreshAllWarnings)

/** Resolve a subagent id (bare or `<pluginId>:<id>`) against the editor's built-ins + overlay. */
function subagentIdExists(id: string): boolean {
  return knownSubagentIds("workflow-editor").has(id)
}

/** True when a plugin-contributed node/trigger kind is present in the catalog. */
function catalogHasKind(kind: string): boolean {
  return getPluginCatalogSnapshot().some((entry) => entry.kind === kind)
}

/**
 * Inspect a template's declared dependencies and return the missing ids.
 * Mirrors `validateTemplateRequires` for agent-team templates.
 */
export function validateWorkflowTemplateRequires(
  template: PluginWorkflowTemplateDef
): WorkflowTemplateValidationResult {
  const warnings: PluginWorkflowTemplateWarning[] = []
  const requires = template.requires
  if (!requires) return { warnings, ok: true }

  const skillIds = new Set(listSkillIds())
  const mcpIds = new Set(listMcpServerPresetIds())
  const nativeToolIds = new Set(listNativeAnthropicToolIds())

  for (const id of requires.skillIds ?? []) {
    if (!skillIds.has(id)) warnings.push({ code: "missing-skill", missingId: id })
  }
  for (const id of requires.mcpServerPresetIds ?? []) {
    if (!mcpIds.has(id)) warnings.push({ code: "missing-mcp-preset", missingId: id })
  }
  for (const id of requires.nativeAnthropicToolIds ?? []) {
    if (!nativeToolIds.has(id)) warnings.push({ code: "missing-native-tool", missingId: id })
  }
  for (const id of requires.subagentIds ?? []) {
    if (!subagentIdExists(id)) warnings.push({ code: "missing-subagent", missingId: id })
  }
  for (const kind of requires.pluginNodeKinds ?? []) {
    if (!catalogHasKind(kind)) warnings.push({ code: "missing-plugin-node", missingId: kind })
  }
  for (const kind of requires.pluginTriggerKinds ?? []) {
    if (!catalogHasKind(kind)) warnings.push({ code: "missing-plugin-trigger", missingId: kind })
  }

  return { warnings, ok: warnings.length === 0 }
}

/** Register a plugin-contributed workflow template and stamp `requires` warnings. */
export const registerWorkflowTemplate = registry.register
/** Re-run `requires` validation for every registered template (called when
 * sibling overlay registries mutate; node catalog changes are subscribed to). */
export const refreshAllWorkflowTemplateWarnings = registry.refreshAllWarnings
/** Drop every template contributed by `pluginId`. Returns the number removed. */
export const unregisterWorkflowTemplatesByPlugin = registry.unregisterByPlugin
export const listWorkflowTemplateEntries = registry.entries
/** Warnings for a template by its `<pluginId>:<id>` (empty array when clean). */
export const getWorkflowTemplateWarnings = registry.getWarnings
export const subscribeWorkflowTemplates = registry.subscribe
export const getWorkflowTemplatesRevision = registry.getRevision
/** Test-only: clear every dynamically registered template and its warnings. */
export const __resetWorkflowTemplatesForTesting = registry.__resetForTesting
