const mockLoadSelection = jest.fn()
const mockReadiness = jest.fn((variant: unknown, _settings: unknown) => ({
  ...(variant as object),
  available: true,
  credentialReady: true,
}))
jest.mock("./project-inputs", () => ({
  loadEvalDatasetSelection: (id: string) => mockLoadSelection(id),
  resolveEvalVariantReadiness: (variant: unknown, settings: unknown) =>
    mockReadiness(variant, settings),
}))
jest.mock("@/lib/db/schema", () => ({ getDb: jest.fn() }))

import type { EvalReport } from "@cognia/plugin-contract/types/eval/eval"
import type { EvalExperimentRow } from "@/lib/db/eval-lab"
import { digestPrompt } from "@/lib/agent/composition/digest"
import {
  buildPromptComparisonProject,
  freezePromptVersions,
  listPromptEvaluationEvidence,
  promptComparisonTargets,
  promptTemplateDigest,
  promptVariableCoverage,
} from "./prompt-evaluation"

const VARIABLES = [
  { name: "goal", required: true, maxChars: 100 },
  { name: "note", required: false, maxChars: 100 },
]

const label = (versions: readonly string[]) => `Slot · ${versions.join(" = ")}`

describe("freezing a slot's versions", () => {
  it("keys each text by the digest Prompt Center stores for the shipped body", async () => {
    expect(await promptTemplateDigest("abc")).toBe(await digestPrompt("abc"))
  })

  it("scores identical texts once and keeps every version that has them", async () => {
    const frozen = await freezePromptVersions([
      { key: "shipped", body: "A" },
      { key: "published", body: "A" },
      { key: "draft", body: "B" },
    ])
    expect(frozen.map((item) => [item.versions, item.template])).toEqual([
      [["shipped", "published"], "A"],
      [["draft"], "B"],
    ])
    expect(frozen[0].templateDigest).toBe(await digestPrompt("A"))
  })
})

it("splits cases by whether they carry every required variable", () => {
  expect(
    promptVariableCoverage(VARIABLES, [
      { id: "c1", inputVars: { goal: "x" } },
      { id: "c2", inputVars: { note: "only optional" } },
      { id: "c3" },
    ])
  ).toEqual({
    coveredCaseIds: ["c1"],
    missing: [
      { caseId: "c2", names: ["goal"] },
      { caseId: "c3", names: ["goal"] },
    ],
  })
})

it("builds one prompt-slot target per distinct text, frozen with the slot's variables", async () => {
  const frozen = await freezePromptVersions([
    { key: "shipped", body: "A {{goal}}" },
    { key: "draft", body: "B {{goal}}" },
  ])
  const targets = promptComparisonTargets({
    promptId: "agent.plan-mode",
    variables: VARIABLES,
    frozen,
    providerId: "openai",
    model: "gpt-x",
    label,
  })
  expect(targets).toEqual([
    {
      kind: "prompt-slot",
      label: "Slot · shipped",
      promptId: "agent.plan-mode",
      versions: ["shipped"],
      template: "A {{goal}}",
      templateDigest: frozen[0].templateDigest,
      variables: VARIABLES,
      providerId: "openai",
      model: "gpt-x",
    },
    expect.objectContaining({ label: "Slot · draft", template: "B {{goal}}" }),
  ])
})

describe("the Eval Lab project for a comparison", () => {
  beforeEach(() => {
    mockLoadSelection.mockResolvedValue({
      datasetId: "ds",
      version: 4,
      digest: "fnv1a:1",
      caseIds: ["c1", "c2", "c3"],
      holdoutCaseIds: ["c3"],
      requiredModalities: ["text"],
    })
  })

  async function build(coveredCaseIds: string[]) {
    let id = 0
    return buildPromptComparisonProject({
      promptId: "agent.plan-mode",
      variables: VARIABLES,
      frozen: await freezePromptVersions([
        { key: "shipped", body: "A" },
        { key: "draft", body: "B" },
      ]),
      providerId: "openai",
      model: "gpt-x",
      label,
      name: "Plan mode",
      datasetId: "ds",
      coveredCaseIds,
      appSettings: null,
      now: () => 7,
      newId: () => `id${++id}`,
    })
  }

  it("runs only the covered cases, one model variant per text carrying its frozen version", async () => {
    const project = await build(["c1", "c3"])
    expect(project.dataset).toMatchObject({ caseIds: ["c1", "c3"], holdoutCaseIds: ["c3"] })
    expect(project.decisionPolicy.formal).toBe(true)
    expect(project.judgePolicy.enabled).toBe(true)
    expect(project.variants.map((variant) => [variant.name, variant.kind])).toEqual([
      ["Slot · shipped", "model"],
      ["Slot · draft", "model"],
    ])
    expect(project.variants[1]).toMatchObject({
      providerId: "openai",
      modelId: "gpt-x",
      available: true,
      parameters: {
        promptSlot: {
          promptId: "agent.plan-mode",
          versions: ["draft"],
          template: "B",
          variables: VARIABLES,
        },
      },
    })
    expect(project).toMatchObject({ name: "Plan mode", mode: "model", createdAt: 7 })
  })

  it("stays exploratory when no held-out case is covered, and refuses an empty selection", async () => {
    const project = await build(["c1"])
    expect(project.decisionPolicy.formal).toBe(false)
    expect(project.judgePolicy.enabled).toBe(false)
    await expect(build([])).rejects.toThrow(/required prompt variable/)
  })
})

describe("evidence for a published text", () => {
  function table<T>(rows: T[]) {
    return {
      where: () => ({
        equals: () => ({
          filter: (keep: (row: T) => boolean) => ({ toArray: async () => rows.filter(keep) }),
        }),
      }),
    }
  }
  const run = (over: Partial<EvalReport>): EvalReport =>
    ({
      runId: "r",
      datasetId: "ds",
      targetLabel: "Slot · draft",
      gradedCaseCount: 4,
      caseCount: 5,
      passAt1: 0.75,
      createdAt: 1,
      status: "completed",
      config: {
        targetKind: "prompt-slot",
        targetId: "agent.plan-mode",
        targetVersionId: "sha256:b",
        scorerIds: [],
        k: 1,
      },
      ...over,
    }) as EvalReport
  const experiment = (id: string, parameters: Record<string, unknown>, kind = "model") =>
    ({
      id,
      projectId: "p1",
      state: "completed",
      createdAt: 3,
      manifest: {
        dataset: { datasetId: "ds" },
        variants: [{ id: "v", name: "Slot · draft", kind, parameters }],
      },
    }) as unknown as EvalExperimentRow
  const slot = (templateDigest: string) => ({
    promptSlot: {
      promptId: "agent.plan-mode",
      versions: ["draft"],
      template: "B",
      templateDigest,
      variables: [],
    },
  })

  it("finds the runs and experiments that scored exactly this text of this slot, newest first", async () => {
    const db = {
      evalRuns: table([
        run({ runId: "match", createdAt: 2 }),
        run({ runId: "ungraded", gradedCaseCount: 0, createdAt: 1 }),
        run({ runId: "other-text", config: { ...run({}).config!, targetVersionId: "sha256:a" } }),
        run({ runId: "other-slot", config: { ...run({}).config!, targetId: "memory.distill" } }),
        run({ runId: "chat", config: { targetKind: "chat", scorerIds: [], k: 1 } }),
      ]),
      evalExperiments: table([
        experiment("lab", slot("sha256:b")),
        experiment("lab-other", slot("sha256:a")),
        experiment("not-model", slot("sha256:b"), "chat"),
        experiment("malformed", { promptSlot: "x" }),
      ]),
    }
    const evidence = await listPromptEvaluationEvidence("agent.plan-mode", "sha256:b", db as never)
    expect(evidence).toEqual([
      {
        kind: "experiment",
        experimentId: "lab",
        projectId: "p1",
        datasetId: "ds",
        label: "Slot · draft",
        state: "completed",
        createdAt: 3,
      },
      expect.objectContaining({ kind: "run", runId: "match", passAt1: 0.75, caseCount: 5 }),
      expect.objectContaining({ kind: "run", runId: "ungraded", passAt1: null }),
    ])
  })
})
