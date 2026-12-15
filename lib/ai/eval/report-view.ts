import {
  buildEvalReportView,
  buildEvalDecisionEvidence,
  projectEvalTaskEvidence,
  type EvalEvidenceInput,
  type EvalEvidenceManifest,
  type EvalPersistedArtifact,
  type EvalReportCaseInput,
  type EvalReportView,
} from "@cognia/eval-core"
export {
  filterEvalReportCases,
  type EvalPersistedArtifact,
  type EvalReportCaseEvidence,
  type EvalReportView,
  type EvalReportFilters,
} from "@cognia/eval-core"
import type { EvalEncryptedEnvelope } from "./artifact-crypto"
import { decryptEvalArtifact } from "./artifact-crypto"
import type {
  EvalExperimentRow,
  EvalRecommendationRow,
  EvalSampleRow,
  EvalScoreRow,
  EvalTaskRow,
} from "@/lib/db/eval-lab"
import { loadCurrentEvalRecommendations } from "@/lib/db/eval-lab"
import { getDb } from "@/lib/db/schema"
export interface EvalReportViewDependencies {
  loadExperiment(id: string): Promise<EvalExperimentRow | undefined>
  loadTasks(experimentId: string): Promise<EvalTaskRow[]>
  loadSamples(experimentId: string): Promise<EvalSampleRow[]>
  loadScores(experimentId: string): Promise<EvalScoreRow[]>
  loadRecommendations(experimentId: string): Promise<EvalRecommendationRow[]>
  decryptArtifact<T>(key: Uint8Array, envelope: EvalEncryptedEnvelope): Promise<T>
}

const defaultDependencies: EvalReportViewDependencies = {
  loadExperiment: (id) => getDb().evalExperiments.get(id),
  loadTasks: (id) => getDb().evalTasks.where("experimentId").equals(id).toArray(),
  loadSamples: (id) => getDb().evalSamples.where("experimentId").equals(id).toArray(),
  loadScores: (id) => getDb().evalScores.where("experimentId").equals(id).toArray(),
  loadRecommendations: loadCurrentEvalRecommendations,
  decryptArtifact: decryptEvalArtifact,
}

export async function computeDecisionEvidence(
  manifest: EvalEvidenceManifest,
  input: EvalEvidenceInput
) {
  if (typeof Worker === "undefined" || input.samples.length < 100)
    return buildEvalDecisionEvidence(manifest, input)
  const { runEvidenceWorker } = await import("./evidence-client")
  return runEvidenceWorker(manifest, input)
}

export async function loadEvalReportView(
  experimentId: string,
  artifactKey: Uint8Array,
  dependencies: EvalReportViewDependencies = defaultDependencies,
  limit?: number
): Promise<EvalReportView> {
  const experiment = await dependencies.loadExperiment(experimentId)
  if (!experiment) throw new Error(`Evaluation experiment ${experimentId} not found`)
  const [tasks, samples, scores, recommendations] = await Promise.all([
    dependencies.loadTasks(experimentId),
    dependencies.loadSamples(experimentId),
    dependencies.loadScores(experimentId),
    dependencies.loadRecommendations(experimentId),
  ])
  const scoresBySample = new Map<string, EvalScoreRow[]>()
  for (const score of scores) {
    const rows = scoresBySample.get(score.sampleId) ?? []
    rows.push(score)
    scoresBySample.set(score.sampleId, rows)
  }
  const cases = await Promise.all(
    samples.slice(0, limit).map(async (sampleRow): Promise<EvalReportCaseInput> => {
      const artifact = await dependencies.decryptArtifact<EvalPersistedArtifact>(
        artifactKey,
        sampleRow.encryptedArtifact
      )
      const sampleScores = await Promise.all(
        (scoresBySample.get(sampleRow.id) ?? []).map(async (score) => ({
          id: score.id,
          scorerId: score.scorerId,
          scorerVersion: score.scorerVersion,
          value: score.value,
          passed: score.passed,
          status: score.status,
          insufficientEvidence: score.insufficientEvidence,
          dimension: score.dimension,
          error: score.error,
          reasoning: score.encryptedReasoning
            ? (
                await dependencies.decryptArtifact<{ reasoning: string }>(
                  artifactKey,
                  score.encryptedReasoning
                )
              ).reasoning
            : undefined,
        }))
      )
      return {
        case: artifact.case,
        ...(sampleRow.evidenceWithheld ? { evidenceWithheld: true } : {}),
        sample: {
          ...artifact.sample,
          ...(sampleRow.executionStatus ? { executionStatus: sampleRow.executionStatus } : {}),
          ...(sampleRow.metricAvailability
            ? { metricAvailability: sampleRow.metricAvailability }
            : {}),
        },
        variantId: artifact.variantId,
        repetition: artifact.repetition,
        sampleId: sampleRow.id,
        taskId: sampleRow.taskId,
        scores: sampleScores,
      }
    })
  )
  const normalizedRecommendations = recommendations.map((row) => {
    const comparisons = row.pairedComparisons?.filter(
      (
        comparison
      ): comparison is typeof comparison & {
        pairedCaseCount: number
        leftGradedCaseCount: number
        rightGradedCaseCount: number
      } =>
        typeof comparison.pairedCaseCount === "number" &&
        typeof comparison.leftGradedCaseCount === "number" &&
        typeof comparison.rightGradedCaseCount === "number"
    )
    const expectedPairs =
      (experiment.manifest.variants.length * (experiment.manifest.variants.length - 1)) / 2
    const legacyCountsUnknown =
      row.pairedComparisons === undefined ||
      comparisons?.length !== row.pairedComparisons.length ||
      (comparisons?.length ?? 0) < expectedPairs
    return {
      ...row,
      pairedComparisons: comparisons,
      ...(experiment.manifest.decisionPolicy.formal &&
      legacyCountsUnknown &&
      row.result.reason !== "review_pending"
        ? {
            result: {
              status: "no_conclusion" as const,
              reason: "insufficient_cases" as const,
              paretoVariantIds: [],
              utilityByVariant: {},
              excluded: [],
            },
          }
        : {}),
    }
  })
  const precomputedEvidence =
    normalizedRecommendations.sort((a, b) => b.createdAt - a.createdAt)[0]?.evidence ??
    (
      await computeDecisionEvidence(
        experiment.manifest,
        projectEvalTaskEvidence(experiment.manifest, { tasks, samples, scores })
      )
    ).evidence
  return {
    ...buildEvalReportView({
      precomputedEvidence,
      experiment,
      tasks,
      samples,
      scores,
      recommendations: normalizedRecommendations,
      cases,
    }),
    totalSamples: samples.length,
  }
}
