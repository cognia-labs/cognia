import { z } from "zod"
import type { remoteWorkflowSession } from "@/lib/task-workspace/remote-workflow"
import type { PluginToolManifestEntry } from "./sidecar-tools-bridge"

type Lease = NonNullable<ReturnType<typeof remoteWorkflowSession>>
const target = z.strictObject({ workflowId: z.string().min(1).optional() })
const summary = z.string().trim().min(1).max(1000)
const batch = target.extend({
  summary,
  ops: z.array(z.record(z.string(), z.unknown())).min(1).max(100),
})
const template = target.extend({
  templateId: z.string().min(1),
  slots: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  summary: summary.optional(),
})
const tools = [
  [
    "wf_read_graph",
    "Read the selected workflow graph, including node ids, labels, parameters and edges.",
    target,
  ],
  [
    "wf_propose_batch",
    "Stage a batch for review only. Each op has a type such as configure_node (nodeId and patch), add_node, remove_node, connect_edge or disconnect_edge.",
    batch,
  ],
  [
    "wf_apply_template",
    "Stage a workflow template for review. Does not write the graph.",
    template,
  ],
] as const

export function workflowManifest(lease: Lease): PluginToolManifestEntry[] {
  const pluginId = lease.providerId
  if (!pluginId) return []
  return tools
    .filter(([name]) => lease.tools.includes("mcp__cognia-plugin-tools__" + name))
    .map(([name, description, schema]) => ({
      pluginId,
      name,
      description,
      jsonSchema: z.toJSONSchema(schema),
    }))
}

export function workflowPermissionTool(lease: Lease, name: string, input: unknown) {
  if (!lease.providerId || !lease.tools.includes(name)) return
  const match = tools.find(([tool]) => name === "mcp__cognia-plugin-tools__" + tool)
  if (!match || (!lease.propose && match[0] !== "wf_read_graph")) return
  const args = match[2].safeParse(input)
  if (
    !args.success ||
    (args.data.workflowId !== undefined && args.data.workflowId !== lease.workflowId)
  )
    return
  return match[0]
}

// The provider supplies bytes. It receives neither tool arguments nor editor access.
export async function runWorkspaceTool(
  lease: Lease,
  name: string,
  args: unknown,
  runId?: string,
  signal?: AbortSignal
) {
  if (
    !runId ||
    !lease.providerId ||
    !tools.some(([tool]) => tool === name) ||
    !lease.tools.includes("mcp__cognia-plugin-tools__" + name) ||
    (!lease.propose && name !== "wf_read_graph")
  )
    throw new Error("Operation outside the remote workflow lease")
  const { workflowId, proposalKey } = lease
  const { workflowId: requested } = tools.find(([tool]) => tool === name)![2].parse(args)
  if (requested !== undefined && requested !== workflowId)
    throw new Error("Workflow target mismatch")
  const content = await lease.read(runId, workflowId, signal)
  const { createRemoteWorkflowEditor } = await import("../api/workflow-author-api")
  const editor = await createRemoteWorkflowEditor(workflowId, content)
  const state = editor.getState()
  lease.assertLive()
  signal?.throwIfAborted()
  if (name === "wf_read_graph") {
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
  const { workflowEditorRevision } = await import("@/lib/workflow/editor/editor-revision")
  const { coerceProposalOp } = await import("@/lib/workflow/editor/proposal-schema")
  const { useProposalStore } = await import("@/lib/workflow/editor/proposal-store")
  const baseRevision = workflowEditorRevision(state)
  let draft
  if (name === "wf_apply_template") {
    const input = template.parse(args)
    const { materializeCopilotTemplate } = await import("@/lib/workflow/copilot-templates")
    const { templateToProposalOps } = await import("@cognia/plugin-sdk/api/workflow-editor")
    const result = materializeCopilotTemplate(input.templateId, input.slots ?? {})
    if (!result.ok) throw new Error("Invalid workflow template")
    const { ops } = templateToProposalOps(
      result.workflow,
      {
        nodeIds: new Set(state.nodes.map((n) => n.id)),
        edgeIds: new Set(state.edges.map((e) => e.id)),
      },
      () => crypto.randomUUID().slice(0, 8)
    )
    draft = { summary: input.summary ?? input.templateId, ops }
  } else draft = batch.parse(args)
  const ops = draft.ops.map((op, i) => {
    const parsed = coerceProposalOp(op, i)
    if (typeof parsed === "string") throw new Error("Invalid workflow operation")
    return parsed
  })
  const validation = state.applyProposalOps(ops, baseRevision)
  if (!ops.length || validation.stale || validation.firstError || validation.applied !== ops.length)
    throw new Error("Invalid remote proposal")
  await lease.check()
  lease.assertLive()
  signal?.throwIfAborted()
  const proposalId = crypto.randomUUID()
  useProposalStore.getState().openProposal(proposalKey, {
    proposalId,
    workflowId,
    summary: draft.summary,
    ops,
    baseRevision,
  })
  return { ok: true, workflowId, proposalId, baseRevision, opCount: ops.length }
}
