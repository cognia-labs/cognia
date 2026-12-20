/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import type { EvalReport } from "@cognia/plugin-contract/types/eval/eval"
import type { WorkflowAppDraft } from "@/types/workflow/app"
import { assertWorkflowDeploymentQuality, WorkflowDeploymentQualityError } from "./deployment-gate"

jest.setTimeout(20_000)

const policy: WorkflowAppDraft["qualityGate"] = {
  enabled: true,
  datasetId: "dataset_1",
  thresholds: { minPassAt1: 0.9, maxTotalCostUsd: 1, maxUngradedRatio: 0.1 },
  maxAvgLatencyMs: 2_000,
  maxRunAgeMs: 60_000,
}

let snapshotId: string
function report(overrides: Partial<EvalReport> = {}): EvalReport {
  return {
    runId: "eval_1",
    datasetId: "dataset_1",
    datasetVersion: 2,
    datasetVersionId: snapshotId,
    targetLabel: "Pinned workflow",
    k: 1,
    caseCount: 10,
    gradedCaseCount: 10,
    ungradedCaseCount: 0,
    scorers: {},
    passAt1: 1,
    passHatK: 1,
    totalCostUsd: 0.5,
    avgLatencyMs: 1_000,
    createdAt: 9_000,
    scoringVersion: 4,
    status: "completed",
    config: {
      targetKind: "workflow",
      targetId: "workflow_1",
      targetVersionId: "version_1",
      scorerIds: [],
      k: 1,
    },
    ...overrides,
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  await getDb().evalDatasets.put({
    id: "dataset_1",
    name: "Release gate",
    capability: "workflow",
    version: 2,
    createdAt: 1,
    updatedAt: 1,
  })
  await getDb().evalCases.bulkPut(
    Array.from({ length: 10 }, (_, i) => ({
      id: "release-case-" + i,
      datasetId: "dataset_1",
      input: "case " + i,
      capability: "workflow",
      source: "handwritten" as const,
      split: i === 0 ? "test" : "train",
      createdAt: 1,
      updatedAt: 1,
    }))
  )
  const { snapshotVersion } = await import("@/lib/db/eval-dataset-versions")
  const snapshot = await snapshotVersion("dataset_1")
  snapshotId = snapshot.id
})

it("refuses a gated release when the Eval provider is unavailable", async () => {
  await getDb().evalRuns.put(report())
  __setPortForTesting("workflow-evaluation", null)
  try {
    await expect(
      assertWorkflowDeploymentQuality({
        workflowId: "workflow_1",
        versionId: "version_1",
        policy,
        now: 10_000,
      })
    ).rejects.toMatchObject({ code: "quality_gate_failed" })
  } finally {
    __resetPortsForTesting()
  }
})

it("accepts only fresh completed evidence for the exact workflow and dataset versions", async () => {
  await getDb().evalRuns.put(report())

  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy,
      now: 10_000,
    })
  ).resolves.toEqual({
    runId: "eval_1",
    datasetId: "dataset_1",
    datasetVersion: 2,
    evaluatedAt: 10_000,
    failures: [],
  })

  await getDb().evalRuns.put(
    report({
      runId: "eval_wrong",
      config: {
        targetKind: "workflow",
        targetId: "workflow_1",
        targetVersionId: "other",
        scorerIds: [],
        k: 1,
      },
    })
  )
  await getDb().evalRuns.delete("eval_1")
  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy,
      now: 10_000,
    })
  ).rejects.toBeInstanceOf(WorkflowDeploymentQualityError)
})

it("requires verified admin authority and freezes the override reason", async () => {
  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy,
      now: 10_000,
      override: { actorSubjectId: "member", isAdmin: false, reason: "Please release this" },
    })
  ).rejects.toMatchObject({ code: "quality_override_denied" })

  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy,
      now: 10_000,
      override: {
        actorSubjectId: "admin",
        isAdmin: true,
        reason: " Incident mitigation approved ",
      },
    })
  ).resolves.toMatchObject({
    failures: expect.arrayContaining([expect.stringContaining("No completed Eval run")]),
    override: {
      actorSubjectId: "admin",
      reason: "Incident mitigation approved",
      at: 10_000,
    },
  })
})

it.each([
  [{ gradedCaseCount: 0, ungradedCaseCount: 10 }, { minPassAt1: 0.5 }],
  [{}, { requiredScorerIds: ["judge"] }],
  [{ metricAvailability: { cost: "unavailable", latency: "known" } }, { maxTotalCostUsd: 1 }],
] as const)("blocks inconclusive evidence %#", async (missing, thresholds) => {
  await getDb().evalRuns.put(report(missing))
  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy: { ...policy, thresholds: { ...thresholds } as typeof policy.thresholds },
      now: 10000,
    })
  ).rejects.toMatchObject({ code: "quality_gate_failed" })
})

it("requires a verdict and honors mandatory dataset scorers when release floors are absent", async () => {
  const gate = () =>
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy: { ...policy, thresholds: {} },
      now: 10000,
    })
  await getDb().evalRuns.put(report({ gradedCaseCount: 0, ungradedCaseCount: 10 }))
  await expect(gate()).rejects.toThrow(/no case produced a verdict/)
  await getDb().evalRuns.put(report())
  await getDb().evalDatasets.update("dataset_1", { gate: { requiredScorerIds: ["assertion"] } })
  await expect(gate()).rejects.toThrow(/required scorer assertion/)
})

it("maps missing mandatory repetitions to one translatable release failure across both policies", async () => {
  await getDb().evalRuns.put(report({ missingRequiredRepetitionCount: 2 }))
  await getDb().evalDatasets.update("dataset_1", { gate: { minPassAt1: 0.7 } })
  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy,
      now: 10000,
    })
  ).rejects.toMatchObject({ failures: ["The Eval report lacks mandatory case grading evidence"] })
})

it("blocks an incomplete import even if the report matches the visible partial snapshot", async () => {
  await getDb().evalRuns.put(report())
  await getDb().evalDatasets.update("dataset_1", {
    incompleteImport: { rowNamespace: "incoming", id: "digest", total: 11, written: 10 },
  })
  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy,
      now: 10000,
    })
  ).rejects.toThrow(/incomplete import/i)
})

it("rejects stale snapshot content even when a numeric dataset revision is reused", async () => {
  await getDb().evalRuns.put(report())
  await getDb().evalCases.update("release-case-0", { input: "edited during import" })
  await expect(
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy,
      now: 10000,
    })
  ).rejects.toThrow(/snapshot/)
})

it("accepts a split only when explicitly required by the release policy", async () => {
  await getDb().evalRuns.put(
    report({
      caseCount: 1,
      gradedCaseCount: 1,
      config: { ...report().config!, subset: { split: "test" } },
    })
  )
  const check = (evalSplit?: string) =>
    assertWorkflowDeploymentQuality({
      workflowId: "workflow_1",
      versionId: "version_1",
      policy: { ...policy, evalSplit },
      now: 10000,
    })
  await expect(check()).rejects.toThrow(/case set/)
  await expect(check("train")).rejects.toThrow(/case set/)
  await expect(check("test")).resolves.toMatchObject({ runId: "eval_1" })
})
