import { evaluateGate } from "@cognia/eval-core"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { loadPort } from "@/lib/modules/ports"
import type { WorkflowEvaluationPort } from "@/types/modules/ports/workflow-evaluation"
import type { WorkflowAppDraft, WorkflowAppRelease } from "@/types/workflow/app"

export const WORKFLOW_EVAL_FAILURES = {
  incompleteImport:
    "Incomplete import. Re-import the same source with the same mapping and rerun Eval before release.",
  snapshotMismatch: "The Eval snapshot does not match the current dataset",
  caseSetMismatch: "The Eval case set does not match the release policy",
  missingRequiredGrades: "The Eval report lacks mandatory case grading evidence",
  datasetMissing: "The configured Eval dataset was not found",
  versionMissing: "No completed Eval run targets this immutable workflow version",
  datasetVersionMismatch: "The Eval run does not use the current dataset version",
  expiredRun: "The Eval run is older than the configured freshness window",
  latencyUnknown: "Average Eval latency is incomplete or unavailable",
  latencyExceeded: "Average Eval latency exceeds the configured limit",
} as const

type QualityGate = WorkflowAppDraft["qualityGate"]
type Evidence = NonNullable<WorkflowAppRelease["qualityGateEvidence"]>

export interface WorkflowQualityGateOverride {
  actorSubjectId: string
  isAdmin: boolean
  reason: string
}

export class WorkflowDeploymentQualityError extends Error {
  constructor(
    readonly code: "quality_gate_failed" | "quality_override_denied",
    readonly failures: string[],
    message: string
  ) {
    super(message)
    this.name = "WorkflowDeploymentQualityError"
  }
}

function validOverride(
  override: WorkflowQualityGateOverride | undefined
): override is WorkflowQualityGateOverride {
  return Boolean(
    override?.isAdmin &&
    override.actorSubjectId.trim() &&
    override.reason.trim().length >= 10 &&
    override.reason.trim().length <= 500
  )
}

export async function workflowEvaluation(): Promise<WorkflowEvaluationPort> {
  const provider = await loadPort("workflow-evaluation")
  if (!provider) {
    const message = "Workflow evaluation is unavailable"
    throw new WorkflowDeploymentQualityError("quality_gate_failed", [message], message)
  }
  return provider
}

interface PublicationEvaluation {
  db: CogniaDB
  provider: WorkflowEvaluationPort
}

/** Both release paths consume the newest matching immutable evidence, regardless of unrelated traffic. */
export async function workflowEvalEvidence(
  input: {
    workflowId: string
    versionId?: string
    datasetId?: string
    evalSplit?: string
    now: number
    maxRunAgeMs: number
    maxAvgLatencyMs?: number
    thresholds: QualityGate["thresholds"]
  },
  publication?: PublicationEvaluation
) {
  const db = publication?.db ?? getDb()
  const provider = publication?.provider ?? (await workflowEvaluation())
  const { report, dataset, cases, snapshotMatches } = await provider.read(db, input)
  const failures: string[] = []
  if (!dataset) failures.push(WORKFLOW_EVAL_FAILURES.datasetMissing)
  if (dataset?.incompleteImport) failures.push(WORKFLOW_EVAL_FAILURES.incompleteImport)
  if (!report) failures.push(WORKFLOW_EVAL_FAILURES.versionMissing)
  if (report && dataset && report.datasetVersion !== dataset.version)
    failures.push(WORKFLOW_EVAL_FAILURES.datasetVersionMismatch)
  if (report && dataset) {
    if (!snapshotMatches) {
      failures.push(WORKFLOW_EVAL_FAILURES.snapshotMismatch)
    }
    const split = input.evalSplit?.trim() || undefined
    const expected = split ? cases.filter((row) => row.split === split) : cases
    const subset = report.config?.subset
    if (
      !expected.length ||
      report.caseCount !== expected.length ||
      subset?.split !== split ||
      subset?.capabilities?.length ||
      subset?.caseIds?.length ||
      subset?.failureModes?.length
    )
      failures.push(WORKFLOW_EVAL_FAILURES.caseSetMismatch)
    if (
      report.missingRequiredRepetitionCount === undefined &&
      expected.some((row) => row.reference?.requiredScorerIds?.length)
    )
      failures.push(WORKFLOW_EVAL_FAILURES.missingRequiredGrades)
  }
  if (report && input.now - report.createdAt > input.maxRunAgeMs)
    failures.push(WORKFLOW_EVAL_FAILURES.expiredRun)
  // A release needs actual verdicts even when its policy only caps latency.
  // Check both policies independently so neither can erase a stricter floor.
  const gates = report
    ? [
        evaluateGate(
          report,
          { minPassAt1: 0, ...input.thresholds },
          WORKFLOW_EVAL_FAILURES.missingRequiredGrades
        ),
        ...(dataset?.gate
          ? [evaluateGate(report, dataset.gate, WORKFLOW_EVAL_FAILURES.missingRequiredGrades)]
          : []),
      ]
    : []
  const gate = gates.find((g) => g.verdict === "fail") ?? gates.find((g) => !g.passed) ?? gates[0]
  failures.push(
    ...new Set(gates.flatMap((result) => [...result.failures, ...result.inconclusiveReasons]))
  )
  if (report && input.maxAvgLatencyMs !== undefined) {
    if (
      report.metricAvailability?.latency === "unavailable" ||
      report.metricAvailability?.latency === "partial"
    )
      failures.push(WORKFLOW_EVAL_FAILURES.latencyUnknown)
    else if (report.avgLatencyMs > input.maxAvgLatencyMs)
      failures.push(WORKFLOW_EVAL_FAILURES.latencyExceeded)
  }
  return { report, dataset, failures, gate }
}

export async function assertWorkflowDeploymentQuality(
  input: {
    workflowId: string
    versionId: string
    policy: QualityGate
    now?: number
    override?: WorkflowQualityGateOverride
  },
  publication?: PublicationEvaluation
): Promise<Evidence | undefined> {
  if (!input.policy.enabled) return undefined
  const now = input.now ?? Date.now()
  const datasetId = input.policy.datasetId?.trim()
  const { report, dataset, failures } = datasetId
    ? await workflowEvalEvidence(
        {
          workflowId: input.workflowId,
          versionId: input.versionId,
          datasetId,
          evalSplit: input.policy.evalSplit,
          now,
          maxRunAgeMs: input.policy.maxRunAgeMs,
          maxAvgLatencyMs: input.policy.maxAvgLatencyMs,
          thresholds: input.policy.thresholds,
        },
        publication
      )
    : {
        report: undefined,
        dataset: undefined,
        failures: ["The configured Eval dataset was not found"],
      }
  if (failures.length === 0 && report && dataset) {
    return {
      runId: report.runId,
      datasetId: dataset.id,
      datasetVersion: dataset.version,
      evaluatedAt: now,
      failures: [],
    }
  }
  if (input.override) {
    if (!validOverride(input.override)) {
      throw new WorkflowDeploymentQualityError(
        "quality_override_denied",
        failures,
        "Quality gate overrides require a verified administrator and an audit reason"
      )
    }
    return {
      ...(report ? { runId: report.runId } : {}),
      datasetId: datasetId ?? "missing",
      datasetVersion: dataset?.version ?? 0,
      evaluatedAt: now,
      failures,
      override: {
        actorSubjectId: input.override.actorSubjectId,
        reason: input.override.reason.trim(),
        at: now,
      },
    }
  }
  throw new WorkflowDeploymentQualityError(
    "quality_gate_failed",
    failures,
    `Workflow deployment quality gate failed: ${failures.join("; ")}`
  )
}
