import { topoSort } from "@/lib/workflow/runtime/topo-sort"
import {
  generateBenchmarkWorkflow,
  runWorkflowEditorBenchmark,
  summarizeSamples,
} from "./perf-benchmark"

describe("workflow editor perf benchmark harness (Gap 5)", () => {
  it("generates acyclic sparse and dense benchmark graphs with expected edge density", () => {
    const sparse = generateBenchmarkWorkflow({ nodeCount: 100, topology: "sparse" })
    const dense = generateBenchmarkWorkflow({ nodeCount: 100, topology: "dense" })

    expect(sparse.nodes).toHaveLength(100)
    expect(sparse.edges).toHaveLength(90)
    expect(dense.nodes).toHaveLength(100)
    expect(dense.edges.length).toBeGreaterThan(220)

    // Both graphs must remain strictly acyclic (valid DAGs for ELK & orchestrator).
    expect(topoSort(sparse).backEdges).toHaveLength(0)
    expect(topoSort(dense).backEdges).toHaveLength(0)
  })

  it("computes median, p95, and max accurately", () => {
    expect(summarizeSamples([10, 40, 20, 30, 100])).toEqual({
      medianMs: 30,
      p95Ms: 100,
      maxMs: 100,
      samplesMs: [10, 40, 20, 30, 100],
    })
  })

  it("runs all 6 editor benchmark operations cleanly on a dense graph", async () => {
    const report = await runWorkflowEditorBenchmark({
      nodeCount: 40,
      topology: "dense",
      warmup: 0,
      samples: 2,
    })

    expect(report.nodeCount).toBe(40)
    expect(report.edgeCount).toBeGreaterThan(70)
    expect(report.metrics.firstOpen.medianMs).toBeGreaterThanOrEqual(0)
    expect(report.metrics.selectionAndInspector.medianMs).toBeGreaterThanOrEqual(0)
    expect(report.metrics.drag60Frames.medianMs).toBeGreaterThanOrEqual(0)
    expect(report.metrics.viewportZoom.medianMs).toBeGreaterThanOrEqual(0)
    expect(report.metrics.autoLayout.medianMs).toBeGreaterThanOrEqual(0)
    expect(report.metrics.runEventUpdate.medianMs).toBeGreaterThanOrEqual(0)
  })
})
