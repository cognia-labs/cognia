const mockCredentialStatus = jest.fn<
  Promise<{ id: string; origin: string }[]>,
  [readonly string[]]
>(async () => [])
jest.mock("@/lib/workflow/credentials/credential-gateway", () => ({
  workflowCredentialStatus: (ids: readonly string[]) => mockCredentialStatus(ids),
}))

import { SCORING_VERSION } from "@cognia/eval-core"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { evaluateWorkflowPromotionPreflight } from "./promotion-preflight"

const KEY = "wfcred_openai0000000000"

function makeWorkflow(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf_promo",
    schemaVersion: 2,
    name: "Promo Flow",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Start", params: {} },
      },
      {
        id: "n_prompt",
        type: "ai.prompt",
        typeVersion: 2,
        position: { x: 200, y: 0 },
        data: {
          label: "Prompt",
          params: { userPrompt: "Summarize" },
          credentialRefs: { apiKey: KEY },
        },
      },
    ],
    edges: [{ id: "e1", source: "n_start", target: "n_prompt" }],
    credentials: {
      [KEY]: { id: KEY, name: "OpenAI Prod" },
    },
    settings: {
      ...DEFAULT_WORKFLOW_SETTINGS,
      runOn: { mode: "pinned", ref: "host-prod-1" },
      promotionGate: {
        requireEval: true,
        evalDatasetId: "ds_1",
        minPassRate: 0.9,
        requireHostReady: true,
        requireCredentialsReady: true,
      },
    },
    ...overrides,
  }
}

describe("evaluateWorkflowPromotionPreflight (Gap 2)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(() => dbFixture.initialize())
  beforeEach(() => dbFixture.restore())
  afterAll(() => dbFixture.dispose())

  it("blocks promotion when required Eval, target Host, or credentials are missing", async () => {
    const wf = makeWorkflow()
    const report = await evaluateWorkflowPromotionPreflight({
      workflow: wf,
      versionId: "ver_1",
      targetEnvironment: "production",
      listExecutionHosts: async () => [],
      now: 10_000,
    })

    expect(report.ok).toBe(false)
    expect(report.checks.graph.status).toBe("pass")
    expect(report.checks.eval.status).toBe("fail")
    expect(report.checks.host.status).toBe("fail")
    expect(report.checks.credentials.status).toBe("fail")
    expect(report.checks.credentials.missingRefIds).toEqual([KEY])
    expect(report.blockingReasons.length).toBeGreaterThanOrEqual(3)
  })

  it("asks the key store which keys exist, and never about another secret", async () => {
    const saved = "wfcred_aaaaaaaaaaaaaaaaaaaaa"
    const missing = "wfcred_bbbbbbbbbbbbbbbbbbbbb"
    const foreign = "keyring:cognia-provider-secrets:main"
    const wf = makeWorkflow()
    wf.credentials = {
      [saved]: { id: saved, name: "a.example", kind: "http" },
      [missing]: { id: missing, name: "b.example", kind: "http" },
      [foreign]: { id: foreign, name: "OpenAI" },
    }
    wf.nodes = wf.nodes.map((node) => ({
      ...node,
      data: { ...node.data, credentialRefs: undefined },
    }))
    const evaluate = () =>
      evaluateWorkflowPromotionPreflight({
        workflow: wf,
        versionId: "ver_1",
        listExecutionHosts: async () => [],
        now: 10_000,
      })
    mockCredentialStatus.mockResolvedValueOnce([{ id: saved, origin: "https://a.example" }])
    const report = await evaluate()
    expect(report.checks.credentials).toMatchObject({
      status: "fail",
      missingRefIds: [foreign, missing],
    })
    expect(report.blockingReasons).toContain(`Missing credentials for refs: ${foreign}, b.example`)
    expect(mockCredentialStatus).toHaveBeenLastCalledWith([saved, missing])

    mockCredentialStatus.mockRejectedValueOnce(new Error("offline"))
    expect((await evaluate()).checks.credentials.missingRefIds).toEqual([foreign, saved, missing])
  })

  it("passes when Eval, pinned Host, and credentials all satisfy the promotion gate", async () => {
    const wf = makeWorkflow()
    await getDb().evalDatasets.put({
      id: "ds_1",
      name: "test",
      version: 1,
      createdAt: 0,
      updatedAt: 0,
      capability: "workflow",
    })
    await getDb().evalCases.bulkPut(
      Array.from({ length: 20 }, (_, i) => ({
        id: "release-case-" + i,
        datasetId: "ds_1",
        input: "case " + i,
        capability: "workflow",
        source: "handwritten" as const,
        split: i === 0 ? "test" : "train",
        createdAt: 1,
        updatedAt: 1,
      }))
    )
    const { snapshotVersion } = await import("@/lib/db/eval-dataset-versions")
    const snapshot = await snapshotVersion("ds_1")
    await getDb().evalRuns.put({
      runId: "eval_run_1",
      datasetVersionId: snapshot.id,
      caseCount: 20,
      gradedCaseCount: 20,
      ungradedCaseCount: 0,
      datasetId: "ds_1",
      datasetVersion: 1,
      status: "completed",
      scoringVersion: SCORING_VERSION,
      passAt1: 0.95,
      avgLatencyMs: 320,
      totalCases: 20,
      passedCases: 19,
      failedCases: 1,
      createdAt: 9_000,
      completedAt: 9_500,
      config: {
        targetKind: "workflow",
        targetId: wf.id,
        targetVersionId: "ver_1",
      },
    } as never)

    mockCredentialStatus.mockResolvedValueOnce([{ id: KEY, origin: "https://api.openai.com" }])
    const report = await evaluateWorkflowPromotionPreflight({
      workflow: wf,
      versionId: "ver_1",
      targetEnvironment: "production",
      listExecutionHosts: async () => [{ ref: "host-prod-1" }],
      now: 10_000,
    })

    expect(report.ok).toBe(true)
    expect(report.blockingReasons).toEqual([])
    expect(report.checks.eval).toMatchObject({
      status: "pass",
      runId: "eval_run_1",
      passRate: 0.95,
    })
    expect(report.checks.host.status).toBe("pass")
    expect(report.checks.credentials.status).toBe("pass")
    await getDb().evalRuns.bulkPut(
      Array.from({ length: 201 }, (_, i) => ({
        datasetId: "other",
        status: "completed",
        runId: "noise" + i,
        createdAt: 9100 + i,
      })) as never
    )
    const check = async (required: boolean) =>
      (
        await evaluateWorkflowPromotionPreflight({
          workflow: wf,
          versionId: "ver_1",
          policy: { requireEval: required, minPassRate: 0.8 },
          now: 10_000,
        })
      ).checks.eval
    expect(await check(true)).toMatchObject({ status: "pass", runId: "eval_run_1" })
    await getDb().evalRuns.update("eval_run_1", { gradedCaseCount: 0 })
    expect(await check(true)).toMatchObject({ status: "fail", verdict: "inconclusive" })
    expect(await check(false)).toMatchObject({ status: "warn", verdict: "inconclusive" })
    await getDb().evalRuns.update("eval_run_1", { gradedCaseCount: 20 })
    await getDb().evalDatasets.update("ds_1", { version: 2 })
    expect((await check(true)).failures.join(" ")).toContain("current dataset version")
  })
})
