import type { A2UISystemPromptPort } from "@/types/modules/ports/a2ui-system-prompt"
import { buildAgentA2UICatalogSection } from "../agent-catalog-prompt"
import { A2UI_COMPONENT_DESCRIPTORS_TOOL } from "../agent-tools"
import { A2UI_SYSTEM_PROMPT, withInlineA2UIDescriptors } from "../prompts"
import { resolveA2UICatalogId } from "../runtime-settings"

export const port: A2UISystemPromptPort = {
  // Resolve the effective custom catalog the same way `a2ui-surface.tsx` does:
  // the agent's registered catalog first, then the app's configured default.
  // The descriptors load on demand only when the turn carries the tool (T03).
  systemSection: ({ catalogId, configuredCatalogId, offeredTools }) =>
    [
      offeredTools?.has(A2UI_COMPONENT_DESCRIPTORS_TOOL)
        ? A2UI_SYSTEM_PROMPT
        : withInlineA2UIDescriptors(),
      buildAgentA2UICatalogSection(resolveA2UICatalogId(undefined, configuredCatalogId, catalogId)),
    ]
      .filter(Boolean)
      .join("\n\n"),
}
