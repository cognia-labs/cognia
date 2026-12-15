#!/usr/bin/env node
// Matched-task A/B Agent evaluation & OpenTelemetry GenAI metric aggregator.
//
// Enforces two core discipline rules:
//   1. Separate correctness (final artifact pass rate) from performance/cost:
//      a candidate that regresses artifact pass rate is rejected regardless of
//      speedup.
//   2. Separate cohorts by `(runtime, model, repoCommit, cacheState)` so
//      different runtimes, models, repo versions, or cold/warm caches are
//      never conflated.
//
// Metric names align with OpenTelemetry GenAI semantic conventions:
//   - gen_ai.client.operation.duration (wall ms)
//   - gen_ai.client.token.usage (input / output / cache_read / cache_write)
//   - gen_ai.agent.steps, gen_ai.tool.call.count, gen_ai.transport.attempts
//   - gen_ai.tool.approval.wait_ms, gen_ai.tool.result.bytes

import fsp from "node:fs/promises"
import { pathToFileURL } from "node:url"

export const VALID_VARIANTS = new Set(["baseline", "candidate"])
export const VALID_CACHE_STATES = new Set(["cold", "warm"])

function nonNegNumber(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`invalid eval metric "${field}": expected non-negative finite number`)
  }
  return value
}

function nonEmptyString(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`invalid eval field "${field}": expected non-empty string`)
  }
  return value.trim()
}

/**
 * Validate and normalize one Agent evaluation run into a canonical record
 * carrying separate correctness outcome and OpenTelemetry GenAI metrics.
 */
export function buildGenAiEvalRecord(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("eval record must be an object")
  }
  const variant = nonEmptyString(raw.variant, "variant")
  if (!VALID_VARIANTS.has(variant)) {
    throw new Error(`invalid variant "${variant}": expected "baseline" or "candidate"`)
  }
  const cacheState = nonEmptyString(raw.cacheState, "cacheState")
  if (!VALID_CACHE_STATES.has(cacheState)) {
    throw new Error(`invalid cacheState "${cacheState}": expected "cold" or "warm"`)
  }
  if (typeof raw.artifactPassed !== "boolean") {
    throw new Error('invalid eval field "artifactPassed": expected boolean')
  }

  const inputTokens = nonNegNumber(raw.inputTokens ?? 0, "inputTokens")
  const outputTokens = nonNegNumber(raw.outputTokens ?? 0, "outputTokens")
  const cacheReadTokens = nonNegNumber(raw.cacheReadTokens ?? 0, "cacheReadTokens")
  const cacheWriteTokens = nonNegNumber(raw.cacheWriteTokens ?? 0, "cacheWriteTokens")

  return {
    taskId: nonEmptyString(raw.taskId, "taskId"),
    runIndex: nonNegNumber(raw.runIndex ?? 0, "runIndex"),
    variant,
    runtime: nonEmptyString(raw.runtime, "runtime"),
    model: nonEmptyString(raw.model, "model"),
    repoCommit: nonEmptyString(raw.repoCommit, "repoCommit"),
    cacheState,
    // Correctness outcome (evaluated BEFORE performance).
    outcome: {
      artifactPassed: raw.artifactPassed,
      checksPassed: nonNegNumber(raw.checksPassed ?? (raw.artifactPassed ? 1 : 0), "checksPassed"),
      checksTotal: nonNegNumber(raw.checksTotal ?? 1, "checksTotal"),
      ...(typeof raw.failureReason === "string" && raw.failureReason
        ? { failureReason: raw.failureReason }
        : {}),
    },
    // Performance & cost metrics aligned with OpenTelemetry GenAI conventions.
    metrics: {
      "gen_ai.client.operation.duration": nonNegNumber(raw.durationMs, "durationMs"),
      "gen_ai.agent.steps": nonNegNumber(raw.modelSteps, "modelSteps"),
      "gen_ai.tool.call.count": nonNegNumber(raw.toolCalls ?? 0, "toolCalls"),
      "gen_ai.transport.attempts": nonNegNumber(
        raw.transportAttempts ?? raw.modelSteps,
        "transportAttempts"
      ),
      "gen_ai.tool.approval.wait_ms": nonNegNumber(raw.approvalWaitMs ?? 0, "approvalWaitMs"),
      "gen_ai.tool.result.bytes": nonNegNumber(raw.resultBytes ?? 0, "resultBytes"),
      "gen_ai.client.token.usage": {
        input: inputTokens,
        output: outputTokens,
        cacheRead: cacheReadTokens,
        cacheWrite: cacheWriteTokens,
        total: inputTokens + outputTokens,
      },
    },
  }
}

/** Compute linear-interpolated percentile `p` in [0, 100] for a numeric sample. */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]
  const rank = (p / 100) * (sorted.length - 1)
  const low = Math.floor(rank)
  const high = Math.ceil(rank)
  if (low === high) return sorted[low]
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low)
}

function mean(values) {
  if (!values.length) return 0
  return values.reduce((sum, v) => sum + v, 0) / values.length
}

function summarizeSeries(values) {
  return {
    p50: Number(percentile(values, 50).toFixed(2)),
    p95: Number(percentile(values, 95).toFixed(2)),
    mean: Number(mean(values).toFixed(2)),
  }
}

function deltaPct(baseVal, candVal) {
  if (baseVal === 0) return candVal === 0 ? 0 : null
  return Number((((candVal - baseVal) / baseVal) * 100).toFixed(2))
}

// Pair by repetition first. A task contributes one vote regardless of how
// many matching repetitions it has. Resource quantiles still describe runs.
function indexRuns(records) {
  const index = new Map()
  for (const row of records) {
    const key = JSON.stringify([row.taskId, row.runIndex])
    if (index.has(key)) throw new Error(`duplicate run for ${key} in ${row.variant}`)
    index.set(key, row)
  }
  return index
}
function summarizeArm(records) {
  const tasks = new Map()
  for (const record of records) {
    const scores = tasks.get(record.taskId) ?? []
    scores.push(Number(record.outcome.artifactPassed))
    tasks.set(record.taskId, scores)
  }
  const passed = records.filter((r) => r.outcome.artifactPassed).length
  const total = records.length
  return {
    runs: total,
    passed,
    artifactPassRate: mean([...tasks.values()].map(mean)),
    durationMs: summarizeSeries(records.map((r) => r.metrics["gen_ai.client.operation.duration"])),
    modelSteps: summarizeSeries(records.map((r) => r.metrics["gen_ai.agent.steps"])),
    toolCalls: summarizeSeries(records.map((r) => r.metrics["gen_ai.tool.call.count"])),
    transportAttempts: summarizeSeries(records.map((r) => r.metrics["gen_ai.transport.attempts"])),
    approvalWaitMs: summarizeSeries(records.map((r) => r.metrics["gen_ai.tool.approval.wait_ms"])),
    resultBytes: summarizeSeries(records.map((r) => r.metrics["gen_ai.tool.result.bytes"])),
    totalTokens: summarizeSeries(records.map((r) => r.metrics["gen_ai.client.token.usage"].total)),
    cacheReadTokens: summarizeSeries(
      records.map((r) => r.metrics["gen_ai.client.token.usage"].cacheRead)
    ),
  }
}

/**
 * Group normalized records by `(runtime, model, repoCommit, cacheState)` and
 * compute matched-task A/B comparisons with a correctness-first gate.
 */
export function compareAbEvalRuns(rawRecords, options = {}) {
  const minPassRateDelta = options.minPassRateDelta ?? 0
  const normalized = rawRecords.map((r) =>
    r && r.outcome && r.metrics ? r : buildGenAiEvalRecord(r)
  )

  const byCohort = new Map()
  for (const record of normalized) {
    const key = [record.runtime, record.model, record.repoCommit, record.cacheState].join("|")
    let bucket = byCohort.get(key)
    if (!bucket) {
      bucket = {
        cohort: {
          runtime: record.runtime,
          model: record.model,
          repoCommit: record.repoCommit,
          cacheState: record.cacheState,
        },
        baseline: [],
        candidate: [],
      }
      byCohort.set(key, bucket)
    }
    bucket[record.variant].push(record)
  }

  const cohorts = []
  for (const bucket of byCohort.values()) {
    const baseTasks = new Set(bucket.baseline.map((r) => r.taskId))
    const candTasks = new Set(bucket.candidate.map((r) => r.taskId))
    const base = indexRuns(bucket.baseline)
    const cand = indexRuns(bucket.candidate)
    const pairs = [...base.keys()].filter((key) => cand.has(key))
    const matchedBaseline = pairs.map((key) => base.get(key))
    const matchedCandidate = pairs.map((key) => cand.get(key))
    const matchedTasks = new Set(matchedBaseline.map((row) => row.taskId))
    const unmatchedBaselineTasks = [...baseTasks].filter((id) => !candTasks.has(id)).sort()
    const unmatchedCandidateTasks = [...candTasks].filter((id) => !baseTasks.has(id)).sort()

    const baseline = summarizeArm(matchedBaseline)
    const candidate = summarizeArm(matchedCandidate)
    const deltaPassRate = Number(
      (candidate.artifactPassRate - baseline.artifactPassRate).toFixed(4)
    )

    let verdict = "accepted"
    let rejectionReason = null
    if (matchedTasks.size === 0) {
      verdict = "inconclusive"
      rejectionReason = "no_matched_tasks"
    } else if (candidate.artifactPassRate - baseline.artifactPassRate < minPassRateDelta) {
      verdict = "rejected"
      rejectionReason = "artifact_pass_rate_regression"
    }

    cohorts.push({
      cohort: bucket.cohort,
      matchedTaskCount: matchedTasks.size,
      matchedRuns: pairs.length,
      unpairedBaselineRuns: base.size - pairs.length,
      unpairedCandidateRuns: cand.size - pairs.length,
      unmatchedBaselineTasks,
      unmatchedCandidateTasks,
      verdict,
      rejectionReason,
      correctness: {
        baselinePassRate: baseline.artifactPassRate,
        candidatePassRate: candidate.artifactPassRate,
        deltaPassRate,
      },
      baseline,
      candidate,
      deltas: {
        durationP50Pct: deltaPct(baseline.durationMs.p50, candidate.durationMs.p50),
        durationP95Pct: deltaPct(baseline.durationMs.p95, candidate.durationMs.p95),
        modelStepsMeanPct: deltaPct(baseline.modelSteps.mean, candidate.modelSteps.mean),
        toolCallsMeanPct: deltaPct(baseline.toolCalls.mean, candidate.toolCalls.mean),
        transportAttemptsMeanPct: deltaPct(
          baseline.transportAttempts.mean,
          candidate.transportAttempts.mean
        ),
        approvalWaitMeanPct: deltaPct(baseline.approvalWaitMs.mean, candidate.approvalWaitMs.mean),
        resultBytesMeanPct: deltaPct(baseline.resultBytes.mean, candidate.resultBytes.mean),
        totalTokensMeanPct: deltaPct(baseline.totalTokens.mean, candidate.totalTokens.mean),
      },
    })
  }

  return {
    schema: "cognia/agent-ab-eval/v1",
    cohortCount: cohorts.length,
    overallAccepted: cohorts.length > 0 && cohorts.every((c) => c.verdict === "accepted"),
    cohorts,
  }
}

function fmtPct(v) {
  if (v === null || v === undefined) return "n/a"
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`
}

/** Render a concise Markdown A/B report separating correctness from performance. */
export function renderAbEvalMarkdown(report) {
  const lines = [
    "# Agent A/B Evaluation Report",
    "",
    "Pass rates weight tasks equally after matching run indices. Cost and latency summarize the paired runs.",
    "",
    "| Runtime | Model | Commit | Cache | Tasks | Verdict | Pass Rate (B→C) | Duration p50 (Δ%) | Duration p95 (Δ%) | Steps (Δ%) | Approval ms (B→C) | Result Bytes (Δ%) | Tokens (Δ%) |",
    "| --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  for (const c of report.cohorts) {
    const passStr = `${(c.correctness.baselinePassRate * 100).toFixed(1)}% → ${(c.correctness.candidatePassRate * 100).toFixed(1)}%`
    const verdictStr = c.rejectionReason ? `${c.verdict} (${c.rejectionReason})` : c.verdict
    lines.push(
      `| ${c.cohort.runtime} | ${c.cohort.model} | \`${c.cohort.repoCommit.slice(0, 8)}\` | ${c.cohort.cacheState} | ${c.matchedTaskCount} (unpaired runs B/C ${c.unpairedBaselineRuns}/${c.unpairedCandidateRuns}) | ${verdictStr} | ${passStr} | ${c.baseline.durationMs.p50}→${c.candidate.durationMs.p50} (${fmtPct(c.deltas.durationP50Pct)}) | ${c.baseline.durationMs.p95}→${c.candidate.durationMs.p95} (${fmtPct(c.deltas.durationP95Pct)}) | ${c.baseline.modelSteps.mean}→${c.candidate.modelSteps.mean} (${fmtPct(c.deltas.modelStepsMeanPct)}) | ${c.baseline.approvalWaitMs.mean}→${c.candidate.approvalWaitMs.mean} | ${fmtPct(c.deltas.resultBytesMeanPct)} | ${fmtPct(c.deltas.totalTokensMeanPct)} |`
    )
  }
  return lines.join("\n")
}

/** Parse JSONL evaluation records from disk and produce a comparison report. */
export async function runAbEvalFromJsonl(filePath, options = {}) {
  const raw = await fsp.readFile(filePath, "utf-8")
  const records = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  return compareAbEvalRuns(records, options)
}

async function main(argv) {
  let inputPath = null
  let format = "markdown"
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input" && argv[i + 1]) inputPath = argv[++i]
    else if (argv[i] === "--format" && argv[i + 1]) format = argv[++i]
  }
  if (!inputPath) {
    process.stderr.write("Usage: agent-ab-eval.mjs --input <runs.jsonl> [--format markdown|json]\n")
    process.exitCode = 2
    return
  }
  const report = await runAbEvalFromJsonl(inputPath)
  process.stdout.write(
    format === "json" ? `${JSON.stringify(report, null, 2)}\n` : `${renderAbEvalMarkdown(report)}\n`
  )
  if (!report.overallAccepted) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2))
}
