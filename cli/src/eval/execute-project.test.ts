/** @jest-environment node */

import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { EvalProject } from "@cognia/eval-core"
import { deterministicScorers } from "@cognia/eval-core"
import { acquireWriterLease } from "../serve/persistence/writer-lock"
import { evalCommand } from "../cli/eval-command"
import {
  readCliJournal,
  plannedCliCases,
  executeCliEvalProject,
  type CliEvalCheckpoint,
} from "./execute-project"

const mockConfig = jest.fn()
const mockRunTarget = jest.fn()
jest.mock("@/lib/ai/eval/targets/model", () => ({
  ...jest.requireActual("@/lib/ai/eval/targets/model"),
  createPureModelEvalTarget: (config: { price?: unknown }) => {
    mockConfig(config)
    // Priced fixtures exercise the actual request shaping and dispatch boundary.
    if (config.price)
      return jest.requireActual("@/lib/ai/eval/targets/model").createPureModelEvalTarget(config, {
        createSnapshot: () => ({}),
        resolveProvider: () => ({
          kind: "resolved",
          providerId: "local",
          protocol: "openai",
          model: "m",
          baseURL: "http://localhost:11434",
        }),
        createModel: () => ({}),
        generateText: mockRunTarget,
      })
    return { run: (...args: unknown[]) => mockRunTarget(...args) }
  },
}))

function project(): EvalProject {
  return {
    id: "project-1",
    name: "Resumable evaluation",
    mode: "model",
    dataset: {
      datasetId: "dataset-1",
      version: 1,
      digest: "sha256:data",
      caseIds: ["case-1"],
      holdoutCaseIds: [],
      requiredModalities: ["text"],
    },
    variants: ["a", "b"].map((id) => ({
      id,
      name: id,
      kind: "model" as const,
      providerId: "local",
      modelId: `model-${id}`,
      runtimeTarget: "web" as const,
      isLocal: true,
      capabilities: ["text" as const],
      available: true,
      credentialReady: true,
      runtimeReady: true,
    })),
    decisionPolicy: {
      formal: false,
      dimensions: [{ metric: "quality", direction: "maximize", weight: 1 }],
      constraints: [],
      confidenceLevel: 0.95,
      minimumEffectiveCases: 1,
    },
    budget: { currency: "USD", hardCap: 1, confirmed: true },
    judgePolicy: {
      enabled: false,
      calibrated: false,
      anchorCount: 0,
      kappa: 0,
      accuracy: 0,
    },
    privacyPolicy: { cloudPiiMode: "redact", mediaClearance: "local-only" },
    retentionDays: 90,
    createdAt: 1,
    updatedAt: 1,
  }
}

/** A complete `EvalSample`, so scorers see every field they read. */
function sample(overrides: Record<string, unknown> = {}) {
  return {
    output: "answer",
    toolCalls: [],
    retrievedChunks: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    costUsd: 0,
    latencyMs: 20,
    stepCount: 1,
    degraded: false,
    ...overrides,
  }
}

/**
 * One variant only. With two variants the OLD code accidentally answered
 * `no_conclusion` via `confidence_overlap` (both sat at a degenerate [1,1]
 * interval), which hid the real defect. A single variant has no runner-up, so
 * the overlap check never fires and the fabricated recommendation is visible.
 */
function soloProject(): EvalProject {
  const input = project()
  input.variants = input.variants.slice(0, 1)
  return input
}

describe("executeCliEvalProject grading", () => {
  beforeEach(() => {
    mockRunTarget.mockReset()
    mockRunTarget.mockResolvedValue(sample())
  })

  it("renders prompt slot variables before scoring a CLI variant", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const project = soloProject()
    project.variants[0].parameters = {
      promptSlot: {
        promptId: "greet",
        versions: ["draft"],
        template: "Hello {{name}}",
        templateDigest: "v1",
        variables: [{ name: "name", required: true, maxChars: 10 }],
      },
    }
    await executeCliEvalProject(
      { project, cases: [{ id: "case-1", input: "start", inputVars: { name: "Cognia" } }] },
      path.join(directory, "run.json")
    )
    expect(mockConfig).toHaveBeenCalledWith(
      expect.objectContaining({ systemPrompt: "Hello Cognia" })
    )
  })
  it("refuses to recommend on a dataset carrying no reference answers", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")

    const result = await executeCliEvalProject(
      {
        project: soloProject(),
        cases: [{ id: "case-1", datasetId: "dataset-1", input: "question" }],
      },
      checkpointPath
    )
    const checkpoint = result.checkpoint as CliEvalCheckpoint

    // Before the shared scorers landed this returned exit 0 with a recommended
    // variant, off a quality vector of 1.0s produced by "non-empty output".
    expect(result.exitCode).toBe(2)
    expect(checkpoint.outcome).toBe("no_conclusion")
    expect(checkpoint.recommendation?.reason).toBe("insufficient_cases")
    expect(checkpoint.recommendation?.recommendedVariantId).toBeUndefined()
    expect(checkpoint.samples.every((row) => row.verdict === "ungraded")).toBe(true)
  })

  it("reports missing required scorers without promoting a partial pass", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const result = await executeCliEvalProject(
      {
        project: soloProject(),
        cases: [
          {
            id: "case-1",
            input: "start",
            reference: { expectedContains: ["answer"], requiredScorerIds: ["missing"] },
          },
        ],
      },
      path.join(directory, "run.json")
    )
    expect((result.checkpoint as CliEvalCheckpoint).samples[0].verdict).toBe("ungraded")
    expect(result.exitCode).toBe(2)
  })
  it("grades a case whose reference states how it is compared", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")

    const result = await executeCliEvalProject(
      {
        project: soloProject(),
        cases: [
          {
            id: "case-1",
            datasetId: "dataset-1",
            input: "question",
            reference: { expectedOutput: "answer", grading: { mode: "exact" } },
          },
        ],
      },
      checkpointPath
    )
    const checkpoint = result.checkpoint as CliEvalCheckpoint

    expect(checkpoint.samples[0].verdict).toBe("pass")
    expect(checkpoint.samples[0].quality).toBe(1)
    expect(result.exitCode).toBe(0)
    expect(checkpoint.recommendation?.recommendedVariantId).toBe("a")
  })

  it("counts a wrong answer as a graded failure, not as ungraded", async () => {
    mockRunTarget.mockResolvedValue(sample({ output: "something else" }))
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")

    const result = await executeCliEvalProject(
      {
        project: soloProject(),
        cases: [
          {
            id: "case-1",
            datasetId: "dataset-1",
            input: "question",
            reference: { expectedOutput: "answer", grading: { mode: "exact" } },
          },
        ],
      },
      checkpointPath
    )
    const checkpoint = result.checkpoint as CliEvalCheckpoint

    expect(checkpoint.samples[0].verdict).toBe("fail")
    expect(checkpoint.samples[0].quality).toBe(0)
  })

  it("records a provider failure as a graded failure so a crashing variant loses", async () => {
    mockRunTarget.mockRejectedValue(new Error("provider unavailable"))
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")

    const result = await executeCliEvalProject(
      {
        project: soloProject(),
        cases: [{ id: "case-1", datasetId: "dataset-1", input: "question" }],
      },
      checkpointPath
    )
    const checkpoint = result.checkpoint as CliEvalCheckpoint

    expect(checkpoint.samples[0]).toMatchObject({ status: "failed", verdict: "fail" })
  })

  it("keeps every shared scorer's observation as run evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")

    const result = await executeCliEvalProject(
      {
        project: soloProject(),
        cases: [{ id: "case-1", datasetId: "dataset-1", input: "question" }],
      },
      checkpointPath
    )
    const checkpoint = result.checkpoint as CliEvalCheckpoint

    const recorded = (checkpoint.samples[0].scores ?? []).map((score) => score.scorerId)
    expect(recorded).toEqual(deterministicScorers().map((scorer) => scorer.id))
  })
})

describe("executeCliEvalProject checkpoints", () => {
  beforeEach(() => {
    mockRunTarget.mockReset()
    mockRunTarget.mockResolvedValue(sample())
  })

  it("honors a live writer for this checkpoint only", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "eval-lease-"))
    const doc = { project: soloProject(), cases: [{ id: "case-1", input: "q" }] }
    const release = acquireWriterLease(dir, "eval-a.json")
    try {
      await expect(executeCliEvalProject(doc, path.join(dir, "a.json"))).rejects.toThrow(/writer/)
      expect(mockRunTarget).not.toHaveBeenCalled()
      await executeCliEvalProject(doc, path.join(dir, "b.json"))
      expect(mockRunTarget).toHaveBeenCalledTimes(1)
    } finally {
      release()
    }
    await executeCliEvalProject(doc, path.join(dir, "a.json"))
    expect(mockRunTarget).toHaveBeenCalledTimes(2)
  })
  it("resumes a partially completed adaptive stage in dispatch order without repeating work", async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), "eval-stage-")), "run.json")
    const doc = { project: project(), cases: [{ id: "case-1", input: "q" }] }
    await executeCliEvalProject(doc, file)
    const completed: CliEvalCheckpoint = JSON.parse(await readFile(file, "utf8"))
    expect(completed.samples[2].repetition).toBe(2)
    const partial = {
      ...completed,
      samples: completed.samples.slice(0, 3),
      status: "paused",
      completedTasks: 3,
      totalTasks: 4,
      outcome: undefined,
      recommendation: undefined,
    }
    await writeFile(file, JSON.stringify(partial))
    mockRunTarget.mockClear()
    await executeCliEvalProject(doc, file)
    expect(mockRunTarget).toHaveBeenCalledTimes(completed.totalTasks - 3)
    const resumed: CliEvalCheckpoint = JSON.parse(await readFile(file, "utf8"))
    expect(resumed.status).toBe("completed")
    expect(resumed.completedTasks).toBe(completed.totalTasks)
    expect(resumed.samples).toEqual(completed.samples)
  })
  it.each(["missing", "duplicate", "foreign", "wrong stage"])(
    "does not trust a completed checkpoint with a %s task even if the digest matches",
    async (defect) => {
      const file = path.join(await mkdtemp(path.join(tmpdir(), "eval-plan-")), "c.json")
      const p = soloProject()
      p.dataset.caseIds.push("case-2")
      const doc = {
        project: p,
        cases: p.dataset.caseIds.map((id) => ({
          id,
          input: id,
          reference: { expectedOutput: "answer", grading: { mode: "exact" } },
        })),
      }
      const { checkpoint } = await executeCliEvalProject(doc, file)
      const cp = checkpoint as CliEvalCheckpoint
      expect(cp.outcome).toBe("recommended")
      if (defect === "missing") {
        cp.samples.pop()
        cp.completedTasks--
        cp.totalTasks--
      } else if (defect === "duplicate") cp.samples[1] = cp.samples[0]
      else if (defect === "foreign") cp.samples[1].variantId = "unplanned"
      else cp.samples[1].repetition++
      const corrupted = JSON.stringify(cp)
      await writeFile(file, corrupted)
      mockRunTarget.mockClear()
      await expect(executeCliEvalProject(doc, file)).rejects.toThrow(/planned tasks/)
      expect(mockRunTarget).not.toHaveBeenCalled()
      expect(await readFile(file, "utf8")).toBe(corrupted)
    }
  )
  it("does not trust completed checkpoints without a plan identity", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")
    const checkpoint: CliEvalCheckpoint = {
      schema: "cognia-eval-checkpoint/v1",
      projectId: "project-1",
      status: "completed",
      outcome: "recommended",
      spentCost: 0.42,
      hardCap: 1,
      completedTasks: 1,
      totalTasks: 1,
      samples: [],
      updatedAt: new Date(0).toISOString(),
    }
    await writeFile(checkpointPath, JSON.stringify(checkpoint), "utf8")

    await expect(
      executeCliEvalProject(
        { project: project(), cases: [{ id: "case-1", input: "hello" }] },
        checkpointPath
      )
    ).rejects.toThrow(/plan/)
    expect(mockRunTarget).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(checkpointPath, "utf8"))).toEqual(checkpoint)
  })

  it("plans only declared holdouts for formal comparisons and rejects gaps", () => {
    const p = project()
    p.decisionPolicy.formal = true
    p.dataset.caseIds = ["train", "test"]
    p.dataset.holdoutCaseIds = ["test"]
    const test = { id: "test", input: "test" }
    expect(plannedCliCases({ project: p, cases: [{ id: "train", input: "train" }, test] })).toEqual(
      [test]
    )
    expect(() => plannedCliCases({ project: p, cases: [{ id: "train", input: "train" }] })).toThrow(
      /missing/
    )
  })
  it("uses the planned case set and never spends twice when reopening it", async () => {
    const filename = path.join(await mkdtemp(path.join(tmpdir(), "eval-plan-")), "c.json")
    const doc = {
      project: soloProject(),
      cases: [
        { id: "case-1", input: "test" },
        { id: "train", input: "unplanned" },
      ],
    }
    await executeCliEvalProject(doc, filename)
    expect(mockRunTarget.mock.calls.map(([row]) => row.id)).toEqual(["case-1"])
    await executeCliEvalProject(doc, filename)
    expect(mockRunTarget).toHaveBeenCalledTimes(1)
    doc.project.variants[0].modelId = "other"
    await expect(executeCliEvalProject(doc, filename)).rejects.toThrow(/plan/)
    doc.project = soloProject()
    doc.cases[0].input = "updated"
    await expect(executeCliEvalProject(doc, filename)).rejects.toThrow(/plan/)
    expect(mockRunTarget).toHaveBeenCalledTimes(1)
  })
  it("charges priced local models before scheduling, including history", async () => {
    const filename = path.join(await mkdtemp(path.join(tmpdir(), "eval-price-")), "c.json")
    const input = soloProject()
    input.variants[0].price = { inputPerMillion: 1, outputPerMillion: 0, currency: "USD" }
    input.budget.hardCap = 0.001
    const result = await executeCliEvalProject(
      {
        project: input,
        cases: [
          { id: "case-1", input: "x", history: [{ role: "user", content: "q".repeat(10000) }] },
        ],
      },
      filename
    )
    expect(result.checkpoint).toMatchObject({ status: "paused" })
    expect(mockRunTarget).not.toHaveBeenCalled()
  })
  it("rejects a checkpoint owned by another project", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")
    await writeFile(
      checkpointPath,
      JSON.stringify({ schema: "cognia-eval-checkpoint/v1", projectId: "other" }),
      "utf8"
    )

    await expect(
      executeCliEvalProject(
        { project: project(), cases: [{ id: "case-1", input: "hello" }] },
        checkpointPath
      )
    ).rejects.toThrow("different project")
  })

  it("recovers an interrupted journal without repeating an uncertain request", async () => {
    const filename = path.join(await mkdtemp(path.join(tmpdir(), "eval-log-")), "test.json")
    const doc = { project: soloProject(), cases: [{ id: "case-1", input: "q" }] }
    const result = await executeCliEvalProject(doc, filename)
    const cp = result.checkpoint as CliEvalCheckpoint
    await writeFile(
      filename,
      JSON.stringify({ ...cp, samples: [], completedTasks: 0, sequence: 0, status: "running" })
    )
    await writeFile(
      filename + ".tasks",
      JSON.stringify({
        planDigest: cp.planDigest,
        sequence: 1,
        index: 0,
        completedTasks: 0,
        totalTasks: 1,
        spentCost: 0,
        sample: { ...cp.samples[0], status: "running" },
      }) + "\n"
    )
    mockRunTarget.mockClear()
    expect(await executeCliEvalProject(doc, filename)).toMatchObject({
      exitCode: 1,
      checkpoint: { status: "interrupted" },
    })
    expect(mockRunTarget).not.toHaveBeenCalled()
  })
  it("marks an ambiguous in-flight checkpoint interrupted without replaying provider spend", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")
    const checkpoint: CliEvalCheckpoint = {
      schema: "cognia-eval-checkpoint/v1",
      projectId: "project-1",
      status: "running",
      spentCost: 0,
      hardCap: 1,
      completedTasks: 0,
      totalTasks: 2,
      samples: [
        {
          variantId: "a",
          caseId: "case-1",
          repetition: 1,
          status: "running",
          quality: 0,
          cost: 0,
          latencyMs: 0,
        },
      ],
      updatedAt: new Date(0).toISOString(),
    }
    await writeFile(checkpointPath, JSON.stringify(checkpoint), "utf8")

    const result = await executeCliEvalProject(
      { project: project(), cases: [{ id: "case-1", input: "hello" }] },
      checkpointPath
    )

    expect(result).toMatchObject({
      exitCode: 1,
      checkpoint: {
        status: "interrupted",
        samples: [expect.objectContaining({ status: "interrupted" })],
      },
    })
    expect(mockRunTarget).not.toHaveBeenCalled()
    expect(JSON.parse(await readFile(checkpointPath, "utf8"))).toMatchObject({
      status: "interrupted",
    })
  })

  it("executes, checkpoints, adaptively repeats, and reports a recommendation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")
    const input = project()

    const result = await executeCliEvalProject(
      {
        project: input,
        cases: [
          {
            id: "case-1",
            datasetId: "dataset-1",
            input: "question",
            reference: { expectedOutput: "answer" },
          },
        ],
      },
      checkpointPath
    )

    expect(result.exitCode).toBe(2)
    expect(result.checkpoint).toMatchObject({
      schema: "cognia-eval-checkpoint/v1",
      projectId: input.id,
      status: "completed",
      outcome: "no_conclusion",
      spentCost: 0,
    })
    expect((result.checkpoint as CliEvalCheckpoint).samples.length).toBeGreaterThanOrEqual(2)
    expect(JSON.parse(await readFile(checkpointPath, "utf8"))).toMatchObject({
      projectId: input.id,
    })
  })

  it("pauses before dispatch when the next worst-case reservation exceeds the cap", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")
    const input = project()
    input.budget.hardCap = 0.000001
    input.variants = input.variants.map((variant) => ({
      ...variant,
      isLocal: false,
      price: { currency: "USD", inputPerMillion: 100, outputPerMillion: 100 },
      parameters: { maxOutputTokens: 4_096 },
    }))

    const result = await executeCliEvalProject(
      { project: input, cases: [{ id: "case-1", input: "question" }] },
      checkpointPath
    )

    expect(result).toMatchObject({ exitCode: 2, checkpoint: { status: "paused" } })
    expect(mockRunTarget).not.toHaveBeenCalled()
  })

  it("records provider failures as case evidence instead of losing the checkpoint", async () => {
    mockRunTarget.mockRejectedValue(new Error("provider unavailable"))
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")

    const result = await executeCliEvalProject(
      { project: project(), cases: [{ id: "case-1", input: "question" }] },
      checkpointPath
    )

    expect((result.checkpoint as CliEvalCheckpoint).samples).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "failed", error: "provider unavailable" }),
      ])
    )
  })

  it("rejects Agent projects and empty embedded case sets at the CLI boundary", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")
    const agent = project()
    agent.mode = "agent"

    await expect(
      executeCliEvalProject({ project: agent, cases: [{}] }, checkpointPath)
    ).rejects.toThrow("Agent projects")
    await expect(
      executeCliEvalProject({ project: project(), cases: [] }, checkpointPath)
    ).rejects.toThrow("non-empty cases")
  })

  it("rejects unsupported checkpoint schemas", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cognia-eval-"))
    const checkpointPath = path.join(directory, "checkpoint.json")
    await writeFile(
      checkpointPath,
      JSON.stringify({ schema: "legacy", projectId: "project-1" }),
      "utf8"
    )

    await expect(
      executeCliEvalProject(
        { project: project(), cases: [{ id: "case-1", input: "hello" }] },
        checkpointPath
      )
    ).rejects.toThrow("Unsupported")
  })
})

it("never dispatches a valid prefix of an inconsistent plan", async () => {
  const p = project()
  p.dataset.caseIds.push("other")
  const cases = [
    { id: "case-1", input: "first" },
    { id: "other", datasetId: "wrong", input: "second" },
  ]
  const file = path.join(await mkdtemp(path.join(tmpdir(), "eval-plan-")), "plan.json")
  mockRunTarget.mockReset().mockResolvedValue(sample())
  await expect(executeCliEvalProject({ project: p, cases }, file)).rejects.toThrow(/inconsistent/)
  p.variants[1].id = "a"
  cases[1].datasetId = "dataset-1"
  await expect(executeCliEvalProject({ project: p, cases }, file)).rejects.toThrow(/unique/)
  expect(mockRunTarget).not.toHaveBeenCalled()
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
})

it("does not turn a competing writer into an interruption or replace its journal", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "eval-writer-")), "run.json")
  const doc = { project: soloProject(), cases: [{ id: "case-1", input: "first" }] }
  let started!: () => void, finish!: () => void
  const active = new Promise<void>((resolve) => {
    started = resolve
  })
  const hold = new Promise<void>((resolve) => {
    finish = resolve
  })
  mockRunTarget.mockReset().mockImplementationOnce(async () => {
    started()
    await hold
    return sample()
  })
  const writer = executeCliEvalProject(doc, file)
  await active
  try {
    const before = await readFile(file + ".tasks", "utf8")
    await expect(executeCliEvalProject(doc, file)).rejects.toThrow(/writer/)
    await expect(executeCliEvalProject({ ...doc, randomSeed: 72 }, file)).rejects.toThrow(/writer/)
    expect(await readFile(file + ".tasks", "utf8")).toEqual(before)
  } finally {
    finish()
    await writer
  }
  expect(mockRunTarget).toHaveBeenCalledTimes(1)
  expect((await executeCliEvalProject(doc, file)).checkpoint).toMatchObject({ status: "completed" })
})

it("exposes the completed prefix of a torn journal without authorizing another dispatch", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "eval-tail-")), "run.json")
  const doc = { project: soloProject(), cases: [{ id: "case-1", input: "test" }] }
  mockRunTarget.mockReset().mockResolvedValue(sample())
  const cp = (await executeCliEvalProject(doc, file)).checkpoint as CliEvalCheckpoint
  const initial = { ...cp, status: "running" as const, samples: [], completedTasks: 0, sequence: 0 }
  await writeFile(file, JSON.stringify(initial))
  const entry = JSON.stringify({
    planDigest: cp.planDigest,
    sequence: 1,
    index: 0,
    sample: cp.samples[0],
    spentCost: 0,
    completedTasks: 1,
    totalTasks: 2,
    updatedAt: cp.updatedAt,
  })
  const journal = entry + '\n{"planDigest":'
  await writeFile(file + ".tasks", journal)
  const prefix = await readCliJournal(file, { ...initial, samples: [] })
  expect(prefix).toMatchObject({
    status: "interrupted",
    completedTasks: 1,
    samples: JSON.parse(JSON.stringify(cp.samples)),
  })
  expect(prefix.recommendation).toBeUndefined()
  for (const subcommand of ["status", "report", "export"]) {
    const output: string[] = []
    const errors: string[] = []
    const code = await evalCommand(
      {
        command: "eval",
        subcommand,
        positionals: [file],
        rest: [],
        help: false,
        version: false,
        flags: { output: file + "-prefix", password: "local fixture", plaintext: true },
      },
      {
        out: {
          json: (value) => output.push(JSON.stringify(value)),
          write: (value) => output.push(value),
          error: (value) => errors.push(value),
        },
      }
    )
    expect(code).toBe(1)
    expect(errors).toEqual([])
    const serialized =
      subcommand === "export" ? await readFile(file + "-prefix.json", "utf8") : output.join("")
    expect(JSON.parse(serialized)).toEqual(JSON.parse(JSON.stringify(prefix)))
  }
  expect(await readFile(file, "utf8")).toBe(JSON.stringify(initial))
  expect(await executeCliEvalProject(doc, file)).toMatchObject({
    exitCode: 1,
    checkpoint: { status: "interrupted" },
  })
  expect(await readFile(file + ".tasks", "utf8")).toBe(journal)
  expect(mockRunTarget).toHaveBeenCalledTimes(1)
  await writeFile(file + ".tasks", "{bad}\n" + entry + "\n")
  await expect(readCliJournal(file, initial)).rejects.toThrow()
  const invalidIndex = { ...JSON.parse(entry), index: -1 }
  await writeFile(file + ".tasks", JSON.stringify(invalidIndex) + "\n")
  await expect(readCliJournal(file, initial)).rejects.toThrow(/journal/)
})

it("does not charge a request rejected before dispatch by the final message budget", async () => {
  const p = soloProject()
  p.variants[0].price = { currency: "USD", inputPerMillion: 1, outputPerMillion: 0 }
  p.budget.hardCap = 0.00054
  const file = path.join(await mkdtemp(path.join(tmpdir(), "eval-budget-")), "run.json")
  const doc = { project: p, cases: [{ id: "case-1", input: "question" }] }
  mockRunTarget.mockReset()
  const result = await executeCliEvalProject(doc, file)
  expect(result.checkpoint).toMatchObject({
    spentCost: 0,
    completedTasks: 0,
    status: "paused",
    samples: [],
  })
  expect(mockRunTarget).not.toHaveBeenCalled()
  p.budget.hardCap = 0.001
  mockRunTarget.mockRejectedValue(new Error("transport failed after dispatch"))
  const attempted = await executeCliEvalProject(doc, file)
  expect((attempted.checkpoint as CliEvalCheckpoint).spentCost).toBeGreaterThan(0.00054)
  expect(mockRunTarget).toHaveBeenCalledTimes(1)
})
