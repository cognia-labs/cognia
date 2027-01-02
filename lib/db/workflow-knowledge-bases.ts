/**
 * The knowledge bases a workflow reads. Its steps name them, each for itself
 * (`retrieval.search`, `action.agent.turn`, `action.team.run`): the workflow
 * has no list of its own. Whoever deletes a knowledge base, or packs a workflow
 * for another device, asks here.
 */

import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

/** The ids `node` names. An expression names one only once the step runs. */
export function knowledgeBasesOfStep(node: WorkflowNode): string[] {
  const ids = (node.data?.params as Record<string, unknown> | undefined)?.knowledgeBaseIds
  if (!Array.isArray(ids)) return []
  return ids.filter((id): id is string => typeof id === "string" && !!id && !id.includes("{{"))
}

export function readsKnowledgeBase(workflow: VisualWorkflow, knowledgeBaseId: string): boolean {
  return (workflow.nodes ?? []).some((node) => knowledgeBasesOfStep(node).includes(knowledgeBaseId))
}

/** The steps of `workflow` without `knowledgeBaseId`, and without the revision pinned for it. */
export function withoutKnowledgeBase(
  workflow: VisualWorkflow,
  knowledgeBaseId: string
): WorkflowNode[] {
  return workflow.nodes.map((node) => {
    if (!knowledgeBasesOfStep(node).includes(knowledgeBaseId)) return node
    const { knowledgeBaseIds, revisionBindings, ...rest } = node.data.params as {
      knowledgeBaseIds: unknown[]
      revisionBindings?: Record<string, unknown>
    }
    const { [knowledgeBaseId]: _gone, ...bindings } = revisionBindings ?? {}
    const params = {
      ...rest,
      knowledgeBaseIds: knowledgeBaseIds.filter((id) => id !== knowledgeBaseId),
      ...(Object.keys(bindings).length > 0 ? { revisionBindings: bindings } : {}),
    }
    return { ...node, data: { ...node.data, params } }
  })
}
