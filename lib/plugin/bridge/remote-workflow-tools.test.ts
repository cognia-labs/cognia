import { workflowManifest, runWorkspaceTool, workflowPermissionTool } from "./remote-workflow-tools"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import { useProposalStore } from "@/lib/workflow/editor/proposal-store"

const graph = JSON.stringify({
  id: "test",
  name: "Graph",
  createdAt: 1,
  updatedAt: 1,
  edges: [],
  nodes: [
    {
      id: "entry",
      type: "trigger.manual",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "Original", params: {}, disabled: false },
    },
  ],
})
function setup(propose: boolean) {
  const names = ["wf_read_graph", ...(propose ? ["wf_propose_batch", "wf_apply_template"] : [])]
  return {
    providerId: "local-provider",
    proposalKey: "private",
    propose,
    workflowId: "test",
    read: jest.fn(async () => graph),
    check: jest.fn(async () => {}),
    assertLive: jest.fn(),
    tools: names.map((n) => "mcp__cognia-plugin-tools__" + n),
  }
}
const draft = {
  summary: "Rename",
  ops: [{ type: "configure_node", nodeId: "entry", patch: { label: "Proposed" } }],
}
afterEach(() => {
  useProposalStore.getState().clearProposalsFor("private")
  __resetPortsForTesting()
})

it("stages against a fresh private editor without a registered plugin tool or local canvas", async () => {
  const lease = setup(true)
  expect(workflowManifest(lease).map((t) => t.pluginId)).toEqual(Array(3).fill("local-provider"))
  const result = await runWorkspaceTool(lease, "wf_propose_batch", draft, "run")
  expect(lease.read).toHaveBeenCalledWith("run", "test", undefined)
  expect(useProposalStore.getState().entries.private?.open).toMatchObject({
    ...draft,
    workflowId: "private",
    proposalId: result.proposalId,
  })
  expect(useProposalStore.getState().entries.test).toBeUndefined()
  expect(await runWorkspaceTool(lease, "wf_read_graph", {}, "run")).toMatchObject({
    nodes: [{ id: "entry", label: "Original" }],
  })
})
it("denies identity overrides, proposals on read-only sessions and direct mutation before reading", async () => {
  const lease = setup(false)
  expect(workflowManifest(lease).map((t) => t.name)).toEqual(["wf_read_graph"])
  for (const name of ["wf_propose_batch", "wf_apply_template", "wf_configure_node"])
    await expect(runWorkspaceTool(lease, name, draft, "run")).rejects.toThrow()
  for (const args of [{ workflowId: "other" }, { root: "/tmp" }, { runId: "forged" }])
    await expect(runWorkspaceTool(lease, "wf_read_graph", args, "run")).rejects.toThrow()
  await expect(runWorkspaceTool(lease, "wf_read_graph", {})).rejects.toThrow()
  expect(lease.read).not.toHaveBeenCalled()
})
it("refuses invalid, partial and revoked proposals without opening any review", async () => {
  const lease = setup(true)
  for (const op of [{ type: "unknown" }, { ...draft.ops[0], nodeId: "missing" }]) {
    await expect(
      runWorkspaceTool(lease, "wf_propose_batch", { ...draft, ops: [...draft.ops, op] }, "run")
    ).rejects.toThrow()
  }
  lease.check.mockRejectedValueOnce(new Error("revoked"))
  await expect(runWorkspaceTool(lease, "wf_propose_batch", draft, "run")).rejects.toThrow("revoked")
  expect(useProposalStore.getState().entries.private).toBeUndefined()
})
it("converts a template to staged operations only", async () => {
  const lease = setup(true)
  const result = await runWorkspaceTool(
    lease,
    "wf_apply_template",
    {
      templateId: "webhook-ai-connector",
      slots: { webhookPath: "test", adapterId: "example", conversationKey: "test" },
    },
    "run"
  )
  expect(result.opCount).toBeGreaterThan(0)
  expect(useProposalStore.getState().entries.private?.open?.ops.length).toEqual(result.opCount)
})

it("verifies exact tool names, workflow targets and argument schemas before a permission ask", () => {
  const read = "mcp__cognia-plugin-tools__wf_read_graph"
  const write = "mcp__cognia-plugin-tools__wf_propose_batch"
  expect(workflowPermissionTool(setup(false), read, { workflowId: "test" })).toBe("wf_read_graph")
  for (const invalid of [{ workflowId: "other" }, { root: "unknown" }, { sessionId: "foreign" }])
    expect(workflowPermissionTool(setup(false), read, invalid)).toBeUndefined()
  expect(workflowPermissionTool(setup(true), "wf_read_graph", {})).toBeUndefined()
  expect(workflowPermissionTool(setup(false), write, draft)).toBeUndefined()
  expect(workflowPermissionTool(setup(true), write, {})).toBeUndefined()
  expect(workflowPermissionTool(setup(true), write, draft)).toBe("wf_propose_batch")
})

it("refuses the call before reading when no module provides the graph half", async () => {
  const lease = setup(false)
  __setPortForTesting("remote-workflow-tools", null)
  await expect(runWorkspaceTool(lease, "wf_read_graph", {}, "run")).rejects.toThrow("not available")
  expect(lease.read).not.toHaveBeenCalled()
})
