/** @jest-environment node */
import type { HeadlessRuntimeContext } from "../types"

const installTriggerBridgeMock = jest.fn()
jest.mock("@/lib/workflow/runtime/trigger-bridge", () => ({
  installTriggerBridge: () => installTriggerBridgeMock(),
}))
const armTriggersMock = jest.fn()
jest.mock("@/lib/workflow/runtime/reconcile-trigger-registrations", () => ({
  reconcileWorkflowTriggerRegistrations: (options: unknown) => armTriggersMock(options),
}))

function makeContext(): HeadlessRuntimeContext & { log: jest.Mock } {
  return {
    host: "brain",
    localAccountId: "account",
    bridge: {
      listen: async () => () => undefined,
      invoke: jest.fn(),
      respondMedia: async () => {},
    },
    notifyDbWrite: jest.fn(),
    resolveMessage: (key) => key,
    log: jest.fn(),
  }
}

/** Fresh registry + bootstrap + runtime module per test (module-level registration). */
async function loadFresh() {
  jest.resetModules()
  const { __resetHeadlessRuntimesForTesting } = await import("../registry")
  __resetHeadlessRuntimesForTesting()
  await import("./workflow-trigger-bridge")
  const { bootstrapHeadlessRuntimes } = await import("../bootstrap")
  return bootstrapHeadlessRuntimes
}

beforeEach(() => {
  installTriggerBridgeMock.mockReset()
  armTriggersMock.mockReset()
})

it("arms no trigger before it listens to what triggers fire", async () => {
  let subscribed = () => {}
  installTriggerBridgeMock.mockImplementation(
    () => new Promise((resolve) => (subscribed = () => resolve(jest.fn())))
  )
  const bootstrap = await loadFresh()
  const starting = bootstrap(makeContext())
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(installTriggerBridgeMock).toHaveBeenCalledTimes(1)
  expect(armTriggersMock).not.toHaveBeenCalled()
  subscribed()
  const result = await starting
  expect(armTriggersMock).toHaveBeenCalledTimes(1)
  await result.stop()
})

it("keeps listening when arming the triggers fails", async () => {
  installTriggerBridgeMock.mockResolvedValue(jest.fn())
  armTriggersMock.mockRejectedValue(new Error("database busy"))
  const bootstrap = await loadFresh()
  const context = makeContext()
  const result = await bootstrap(context)
  expect(result.started).toContain("workflow-trigger-bridge")
  expect(context.log).toHaveBeenCalledWith("warn", expect.stringMatching(/database busy/))
  await result.stop()
})

it("installs the workflow trigger bridge in the brain and disposes it on stop", async () => {
  const dispose = jest.fn()
  installTriggerBridgeMock.mockResolvedValue(dispose)
  const bootstrap = await loadFresh()
  const context = makeContext()
  const result = await bootstrap(context)
  expect(result.failed).toEqual([])
  expect(result.started).toContain("workflow-trigger-bridge")
  expect(installTriggerBridgeMock).toHaveBeenCalledTimes(1)
  expect(context.log).toHaveBeenCalledWith(
    "info",
    expect.stringMatching(/trigger bridge installed/)
  )
  await result.stop()
  expect(dispose).toHaveBeenCalledTimes(1)
})

it("reports an installation failure as required and allows recovery", async () => {
  installTriggerBridgeMock.mockRejectedValue(new Error("no events plane"))
  const bootstrap = await loadFresh()
  const context = makeContext()
  const result = await bootstrap(context)
  expect(result.failed[0]?.name).toBe("workflow-trigger-bridge")
  expect(result.status()[0]).toMatchObject({ criticality: "required", state: "failed" })
  expect(context.log).toHaveBeenCalledWith("error", expect.stringMatching(/no events plane/))
  expect(armTriggersMock).toHaveBeenCalledTimes(1)
  installTriggerBridgeMock.mockResolvedValue(() => undefined)
  await expect(result.restart("workflow-trigger-bridge")).resolves.toMatchObject({
    state: "running",
  })
  await expect(result.stop()).resolves.toBeUndefined()
})
