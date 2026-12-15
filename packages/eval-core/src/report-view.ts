import type { EvalCase, EvalSample, Score } from "./domain/eval"
import { repetitionVerdict, sampleExecutionFailed } from "./report"
import type {
  EvalCandidateEvidence,
  EvalExperimentManifest,
  EvalExperimentState,
  EvalRecommendationResult,
  EvalTask,
} from "./types"
import {
  buildEvalCandidateEvidence,
  projectEvalTaskEvidence,
  type EvalEvidenceTask,
  type EvalEvidenceInput,
  type EvalPairedComparison,
} from "./candidate-evidence"

/** Decrypted evaluation content, with no dependency on encryption or database rows. */
export interface EvalPersistedArtifact {
  case: EvalCase
  sample: EvalSample
  variantId: string
  repetition: 1 | 2 | 3
}

export type EvalReportScore = Pick<Score, "scorerId" | "value" | "passed" | "reasoning" | "error"> &
  Partial<Pick<Score, "status" | "dimension" | "insufficientEvidence">> & {
    id: string
    scorerVersion: string
  }

export interface EvalReportCaseInput extends EvalPersistedArtifact {
  evidenceWithheld?: boolean
  sampleId: string
  taskId: string
  scores: EvalReportScore[]
}

export interface EvalReportCaseEvidence extends EvalReportCaseInput {
  status: "passed" | "failed" | "errored" | "scorerError" | "ungraded"
}

export interface EvalReportExperiment {
  id: string
  projectId: string
  manifest: EvalExperimentManifest
  state: EvalExperimentState
  createdAt: number
  updatedAt: number
}

export interface EvalReportRecommendation {
  id: string
  result: EvalRecommendationResult
  evidenceDigest: string
  evidence?: EvalCandidateEvidence[]
  pairedComparisons?: EvalPairedComparison[]
  createdAt: number
}

export interface EvalReportView {
  experiment: EvalReportExperiment
  recommendation?: EvalReportRecommendation
  evidence: EvalCandidateEvidence[]
  totalSamples?: number
  cases: EvalReportCaseEvidence[]
  cost: {
    /** Captured cost, not invoice reconciliation; partial totals are lower bounds. */
    actual: number
    estimatedWorstCase: number
    hardCap: number
    availability?: "known" | "partial" | "unavailable"
  }
  providerErrors: Array<{ taskId: string; providerId?: string; error: string }>
}

export interface EvalReportInput extends EvalEvidenceInput {
  experiment: EvalReportExperiment & { budgetCap?: number }
  tasks: ReadonlyArray<
    EvalEvidenceTask &
      Pick<EvalTask, "estimatedWorstCaseCost"> & {
        providerId?: string
        lastError?: string
      }
  >
  recommendations: readonly EvalReportRecommendation[]
  precomputedEvidence?: EvalCandidateEvidence[]
  cases: readonly EvalReportCaseInput[]
}

/** Project an explicit report DTO; never spread persisted or decrypted row objects. */
export function buildEvalReportView(input: EvalReportInput): EvalReportView {
  const { experiment, tasks, samples } = input
  const recommendation = [...input.recommendations].sort((a, b) => b.createdAt - a.createdAt)[0]
  const ledgerTaskIds = new Set(
    tasks.filter((task) => task.attempts?.length).map((task) => task.id)
  )
  const taskBySample = new Map(input.cases.map((item) => [item.sampleId, item.taskId]))
  const evidenceInput = projectEvalTaskEvidence(experiment.manifest, {
    ...input,
    samples: samples.map((sample) => ({
      ...sample,
      taskId: sample.taskId ?? taskBySample.get(sample.id),
    })),
  })
  const costs = [
    ...tasks.flatMap((task) =>
      (task.attempts ?? []).map((attempt) => ({
        value: attempt.capturedCostUsd ?? 0,
        status: attempt.costStatus,
      }))
    ),
    ...samples
      .filter((sample) => !ledgerTaskIds.has(sample.taskId ?? taskBySample.get(sample.id) ?? ""))
      .map((sample) => ({
        value: sample.actualCost,
        status: sample.metricAvailability?.cost ?? "estimated",
      })),
  ]
  const knownCosts = costs.filter(
    (cost) =>
      cost.status !== "unavailable" && cost.status !== "partial" && Number.isFinite(cost.value)
  ).length
  return {
    experiment: {
      id: experiment.id,
      projectId: experiment.projectId,
      manifest: experiment.manifest,
      state: experiment.state,
      createdAt: experiment.createdAt,
      updatedAt: experiment.updatedAt,
    },
    recommendation: recommendation
      ? {
          id: recommendation.id,
          result: recommendation.result,
          evidenceDigest: recommendation.evidenceDigest,
          pairedComparisons: recommendation.pairedComparisons,
          createdAt: recommendation.createdAt,
        }
      : undefined,
    evidence:
      recommendation?.evidence ??
      input.precomputedEvidence ??
      buildEvalCandidateEvidence(experiment.manifest, evidenceInput),
    cases: input.cases.map((item) => {
      const reportScores: EvalReportScore[] = item.scores.map((score) => ({
        id: score.id,
        scorerId: score.scorerId,
        scorerVersion: score.scorerVersion,
        value: score.value,
        passed: score.passed,
        status: score.status,
        insufficientEvidence: score.insufficientEvidence,
        dimension: score.dimension,
        reasoning: score.reasoning,
        error: score.error,
      }))
      const verdict = repetitionVerdict({
        requiredScorerIds: item.case.reference?.requiredScorerIds,
        sample: item.sample,
        scores: reportScores.map((score) => ({
          ...score,
          status: score.status ?? "scored",
          dimension: score.dimension ?? "response-quality",
        })),
      })
      return {
        case: item.case,
        ...(item.evidenceWithheld ? { evidenceWithheld: true } : {}),
        sample: item.sample,
        variantId: item.variantId,
        repetition: item.repetition,
        sampleId: item.sampleId,
        taskId: item.taskId,
        scores: reportScores,
        status: sampleExecutionFailed(item.sample)
          ? "errored"
          : reportScores.some((score) => score.status === "errored")
            ? "scorerError"
            : verdict === "pass"
              ? "passed"
              : verdict === "fail"
                ? "failed"
                : "ungraded",
      }
    }),
    cost: {
      actual: costs.reduce((sum, cost) => sum + (Number.isFinite(cost.value) ? cost.value : 0), 0),
      estimatedWorstCase: tasks.reduce((sum, task) => sum + (task.estimatedWorstCaseCost ?? 0), 0),
      hardCap: experiment.budgetCap ?? experiment.manifest.budget.hardCap,
      availability:
        knownCosts === costs.length && costs.length > 0
          ? "known"
          : knownCosts > 0 || costs.some((cost) => cost.status === "partial")
            ? "partial"
            : "unavailable",
    },
    providerErrors: tasks.flatMap((task) =>
      task.lastError
        ? [{ taskId: task.id, providerId: task.providerId, error: task.lastError }]
        : []
    ),
  }
}

export interface EvalReportFilters {
  split?: string
  tag?: string
  variantId?: string
  scorerId?: string
  status?: EvalReportCaseEvidence["status"]
}

export function filterEvalReportCases(
  cases: EvalReportCaseEvidence[],
  filters: EvalReportFilters
): EvalReportCaseEvidence[] {
  return cases.filter((item) => {
    if (filters.split && item.case.split !== filters.split) return false
    if (filters.tag && !item.case.tags?.includes(filters.tag)) return false
    if (filters.variantId && item.variantId !== filters.variantId) return false
    if (filters.scorerId && !item.scores.some((score) => score.scorerId === filters.scorerId))
      return false
    if (filters.status && item.status !== filters.status) return false
    return true
  })
}
