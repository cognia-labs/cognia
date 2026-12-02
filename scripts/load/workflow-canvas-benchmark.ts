#!/usr/bin/env tsx
/**
 * CLI runner for the 500-node sparse & dense Visual Workflow editor benchmark
 * suite (Gap 5). Outputs both JSON (when `--out=...` is passed, e.g. under
 * `.cache/`) and a concise Markdown summary table to stdout.
 *
 * Usage:
 *   pnpm exec tsx scripts/load/workflow-canvas-benchmark.ts --nodes=500 --out=.cache/workflow-perf.json
 */

import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  runWorkflowEditorBenchmark,
  type BenchmarkTopology,
  type WorkflowEditorBenchmarkReport,
} from "@/lib/workflow/editor/perf-benchmark"

function readFlag(name: string): string | undefined {
  const prefix = `--${name}=`
  const hit = process.argv.find((arg) => arg.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : undefined
}

function formatTable(reports: readonly WorkflowEditorBenchmarkReport[]): string {
  const lines = [
    "| Topology | Nodes | Edges | First Open (p50/p95) | Select+Inspector | Drag 60f | Zoom 30x | Auto-Layout (ELK) | Run Events |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ]
  const cell = (m: { medianMs: number; p95Ms: number }) => `${m.medianMs} / ${m.p95Ms} ms`
  for (const r of reports) {
    lines.push(
      `| ${r.topology} | ${r.nodeCount} | ${r.edgeCount} | ${cell(r.metrics.firstOpen)} | ${cell(r.metrics.selectionAndInspector)} | ${cell(r.metrics.drag60Frames)} | ${cell(r.metrics.viewportZoom)} | ${cell(r.metrics.autoLayout)} | ${cell(r.metrics.runEventUpdate)} |`
    )
  }
  return lines.join("\n")
}

async function main(): Promise<void> {
  const nodeCount = Number(readFlag("nodes") ?? "500")
  const samples = Number(readFlag("samples") ?? "3")
  const outPath = readFlag("out")
  const topologyArg = readFlag("topology")
  const topologies: BenchmarkTopology[] =
    topologyArg === "sparse" || topologyArg === "dense" ? [topologyArg] : ["sparse", "dense"]

  const reports: WorkflowEditorBenchmarkReport[] = []
  for (const topology of topologies) {
    reports.push(
      await runWorkflowEditorBenchmark({
        nodeCount,
        topology,
        warmup: 1,
        samples,
      })
    )
  }

  console.log(formatTable(reports))
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(
      outPath,
      JSON.stringify({ generatedAt: new Date().toISOString(), reports }, null, 2),
      "utf8"
    )
  }
}

void main()
