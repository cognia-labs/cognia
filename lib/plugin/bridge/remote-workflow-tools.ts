import { z } from "zod"

import { loadPort } from "@/lib/modules/ports"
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
  const provider = await loadPort("remote-workflow-tools")
  if (!provider) throw new Error("The workflow module is not available on this host")
  const graph = {
    workflowId,
    proposalKey,
    content: await lease.read(runId, workflowId, signal),
    assertLive: () => {
      lease.assertLive()
      signal?.throwIfAborted()
    },
    recheck: () => lease.check(),
  }
  if (name === "wf_read_graph") return provider.run({ ...graph, tool: name })
  if (name === "wf_apply_template") {
    const { templateId, slots, summary } = template.parse(args)
    return provider.run({ ...graph, tool: name, templateId, slots, summary })
  }
  const { summary: title, ops } = batch.parse(args)
  return provider.run({ ...graph, tool: "wf_propose_batch", summary: title, ops })
}
