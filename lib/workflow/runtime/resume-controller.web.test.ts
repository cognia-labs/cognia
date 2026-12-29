/**
 * @jest-environment jsdom
 *
 * The same scan in a browser: no native plane, copies of a paired Host's runs
 * in the same table, and several tabs that share it. The scan on a Host is in
 * `resume-controller.test.ts`, and the reload itself in
 * `tests/e2e/workflows/approval-after-reload.spec.ts`.
 */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import type {
  VisualWorkflow,
  WorkflowNodeKind,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { registerPendingApproval, respondToApproval } from "./approval-registry"
import { executeDeployedWorkflow } from "./execution-authority"
import { runWorkflow } from "./orchestrator"
import { resumeInFlightRuns, watchAbandonedRuns } from "./resume-controller"
import { __resetRunLeaseForTesting, DEFAULT_LEASE_TTL_MS, getExecutorId } from "./run-lease"
import { hasNativeWorkflowPlane } from "./tauri-bridge"

jest.mock("./tauri-bridge", () => ({
  ...jest.requireActual<typeof import("./tauri-bridge")>("./tauri-bridge"),
  hasNativeWorkflowPlane: jest.fn(() => false),
}))
jest.mock("@/lib/device/device-identity", () => ({
  ...jest.requireActual<typeof import("@/lib/device/device-identity")>(
    "@/lib/device/device-identity"
  ),
  getDeviceId: async () => "this-browser",
}))

jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()
const STEP = "action.test.resumed-step" as WorkflowNodeKind
const executed: string[] = []

/** What `navigator.locks` would list: the locks of the tabs that are open. */
const openTabs = new Set<string>()
const lockOf = (executorId: string) => `cognia:workflow-executor:${executorId}`
const locks = {
  request: async (name: string, callback: () => Promise<void>) => {
    openTabs.add(name)
    await callback()
    openTabs.delete(name)
  },
  query: async () => ({ held: [...openTabs].map((name) => ({ name })) }),
}

const watchers: Array<() => void> = []
const watch = (...args: Parameters<typeof watchAbandonedRuns>) => {
  const stop = watchAbandonedRuns(...args)
  watchers.push(stop)
  return stop
}

beforeAll(async () => {
  await dbFixture.initialize()
  registerNodeExecutor({
    kind: STEP,
    typeVersion: 1,
    execute: async (ctx) => {
      executed.push(ctx.runId)
      return { output: { ok: true } }
    },
  })
})
beforeEach(async () => {
  // Every test is a newly loaded tab.
  __resetRunLeaseForTesting()
  await dbFixture.restore()
  await getDb().workflowRuns.clear()
  await getDb().workflowWaitpoints.clear()
  jest.mocked(hasNativeWorkflowPlane).mockReturnValue(false)
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks })
  openTabs.clear()
  executed.length = 0
})
afterEach(() => {
  for (const stop of watchers.splice(0)) stop()
  Reflect.deleteProperty(navigator, "locks")
})
afterAll(dbFixture.dispose)

const workflow: VisualWorkflow = {
  id: "wf_web",
  schemaVersion: 2,
  name: "Web",
  createdAt: 0,
  updatedAt: 0,
  nodes: [
    {
      id: "start",
      type: "trigger.manual",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "Start", params: {} },
    },
    {
      id: "step",
      type: STEP,
      typeVersion: 1,
      position: { x: 0, y: 100 },
      data: { label: "Step", params: {} },
    },
  ],
  edges: [{ id: "e1", source: "start", target: "step" }],
  settings: {
    errorPolicy: "stop",
    timeoutMs: 600_000,
    concurrency: 5,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
  },
}

const leaseOf = (ownerId: string, expiresInMs: number) => ({
  ownerId,
  claimedAt: Date.now() - 60_000,
  expiresAt: Date.now() + expiresInMs,
})

/** A run this browser started a minute ago, driven by a tab that has closed. */
function abandonedRun(id: string, over: Partial<WorkflowRunRow> = {}): WorkflowRunRow {
  return {
    id,
    workflowId: workflow.id,
    status: "running",
    triggerKind: "trigger.manual",
    triggerId: "start",
    triggerPayload: {},
    startedAt: Date.now() - 60_000,
    workflowSnapshot: workflow,
    startedOnDeviceId: "this-browser",
    attempt: 1,
    // A reloaded tab leaves its lease behind, live for most of its term.
    lease: leaseOf("exec_closed", DEFAULT_LEASE_TTL_MS),
    ...over,
  }
}

const statusOf = async (id: string) => (await getDb().workflowRuns.get(id))?.status

async function waitUntil(done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5_000
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("condition not met within 5 s")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Long enough for a wrongly started run to reach its step. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250))

const openApproval = (runId: string) =>
  registerPendingApproval({
    approvalId: `apr_${runId}`,
    runId,
    workflowId: workflow.id,
    stepId: "gate",
    title: "Go on?",
    requestedAt: Date.now(),
  })
const approve = (runId: string) =>
  respondToApproval(`apr_${runId}`, { decision: "approved", respondedBy: "test" })

describe("the scan after a reload", () => {
  it("continues a run of the closed tab at once, without waiting for its lease to end", async () => {
    await getDb().workflowRuns.put(abandonedRun("run_reloaded"))
    const result = await resumeInFlightRuns()
    expect(result).toMatchObject({ attempted: 1, started: 1, deferred: 0 })
    await expect(result.settled).resolves.toMatchObject({ succeeded: 1 })
    expect(executed).toEqual(["run_reloaded"])
    expect(await getDb().workflowRuns.get("run_reloaded")).toMatchObject({
      status: "succeeded",
      startedOnDeviceId: "this-browser",
    })
  })

  it("leaves copies of a Host's runs and another device's runs alone", async () => {
    await getDb().workflowRuns.bulkPut([
      abandonedRun("run_host_copy", { startedOnDeviceId: undefined, lease: undefined }),
      abandonedRun("run_other_device", { startedOnDeviceId: "other-browser", lease: undefined }),
      abandonedRun("run_host_queued", {
        startedOnDeviceId: undefined,
        lease: undefined,
        status: "pending",
        queuedAt: 1,
      }),
    ])
    expect((await resumeInFlightRuns()).attempted).toBe(0)
    await settle()
    expect(executed).toEqual([])
  })

  it("does not promote a Host's queued copy ahead of this browser's own queued run", async () => {
    const queued = { status: "pending", lease: undefined, attempt: undefined } as const
    await getDb().workflowRuns.bulkPut([
      abandonedRun("run_host_queued", { ...queued, startedOnDeviceId: undefined, queuedAt: 1 }),
      abandonedRun("run_own_queued", { ...queued, queuedAt: 2 }),
    ])
    await resumeInFlightRuns()
    await waitUntil(async () => (await statusOf("run_own_queued")) === "succeeded")
    expect(executed).toEqual(["run_own_queued"])
    expect(await getDb().workflowRuns.get("run_host_queued")).toMatchObject({
      status: "pending",
      queuedAt: 1,
    })
  })

  // Browsers slow the timers of a tab in the background.
  it("leaves a run to an open tab even when that tab renewed its lease too late", async () => {
    openTabs.add(lockOf("exec_background"))
    await getDb().workflowRuns.put(
      abandonedRun("run_background", { lease: leaseOf("exec_background", -60_000) })
    )
    const stop = new AbortController()
    const result = await resumeInFlightRuns({ signal: stop.signal })
    expect(result).toMatchObject({ started: 0, deferred: 1 })
    await settle()
    stop.abort()
    expect(executed).toEqual([])
  })

  it("gives a tab that has just admitted a run the time to claim it", async () => {
    await getDb().workflowRuns.put(
      abandonedRun("run_starting", { lease: undefined, startedAt: Date.now() })
    )
    const stop = new AbortController()
    const result = await resumeInFlightRuns({ signal: stop.signal })
    expect(result).toMatchObject({ started: 0, deferred: 1 })
    stop.abort()
  })

  it("goes by the lease alone in a browser without Web Locks", async () => {
    Reflect.deleteProperty(navigator, "locks")
    await getDb().workflowRuns.bulkPut([
      abandonedRun("run_leased"),
      abandonedRun("run_expired", { lease: leaseOf("exec_closed", -1) }),
    ])
    const stop = new AbortController()
    const result = await resumeInFlightRuns({ signal: stop.signal })
    expect(result).toMatchObject({ started: 1, deferred: 1 })
    await result.settled
    stop.abort()
    expect(executed).toEqual(["run_expired"])
  })
})

describe("watchAbandonedRuns", () => {
  it("continues a run whose tab closed once its approval is answered here", async () => {
    watch()
    await getDb().workflowRuns.put(abandonedRun("run_answered"))
    await openApproval("run_answered")
    await settle()
    expect(executed).toEqual([])

    expect(await approve("run_answered")).toEqual({ ok: true })
    await waitUntil(async () => (await statusOf("run_answered")) === "succeeded")
    expect(executed).toEqual(["run_answered"])
  })

  it("does the same for a run from before runs were marked, once its lease has ended", async () => {
    watch()
    await getDb().workflowRuns.put(
      abandonedRun("run_unmarked", {
        startedOnDeviceId: undefined,
        lease: leaseOf("exec_closed", -1),
      })
    )
    await openApproval("run_unmarked")
    await approve("run_unmarked")
    await waitUntil(async () => (await statusOf("run_unmarked")) === "succeeded")
    expect(executed).toEqual(["run_unmarked"])
  })

  it("leaves an answered run to the open tab that waits for the answer", async () => {
    watch()
    openTabs.add(lockOf("exec_open"))
    await getDb().workflowRuns.put(
      abandonedRun("run_open_tab", { lease: leaseOf("exec_open", DEFAULT_LEASE_TTL_MS) })
    )
    await openApproval("run_open_tab")
    await approve("run_open_tab")
    await settle()
    expect(executed).toEqual([])
  })

  it("scans again when the person comes back to this tab", async () => {
    watch()
    await getDb().workflowRuns.put(abandonedRun("run_other_tab"))
    window.dispatchEvent(new Event("focus"))
    await waitUntil(async () => (await statusOf("run_other_tab")) === "succeeded")
    expect(executed).toEqual(["run_other_tab"])
  })

  it.each([
    ["it was stopped", () => watch()()],
    [
      "the runtime shut down",
      () => {
        const runtime = new AbortController()
        watch({ signal: runtime.signal })
        runtime.abort()
      },
    ],
    [
      "this is a Host, which drives all its runs already",
      () => {
        jest.mocked(hasNativeWorkflowPlane).mockReturnValue(true)
        watch()
        jest.mocked(hasNativeWorkflowPlane).mockReturnValue(false)
      },
    ],
  ])("does nothing once %s", async (_name, arrange) => {
    arrange()
    await getDb().workflowRuns.put(abandonedRun("run_unwatched"))
    await openApproval("run_unwatched")
    await approve("run_unwatched")
    window.dispatchEvent(new Event("focus"))
    await settle()
    expect(executed).toEqual([])
  })
})

describe("a run started in this browser", () => {
  it("carries this browser's mark when it is a draft", async () => {
    await runWorkflow({
      workflow,
      trigger: { workflowId: workflow.id, kind: "trigger.manual", payload: {}, originAt: 0 },
      runId: "run_draft",
    })
    expect((await getDb().workflowRuns.get("run_draft"))?.startedOnDeviceId).toBe("this-browser")
  })

  it("carries it from admission on when it is a published run", async () => {
    const published = await createWorkflow({
      name: "Published",
      nodes: workflow.nodes,
      edges: workflow.edges,
      settings: {
        ...workflow.settings,
        concurrency: 1,
        overflow: { mode: "queue", maxQueueDepth: 5 },
      },
    })
    await publishWorkflow(published.id, 10)
    // The slot is taken, so the run stays as its admission wrote it.
    await getDb().workflowRuns.put(abandonedRun("run_busy", { workflowId: published.id }))
    const { runId } = await executeDeployedWorkflow({
      workflowId: published.id,
      entrypoint: "http",
      caller: "test",
      triggerKind: "trigger.manual",
      payload: {},
    })
    expect(await getDb().workflowRuns.get(runId)).toMatchObject({
      status: "pending",
      queuedAt: expect.any(Number),
      startedOnDeviceId: "this-browser",
    })
  })
})

describe("the lock of a tab that drives runs", () => {
  it("is held from the first claim on, so other tabs can see it", async () => {
    await getDb().workflowRuns.put(abandonedRun("run_locked"))
    await (
      await resumeInFlightRuns()
    ).settled
    expect([...openTabs]).toContain(lockOf(getExecutorId()))
  })
})
