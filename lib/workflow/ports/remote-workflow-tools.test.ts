import { useProposalStore } from "../editor/proposal-store"
import { port } from "./remote-workflow-tools"

const content = JSON.stringify({
  id: "wf",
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
const rename = { type: "configure_node", nodeId: "entry", patch: { label: "Renamed" } }

function graph(overrides: { recheck?: () => Promise<void>; assertLive?: () => void } = {}) {
  return {
    workflowId: "wf",
    content,
    proposalKey: "private",
    assertLive: jest.fn(),
    recheck: jest.fn(async () => undefined),
    ...overrides,
  }
}
const open = () => useProposalStore.getState().entries.private?.open

afterEach(() => useProposalStore.getState().clearProposalsFor("private"))

describe("remote-workflow-tools port", () => {
  it("reads the graph without asking again or proposing", async () => {
    const call = graph()
    await expect(port.run({ ...call, tool: "wf_read_graph" })).resolves.toMatchObject({
      ok: true,
      workflowId: "wf",
      nodes: [{ id: "entry", label: "Original" }],
    })
    expect(call.recheck).not.toHaveBeenCalled()
    expect(open()).toBeUndefined()
  })

  it("stages a proposal under the lease's key after asking the Host again", async () => {
    const call = graph()
    const result = await port.run({
      ...call,
      tool: "wf_propose_batch",
      summary: "Rename",
      ops: [rename],
    })
    expect(call.recheck).toHaveBeenCalledTimes(1)
    expect(open()).toMatchObject({ proposalId: result.proposalId, summary: "Rename" })
  })

  it("opens nothing for a refused recheck, a lease that ended, or an invalid operation", async () => {
    const propose = (call: ReturnType<typeof graph>, ops: Record<string, unknown>[] = [rename]) =>
      port.run({ ...call, tool: "wf_propose_batch", summary: "Rename", ops })
    await expect(
      propose(graph({ recheck: () => Promise.reject(new Error("refused")) }))
    ).rejects.toThrow("refused")
    let checks = 0
    const endsBeforeOpening = () => {
      if (++checks > 1) throw new Error("ended")
    }
    await expect(propose(graph({ assertLive: endsBeforeOpening }))).rejects.toThrow("ended")
    await expect(propose(graph(), [{ type: "unknown" }])).rejects.toThrow("Invalid")
    await expect(propose(graph(), [])).rejects.toThrow("Invalid remote proposal")
    expect(open()).toBeUndefined()
  })
})
