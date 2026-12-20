/**
 * Build an A-vs-B (vs-N) comparison from several runs' per-case verdicts.
 *
 * Rows are cases, columns are runs. The first run is the baseline; every other
 * cell carries a pass@1 delta vs the baseline and a `regression` flag (baseline
 * passed, this run failed). Pure — the UI feeds it persisted reports +
 * `evalRunCaseResults` rows.
 */

import { SCORING_VERSION } from "@cognia/eval-core"
import type { EvalReport } from "@cognia/plugin-contract/types/eval/eval"
import type { EvalRunCaseRow } from "@/lib/db/eval-run-cases"
import type {
  ComparisonCell,
  ComparisonRow,
  RunComparison,
} from "@cognia/eval-core/domain/comparison"

function criteriaKey(report: EvalReport) {
  if (report.scoringVersion !== SCORING_VERSION || (report.status && report.status !== "completed"))
    return
  return JSON.stringify([
    report.datasetId,
    report.k,
    [...(report.config?.scorerIds ?? Object.keys(report.scorers))].sort(),
    report.config?.judgeModel,
  ])
}

function compatibleCriteria(a: EvalReport, b: EvalReport) {
  const key = criteriaKey(a)
  return key !== undefined && key === criteriaKey(b)
}

function planKey(report: EvalReport) {
  const criteria = criteriaKey(report)
  if (!criteria || !report.datasetVersionId) return
  const subset = report.config?.subset
  return JSON.stringify([
    criteria,
    report.datasetVersionId,
    subset?.split,
    ...[subset?.caseIds, subset?.capabilities, subset?.failureModes].map((values) =>
      [...new Set(values)].sort()
    ),
  ])
}

export function sameComparisonPlan(a: EvalReport, b: EvalReport) {
  const key = planKey(a)
  return key !== undefined && key === planKey(b)
}

/** Pick the newest comparable run and its nearest older baseline in a single pass. */
export function defaultComparisonRuns(runs: EvalReport[]): string[] {
  const latest = new Map<string, EvalReport>()
  let pair: [EvalReport, EvalReport] | undefined
  for (const run of [...runs].sort((a, b) => a.createdAt - b.createdAt)) {
    const key = planKey(run)
    if (!key || !run.caseCount) continue
    const baseline = latest.get(key)
    if (baseline) pair = [baseline, run]
    latest.set(key, run)
  }
  return pair?.map((run) => run.runId) ?? []
}

function verdictOf(row?: EvalRunCaseRow): ComparisonCell["verdict"] {
  return row ? (row.verdict ?? (row.passAt1 ? "pass" : "fail")) : "missing"
}

export function buildComparison(
  reports: EvalReport[],
  caseResultsByRun: Record<string, EvalRunCaseRow[]>,
  inputs: Record<string, string> = {}
): RunComparison {
  const runIds = reports.map((r) => r.runId)
  if (runIds.length === 0) return { runIds: [], rows: [] }

  // Index each run's rows by caseId for O(1) cell lookup.
  const byRun = new Map<string, Map<string, EvalRunCaseRow>>()
  for (const runId of runIds) {
    const map = new Map<string, EvalRunCaseRow>()
    for (const row of caseResultsByRun[runId] ?? []) map.set(row.caseId, row)
    byRun.set(runId, map)
  }

  // Collect case ids in first-seen order across runs (baseline first).
  const caseIds: string[] = []
  const seen = new Set<string>()
  for (const runId of runIds) {
    for (const row of caseResultsByRun[runId] ?? []) {
      if (!seen.has(row.caseId)) {
        seen.add(row.caseId)
        caseIds.push(row.caseId)
      }
    }
  }

  const baselineId = runIds[0]
  const compatible = reports.map((r) => compatibleCriteria(reports[0], r))
  const identical = reports.map((r) => sameComparisonPlan(reports[0], r))
  const rows: ComparisonRow[] = caseIds.map((caseId) => {
    const baselineRow = byRun.get(baselineId)?.get(caseId)
    const baseline = verdictOf(baselineRow)
    const cells: ComparisonCell[] = runIds.map((runId, index) => {
      const row = byRun.get(runId)?.get(caseId)
      const verdict = verdictOf(row)
      const passAt1 = verdict === "pass"
      const matches =
        row?.caseDigest && baselineRow?.caseDigest
          ? row.caseDigest === baselineRow.caseDigest
          : identical[index]
      const comparable =
        index > 0 &&
        compatible[index] &&
        matches &&
        (baseline === "pass" || baseline === "fail") &&
        (verdict === "pass" || verdict === "fail")
      const cell: ComparisonCell = {
        runId,
        scores: row?.scores ?? {},
        passAt1,
        verdict,
        regression: comparable && baseline === "pass" && verdict === "fail",
      }
      if (comparable) cell.delta = Number(passAt1) - Number(baseline === "pass")
      return cell
    })
    return { caseId, input: inputs[caseId] ?? "", cells }
  })

  return { runIds, rows }
}
