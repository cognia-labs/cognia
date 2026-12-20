/**
 * Large-graph & slow-device workflow editor performance benchmark suite (Gap 5).
 *
 * Generates reproducible acyclic sparse and dense workflow graphs (default 500
 * nodes) and measures the core authoring & observability hot paths:
 *   1. First open (store hydration + diagnostics)
 *   2. Node selection + Inspector NDV I/O resolution
 *   3. 60-frame node drag with drag-history coalescing
 *   4. Viewport zoom/pan updates
 *   5. ELK auto-layout on sparse and dense graphs
 *   6. Run event ingestion + last-run node decoration update
 */

import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowRunEventRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { autoLayout } from "./auto-layout"
import { resolveNodeIo } from "./node-io-data"
import { createEditorStore } from "./store"
import { deriveLastRunSummary } from "@/lib/workflow/runtime/last-run-summary"

export type BenchmarkTopology = "sparse" | "dense"

export interface GenerateBenchmarkWorkflowOptions {
  nodeCount: number
  topology: BenchmarkTopology
  id?: string
}

/**
 * Build a deterministic acyclic workflow graph for repeatable performance
 * regression measurements.
 *   - `sparse`: 10 parallel linear chains (matches R02-09 control baseline).
 *   - `dense`: layered DAG with width 20 and 3 forward cross-edges per node
 *     (~3× nodeCount edges, ~1,440 edges at 500 nodes) with zero cycles.
 */
export function generateBenchmarkWorkflow(
  options: GenerateBenchmarkWorkflowOptions
): VisualWorkflow {
  const count = Math.max(2, Math.floor(options.nodeCount))
  const nodes: WorkflowNode[] = []
  const edges: WorkflowEdge[] = []

  if (options.topology === "sparse") {
    const chains = Math.min(10, count)
    for (let i = 0; i < count; i++) {
      const chain = i % chains
      const depth = Math.floor(i / chains)
      const isHead = depth === 0
      nodes.push({
        id: `n_${i}`,
        type: isHead ? "trigger.manual" : i % 3 === 0 ? "ai.prompt" : "flow.set",
        typeVersion: isHead ? 1 : i % 3 === 0 ? 2 : 1,
        position: { x: depth * 280, y: chain * 140 },
        data: {
          label: `Step ${i}`,
          params: isHead
            ? {}
            : i % 3 === 0
              ? { userPrompt: `Process item ${i}` }
              : { key: `k_${i}`, value: `v_${i}` },
        },
      })
      if (depth > 0) {
        const prev = (depth - 1) * chains + chain
        edges.push({ id: `e_${prev}_${i}`, source: `n_${prev}`, target: `n_${i}` })
      }
    }
  } else {
    const width = Math.min(20, Math.max(2, Math.floor(Math.sqrt(count))))
    const layers = Math.ceil(count / width)
    for (let i = 0; i < count; i++) {
      const layer = Math.floor(i / width)
      const col = i % width
      const isHead = layer === 0
      nodes.push({
        id: `n_${i}`,
        type: isHead ? "trigger.manual" : i % 4 === 0 ? "ai.prompt" : "flow.set",
        typeVersion: isHead ? 1 : i % 4 === 0 ? 2 : 1,
        position: { x: layer * 300, y: col * 120 },
        data: {
          label: `Node ${i}`,
          params: isHead
            ? {}
            : i % 4 === 0
              ? { userPrompt: `Analyze ${i}` }
              : { key: `k_${i}`, value: `v_${i}` },
        },
      })
    }
    let edgeSeq = 0
    for (let layer = 0; layer < layers - 1; layer++) {
      const srcStart = layer * width
      const srcEnd = Math.min(count, srcStart + width)
      const dstStart = (layer + 1) * width
      const dstEnd = Math.min(count, dstStart + width)
      const dstLen = dstEnd - dstStart
      if (dstLen <= 0) continue
      for (let s = srcStart; s < srcEnd; s++) {
        const col = s - srcStart
        const targets = new Set<number>([
          dstStart + (col % dstLen),
          dstStart + ((col + 1) % dstLen),
          dstStart + ((col + 3) % dstLen),
        ])
        for (const t of targets) {
          edges.push({ id: `e_${edgeSeq++}`, source: `n_${s}`, target: `n_${t}` })
        }
      }
    }
  }

  return {
    id: options.id ?? `wf_bench_${options.topology}_${count}`,
    schemaVersion: 2,
    name: `Benchmark ${options.topology} (${count})`,
    createdAt: 1,
    updatedAt: 1,
    nodes,
    edges,
    settings: DEFAULT_WORKFLOW_SETTINGS,
  }
}

export interface BenchmarkMetricStats {
  medianMs: number
  p95Ms: number
  maxMs: number
  samplesMs: number[]
}

export function summarizeSamples(samples: readonly number[]): BenchmarkMetricStats {
  if (samples.length === 0) return { medianMs: 0, p95Ms: 0, maxMs: 0, samplesMs: [] }
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const medianMs = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  const p95Idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return {
    medianMs: Number(medianMs.toFixed(2)),
    p95Ms: Number(sorted[p95Idx].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    samplesMs: samples.map((v) => Number(v.toFixed(2))),
  }
}

export async function measureOperationSamples(
  fn: () => void | Promise<void>,
  options: { warmup?: number; samples?: number } = {}
): Promise<BenchmarkMetricStats> {
  const warmup = options.warmup ?? 1
  const samples = options.samples ?? 5
  for (let i = 0; i < warmup; i++) {
    await fn()
  }
  const durations: number[] = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    await fn()
    durations.push(performance.now() - start)
  }
  return summarizeSamples(durations)
}

export interface WorkflowEditorBenchmarkReport {
  nodeCount: number
  edgeCount: number
  topology: BenchmarkTopology
  metrics: {
    firstOpen: BenchmarkMetricStats
    selectionAndInspector: BenchmarkMetricStats
    drag60Frames: BenchmarkMetricStats
    viewportZoom: BenchmarkMetricStats
    autoLayout: BenchmarkMetricStats
    runEventUpdate: BenchmarkMetricStats
  }
}

function syntheticRunEvents(workflow: VisualWorkflow): WorkflowRunEventRow[] {
  const events: WorkflowRunEventRow[] = []
  let seq = 1
  for (let i = 0; i < workflow.nodes.length; i++) {
    const stepId = workflow.nodes[i].id
    const baseTs = 10_000 + i * 20
    events.push({
      id: `ev_s_${i}`,
      runId: "run_bench",
      sequence: seq++,
      ts: baseTs,
      type: "step_started",
      stepId,
    })
    events.push({
      id: `ev_c_${i}`,
      runId: "run_bench",
      sequence: seq++,
      ts: baseTs + 12,
      type: "step_completed",
      stepId,
      payload: { output: { index: i, ok: true } },
    })
  }
  return events
}

/**
 * Run the full headless editor performance suite on a synthetic graph.
 */
export async function runWorkflowEditorBenchmark(options: {
  nodeCount: number
  topology: BenchmarkTopology
  warmup?: number
  samples?: number
}): Promise<WorkflowEditorBenchmarkReport> {
  const workflow = generateBenchmarkWorkflow({
    nodeCount: options.nodeCount,
    topology: options.topology,
  })
  const warmup = options.warmup ?? 1
  const samples = options.samples ?? 4

  const firstOpen = await measureOperationSamples(
    () => {
      const store = createEditorStore(workflow)
      store.getState().recomputeDiagnostics()
    },
    { warmup, samples }
  )

  const store = createEditorStore(workflow)
  const targetNodeId = workflow.nodes[Math.floor(workflow.nodes.length / 2)].id
  const latestOutputs: Record<string, unknown> = {}
  for (const node of workflow.nodes) latestOutputs[node.id] = { ok: true, id: node.id }

  const selectionAndInspector = await measureOperationSamples(
    () => {
      store.getState().setSelectedNodes([targetNodeId])
      const s = store.getState()
      resolveNodeIo({
        nodeId: targetNodeId,
        nodes: s.nodes,
        edges: s.edges,
        latestOutputs,
        pinData: s.baseWorkflow.pinData,
      })
    },
    { warmup, samples }
  )

  const drag60Frames = await measureOperationSamples(
    () => {
      store.getState().beginDragHistory()
      for (let frame = 0; frame < 60; frame++) {
        const cur = store.getState().nodes
        const next = cur.map((node) =>
          node.id === targetNodeId
            ? { ...node, position: { x: node.position.x + 2, y: node.position.y + 1 } }
            : node
        )
        store.getState().setNodes(next)
      }
      store.getState().commitDragHistory()
    },
    { warmup, samples }
  )

  const viewportZoom = await measureOperationSamples(
    () => {
      for (let step = 0; step < 30; step++) {
        store.getState().setViewport({ x: step * 10, y: step * 5, zoom: 0.5 + step * 0.03 })
      }
    },
    { warmup, samples }
  )

  const autoLayoutStats = await measureOperationSamples(
    async () => {
      const s = store.getState()
      const positions = await autoLayout(s.nodes, s.edges)
      if (!positions) throw new Error("ELK autoLayout unavailable in benchmark environment")
    },
    { warmup: Math.min(warmup, 1), samples: Math.min(samples, 3) }
  )

  const events = syntheticRunEvents(workflow)
  const runEventUpdate = await measureOperationSamples(
    () => {
      const summary = deriveLastRunSummary(events)
      store.getState().setLastRunByStepId(summary)
    },
    { warmup, samples }
  )

  return {
    nodeCount: workflow.nodes.length,
    edgeCount: workflow.edges.length,
    topology: options.topology,
    metrics: {
      firstOpen,
      selectionAndInspector,
      drag60Frames,
      viewportZoom,
      autoLayout: autoLayoutStats,
      runEventUpdate,
    },
  }
}
