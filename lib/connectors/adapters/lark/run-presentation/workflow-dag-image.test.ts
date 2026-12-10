import {
  computeWorkflowLayers,
  rasterizeWorkflowDagSvgToPngDataUrl,
  renderWorkflowDagSvg,
  type WorkflowGraph,
} from "./workflow-dag-image"

const diamondGraph: WorkflowGraph = {
  workflowId: "wf-release",
  sourceRunId: "run-42",
  nodes: [
    { id: "n1", title: "拉取变更集", status: "completed", startedAt: 0, completedAt: 3_200 },
    { id: "n2", title: "静态类型检查", status: "completed", startedAt: 3_200, completedAt: 17_700 },
    { id: "n3", title: "安全扫描 <at id=all>", status: "in_progress", startedAt: 3_200 },
    { id: "n4", title: "生成发布摘要", status: "pending" },
  ],
  edges: [
    { source: "n1", target: "n2" },
    { source: "n1", target: "n3" },
    { source: "n2", target: "n4" },
    { source: "n3", target: "n4" },
  ],
}

describe("workflow-dag-image", () => {
  it("partitions a diamond workflow into 3 topological layers with parallel fan-out", () => {
    const layers = computeWorkflowLayers(diamondGraph.nodes, diamondGraph.edges)
    expect(layers.map((layer) => layer.map((node) => node.id))).toEqual([
      ["n1"],
      ["n2", "n3"],
      ["n4"],
    ])
  })

  it("renders a valid XML-escaped horizontal DAG SVG with stage headers, edges, and legend", () => {
    const rendered = renderWorkflowDagSvg(diamondGraph, "zh-CN")
    expect(rendered.nodeCount).toBe(4)
    expect(rendered.edgeCount).toBe(4)
    expect(rendered.layerCount).toBe(3)
    expect(rendered.width).toBeGreaterThanOrEqual(460)
    expect(rendered.height).toBeGreaterThan(150)
    expect(rendered.svg).toContain("<svg ")
    expect(rendered.svg).toContain("阶段 1")
    expect(rendered.svg).toContain("阶段 2 · 并行 2")
    expect(rendered.svg).toContain("阶段 3")
    expect(rendered.svg).toContain("拉取变更集")
    expect(rendered.svg).toContain("4 节点 · 4 连线")
    // Untrusted `<at>` tags are neutralized and XML-escaped.
    expect(rendered.svg).not.toContain("<at ")
  })

  it("handles cyclic or disconnected graphs safely without dropping nodes", () => {
    const cyclic: WorkflowGraph = {
      workflowId: "wf-cycle",
      sourceRunId: "run-cycle",
      nodes: [
        { id: "a", title: "Step A", status: "failed" },
        { id: "b", title: "Step B", status: "blocked" },
      ],
      edges: [
        { source: "a", target: "b" },
        { source: "b", target: "a" },
      ],
    }
    const rendered = renderWorkflowDagSvg(cyclic, "en-US")
    expect(rendered.nodeCount).toBe(2)
    expect(rendered.svg).toContain("Step A")
    expect(rendered.svg).toContain("Step B")
    expect(rendered.svg).toContain("arrow-failed")
  })

  it("gracefully returns undefined when DOM canvas is unavailable in Node", async () => {
    const rendered = renderWorkflowDagSvg(diamondGraph, "en-US")
    await expect(
      rasterizeWorkflowDagSvgToPngDataUrl(rendered.svg, rendered.width, rendered.height)
    ).resolves.toBeUndefined()
  })
  it("supports dark palette and shows truncated total count when >16 nodes exist", () => {
    const bigGraph: WorkflowGraph = {
      workflowId: "wf-big",
      sourceRunId: "run-big",
      nodes: Array.from({ length: 18 }, (_, i) => ({
        id: `n${i + 1}`,
        title: `Node ${i + 1}`,
        status: i < 5 ? "completed" : "pending",
      })),
      edges: [],
    }
    const rendered = renderWorkflowDagSvg(bigGraph, "zh-CN", "dark")
    expect(rendered.svg).toContain("#161A22")
    expect(rendered.svg).toContain("显示 16 / 共 18 节点")
  })
})
