import { test } from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  buildGenAiEvalRecord,
  compareAbEvalRuns,
  percentile,
  renderAbEvalMarkdown,
  runAbEvalFromJsonl,
} from "./agent-ab-eval.mjs"

function sampleRun(overrides = {}) {
  return {
    taskId: "task-1",
    runIndex: 0,
    variant: "baseline",
    runtime: "ai-sdk",
    model: "claude-sonnet-4-6",
    repoCommit: "abc123456789",
    cacheState: "warm",
    artifactPassed: true,
    durationMs: 1000,
    modelSteps: 4,
    toolCalls: 6,
    transportAttempts: 4,
    approvalWaitMs: 120,
    resultBytes: 8000,
    inputTokens: 12000,
    outputTokens: 800,
    cacheReadTokens: 9000,
    cacheWriteTokens: 1000,
    ...overrides,
  }
}

test("percentile computes deterministic p50 and p95", () => {
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30)
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 48)
  assert.equal(percentile([42], 95), 42)
  assert.equal(percentile([], 50), 0)
})

test("buildGenAiEvalRecord maps runs to OpenTelemetry GenAI metric names and separates outcome", () => {
  const rec = buildGenAiEvalRecord(sampleRun())
  assert.equal(rec.outcome.artifactPassed, true)
  assert.equal(rec.metrics["gen_ai.client.operation.duration"], 1000)
  assert.equal(rec.metrics["gen_ai.agent.steps"], 4)
  assert.equal(rec.metrics["gen_ai.tool.call.count"], 6)
  assert.equal(rec.metrics["gen_ai.transport.attempts"], 4)
  assert.equal(rec.metrics["gen_ai.tool.approval.wait_ms"], 120)
  assert.equal(rec.metrics["gen_ai.tool.result.bytes"], 8000)
  assert.equal(rec.metrics["gen_ai.client.token.usage"].total, 12800)
  assert.throws(() => buildGenAiEvalRecord(sampleRun({ cacheState: "lukewarm" })), /cacheState/)
  assert.throws(() => buildGenAiEvalRecord(sampleRun({ durationMs: -1 })), /durationMs/)
})

test("correctness gate rejects a faster candidate that regresses artifact pass rate", () => {
  const report = compareAbEvalRuns([
    sampleRun({ taskId: "t1", variant: "baseline", artifactPassed: true, durationMs: 2000 }),
    sampleRun({ taskId: "t2", variant: "baseline", artifactPassed: true, durationMs: 2000 }),
    sampleRun({ taskId: "t1", variant: "candidate", artifactPassed: true, durationMs: 800 }),
    sampleRun({
      taskId: "t2",
      variant: "candidate",
      artifactPassed: false,
      durationMs: 800,
      failureReason: "unit test failed",
    }),
  ])
  assert.equal(report.overallAccepted, false)
  assert.equal(report.cohorts[0].verdict, "rejected")
  assert.equal(report.cohorts[0].rejectionReason, "artifact_pass_rate_regression")
  assert.equal(report.cohorts[0].correctness.baselinePassRate, 1)
  assert.equal(report.cohorts[0].correctness.candidatePassRate, 0.5)
  assert.equal(report.cohorts[0].deltas.durationP50Pct, -60)
})

test("separates cohorts by runtime, model, commit, and cold/warm cache and filters to matched tasks", () => {
  const report = compareAbEvalRuns([
    sampleRun({
      taskId: "t1",
      variant: "baseline",
      cacheState: "cold",
      durationMs: 3000,
      modelSteps: 6,
      resultBytes: 10000,
    }),
    sampleRun({
      taskId: "t1",
      variant: "candidate",
      cacheState: "cold",
      durationMs: 2100,
      modelSteps: 4,
      resultBytes: 5000,
    }),
    sampleRun({ taskId: "only-cand", variant: "candidate", cacheState: "cold", durationMs: 100 }),
    sampleRun({
      taskId: "t1",
      variant: "baseline",
      cacheState: "warm",
      runtime: "claude-agent-sdk",
      durationMs: 1500,
    }),
    sampleRun({
      taskId: "t1",
      variant: "candidate",
      cacheState: "warm",
      runtime: "claude-agent-sdk",
      durationMs: 1200,
    }),
  ])
  assert.equal(report.cohortCount, 2)
  assert.equal(report.overallAccepted, true)
  const cold = report.cohorts.find((c) => c.cohort.cacheState === "cold")
  assert.ok(cold)
  assert.equal(cold.matchedTaskCount, 1)
  assert.deepEqual(cold.unmatchedCandidateTasks, ["only-cand"])
  assert.equal(cold.deltas.durationP50Pct, -30)
  assert.equal(cold.deltas.resultBytesMeanPct, -50)

  const md = renderAbEvalMarkdown(report)
  assert.match(md, /Agent A\/B Evaluation Report/)
  assert.match(md, /ai-sdk/)
  assert.match(md, /claude-agent-sdk/)
  assert.match(md, /100\.0% → 100\.0%/)
})

test("runAbEvalFromJsonl reads JSONL files end to end", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "ab-eval-"))
  const file = path.join(dir, "runs.jsonl")
  try {
    await fsp.writeFile(
      file,
      [
        JSON.stringify(sampleRun({ taskId: "t1", variant: "baseline", durationMs: 1000 })),
        JSON.stringify(sampleRun({ taskId: "t1", variant: "candidate", durationMs: 750 })),
      ].join("\n") + "\n"
    )
    const report = await runAbEvalFromJsonl(file)
    assert.equal(report.overallAccepted, true)
    assert.equal(report.cohorts[0].deltas.durationP50Pct, -25)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("extra easy runs cannot reverse a task-balanced regression", () => {
  const runs = []
  for (const variant of ["baseline", "candidate"]) {
    runs.push(sampleRun({ taskId: "easy", variant }))
    for (const runIndex of [0, 1]) {
      runs.push(
        sampleRun({
          taskId: "hard",
          runIndex,
          variant,
          artifactPassed: variant === "baseline" && runIndex === 0,
        })
      )
    }
  }
  for (let runIndex = 1; runIndex <= 8; runIndex++)
    runs.push(sampleRun({ taskId: "easy", runIndex, variant: "candidate" }))
  const [c] = compareAbEvalRuns(runs).cohorts
  assert.equal(c.verdict, "rejected")
  assert.equal(c.correctness.baselinePassRate, 0.75)
  assert.equal(c.correctness.candidatePassRate, 0.5)
  assert.equal(c.unpairedCandidateRuns, 8)
})
