// The workflow module's implementation of the `remote-workflow-tools` port
// (`types/modules/ports/remote-workflow-tools.ts`, ADR-0250 §14).

import { createRemoteWorkflowEditor } from "@/lib/plugin/api/workflow-author-api"
import type {
  RemoteWorkflowToolCall,
  RemoteWorkflowToolsPort,
} from "@/types/modules/ports/remote-workflow-tools"

type Editor = Awaited<ReturnType<typeof createRemoteWorkflowEditor>>

function readGraph(workflowId: string, state: ReturnType<Editor["getState"]>) {
  const { id, name, description, tags } = state.baseWorkflow
  return {
    ok: true,
    workflowId,
    envelope: { id, name, description, tags },
    viewport: state.viewport,
    nodes: state.nodes.map(({ id, position, data }) => ({
      id,
      position,
      kind: data.kind,
      label: data.label,
      params: data.params,
      disabled: data.disabled,
      notes: data.notes,
      authoredBy: data.authoredBy,
    })),
    edges: state.toWorkflow().edges,
  }
}

async function draftOf(
  call: Exclude<RemoteWorkflowToolCall, { tool: "wf_read_graph" }>,
  state: ReturnType<Editor["getState"]>
): Promise<{ summary: string; ops: readonly unknown[] }> {
  if (call.tool === "wf_propose_batch") return call
  const { materializeCopilotTemplate } = await import("../copilot-templates")
  const { templateToProposalOps } = await import("@cognia/plugin-sdk/api/workflow-editor")
  const result = materializeCopilotTemplate(call.templateId, call.slots ?? {})
  if (!result.ok) throw new Error("Invalid workflow template")
  const { ops } = templateToProposalOps(
    result.workflow,
    {
      nodeIds: new Set(state.nodes.map((n) => n.id)),
      edgeIds: new Set(state.edges.map((e) => e.id)),
    },
    () => crypto.randomUUID().slice(0, 8)
  )
  return { summary: call.summary ?? call.templateId, ops }
}

export const port: RemoteWorkflowToolsPort = {
  async run(call) {
    const { workflowId } = call
    const state = (await createRemoteWorkflowEditor(workflowId, call.content)).getState()
    call.assertLive()
    if (call.tool === "wf_read_graph") return readGraph(workflowId, state)

    const { workflowEditorRevision } = await import("../editor/editor-revision")
    const { coerceProposalOp } = await import("../editor/proposal-schema")
    const { useProposalStore } = await import("../editor/proposal-store")
    const baseRevision = workflowEditorRevision(state)
    const draft = await draftOf(call, state)
    const ops = draft.ops.map((op, i) => {
      const parsed = coerceProposalOp(op, i)
      if (typeof parsed === "string") throw new Error("Invalid workflow operation")
      return parsed
    })
    const validation = state.applyProposalOps(ops, baseRevision)
    if (
      !ops.length ||
      validation.stale ||
      validation.firstError ||
      validation.applied !== ops.length
    )
      throw new Error("Invalid remote proposal")
    await call.recheck()
    call.assertLive()
    const proposalId = crypto.randomUUID()
    useProposalStore.getState().openProposal(call.proposalKey, {
      proposalId,
      workflowId,
      summary: draft.summary,
      ops,
      baseRevision,
    })
    return { ok: true, workflowId, proposalId, baseRevision, opCount: ops.length }
  },
}
