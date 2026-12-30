const mockVerifiedPreflight = jest.fn()
const mockStart = jest.fn()
const mockResume = jest.fn()
const mockStatus = jest.fn()
const mockRun = jest.fn()

jest.mock("@/lib/ai/eval/service", () => ({
  listDatasetSummaries: jest.fn(async () => [{ id: "dataset" }]),
  getRunDetail: jest.fn(async (id: string) => (id === "run" ? { runId: id } : undefined)),
  runEvalService: jest.fn(async () => ({
    reports: [
      {
        runId: "run",
        status: "completed",
        caseCount: 3,
        gradedCaseCount: 2,
        ungradedCaseCount: 1,
        config: { scorerIds: ["exact-match"], k: 10 },
        targetLabel: "model",
        passAt1: 1,
        passHatK: 1,
        totalCostUsd: 0,
      },
    ],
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
const mockRuntimeCancel = jest.fn(async (_id: string) => {})
const mockRuntimeStart = jest.fn(async (_id: string, _options: unknown) => "experiment")
const mockRuntimeResume = jest.fn(async (_id: string, _signal?: AbortSignal) => {})
const mockLoadExecution = jest.fn(() => ({
  getEvalExecutionRuntime: () => ({
    start: mockRuntimeStart,
    resume: mockRuntimeResume,
    cancel: mockRuntimeCancel,
    status: async () => ({ state: "queued" }),
  }),
}))
jest.mock("@/lib/ai/eval/execution-runtime", () => mockLoadExecution())
jest.mock("@/lib/ai/eval/browser-execution", () => ({
  createBrowserEvalOrchestrator: () => ({ run: mockRun }),
}))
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
    const pending = createEvalAPI("cognia-eval").getRun("run")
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
      const api = createEvalAPI("cognia-eval")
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
      return {
        getEvalExecutionRuntime: () => ({
          start: mockRuntimeStart,
          resume: mockRuntimeResume,
          cancel: mockRuntimeCancel,
          status: async () => ({ state: "queued" }),
        }),
      }
    })
    await expect(
      createEvalAPI("cognia-eval").runProject({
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

  it("cancels active project execution before reporting its durable status", async () => {
    const api = createEvalAPI("cognia-eval")
    await api.runProject({ action: "cancel", experimentId: "experiment" })
    expect(mockRuntimeCancel).toHaveBeenCalledWith("experiment")
    expect(mockRuntimeCancel.mock.invocationCallOrder[0]).toBeLessThan(
      mockStatus.mock.invocationCallOrder[0]
    )
  })

  it("cancels pending dataset requests before execution", async () => {
    const controller = new AbortController()
    const pending = createEvalAPI("cognia-eval").runDataset({
      datasetId: "dataset",
      model: "model",
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect((await import("@/lib/ai/eval/service")).runEvalService).not.toHaveBeenCalled()
  })

  it("rejects any unknown explicit scoring id before execution", async () => {
    await expect(
      createEvalAPI("cognia-eval").runDataset({
        datasetId: "d",
        model: "m",
        scorerIds: ["exact-match", "exact_match"],
      })
    ).rejects.toThrow(/exact_match/)
    expect((await import("@/lib/ai/eval/service")).runEvalService).not.toHaveBeenCalled()
  })

  it("reviews the resolved plan once and keeps the accepted repetition and scorer settings", async () => {
    const settings = { evalSettings: { defaultK: 10, defaultScorerIds: ["exact-match"] } }
    const { createEvalAPI: currentEvalAPI } = await import("./eval-api")
    const { loadEvalAppSettings } = await import("@/lib/ai/eval/runtime-context")
    jest.mocked(loadEvalAppSettings).mockResolvedValueOnce(settings as never)
    const { getPluginConsentBroker } = await import("../security/consent-broker")
    const request = jest.spyOn(getPluginConsentBroker(), "request").mockResolvedValueOnce(false)
    try {
      const signal = new AbortController().signal
      const out = await currentEvalAPI("cognia-eval").runDataset({
        datasetId: "d",
        model: "m",
        signal,
      })
      expect(out).toMatchObject({
        status: "completed",
        graded: 2,
        ungraded: 1,
        scorerIds: ["exact-match"],
        k: 10,
      })
      const { runEvalService } = await import("@/lib/ai/eval/service")
      const submitted = jest.mocked(runEvalService).mock.calls[0][0]
      settings.evalSettings.defaultScorerIds[0] = "cost"
      expect(submitted.config).toMatchObject({ k: 10, scorerIds: ["exact-match"] })
      expect(submitted.signal).toBe(signal)
      const plan = { caseCount: 3, k: 10, scorerIds: ["exact-match"] }
      await expect(submitted.reviewPlan!(plan)).rejects.toThrow(/declined/)
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ permission: "tests:run", pluginId: "cognia-eval" }),
        expect.objectContaining({
          signal,
          preview: { kind: "evaluation", ...plan, datasetId: "d", target: "m" },
        })
      )
    } finally {
      request.mockRestore()
    }
  })

  it("runs a dataset through the canonical service", async () => {
    await expect(
      createEvalAPI("cognia-eval").runDataset({ datasetId: "dataset", model: "model" })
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
    const api = createEvalAPI("cognia-eval")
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
    await createEvalAPI("cognia-eval").runDataset({
      datasetId: "dataset",
      model: "model",
      cwd: "/repo/",
    })
    expect((await import("@/lib/ai/eval/service")).runEvalService).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          targets: [expect.objectContaining({ kind: "chat", cwd: "/repo/" })],
        }),
      })
    )
    await expect(
      createEvalAPI("cognia-eval").runDataset({ datasetId: "dataset", model: "model", cwd: "/etc" })
    ).rejects.toThrow(/cwd must be a root/)
  })

  it("validates target-specific identifiers", async () => {
    const api = createEvalAPI("cognia-eval")
    await expect(api.runDataset({ datasetId: "dataset", targetKind: "team" })).rejects.toThrow(
      /teamId/
    )
    await expect(api.runDataset({ datasetId: "dataset" })).rejects.toThrow(/model/)
    await expect(api.runCalibration({ setId: "" })).rejects.toThrow(/setId/)
  })

  it("starts and reports a durable project", async () => {
    const api = createEvalAPI("cognia-eval")
    await expect(api.runProject({ action: "start", projectId: "project" })).resolves.toEqual({
      experimentId: "experiment",
      state: "queued",
    })
    expect(mockRuntimeStart).toHaveBeenCalledWith(
      "project",
      expect.objectContaining({ executionProtocol: null })
    )
    expect(mockStart).not.toHaveBeenCalled()
    expect(mockRun).not.toHaveBeenCalled()
    const signal = new AbortController().signal
    await api.runProject({ action: "resume", experimentId: "experiment", signal })
    expect(mockRuntimeResume).toHaveBeenCalledWith("experiment", signal)
    expect(mockResume).not.toHaveBeenCalled()
    await expect(api.runProject({ action: "status", experimentId: "experiment" })).resolves.toEqual(
      { experiment: { state: "running" } }
    )
  })
})

it("accepts a pinned version and an explicit judge override", async () => {
  await createEvalAPI("cognia-eval").runDataset({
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
  await createEvalAPI("cognia-eval").runDataset({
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
