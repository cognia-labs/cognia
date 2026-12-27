const mockVerifiedPreflight = jest.fn()
const mockStart = jest.fn()
const mockResume = jest.fn()
const mockStatus = jest.fn()
const mockRun = jest.fn()

jest.mock("@/lib/ai/eval/service", () => ({
  listDatasetSummaries: jest.fn(async () => [{ id: "dataset" }]),
  getRunDetail: jest.fn(async (id: string) => (id === "run" ? { runId: id } : undefined)),
  runEvalService: jest.fn(async () => ({
    reports: [{ runId: "run", targetLabel: "model", passAt1: 1, passHatK: 1, totalCostUsd: 0 }],
    gatePassed: true,
    deterministicOnly: true,
  })),
}))
jest.mock("@/lib/ai/eval/calibration/runner", () => ({
  runCalibration: jest.fn(async () => ({
    runId: "calibration",
    criterion: "quality",
    judgeModel: "judge",
    itemCount: 2,
    scoredCount: 2,
    erroredCount: 0,
    metrics: { accuracy: 1 },
  })),
}))
jest.mock("@/lib/ai/eval/runtime-context", () => ({
  loadEvalAppSettings: jest.fn(async () => ({ defaultProvider: "local" })),
  loadEvalRuntimeContext: jest.fn(async () => ({
    settings: { defaultProvider: "local" },
    localAccountId: "account",
  })),
}))
jest.mock("@/lib/ai/eval/project-service", () => ({
  EvalProjectService: class {
    verifiedPreflight = mockVerifiedPreflight
    start = mockStart
    pause = jest.fn()
    resume = mockResume
    cancel = jest.fn()
    status = mockStatus
    report = jest.fn()
    extendBudget = jest.fn()
  },
}))
const mockLoadExecution = jest.fn(() => ({
  createBrowserEvalOrchestrator: () => ({ run: mockRun }),
}))
jest.mock("@/lib/ai/eval/browser-execution", () => mockLoadExecution())
jest.mock("@/lib/ai/eval/artifact-crypto", () => ({
  loadOrCreateEvalArtifactKey: jest.fn(async () => new Uint8Array(32)),
}))
jest.mock("@cognia/eval-core", () => ({
  ...jest.requireActual("@cognia/eval-core"),
  deterministicScorers: () => [],
  SCORING_VERSION: 1,
}))
jest.mock("@/lib/app-version", () => ({ APP_VERSION: "test" }))

import { activatePluginRuntimeAccount } from "../security/account-runtime-gate"
const { createEvalAPI } = jest.requireActual<typeof import("./eval-api")>("./eval-api")

describe("createEvalAPI", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockVerifiedPreflight.mockResolvedValue({
      result: { ok: true },
      environmentCompatibility: { checkedAt: 1 },
    })
    mockStart.mockResolvedValue({ id: "experiment", state: "queued" })
    mockStatus.mockResolvedValue({ experiment: { state: "running" } })
  })

  it("aborts a pending read when the active account changes", async () => {
    const pending = createEvalAPI().getRun("run")
    activatePluginRuntimeAccount("next-account")
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })

  it.each(["start", "resume"] as const)(
    "keeps status usable if %s cannot load execution",
    async (action) => {
      jest.resetModules()
      const unavailable = new Error("execution chunk unavailable")
      mockLoadExecution.mockImplementationOnce(() => {
        throw unavailable
      })
      const api = createEvalAPI()
      await expect(
        api.runProject({ action: "status", experimentId: "experiment" })
      ).resolves.toEqual({ experiment: { state: "running" } })
      await expect(
        api.runProject({ action, projectId: "project", experimentId: "experiment" })
      ).rejects.toBe(unavailable)
      expect(mockResume).not.toHaveBeenCalled()
      expect(mockStart).not.toHaveBeenCalled()
      expect(mockRun).not.toHaveBeenCalled()
    }
  )

  it.each(["start", "resume"] as const)("cancels %s while execution loads", async (action) => {
    jest.resetModules()
    const controller = new AbortController()
    mockLoadExecution.mockImplementationOnce(() => {
      controller.abort()
      return { createBrowserEvalOrchestrator: () => ({ run: mockRun }) }
    })
    await expect(
      createEvalAPI().runProject({
        action,
        projectId: "project",
        experimentId: "experiment",
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(mockStart).not.toHaveBeenCalled()
    expect(mockResume).not.toHaveBeenCalled()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it("cancels pending dataset requests before execution", async () => {
    const controller = new AbortController()
    const pending = createEvalAPI().runDataset({
      datasetId: "dataset",
      model: "model",
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect((await import("@/lib/ai/eval/service")).runEvalService).not.toHaveBeenCalled()
  })

  it("runs a dataset through the canonical service", async () => {
    await expect(
      createEvalAPI().runDataset({ datasetId: "dataset", model: "model" })
    ).resolves.toEqual(expect.objectContaining({ runIds: ["run"], passAt1: 1, gatePassed: true }))
    expect((await import("@/lib/ai/eval/service")).runEvalService).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetId: "dataset",
        config: expect.objectContaining({
          targets: [expect.objectContaining({ kind: "chat", model: "model" })],
        }),
      })
    )
  })

  it("lists datasets and reads runs without starting an experiment", async () => {
    const api = createEvalAPI()
    await expect(api.listDatasets()).resolves.toEqual([{ id: "dataset" }])
    await expect(api.getRun("run")).resolves.toEqual({ runId: "run" })
    await expect(api.getRun("missing")).resolves.toBeUndefined()
    expect(mockStart).not.toHaveBeenCalled()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it("runs a chat target in a workspace root and refuses any other directory", async () => {
    const { useProjectStore } = await import("@/stores/project/project-store")
    useProjectStore.setState({
      projects: [{ id: "ws", name: "Repo", roots: [{ id: "r", path: "/repo", isPrimary: true }] }],
    } as never)
    await createEvalAPI().runDataset({ datasetId: "dataset", model: "model", cwd: "/repo/" })
    expect((await import("@/lib/ai/eval/service")).runEvalService).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          targets: [expect.objectContaining({ kind: "chat", cwd: "/repo/" })],
        }),
      })
    )
    await expect(
      createEvalAPI().runDataset({ datasetId: "dataset", model: "model", cwd: "/etc" })
    ).rejects.toThrow(/cwd must be a root/)
  })

  it("validates target-specific identifiers", async () => {
    const api = createEvalAPI()
    await expect(api.runDataset({ datasetId: "dataset", targetKind: "team" })).rejects.toThrow(
      /teamId/
    )
    await expect(api.runDataset({ datasetId: "dataset" })).rejects.toThrow(/model/)
    await expect(api.runCalibration({ setId: "" })).rejects.toThrow(/setId/)
  })

  it("starts and reports a durable project", async () => {
    const api = createEvalAPI()
    await expect(api.runProject({ action: "start", projectId: "project" })).resolves.toEqual({
      experimentId: "experiment",
      state: "queued",
    })
    expect(mockRun).toHaveBeenCalledWith("experiment")
    await expect(api.runProject({ action: "status", experimentId: "experiment" })).resolves.toEqual(
      { experiment: { state: "running" } }
    )
  })
})

it("accepts a pinned version and an explicit judge override", async () => {
  await createEvalAPI().runDataset({
    datasetId: "d",
    workflowId: "wf",
    versionId: "v1",
    targetKind: "workflow",
    judgeModel: "judge-2",
  })
  expect((await import("@/lib/ai/eval/service")).runEvalService).toHaveBeenCalledWith(
    expect.objectContaining({
      judgeModel: "judge-2",
      config: expect.objectContaining({ targets: [expect.objectContaining({ versionId: "v1" })] }),
    })
  )
})

it("runs the target and the judge on the providers a plugin names", async () => {
  await createEvalAPI().runDataset({
    datasetId: "d",
    model: "gpt-4o",
    provider: "relay",
    judgeModel: "judge-2",
    judgeProvider: "anthropic",
  })
  expect((await import("@/lib/ai/eval/service")).runEvalService).toHaveBeenCalledWith(
    expect.objectContaining({
      judgeModel: "judge-2",
      judgeProvider: "anthropic",
      config: expect.objectContaining({
        targets: [expect.objectContaining({ model: "gpt-4o", providerId: "relay" })],
      }),
    })
  )
})
