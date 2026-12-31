/** @jest-environment node */
import { bootstrapHeadlessRuntimes } from "../bootstrap"
import {
  __resetHeadlessRuntimesForTesting,
  listHeadlessRuntimes,
  registerHeadlessRuntime,
} from "../registry"
import type { HeadlessRuntime, HeadlessRuntimeContext } from "../types"

jest.mock("@/stores/scheduler", () => ({
  useSchedulerStore: {
    getState: () => ({
      initialize: mockInitialize,
      setSchedulerStatus: mockStatus,
      schedulerStatus: mockRuntimeStatus,
    }),
  },
}))
jest.mock("@/lib/agent-tasks/runtime", () => ({
  reconcileAgentTaskRuntime: () => mockReconcileAgentTasks(),
}))
const mockReconcileAgentTasks = jest.fn(async () => ({ interrupted: [], settled: [] }))
let mockRuntimeStatus = "running"
const mockInitialize = jest.fn()
const mockStatus = jest.fn()
const mockStopScheduler = jest.fn()
const mockStopBridge = jest.fn()
jest.mock("@/lib/scheduler", () => ({ stopSchedulerSystem: () => mockStopScheduler() }))
jest.mock("@/lib/execution/event-bridge", () => ({
  installExecutionEventBridge: () => mockStopBridge,
}))
jest.mock("@/lib/squads/workflow-nodes/install", () => ({
  installTeamWorkflowNodeRuntime: jest.fn(),
}))
jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  initTriggerSubscriptions: jest.fn(),
  disposeTriggerSubscriptions: jest.fn(),
}))
jest.mock("@/lib/workflow/runtime/issue-event-trigger", () => ({
  initIssueEventTrigger: jest.fn(),
  disposeIssueEventTrigger: jest.fn(),
}))
jest.mock("@/lib/workflow/runtime/plan-event-trigger", () => ({
  initPlanEventTrigger: jest.fn(),
  disposePlanEventTrigger: jest.fn(),
}))
jest.mock("@/lib/workflow/runtime/memory-written-trigger", () => ({
  initMemoryWrittenTrigger: jest.fn(),
  disposeMemoryWrittenTrigger: jest.fn(),
}))
jest.mock("@/lib/workflow/triggers/lifecycle", () => ({
  initPluginTriggerLifecycle: jest.fn(),
  disposePluginTriggerLifecycle: jest.fn(),
}))
jest.mock("@/lib/goal/verification", () => ({
  reconcilePendingGoalVerifications: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("@/lib/workflow/runtime/schedule-handoff-delivery", () => ({
  registerScheduleHandoffDelivery: () => jest.fn(),
}))
jest.mock("@/lib/thread-handoff/delivery", () => ({
  registerThreadHandoffDelivery: () => jest.fn(),
}))
jest.mock("@/lib/placement/host-dispatch-runtime", () => ({
  installHostDispatchRuntime: () => ({ stop: jest.fn() }),
}))
jest.mock("../arm-workflow-triggers", () => ({ armWorkflowTriggers: jest.fn() }))
jest.mock("@/lib/workflow/runtime/resume-controller", () => ({
  resumeInFlightRuns: jest.fn(),
  registerRunRecoveryOwner: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/templates/runtime", () => ({
  getTemplateRuntime: () => ({ service: { hydrateCatalog: mockHydrateCatalog } }),
}))
const mockHydrateCatalog = jest.fn()
import { recordTriggerListener } from "@/lib/workflow/runtime/trigger-registration-health"
import { armWorkflowTriggers } from "../arm-workflow-triggers"
import { resumeInFlightRuns } from "@/lib/workflow/runtime/resume-controller"
import { initIssueEventTrigger } from "@/lib/workflow/runtime/issue-event-trigger"
import { disposeTriggerSubscriptions } from "@/lib/workflow/runtime/trigger-subscriptions"
import {
  initPluginTriggerLifecycle,
  disposePluginTriggerLifecycle,
} from "@/lib/workflow/triggers/lifecycle"

const context: HeadlessRuntimeContext = {
  host: "brain",
  localAccountId: "account",
  bridge: {
    listen: async () => () => undefined,
    invoke: async () => null,
    respondMedia: async () => {},
  },
  notifyDbWrite: jest.fn(),
  resolveMessage: (key) => key,
  log: jest.fn(),
}
let runtimes: HeadlessRuntime[]
beforeAll(async () => {
  __resetHeadlessRuntimesForTesting()
  await import("./initializers")
  runtimes = listHeadlessRuntimes()
})
beforeEach(() => {
  jest.clearAllMocks()
  mockRuntimeStatus = "running"
  __resetHeadlessRuntimesForTesting()
})
function select(name: string) {
  registerHeadlessRuntime(runtimes.find((runtime) => runtime.name === name)!)
}

it("reports degraded headless maintenance without overriding the local scheduler", async () => {
  select("scheduler")
  mockInitialize.mockImplementationOnce(async () => {
    mockRuntimeStatus = "degraded"
  })
  const result = await bootstrapHeadlessRuntimes(context)
  try {
    expect(result.status()[0]).toMatchObject({ state: "running" })
    expect(mockStatus).not.toHaveBeenCalled()
    expect(context.log).toHaveBeenCalledWith("warn", expect.stringContaining("degraded"))
    expect(mockStopScheduler).not.toHaveBeenCalled()
  } finally {
    await result.stop()
  }
  expect(mockStatus).toHaveBeenCalledWith("stopped")
})

it("ends board attempts the Host left running, once the scheduler knows its executions", async () => {
  select("scheduler")
  mockInitialize.mockImplementationOnce(async () => {
    expect(mockReconcileAgentTasks).not.toHaveBeenCalled()
  })
  mockReconcileAgentTasks.mockRejectedValueOnce(new Error("database busy"))
  const result = await bootstrapHeadlessRuntimes(context)
  try {
    expect(mockReconcileAgentTasks).toHaveBeenCalledTimes(1)
    // A failed sweep is reported, and the scheduler still runs.
    expect(result.status()[0]).toMatchObject({ state: "running" })
    expect(context.log).toHaveBeenCalledWith("error", expect.stringContaining("database busy"))
  } finally {
    await result.stop()
  }
})

it("cleans up and reports a scheduler installation failure, then recovers on restart", async () => {
  select("scheduler")
  mockInitialize.mockRejectedValueOnce(new Error("scheduler unavailable"))
  const result = await bootstrapHeadlessRuntimes(context)
  expect(result.status()[0]).toMatchObject({ criticality: "required", state: "failed" })
  expect(mockStopBridge).toHaveBeenCalledTimes(1)
  expect(mockStopScheduler).toHaveBeenCalledTimes(1)
  expect(mockStatus).toHaveBeenCalledWith("stopped")
  await expect(result.restart("scheduler")).resolves.toMatchObject({ state: "running" })
  await result.stop()
})

it("keeps required workflow infrastructure running when resuming runs fails", async () => {
  select("workflow-runtime")
  jest.mocked(resumeInFlightRuns).mockRejectedValueOnce(new Error("bad run"))
  const result = await bootstrapHeadlessRuntimes(context)
  expect(result.status()[0]).toMatchObject({ criticality: "required", state: "running" })
  expect(context.log).toHaveBeenCalledWith("warn", expect.stringContaining("bad run"))
  await result.stop()
})

it("arms the triggers on a restart, and leaves that to their listener at boot", async () => {
  select("workflow-runtime")
  const result = await bootstrapHeadlessRuntimes(context)
  expect(armWorkflowTriggers).not.toHaveBeenCalled()
  recordTriggerListener("listening")
  await expect(result.restart("workflow-runtime")).resolves.toMatchObject({ state: "running" })
  expect(armWorkflowTriggers).toHaveBeenCalledTimes(1)
  recordTriggerListener(null)
  await result.stop()
})

it("reports trust reconciliation failures instead of trusting a stale catalog", async () => {
  select("template-trust-reconciliation")
  mockHydrateCatalog.mockRejectedValueOnce(new Error("trust store unavailable"))
  const result = await bootstrapHeadlessRuntimes(context)
  expect(result.status()[0]).toMatchObject({ criticality: "required", state: "failed" })
})

it("fails workflow installation and releases already installed subscriptions", async () => {
  select("workflow-runtime")
  jest.mocked(initIssueEventTrigger).mockImplementationOnce(() => {
    throw new Error("listener unavailable")
  })
  const result = await bootstrapHeadlessRuntimes(context)
  expect(result.status()[0]).toMatchObject({ state: "failed" })
  expect(disposeTriggerSubscriptions).toHaveBeenCalledTimes(1)
})

it("retries only failed workflow cleanups and blocks reinstallation until they succeed", async () => {
  select("workflow-runtime")
  const result = await bootstrapHeadlessRuntimes(context)
  jest
    .mocked(disposePluginTriggerLifecycle)
    .mockRejectedValueOnce(new Error("cleanup blocked"))
    .mockRejectedValueOnce(new Error("cleanup still blocked"))

  await expect(result.restart("workflow-runtime")).resolves.toMatchObject({ state: "failed" })
  await expect(result.restart("workflow-runtime")).resolves.toMatchObject({ state: "failed" })
  expect(disposePluginTriggerLifecycle).toHaveBeenCalledTimes(2)
  expect(disposeTriggerSubscriptions).toHaveBeenCalledTimes(1)
  expect(initPluginTriggerLifecycle).toHaveBeenCalledTimes(1)

  await expect(result.restart("workflow-runtime")).resolves.toMatchObject({ state: "running" })
  expect(disposePluginTriggerLifecycle).toHaveBeenCalledTimes(3)
  expect(disposeTriggerSubscriptions).toHaveBeenCalledTimes(1)
  expect(initPluginTriggerLifecycle).toHaveBeenCalledTimes(2)
  await result.stop()
})

it("retains failed cleanup after a partial workflow installation before allowing another start", async () => {
  select("workflow-runtime")
  jest.mocked(initIssueEventTrigger).mockImplementationOnce(() => {
    throw new Error("installation failed")
  })
  jest
    .mocked(disposeTriggerSubscriptions)
    .mockImplementationOnce(() => {
      throw new Error("cleanup blocked")
    })
    .mockImplementationOnce(() => {
      throw new Error("cleanup still blocked")
    })
  const result = await bootstrapHeadlessRuntimes(context)
  expect(result.status()[0]).toMatchObject({ state: "failed" })

  await expect(result.restart("workflow-runtime")).resolves.toMatchObject({ state: "failed" })
  expect(disposeTriggerSubscriptions).toHaveBeenCalledTimes(2)
  expect(initIssueEventTrigger).toHaveBeenCalledTimes(1)

  await expect(result.restart("workflow-runtime")).resolves.toMatchObject({ state: "running" })
  expect(disposeTriggerSubscriptions).toHaveBeenCalledTimes(3)
  expect(initIssueEventTrigger).toHaveBeenCalledTimes(2)
  await result.stop()
})
