import {
  recommendVariants,
  type EvalEvidenceInput,
  type BlindPrivateMapping,
  projectEvalTaskEvidence,
  planEvalRepetition,
  type EvalAdaptivePlanItem,
  type EvalCandidateEvidence,
  type EvalExperimentManifest,
} from "@cognia/eval-core"
import { computeDecisionEvidence } from "./report-view"
import {
  compareEvalAdjudications,
  latestEvalReviewBatch,
  matchesEvalReview,
  type EvalReviewBatchRow,
} from "@/lib/db/eval-lab"
import { getDb } from "@/lib/db/schema"
import { decryptEvalArtifact } from "./artifact-crypto"

export interface EvalFinalizationScope {
  db: ReturnType<typeof getDb>
  assertActive(): void
}

interface ReviewQualityResult {
  pending: boolean
  byPeer: Map<string, Map<string, number>>
  excluded: Set<string>
  decisions: unknown[]
}

async function buildReviewQuality(
  batch: EvalReviewBatchRow | undefined,
  artifactKey: Uint8Array | undefined,
  scope: EvalFinalizationScope
): Promise<ReviewQualityResult> {
  const { db } = scope
  const byPeer = new Map<string, Map<string, number>>()
  const excluded = new Set<string>()
  const decisions: unknown[] = []
  const result = { pending: true, byPeer, excluded, decisions }
  if (!artifactKey || !batch?.encryptedAssignments || !batch.encryptedPrivateMapping) return result
  // Even unanimous votes require two distinct reviewers. Avoid opening any
  // assignment text or vote history until a complete decision is possible.
  if (batch.assignmentCount) {
    const [votes, adjudications] = await Promise.all([
      db.evalReviewVotes.where("batchId").equals(batch.id).count(),
      db.evalAdjudications.where("batchId").equals(batch.id).count(),
    ])
    scope.assertActive()
    if (adjudications + Math.floor(votes / 2) < batch.assignmentCount) return result
  }
  const [assignments, mapping, votes, adjudications] = await Promise.all([
    decryptEvalArtifact<Array<{ assignmentId: string; pairId: string }>>(
      artifactKey,
      batch.encryptedAssignments
    ),
    decryptEvalArtifact<Record<string, BlindPrivateMapping>>(
      artifactKey,
      batch.encryptedPrivateMapping
    ),
    db.evalReviewVotes.where("batchId").equals(batch.id).toArray(),
    db.evalAdjudications.where("batchId").equals(batch.id).toArray(),
  ])
  scope.assertActive()
  const latest = new Map<string, (typeof adjudications)[number]>()
  for (const row of adjudications) {
    const current = latest.get(row.pairId)
    if (!current || compareEvalAdjudications(row, current) > 0) latest.set(row.pairId, row)
  }
  const byPair = new Map<string, typeof votes>()
  for (const vote of votes) {
    const list = byPair.get(vote.pairId) ?? []
    list.push(vote)
    byPair.set(vote.pairId, list)
  }
  const record = (id: string, peer: string, value: number) => {
    const ratings = byPeer.get(id) ?? new Map<string, number>()
    ratings.set(peer, value)
    byPeer.set(id, ratings)
  }
  for (const { assignmentId, pairId } of assignments) {
    const assignment = mapping[assignmentId]
    if (!assignment?.leftSampleId || !assignment.rightSampleId) return result
    const { leftSampleId: left, rightSampleId: right } = assignment
    const pairVotes = (byPair.get(pairId) ?? []).sort((a, b) => a.id.localeCompare(b.id))
    const active = pairVotes.filter((v) => v.preference !== "abstain")
    const adjudication = latest.get(pairId)
    const unanimous =
      new Set(active.map((v) => v.reviewerId)).size >= 2 &&
      new Set(active.map((v) => v.preference)).size === 1
    const decision = adjudication?.decision ?? (unanimous ? active[0]?.preference : undefined)
    if (!decision) return result
    decisions.push({ pairId, left, right, decision, votes: pairVotes, adjudication })
    if (decision === "exclude") {
      excluded.add(left)
      excluded.add(right)
      continue
    }
    record(left, right, decision === "a" ? 1 : decision === "tie" ? 0.5 : 0)
    record(right, left, decision === "b" ? 1 : decision === "tie" ? 0.5 : 0)
  }
  result.pending = !assignments.length
  return result
}

function reviewedSamples(input: EvalEvidenceInput, review: ReviewQualityResult): EvalEvidenceInput {
  const excludedTasks = new Set(
    input.samples.filter((s) => review.excluded.has(s.id)).map((s) => s.taskId)
  )
  return {
    ...input,
    samples: input.samples
      .filter((s) => !review.excluded.has(s.id))
      .map((sample) => {
        const reviewByPeer = review.byPeer.get(sample.id)
        if (!reviewByPeer) return sample
        const total = [...reviewByPeer.values()].reduce((sum, rating) => sum + rating, 0)
        return { ...sample, reviewByPeer, reviewQuality: total / reviewByPeer.size }
      }),
    resourceSamples: input.resourceSamples?.filter((s) => !excludedTasks.has(s.taskId)),
  }
}

export function planAdaptiveStage(
  manifest: EvalExperimentManifest,
  evidence: EvalCandidateEvidence[],
  completedRepetition: number
): EvalAdaptivePlanItem[] {
  if (completedRepetition >= manifest.adaptiveRepetitions.maximum) return []
  return planEvalRepetition(evidence, manifest.decisionPolicy, completedRepetition)
}

async function evidenceDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  )
  return `sha256:${Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`
}

/** Persist adaptive work or the terminal recommendation before completion. */
export async function prepareNextEvalStage(
  experimentId: string,
  options: {
    artifactKey?: Uint8Array
    forceRecommendation?: boolean
    onDeferred?: () => void
    scope?: EvalFinalizationScope
    reviewRevision?: { batchId: string; revision: number }
  } = {}
): Promise<boolean> {
  const scope = options.scope ?? { db: getDb(), assertActive: () => {} }
  const { db } = scope
  scope.assertActive()
  const experiment = await db.evalExperiments.get(experimentId)
  scope.assertActive()
  if (!experiment) throw new Error(`Evaluation experiment ${experimentId} not found`)
  const existingRecommendation = await db.evalRecommendations
    .where("experimentId")
    .equals(experimentId)
    .first()
  scope.assertActive()
  if (existingRecommendation && !options.forceRecommendation) return false
  const formal = experiment.manifest.decisionPolicy.formal
  const batch = await latestEvalReviewBatch(db, experimentId)
  scope.assertActive()
  const reviewRevision =
    options.reviewRevision ??
    (batch
      ? {
          batchId: batch.id,
          revision: batch.reviewRevision ?? 0,
        }
      : undefined)
  if (!matchesEvalReview(batch, reviewRevision))
    throw new Error("Review changed while recommendations were refreshed")
  const review = formal ? await buildReviewQuality(batch, options.artifactKey, scope) : undefined
  if (
    options.forceRecommendation &&
    review?.pending &&
    existingRecommendation?.result.reason === "review_pending"
  ) {
    options.onDeferred?.()
    return false
  }
  const [tasks, samples, scores] = await Promise.all([
    db.evalTasks.where("experimentId").equals(experimentId).toArray(),
    db.evalSamples.where("experimentId").equals(experimentId).toArray(),
    db.evalScores.where("experimentId").equals(experimentId).toArray(),
  ])
  scope.assertActive()
  const completedRepetition = Math.max(1, ...tasks.map((task) => task.repetition))
  const evidenceInput = projectEvalTaskEvidence(experiment.manifest, { samples, scores, tasks })
  if (review && !review.pending) {
    const counts = new Map<string, number>()
    for (const sample of samples) {
      const key = JSON.stringify([sample.caseId, sample.repetition])
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    review.pending =
      review.decisions.length !==
      [...counts.values()].reduce((sum, n) => sum + (n * (n - 1)) / 2, 0)
  }
  const decisionInput =
    review && !review.pending ? reviewedSamples(evidenceInput, review) : evidenceInput
  const { evidence, pairedComparisons, pairedUtilities } = await computeDecisionEvidence(
    experiment.manifest,
    decisionInput
  )
  scope.assertActive()
  const plan =
    options.forceRecommendation ||
    experiment.manifest.executionProtocol?.kind === "balanced" ||
    tasks.some((task) => task.state !== "completed")
      ? []
      : planAdaptiveStage(experiment.manifest, evidence, completedRepetition)
  if (plan.length) {
    const now = Date.now()
    const sources = new Map(
      tasks
        .filter((task) => task.repetition === 1)
        .map((task) => [JSON.stringify([task.variantId, task.caseId]), task] as const)
    )
    const existing = new Set(
      tasks.map((task) => `${task.variantId}:${task.caseId}:${task.repetition}`)
    )
    const effectiveCaseIds = experiment.manifest.decisionPolicy.formal
      ? experiment.manifest.dataset.holdoutCaseIds
      : experiment.manifest.dataset.caseIds
    const additions = plan.flatMap((item) => {
      return effectiveCaseIds.flatMap((caseId) => {
        const source = sources.get(JSON.stringify([item.variantId, caseId]))
        if (!source) return []
        const key = `${item.variantId}:${caseId}:${item.nextRepetition}`
        if (existing.has(key)) return []
        return [
          {
            id: crypto.randomUUID(),
            experimentId,
            variantId: item.variantId,
            caseId,
            repetition: item.nextRepetition,
            state: "queued" as const,
            attempt: 0,
            reservedCost: 0,
            estimatedWorstCaseCost: source.estimatedWorstCaseCost,
            providerId: source.providerId,
            concurrencyKey: source.concurrencyKey,
            pairedJudging: source.pairedJudging,
            updatedAt: now,
          },
        ]
      })
    })
    if (!additions.length) return false
    await db.transaction("rw", [db.evalTasks, db.evalExperiments], async () => {
      scope.assertActive()
      await db.evalTasks.bulkAdd(additions)
      scope.assertActive()
      await db.evalExperiments.update(experimentId, { state: "queued", updatedAt: now })
      scope.assertActive()
    })
    scope.assertActive()
    return true
  }
  const formalCaseCount = Math.max(
    30,
    experiment.manifest.decisionPolicy.minimumEffectiveCases,
    review?.excluded.size ? 0 : experiment.manifest.dataset.holdoutCaseIds.length
  )
  const requiredPairCount =
    (experiment.manifest.variants.length * (experiment.manifest.variants.length - 1)) / 2
  const insufficientPairs =
    experiment.manifest.decisionPolicy.formal &&
    (pairedComparisons.length < requiredPairCount ||
      pairedComparisons.some((comparison) => comparison.pairedCaseCount < formalCaseCount))
  const recommendation =
    review?.pending || insufficientPairs
      ? {
          status: "no_conclusion" as const,
          reason: review?.pending ? ("review_pending" as const) : ("insufficient_cases" as const),
          paretoVariantIds: [],
          utilityByVariant: {},
          excluded: [],
        }
      : recommendVariants(experiment.manifest.decisionPolicy, evidence, pairedUtilities)
  const recommendationRow = {
    id: crypto.randomUUID(),
    reviewRevision,
    experimentId,
    result: recommendation,
    evidenceDigest: await evidenceDigest({
      version: 3,
      reviewRevision,
      executionProtocol: experiment.manifest.executionProtocol,
      judgeInputs: samples
        .map(({ id, judgeRedactionDigest }) => ({ id, judgeRedactionDigest }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      evidence,
      review: review?.decisions,
      scorers: experiment.manifest.scorerVersions,
      judges: experiment.manifest.judgePolicy,
      pairedUtilities,
      pairedComparisons,
    }),
    evidence,
    pairedUtilities,
    pairedComparisons,
    createdAt: Date.now(),
  }
  await db.transaction("rw", [db.evalRecommendations, db.evalReviewBatches], async () => {
    scope.assertActive()
    const latest = await latestEvalReviewBatch(db, experimentId)
    scope.assertActive()
    if (!matchesEvalReview(latest, reviewRevision))
      throw new Error("Review changed while recommendations were refreshed")
    if (existingRecommendation) {
      await db.evalRecommendations.put({ ...recommendationRow, id: existingRecommendation.id })
    } else {
      await db.evalRecommendations.add(recommendationRow)
    }
    scope.assertActive()
  })
  return false
}

export async function refreshEvalRecommendationAfterReview(
  experimentId: string,
  artifactKey: Uint8Array,
  scope?: EvalFinalizationScope,
  reviewRevision?: { batchId: string; revision: number }
): Promise<"updated" | "deferred"> {
  let deferred = false
  await prepareNextEvalStage(experimentId, {
    onDeferred: () => {
      deferred = true
    },
    artifactKey,
    forceRecommendation: true,
    scope,
    reviewRevision,
  })
  return deferred ? "deferred" : "updated"
}

// Compatibility exports for callers that previously used the persistence module.
export {
  buildEvalCandidateEvidence,
  buildPairedQualityComparisons,
  type EvalPairedComparison,
} from "@cognia/eval-core"
