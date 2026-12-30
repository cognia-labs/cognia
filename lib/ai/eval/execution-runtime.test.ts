/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { EvalEnvironmentCompatibility, EvalProject } from "@cognia/eval-core"
import type { AppSettings } from "@cognia/agent-config-types"
import { getDb, __resetDbForTesting } from "@/lib/db/schema"
import { EvalProjectService } from "./project-service"
import {
  EvalExecutionRuntime,
  EvalRuntimeScopeError,
  getEvalExecutionRuntime,
  type EvalExecutionRuntimeOptions,
} from "./execution-runtime"
import { useAccountStore } from "@/stores/account/account-store"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import type { createBrowserEvalOrchestrator } from "./browser-execution"

jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: { getState: jest.fn(), subscribe: jest.fn() },
}))
jest.mock("./runtime-context", () => ({ loadEvalAppSettings: jest.fn() }))
jest.mock("./environment-preflight", () => ({ checkEvalEnvironmentCompatibility: jest.fn() }))
jest.mock("./browser-execution", () => ({ createBrowserEvalOrchestrator: jest.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
async function waitFor(check: () => void | Promise<void>) {
  for (let i = 0; i < 100; i++) {
    try {
      await check()
      return
    } catch (error) {
      if (i === 99) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
const project = (): EvalProject => ({
  id: "project-1",
  name: "Selection",
  mode: "model",
  dataset: {
    datasetId: "dataset-1",
    version: 2,
    digest: "sha256:dataset",
    caseIds: Array.from({ length: 30 }, (_, i) => `case-${i}`),
    holdoutCaseIds: Array.from({ length: 30 }, (_, i) => `case-${i}`),
    requiredModalities: ["text"],
  },
  variants: ["a", "b"].map((id) => ({
    id,
    name: id,
    kind: "model" as const,
    providerId: `provider-${id}`,
    modelId: `model-${id}`,
    runtimeTarget: "web" as const,
    isLocal: true,
    capabilities: ["text" as const],
    available: true,
    credentialReady: true,
  })),
  decisionPolicy: {
    formal: false,
    dimensions: [{ metric: "quality", direction: "maximize", weight: 1 }],
    constraints: [],
    confidenceLevel: 0.95,
    minimumEffectiveCases: 30,
  },
  budget: { currency: "USD", hardCap: 10, confirmed: true },
  judgePolicy: { enabled: false, calibrated: false, anchorCount: 0, kappa: 0, accuracy: 0 },
  privacyPolicy: { cloudPiiMode: "redact", mediaClearance: "local-only" },
  retentionDays: 90,
  createdAt: 1,
  updatedAt: 1,
})

const environment: EvalEnvironmentCompatibility = {
  checkedAt: 50,
  runtimeByVariant: { a: { available: true }, b: { available: true } },
  storage: { status: "available", requiredBytes: 1, availableBytes: 100 },
}

describe("scope-owned evaluation execution", () => {
  const runtimes: EvalExecutionRuntime[] = []
  function setup(overrides: Partial<EvalExecutionRuntimeOptions> = {}) {
    const done = deferred<void>()
    const engine = {
      run: jest.fn(() => done.promise),
      cancel: jest.fn(async () => {}),
      interrupt: jest.fn(),
    }
    const key = new Uint8Array(32).fill(7)
    const acquireLock = jest.fn(async () => true)
    const createOrchestrator = jest.fn(() => engine) as unknown as jest.MockedFunction<
      typeof createBrowserEvalOrchestrator
    >
    const runtime = new EvalExecutionRuntime({
      scope: { accountId: "account-a", targetId: "web", routingGeneration: 1 },
      db: getDb(),
      assertActive: () => {},
      loadKey: async () => key,
      loadSettings: async () => ({}) as AppSettings,
      createOrchestrator,
      checkEnvironment: async () => environment,
      acquireLock,
      ...overrides,
    })
    runtimes.push(runtime)
    return { runtime, done, engine, key, acquireLock, createOrchestrator }
  }
  async function seed(state: "running" | "paused" = "running") {
    await getDb().evalProjects.put(project())
    const experiment = await new EvalProjectService().start("project-1", {
      appVersion: "1",
      scorerVersions: {},
      randomSeed: 1,
      environmentCompatibility: environment,
    })
    await getDb().evalExperiments.update(experiment.id, { state })
    return experiment.id
  }
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)
  afterEach(() => {
    for (const runtime of runtimes.splice(0)) runtime.dispose()
  })

  it("withholds the previous winner when a review revision has not been recomputed", async () => {
    const experimentId = await seed("paused")
    const { runtime } = setup()
    const db = getDb()
    await db.evalRecommendations.add({
      id: "result",
      experimentId,
      evidenceDigest: "digest",
      createdAt: 1,
      result: {
        status: "recommended",
        recommendedVariantId: "a",
        paretoVariantIds: ["a"],
        utilityByVariant: { a: 1 },
        excluded: [],
      },
    })
    expect((await runtime.report(experimentId)).recommendation?.result.status).toBe("recommended")
    await db.evalReviewBatches.add({
      id: "batch",
      experimentId,
      status: "open",
      blindedAssignmentDigest: "pairs",
      reviewRevision: 1,
      createdAt: 2,
      updatedAt: 2,
    })
    expect((await runtime.report(experimentId)).recommendation?.result).toMatchObject({
      status: "no_conclusion",
      reason: "review_pending",
    })
  })

  it("shares an in-flight start from a saved project with the editor without overwriting it", async () => {
    const { runtime, engine, done } = setup()
    const stored = project()
    await getDb().evalProjects.put(stored)
    const initial = runtime.start(stored.id)
    expect(runtime.start(stored)).toBe(initial)
    const id = await initial
    expect(await getDb().evalProjects.get(stored.id)).toEqual(stored)
    expect(engine.run).toHaveBeenCalledTimes(1)
    expect(await runtime.start(stored.id)).toBe(id)
    expect(engine.run).toHaveBeenCalledTimes(1)
    done.resolve()
  })

  it("cancels a pending start on a saved project before enqueueing", async () => {
    const controller = new AbortController()
    const { runtime, engine } = setup({
      loadKey: async () => {
        controller.abort()
        return new Uint8Array(32)
      },
    })
    const stored = project()
    await getDb().evalProjects.put(stored)
    await expect(runtime.start(stored.id, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(await getDb().evalExperiments.count()).toBe(0)
    expect(engine.run).not.toHaveBeenCalled()
  })

  it("keeps an interrupted resume paused if cancelled while the transaction reads it", async () => {
    const id = await seed("paused")
    const { runtime, engine, done } = setup()
    const controller = new AbortController()
    const db = getDb()
    let reads = 0
    const interrupt = (row: { id: string } | undefined) => {
      if (row?.id === id && ++reads === 2) controller.abort()
      return row
    }
    db.evalExperiments.hook("reading", interrupt)
    try {
      await expect(runtime.resume(id, controller.signal)).rejects.toMatchObject({
        name: "AbortError",
      })
      expect((await db.evalExperiments.get(id))?.state).toBe("paused")
      expect(engine.run).not.toHaveBeenCalled()
    } finally {
      db.evalExperiments.hook("reading").unsubscribe(interrupt)
      done.resolve()
    }
  })

  it("binds the compatible environment to the saved model even if the timestamp is unchanged", async () => {
    const db = getDb()
    const initial = project()
    await db.evalProjects.put(initial)
    const { runtime, engine, done } = setup({
      checkEnvironment: async (checked) => {
        await db.evalProjects.put({
          ...checked,
          variants: checked.variants.map((v) => ({ ...v, modelId: "other-model" })),
        })
        return environment
      },
    })
    try {
      await expect(runtime.start(initial.id, { executionProtocol: null })).rejects.toThrow(
        /project changed/i
      )
      expect(await db.evalExperiments.count()).toBe(0)
      expect(await db.evalTasks.count()).toBe(0)
      expect(engine.run).not.toHaveBeenCalled()
    } finally {
      done.resolve()
    }
  })

  it("deduplicates simultaneous starts and keeps execution alive after observer unmount", async () => {
    const { runtime, engine, done, createOrchestrator } = setup()
    const starting = runtime.start(project())
    expect(runtime.start(project())).toBe(starting)
    const id = await starting
    expect(engine.run).toHaveBeenCalledTimes(1)
    expect(await getDb().evalExperiments.count()).toBe(1)
    const unsubscribe = runtime.subscribe(id, () => {})
    unsubscribe()
    expect(engine.interrupt).not.toHaveBeenCalled()
    expect(createOrchestrator.mock.calls[0][0].scope?.db).toBe(getDb())
    done.resolve()
  })

  it("pre-registers the production Agent run as a seeded balanced three-repetition experiment", async () => {
    const { runtime, engine, done, createOrchestrator } = setup()
    const agentProject = {
      ...project(),
      mode: "agent" as const,
      variants: project().variants.map((variant) => ({ ...variant, kind: "chat" as const })),
    }
    const id = await runtime.start(agentProject, { randomSeed: 42 })
    const experiment = await getDb().evalExperiments.get(id)
    expect(experiment?.manifest.executionProtocol).toEqual({
      kind: "balanced",
      repetitions: 3,
      outerConcurrency: 1,
    })
    expect(experiment?.manifest.randomSeed).toBe(42)
    expect(await getDb().evalTasks.where("experimentId").equals(id).count()).toBe(180)
    expect(engine.run).toHaveBeenCalledWith(id)
    expect(createOrchestrator.mock.calls[0][1]).toEqual({ mode: "agent" })
    done.resolve()
  })

  it("reattaches observers to the live owner without treating its run as crashed", async () => {
    const { runtime, engine } = setup()
    const id = await runtime.start(project())
    await getDb().evalExperiments.update(id, { state: "running" })
    await expect(runtime.recover()).resolves.toEqual([{ experimentId: id, state: "running" }])
    expect((await getDb().evalExperiments.get(id))?.state).toBe("running")
    expect(engine.run).toHaveBeenCalledTimes(1)
  })

  it("launches safely queued recovered work without creating another experiment", async () => {
    const id = await seed("paused")
    await getDb().evalExperiments.update(id, { state: "queued" })
    const { runtime, engine } = setup()
    await expect(runtime.start(project())).resolves.toBe(id)
    expect(await getDb().evalExperiments.count()).toBe(1)
    expect(engine.run).toHaveBeenCalledWith(id)
  })

  it("rejects late initialization after scope teardown before creating any experiment", async () => {
    const pending = deferred<Uint8Array>()
    const { runtime, engine } = setup({ loadKey: () => pending.promise })
    const start = runtime.start(project())
    runtime.dispose()
    pending.resolve(new Uint8Array(32))
    await expect(start).rejects.toBeInstanceOf(EvalRuntimeScopeError)
    expect(await getDb().evalExperiments.count()).toBe(0)
    expect(engine.run).not.toHaveBeenCalled()
  })

  it("interrupts execution, invalidates scoped dependencies, and notifies observers on disposal", async () => {
    const { runtime, engine, createOrchestrator, key } = setup()
    const id = await runtime.start(project())
    const onError = jest.fn()
    runtime.subscribe(id, () => {}, onError)
    const options = createOrchestrator.mock.calls[0][0]
    runtime.dispose()
    expect(engine.interrupt).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.any(EvalRuntimeScopeError))
    expect(() => options.scope?.assertActive()).toThrow(EvalRuntimeScopeError)
    expect(options.artifactKey).toEqual(new Uint8Array(32))
    expect(key[0]).toBe(7)
    await expect(runtime.status(id)).rejects.toBeInstanceOf(EvalRuntimeScopeError)
  })

  it("leaves another window's live run untouched and still permits read/cancel", async () => {
    const id = await seed()
    const { runtime, acquireLock } = setup({ acquireLock: jest.fn(async () => false) })
    await expect(runtime.recover()).resolves.toEqual([{ experimentId: id, state: "running" }])
    await expect(runtime.status(id)).resolves.toMatchObject({ state: "running" })
    await runtime.cancel(id)
    expect((await getDb().evalExperiments.get(id))?.state).toBe("cancelled")
    expect(acquireLock).not.toHaveBeenCalled()
  })

  it("re-reads recovery candidates after obtaining ownership", async () => {
    const id = await seed()
    const { runtime } = setup({
      acquireLock: async () => {
        await getDb().evalExperiments.update(id, { state: "completed" })
        return true
      },
    })
    await expect(runtime.recover()).resolves.toEqual([])
    expect((await getDb().evalExperiments.get(id))?.state).toBe("completed")
  })

  it("retries review initialization after a transient key failure", async () => {
    const loadKey = jest
      .fn()
      .mockRejectedValueOnce(new Error("key unavailable"))
      .mockResolvedValue(new Uint8Array(32))
    const { runtime } = setup({ loadKey })
    await expect(runtime.getReviewService()).rejects.toThrow("key unavailable")
    const service = await runtime.getReviewService()
    expect(await runtime.getReviewService()).toBe(service)
    expect(loadKey).toHaveBeenCalledTimes(2)
  })

  it("restarts queued work if resume races with a loop that already observed pause", async () => {
    const { runtime, engine, done } = setup()
    const id = await runtime.start(project())
    await runtime.pause(id)
    await runtime.resume(id)
    expect(engine.run).toHaveBeenCalledTimes(1)
    done.resolve()
    await waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2))
  })

  it("delivers execution failures to subscribed observers without a DB mutation", async () => {
    const { runtime, done } = setup()
    const id = await runtime.start(project())
    const listener = jest.fn()
    runtime.subscribe(id, listener)
    done.reject(new Error("execution transport failed"))
    await waitFor(() =>
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ error: "execution transport failed" })
      )
    )
  })

  it("observes a remote cancellation once and aborts the owned engine", async () => {
    const { runtime, engine } = setup()
    const id = await runtime.start(project())
    await getDb().evalExperiments.update(id, { state: "cancelled" })
    await waitFor(() => expect(engine.cancel).toHaveBeenCalledTimes(1))
    await getDb().evalExperiments.update(id, { updatedAt: Date.now() })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(engine.cancel).toHaveBeenCalledTimes(1)
  })
})

describe("active runtime lifetime", () => {
  let account: { unlockedAccountId: string; accountRevision: number; locked: boolean }
  let listeners: Set<() => void>
  beforeEach(() => {
    account = { unlockedAccountId: "account-a", accountRevision: 1, locked: false }
    listeners = new Set()
    jest
      .mocked(useAccountStore.getState)
      .mockImplementation(() => account as ReturnType<typeof useAccountStore.getState>)
    jest.mocked(useAccountStore.subscribe).mockImplementation((listener) => {
      const callback = listener as unknown as () => void
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    })
    setActiveRuntimeTargetContext("account-a", "web", 1)
  })
  afterEach(() => clearActiveRuntimeTargetContext())

  it("returns one owner through repeated UI acquisitions and disposes on direct target change", () => {
    const first = getEvalExecutionRuntime()
    expect(getEvalExecutionRuntime()).toBe(first)
    setActiveRuntimeTargetContext("account-a", "other-target", 2)
    expect(() => first.assertActive()).toThrow(EvalRuntimeScopeError)
    expect(getEvalExecutionRuntime()).not.toBe(first)
  })

  it("rejects recreation while account lock teardown is pending", () => {
    const first = getEvalExecutionRuntime()
    account = { ...account, locked: true, accountRevision: 2 }
    for (const listener of [...listeners]) listener()
    expect(() => first.assertActive()).toThrow(EvalRuntimeScopeError)
    expect(() => getEvalExecutionRuntime()).toThrow(EvalRuntimeScopeError)
    expect(listeners.size).toBe(0)
  })

  it("fences a replaced database even when account and target identifiers match", () => {
    const first = getEvalExecutionRuntime()
    __resetDbForTesting()
    expect(() => first.assertActive()).toThrow(EvalRuntimeScopeError)
    expect(getEvalExecutionRuntime()).not.toBe(first)
  })
})
