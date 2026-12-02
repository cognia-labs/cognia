import { SCORING_VERSION } from "@cognia/eval-core"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createInMemoryResolver } from "@/lib/workflow/runtime/secret-resolver"
import { DEFAULT_WORKFLOW_SETTINGS, type VisualWorkflow } from "@/types/workflow/visual"
import { evaluateWorkflowPromotionPreflight } from "./promotion-preflight"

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
          credentialRefs: { apiKey: "keyring:openai:prod" },
        },
      },
    ],
    edges: [{ id: "e1", source: "n_start", target: "n_prompt" }],
    credentials: {
      "keyring:openai:prod": { id: "keyring:openai:prod", name: "OpenAI Prod" },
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
      secretResolver: createInMemoryResolver({}),
      listExecutionHosts: async () => [],
      now: 10_000,
    })

    expect(report.ok).toBe(false)
    expect(report.checks.graph.status).toBe("pass")
    expect(report.checks.eval.status).toBe("fail")
    expect(report.checks.host.status).toBe("fail")
    expect(report.checks.credentials.status).toBe("fail")
    expect(report.checks.credentials.missingRefIds).toEqual(["keyring:openai:prod"])
    expect(report.blockingReasons.length).toBeGreaterThanOrEqual(3)
  })

  it("passes when Eval, pinned Host, and credentials all satisfy the promotion gate", async () => {
    const wf = makeWorkflow()
    await getDb().evalRuns.put({
      runId: "eval_run_1",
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

    const report = await evaluateWorkflowPromotionPreflight({
      workflow: wf,
      versionId: "ver_1",
      targetEnvironment: "production",
      secretResolver: createInMemoryResolver({ "keyring:openai:prod": "sk-live" }),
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
  })
})
