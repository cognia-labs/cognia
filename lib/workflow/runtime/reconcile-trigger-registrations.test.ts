import {
  projectWorkflowTriggerRegistrations,
  reconcileWorkflowTriggerRegistrations,
} from "./reconcile-trigger-registrations"
import {
  getWorkflowTriggerHealth,
  offerTriggerListenerRetry,
  resetWorkflowTriggerHealthForTest,
} from "./trigger-registration-health"
import { listWorkflows } from "@/lib/db/workflows"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { reconcileWorkflowCronTriggers } from "./cron-catchup"
import { hasNativeWorkflowPlane } from "./tauri-bridge"
import { syncWorkflowTriggers, unsyncWorkflowTriggers } from "./webhook-bridge"

jest.mock("@/lib/db/workflows", () => ({ listWorkflows: jest.fn() }))
jest.mock("@/lib/db/workflow-deployments", () => ({ resolveWorkflowDeployment: jest.fn() }))
jest.mock("./webhook-bridge", () => ({
  syncWorkflowTriggers: jest.fn(),
  unsyncWorkflowTriggers: jest.fn(),
}))
jest.mock("./cron-catchup", () => ({ reconcileWorkflowCronTriggers: jest.fn() }))
jest.mock("./tauri-bridge", () => ({ hasNativeWorkflowPlane: jest.fn(() => true) }))

beforeEach(() => {
  jest.clearAllMocks()
  resetWorkflowTriggerHealthForTest()
})

it("reconciles deployments, removes drafts, reports failures and continues to other workflows", async () => {
  const rows = ["bad", "good", "draft"].map((id) => ({
    id,
    nodes: [{ id: "t", type: "trigger.cron", data: {} }],
    published: { deploymentId: id },
  }))
  jest.mocked(listWorkflows).mockResolvedValue(rows as never)
  jest.mocked(resolveWorkflowDeployment).mockImplementation(async (id) => {
    if (id === "bad") throw new Error("snapshot missing")
    return id === "good" ? ({ workflow: rows[1] } as never) : undefined
  })
  const log = jest.fn()
  const results = await reconcileWorkflowTriggerRegistrations({ log })
  expect(results.map((result) => result.ok)).toEqual([false, true, true])
  expect(syncWorkflowTriggers).toHaveBeenCalledWith(rows[1], {
    onCronRegistered: expect.any(Function),
    signal: undefined,
    pausedTriggerIds: new Set(),
  })
  expect(unsyncWorkflowTriggers).toHaveBeenCalledWith(rows[2], undefined)
  expect(getWorkflowTriggerHealth().registrations).toContainEqual(
    expect.objectContaining({
      workflowId: "bad",
      triggerId: "t",
      status: "failed",
      error: "snapshot missing",
    })
  )
  expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("bad"))
})

it("T005 propagates the projection owner to queued removal when a deployment disappears", async () => {
  const { signal } = new AbortController()
  const workflow = { id: "gone", nodes: [] } as never
  jest.mocked(resolveWorkflowDeployment).mockResolvedValue(undefined)
  await projectWorkflowTriggerRegistrations(workflow, { signal })
  expect(unsyncWorkflowTriggers).toHaveBeenCalledWith(workflow, signal)
})

it("preserves cancellation before and after an asynchronous deployment lookup", async () => {
  const controller = new AbortController()
  jest.mocked(listWorkflows).mockResolvedValue([{ id: "late", nodes: [] }] as never)
  jest.mocked(resolveWorkflowDeployment).mockImplementation(async () => {
    controller.abort()
    return { workflow: { id: "late", nodes: [] } } as never
  })
  expect(await reconcileWorkflowTriggerRegistrations({ signal: controller.signal })).toEqual([])
  expect(syncWorkflowTriggers).not.toHaveBeenCalled()
  expect(unsyncWorkflowTriggers).not.toHaveBeenCalled()
})

it("registers the deployed version with the draft row's pause overrides (WF-07)", async () => {
  const draft = {
    id: "paused",
    nodes: [{ id: "cron", type: "trigger.cron", data: {} }],
    triggerPauses: { cron: 5 },
  }
  const deployedDefinition = { id: "paused", nodes: draft.nodes }
  jest.mocked(listWorkflows).mockResolvedValue([draft] as never)
  jest.mocked(resolveWorkflowDeployment).mockResolvedValue({
    workflow: deployedDefinition,
  } as never)
  await reconcileWorkflowTriggerRegistrations()
  expect(syncWorkflowTriggers).toHaveBeenCalledWith(deployedDefinition, {
    onCronRegistered: expect.any(Function),
    signal: undefined,
    pausedTriggerIds: new Set(["cron"]),
  })
})

it("answers for missed slots only on the Host whose daemon runs the schedule (T09)", async () => {
  const workflow = { id: "cron", nodes: [] }
  jest.mocked(listWorkflows).mockResolvedValue([workflow] as never)
  jest.mocked(resolveWorkflowDeployment).mockResolvedValue({ workflow } as never)
  jest.mocked(hasNativeWorkflowPlane).mockReturnValueOnce(false)
  await reconcileWorkflowTriggerRegistrations()
  expect(reconcileWorkflowCronTriggers).not.toHaveBeenCalled()
  await reconcileWorkflowTriggerRegistrations()
  expect(reconcileWorkflowCronTriggers).toHaveBeenCalledWith(workflow, {
    signal: undefined,
    registeredTriggerIds: new Set(),
  })
})

it("reconciles successful schedules even when a sibling registration fails", async () => {
  const workflow = { id: "partial", nodes: [] } as never
  jest.mocked(resolveWorkflowDeployment).mockResolvedValue({ workflow } as never)
  jest.mocked(syncWorkflowTriggers).mockImplementationOnce(async (_workflow, options) => {
    options?.onCronRegistered?.("good")
    throw new Error("one registration refused")
  })
  await expect(projectWorkflowTriggerRegistrations(workflow)).resolves.toEqual({
    ok: false,
    error: "one registration refused",
  })
  expect(reconcileWorkflowCronTriggers).toHaveBeenCalledWith(workflow, {
    signal: undefined,
    registeredTriggerIds: new Set(["good"]),
  })
})

it("retries a failed event subscription when a trigger is registered again (T08)", async () => {
  const install = jest.fn().mockResolvedValue(undefined)
  offerTriggerListenerRetry(install)
  jest.mocked(resolveWorkflowDeployment).mockResolvedValue(undefined)
  await projectWorkflowTriggerRegistrations({ id: "wf", nodes: [] } as never)
  await projectWorkflowTriggerRegistrations({ id: "wf", nodes: [] } as never)
  expect(install).toHaveBeenCalledTimes(1)
})

it("registers the other workflows while a slow one is not done (W29)", async () => {
  const rows = ["slow", "quick"].map((id) => ({ id, nodes: [] }))
  jest.mocked(listWorkflows).mockResolvedValue(rows as never)
  jest
    .mocked(resolveWorkflowDeployment)
    .mockImplementation(async (id) => ({ workflow: { id, nodes: [] } }) as never)
  let finish!: () => void
  jest
    .mocked(syncWorkflowTriggers)
    .mockImplementation(({ id }) =>
      id === "slow" ? new Promise((resolve) => (finish = resolve)) : Promise.resolve()
    )
  const reconciling = reconcileWorkflowTriggerRegistrations({ log: jest.fn() })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(jest.mocked(syncWorkflowTriggers).mock.calls.map(([{ id }]) => id)).toEqual([
    "slow",
    "quick",
  ])
  finish()
  await expect(reconciling).resolves.toEqual([
    { workflowId: "slow", ok: true },
    { workflowId: "quick", ok: true },
  ])
})
