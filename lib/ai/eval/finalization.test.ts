/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  LAB_PAIR_PROTOCOL_VERSION,
  buildEvalCandidateEvidence as pureCandidateEvidence,
  buildPairedQualityComparisons as purePairedComparisons,
  type EvalExperimentManifest,
} from "@cognia/eval-core"
import type { EvalSampleRow, EvalScoreRow } from "@/lib/db/eval-lab"
import { createEvalExperiment } from "@/lib/db/eval-lab"
import { applyEvalRecommendation } from "./recommendation-application"
import { loadEvalReportView } from "./report-view"
import {
  createEvalReviewService,
  createBlindReviewBatch,
  openBlindReviewBatch,
} from "./review-service"
import { getDb } from "@/lib/db/schema"
import {
  buildEvalCandidateEvidence,
  buildPairedQualityComparisons,
  planAdaptiveStage,
  prepareNextEvalStage,
  refreshEvalRecommendationAfterReview,
} from "./finalization"

const manifest: EvalExperimentManifest = {
  id: "experiment",
  projectId: "project",
  projectRevision: "sha256:project",
  dataset: {
    datasetId: "dataset",
    version: 1,
    digest: "sha256:dataset",
    caseIds: Array.from({ length: 30 }, (_, index) => `case-${index}`),
    holdoutCaseIds: Array.from({ length: 30 }, (_, index) => `case-${index}`),
    requiredModalities: ["text"],
  },
  variants: ["a", "b"].map((id) => ({
    id,
    name: id,
    kind: "model" as const,
    providerId: `provider-${id}`,
    modelId: `model-${id}`,
    runtimeTarget: "web" as const,
    isLocal: false,
    price: { inputPerMillion: 1, outputPerMillion: 1, currency: "USD" },
    capabilities: ["text" as const],
    available: true,
    credentialReady: true,
  })),
  mode: "model",
  appVersion: "test",
  scorerVersions: { exact: "1" },
  privacyPolicy: { cloudPiiMode: "redact", mediaClearance: "scanned" },
  randomSeed: 9,
  budget: { currency: "USD", hardCap: 10, confirmed: true },
  judgePolicy: {
    enabled: false,
    calibrated: false,
    anchorCount: 0,
    kappa: 0,
    accuracy: 0,
  },
  decisionPolicy: {
    formal: false,
    dimensions: [
      { metric: "quality", direction: "maximize", weight: 0.8 },
      { metric: "cost", direction: "minimize", weight: 0.2 },
    ],
    constraints: [{ metric: "quality", operator: "gte", value: 0.8 }],
    confidenceLevel: 0.95,
    minimumEffectiveCases: 30,
  },
  retentionDays: 90,
  adaptiveRepetitions: { stageOne: 1, maximum: 3 },
  environmentCompatibility: {
    checkedAt: 1,
    runtimeByVariant: { a: { available: true }, b: { available: true } },
    storage: { status: "available", requiredBytes: 1, availableBytes: 100 },
  },
  createdAt: 1,
}

function rows(qualityA: number, qualityB: number) {
  const samples: EvalSampleRow[] = []
  const scores: EvalScoreRow[] = []
  for (const variantId of ["a", "b"]) {
    for (let index = 0; index < 30; index++) {
      const id = `${variantId}-${index}`
      const value = variantId === "a" ? qualityA : qualityB
      samples.push({
        id,
        experimentId: manifest.id,
        taskId: `task-${id}`,
        variantId,
        caseId: `case-${index}`,
        repetition: 1,
        encryptedArtifact: {
          version: "cognia-eval-encrypted/v1",
          algorithm: "AES-GCM",
          iv: "iv",
          ciphertext: "ciphertext",
        },
        latencyMs: variantId === "a" ? 100 : 200,
        actualCost: variantId === "a" ? 0.01 : 0.02,
        createdAt: 1,
        expiresAt: 2,
      })
      scores.push({
        id: `score-${id}`,
        experimentId: manifest.id,
        sampleId: id,
        scorerId: "exact",
        scorerVersion: "1",
        status: "scored",
        dimension: "response-quality",
        value,
        passed: value >= 0.8,
        createdAt: 1,
      })
    }
  }
  return { samples, scores }
}

describe("evaluation experiment finalization", () => {
  it("keeps legacy metric exports bound to the pure package implementation", () => {
    expect(buildEvalCandidateEvidence).toBe(pureCandidateEvidence)
    expect(buildPairedQualityComparisons).toBe(purePairedComparisons)
  })

  it("builds normalized quality/reliability/cost/latency evidence with seeded intervals", () => {
    const evidence = buildEvalCandidateEvidence(manifest, rows(1, 0.5))

    expect(evidence).toHaveLength(2)
    expect(evidence[0]).toMatchObject({
      variantId: "a",
      effectiveCases: 30,
      metrics: { quality: 1, reliability: 1, cost: 0.5, latency: 0.5 },
      calibrationPassed: true,
    })
    expect(evidence[1]).toMatchObject({
      variantId: "b",
      metrics: { quality: 0.5, reliability: 0, cost: 1, latency: 1 },
    })
    expect(buildEvalCandidateEvidence(manifest, rows(1, 0.5))).toEqual(evidence)
  })

  it("adds repetitions only for candidates near a constraint or ranking boundary", () => {
    const near = buildEvalCandidateEvidence(manifest, rows(0.8, 0.8))
    const separated = buildEvalCandidateEvidence(manifest, rows(1, 0.5))

    expect(
      planAdaptiveStage(manifest, near, 1)
        .map((item) => item.variantId)
        .sort()
    ).toEqual(["a", "b"])
    expect(planAdaptiveStage(manifest, separated, 1)).toEqual([])
    expect(planAdaptiveStage(manifest, near, 3)).toEqual([])
  })

  it("uses seeded paired bootstrap over the common case denominator", () => {
    const comparison = buildPairedQualityComparisons(manifest, rows(1, 0.5))[0]

    expect(comparison).toMatchObject({
      leftVariantId: "a",
      rightVariantId: "b",
      metric: "quality",
      result: { sampleSize: 30, separated: true, meanDifference: 0.5 },
    })
    expect(buildPairedQualityComparisons(manifest, rows(1, 0.5))[0]).toEqual(comparison)
  })

  describe("persisted stage transition", () => {
    const restoreDb = setupDbTestFixture()
    beforeEach(async () => {
      await restoreDb()
      await createEvalExperiment(manifest)
    }, 30_000)

    async function persistStage(qualityA: number, qualityB: number) {
      const evidenceRows = rows(qualityA, qualityB)
      await getDb().evalSamples.bulkAdd(evidenceRows.samples)
      await getDb().evalScores.bulkAdd(evidenceRows.scores)
      await getDb().evalTasks.bulkAdd(
        evidenceRows.samples.map((sample) => ({
          id: sample.taskId,
          experimentId: manifest.id,
          variantId: sample.variantId,
          caseId: sample.caseId,
          repetition: 1 as const,
          state: "completed" as const,
          attempt: 1,
          reservedCost: 0,
          estimatedWorstCaseCost: 0.1,
          providerId: `provider-${sample.variantId}`,
          updatedAt: 1,
        }))
      )
    }

    it.each(["exclude", "reverse"])(
      "recomputes paired evidence after %s decisions",
      async (mode) => {
        await persistStage(1, 0)
        const db = getDb()
        const artifactKey = new Uint8Array(32)
        await db.evalExperiments.update(manifest.id, {
          manifest: {
            ...manifest,
            decisionPolicy: {
              ...manifest.decisionPolicy,
              formal: true,
              constraints: [],
              dimensions: [{ metric: "quality", direction: "maximize", weight: 1 }],
            },
          },
        })
        const batch = await createBlindReviewBatch({
          experimentId: manifest.id,
          seed: 7,
          artifactKey,
          pairs: manifest.dataset.caseIds.map((caseId, index) => ({
            pairId: caseId,
            first: { sampleId: `a-${index}`, variantId: "a", output: "yes" },
            second: { sampleId: `b-${index}`, variantId: "b", output: "no" },
          })),
        })
        await prepareNextEvalStage(manifest.id, { forceRecommendation: true, artifactKey })
        await expect(refreshEvalRecommendationAfterReview(manifest.id, artifactKey)).resolves.toBe(
          "deferred"
        )
        const { assignments, privateMapping } = await openBlindReviewBatch(batch.id, artifactKey)
        await db.evalAdjudications.bulkAdd(
          assignments.map(({ assignmentId, pairId }) => ({
            id: assignmentId,
            batchId: batch.id,
            pairId,
            adjudicatorId: "reviewer",
            decision:
              mode === "exclude"
                ? ("exclude" as const)
                : privateMapping[assignmentId].leftVariantId === "b"
                  ? ("a" as const)
                  : ("b" as const),
            createdAt: 1,
          }))
        )
        await prepareNextEvalStage(manifest.id, { forceRecommendation: true, artifactKey })
        const row = await db.evalRecommendations.toCollection().first()
        expect(row?.result.status).toBe("no_conclusion")
        if (mode === "exclude") expect(row?.result.reason).toBe("insufficient_cases")
        else
          expect(row?.pairedComparisons?.[0].result).toMatchObject({
            meanDifference: 0,
            separated: false,
          })
      }
    )

    it("uses the disputed pair's vote even when the other two opponents reverse the overall ranking", async () => {
      const db = getDb()
      const artifactKey = new Uint8Array(32)
      const ids = ["a", "b", "c", "d"]
      const variants = ids.map((id) => ({ ...manifest.variants[0], id }))
      await db.evalExperiments.update(manifest.id, {
        manifest: {
          ...manifest,
          variants,
          decisionPolicy: { ...manifest.decisionPolicy, formal: true },
        },
      })
      const { samples, scores } = rows(1, 1)
      await db.evalSamples.bulkAdd(
        ids.map((id) => ({ ...samples[0], id, taskId: id, variantId: id }))
      )
      await db.evalScores.bulkAdd(
        ids.flatMap((id) => {
          const exact = { ...scores[0], id, sampleId: id }
          if (id !== "a" && id !== "b") return [exact]
          return [
            exact,
            {
              ...exact,
              id: "conflict-" + id,
              scorerId: "judge-task-completion",
              status: "errored" as const,
              value: 0,
              passed: false,
              metadata: { reviewableConflict: true, peerSampleId: id === "a" ? "b" : "a" },
            },
          ]
        })
      )
      const winners: Record<string, string> = {
        ab: "b",
        ac: "a",
        ad: "a",
        bc: "c",
        bd: "d",
        cd: "c",
      }
      const side = (id: string) => ({ variantId: id, sampleId: id, output: id })
      const batch = await createBlindReviewBatch({
        experimentId: manifest.id,
        artifactKey,
        seed: 42,
        pairs: Object.keys(winners).map((pairId) => ({
          pairId,
          first: side(pairId[0]),
          second: side(pairId[1]),
        })),
      })
      const { assignments, privateMapping } = await openBlindReviewBatch(batch.id, artifactKey)
      await db.evalReviewVotes.bulkAdd(
        assignments.flatMap(({ assignmentId, pairId }) =>
          ["first", "second"].map((reviewerId) => ({
            id: pairId + reviewerId,
            experimentId: manifest.id,
            batchId: batch.id,
            pairId,
            reviewerId,
            rubric: {},
            createdAt: 1,
            preference:
              privateMapping[assignmentId].leftVariantId === winners[pairId]
                ? ("a" as const)
                : ("b" as const),
          }))
        )
      )
      await refreshEvalRecommendationAfterReview(manifest.id, artifactKey)
      const row = await db.evalRecommendations.toCollection().first()
      expect(row?.evidence?.map((item) => item.metrics.reliability)).toEqual([0, 1, 1, 1])
    })

    it("invalidates the previous winner before a failed refresh and rejects its preview", async () => {
      const db = getDb()
      const artifactKey = new Uint8Array(32)
      await persistStage(1, 0)
      await db.evalExperiments.update(manifest.id, {
        manifest: {
          ...manifest,
          decisionPolicy: { ...manifest.decisionPolicy, formal: true },
          judgePolicy: {
            ...manifest.judgePolicy,
            calibrationProtocol: LAB_PAIR_PROTOCOL_VERSION,
            calibrated: true,
            anchorCount: 30,
            accuracy: 1,
            kappa: 1,
          },
        },
      })
      const batch = await createBlindReviewBatch({
        experimentId: manifest.id,
        seed: 7,
        artifactKey,
        pairs: manifest.dataset.caseIds.map((caseId, index) => ({
          pairId: caseId,
          first: { sampleId: `a-${index}`, variantId: "a", output: "yes" },
          second: { sampleId: `b-${index}`, variantId: "b", output: "no" },
        })),
      })
      const { assignments, privateMapping } = await openBlindReviewBatch(batch.id, artifactKey)
      await db.evalAdjudications.bulkAdd(
        assignments.map(({ assignmentId, pairId }) => ({
          id: assignmentId,
          batchId: batch.id,
          pairId,
          adjudicatorId: "r",
          createdAt: 1,
          decision:
            privateMapping[assignmentId].leftVariantId === "a" ? ("a" as const) : ("b" as const),
        }))
      )
      const service = createEvalReviewService({ artifactKey, assertActive() {} })
      const input = { experimentId: manifest.id, batchId: batch.id }
      await service.refreshRecommendation(input)
      const report = () => loadEvalReportView(manifest.id, artifactKey, undefined, 0)
      const previous = (await report()).recommendation!
      expect(previous.result.recommendedVariantId).toBe("a")
      const read = jest.spyOn(db.evalScores, "where").mockImplementationOnce(() => {
        throw new Error("offline")
      })
      try {
        const saved = await service.adjudicate({
          ...input,
          pairId: assignments[0].pairId,
          adjudicatorId: "r",
          decision: "exclude",
        })
        expect(saved.recommendation.status).toBe("pending")
      } finally {
        read.mockRestore()
      }
      expect((await report()).recommendation?.result.reason).toBe("review_pending")
      const write = jest.fn()
      await expect(
        applyEvalRecommendation(
          manifest.id,
          { targetType: "character", targetId: "c" },
          { model: "a" },
          {
            read: async () => ({ model: "b" }),
            write,
            getRecord: jest.fn(),
            saveRecord: jest.fn(),
            updateRecord: jest.fn(),
            now: Date.now,
            newId: () => "id",
          },
          previous
        )
      ).rejects.toThrow(/review/i)
      expect(write).not.toHaveBeenCalled()
      await service.refreshRecommendation(input)
      expect((await report()).recommendation?.result.reason).toBe("insufficient_cases")
    })

    it("persists adaptive repetition tasks before allowing completion", async () => {
      await persistStage(0.8, 0.8)

      await expect(prepareNextEvalStage(manifest.id)).resolves.toBe(true)
      const repetitions = await getDb()
        .evalTasks.where("experimentId")
        .equals(manifest.id)
        .toArray()
      expect(repetitions.filter((task) => task.repetition === 2)).toHaveLength(60)
      expect(await getDb().evalExperiments.get(manifest.id)).toMatchObject({ state: "queued" })
    })

    it("does not schedule adaptive repetitions for a pre-registered balanced experiment", async () => {
      await persistStage(0.8, 0.8)
      await getDb().evalExperiments.update(manifest.id, {
        manifest: {
          ...manifest,
          executionProtocol: { kind: "balanced", repetitions: 1, outerConcurrency: 1 },
        },
      })
      await expect(prepareNextEvalStage(manifest.id)).resolves.toBe(false)
      expect(await getDb().evalTasks.count()).toBe(60)
      expect(await getDb().evalRecommendations.count()).toBe(1)
    })

    it("refreshes a review recommendation without scheduling another execution stage", async () => {
      await persistStage(0.8, 0.8)

      await expect(prepareNextEvalStage(manifest.id, { forceRecommendation: true })).resolves.toBe(
        false
      )
      expect(await getDb().evalTasks.count()).toBe(60)
      expect(await getDb().evalRecommendations.count()).toBe(1)
    })

    it("persists the recommendation and paired comparisons when evidence is separated", async () => {
      await persistStage(1, 0.5)

      await expect(prepareNextEvalStage(manifest.id)).resolves.toBe(false)
      const recommendation = await getDb()
        .evalRecommendations.where("experimentId")
        .equals(manifest.id)
        .first()
      expect(recommendation).toMatchObject({
        result: { status: "recommended", recommendedVariantId: "a" },
        pairedComparisons: [expect.objectContaining({ leftVariantId: "a", rightVariantId: "b" })],
      })
      await expect(prepareNextEvalStage(manifest.id)).resolves.toBe(false)
      expect(
        await getDb().evalRecommendations.where("experimentId").equals(manifest.id).count()
      ).toBe(1)
    })

    it("returns no conclusion until formal blinded pairwise review is resolved", async () => {
      const formalManifest: EvalExperimentManifest = {
        ...manifest,
        judgePolicy: {
          enabled: true,
          providerId: "judge",
          modelId: "judge-model",
          isLocal: true,
          calibrated: true,
          anchorCount: 30,
          kappa: 0.7,
          accuracy: 0.9,
        },
        decisionPolicy: { ...manifest.decisionPolicy, formal: true },
      }
      await getDb().evalExperiments.update(manifest.id, { manifest: formalManifest })
      await persistStage(1, 0.5)

      await expect(prepareNextEvalStage(manifest.id)).resolves.toBe(false)

      await expect(
        getDb().evalRecommendations.where("experimentId").equals(manifest.id).first()
      ).resolves.toMatchObject({
        result: { status: "no_conclusion", reason: "review_pending" },
      })
    })

    it("does not write a recommendation when its host scope expires during hashing", async () => {
      await persistStage(1, 0.5)
      const db = getDb()
      let active = true
      const originalDigest = crypto.subtle.digest.bind(crypto.subtle)
      const hashing = jest.spyOn(crypto.subtle, "digest").mockImplementation(async (...args) => {
        const result = await originalDigest(...args)
        active = false
        return result
      })
      try {
        await expect(
          prepareNextEvalStage(manifest.id, {
            scope: {
              db,
              assertActive: () => {
                if (!active) throw new Error("scope expired")
              },
            },
          })
        ).rejects.toThrow("scope expired")
        expect(await db.evalRecommendations.count()).toBe(0)
      } finally {
        hashing.mockRestore()
      }
    })

    it("binds recommendations to the actual per-sample judge inputs", async () => {
      await persistStage(1, 0)
      const db = getDb()
      const digest = async () => {
        await prepareNextEvalStage(manifest.id, { forceRecommendation: true })
        return (await db.evalRecommendations.toCollection().first())!.evidenceDigest
      }
      await db.evalSamples.update("a-0", { judgeRedactionDigest: "first" })
      const first = await digest()
      expect(await digest()).toBe(first)
      await db.evalSamples.update("a-0", { judgeRedactionDigest: "second" })
      expect(await digest()).not.toBe(first)
    })

    it("rejects recommendation writes computed before a newer review revision", async () => {
      await persistStage(1, 0.5)
      await getDb().evalReviewBatches.add({
        id: "batch",
        experimentId: manifest.id,
        status: "open",
        blindedAssignmentDigest: "digest",
        createdAt: 1,
        updatedAt: 1,
        reviewRevision: 2,
      })
      await expect(
        prepareNextEvalStage(manifest.id, {
          reviewRevision: { batchId: "batch", revision: 1 },
        })
      ).rejects.toThrow("Review changed")
      expect(await getDb().evalRecommendations.count()).toBe(0)
    })

    it("rejects finalization for an unknown experiment", async () => {
      await expect(prepareNextEvalStage("missing")).rejects.toThrow("not found")
    })
  })
})
