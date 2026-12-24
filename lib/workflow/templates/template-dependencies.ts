/**
 * What a plugin's workflow template needs that is not installed here.
 *
 * `manifest.workflowTemplates` entries declare their needs in `requires`, which
 * the workflow-template registry checks. A template package carries no such
 * block, so the plugin node kinds its graph uses are read from the graph.
 */

import type { TemplateDefinitionEnvelope } from "@cognia/plugin-contract/lib/templates/contracts"
import { WORKFLOW_NODE_KINDS } from "@cognia/plugin-contract/types/workflow/visual"
import { getWorkflowTemplateWarnings } from "@/lib/plugin/registries/workflow-template-registry"
import { getPluginCatalogSnapshot } from "@/lib/workflow/nodes/catalog"

const BUILTIN_KINDS = new Set<string>(WORKFLOW_NODE_KINDS)

/** Ids of the missing dependencies of a `domain: "workflow"` definition, each once. */
export function missingTemplateDependencies(
  definition: Pick<TemplateDefinitionEnvelope, "id" | "payload">
): string[] {
  const { nodes } = definition.payload as unknown as { nodes: { type: string }[] }
  const installed = new Set<string>(getPluginCatalogSnapshot().map((entry) => entry.kind))
  return [
    ...new Set([
      ...getWorkflowTemplateWarnings(definition.id).map((warning) => warning.missingId),
      ...nodes
        .map((node) => node.type)
        .filter((kind) => !BUILTIN_KINDS.has(kind) && !installed.has(kind)),
    ]),
  ]
}
