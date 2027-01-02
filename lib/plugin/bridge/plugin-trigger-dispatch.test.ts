import { dispatchPluginTrigger, type DispatchPluginTriggerInput } from "./plugin-trigger-dispatch"
import { clearAllTriggerAudit, listAllTriggerAuditEntries } from "@/lib/chat/trigger-audit-ring"
import type { TriggerRegistration } from "@/lib/workflow/triggers/registry"

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
}))
jest.mock("../contracts/diagnostics-store", () => ({
  recordSilentFailure: jest.fn(),
}))
jest.mock("@/lib/workflow/triggers/registry", () => ({
  getPluginTrigger: jest.fn(),
  isTriggerMuted: jest.fn(() => false),
  listPluginTriggers: jest.fn(() => []),
}))
jest.mock("@/lib/workflow/runtime/trigger-bridge", () => ({
  dispatchTrigger: jest.fn(),
}))
jest.mock("@/lib/db/workflow-deployments", () => ({
  resolveWorkflowDeployment: jest.fn(),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const diag = require("../contracts/diagnostics-store") as { recordSilentFailure: jest.Mock }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const registry = require("@/lib/workflow/triggers/registry") as {
  getPluginTrigger: jest.Mock
  isTriggerMuted: jest.Mock
  listPluginTriggers: jest.Mock
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const orchestrator = require("@/lib/workflow/runtime/trigger-bridge") as {
  dispatchTrigger: jest.Mock
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const deployments = require("@/lib/db/workflow-deployments") as {
  resolveWorkflowDeployment: jest.Mock
}

/** Publish a version of `wf-1` with these trigger nodes. */
function publish(
  ...nodes: Array<{ id: string; type?: string; typeVersion?: number; disabled?: boolean }>
): void {
  deployments.resolveWorkflowDeployment.mockResolvedValue({
    workflow: {
      id: "wf-1",
      nodes: nodes.map(({ id, type = "trigger.foo.bar", typeVersion = 1, disabled }) => ({
        id,
        type,
        typeVersion,
        data: { params: {}, ...(disabled ? { disabled } : {}) },
      })),
    },
  })
}

/** The runtime accepts the event, then the run takes its time. */
function admit(receipt: unknown): void {
  orchestrator.dispatchTrigger.mockImplementation(
    async (_event: unknown, opts: { onAdmitted: (receipt: unknown) => unknown }) => {
      await opts.onAdmitted(receipt)
      return new Promise(() => undefined)
    }
  )
}

const FAKE_REG: TriggerRegistration = {
  kind: "trigger.foo.bar",
  typeVersion: 1,
  pluginId: "foo",
  def: {
    kind: "trigger.bar",
    typeVersion: 1,
    label: "Bar",
    description: "",
    start: jest.fn().mockResolvedValue({ stop: jest.fn() }),
  } as unknown as TriggerRegistration["def"],
  instances: new Map(),
}

beforeEach(() => {
  diag.recordSilentFailure.mockReset()
  registry.getPluginTrigger.mockReset()
  registry.listPluginTriggers.mockReset().mockReturnValue([])
  registry.getPluginTrigger.mockImplementation((kind: string, typeVersion: number) =>
    registry
      .listPluginTriggers()
      .find(
        (registration: TriggerRegistration) =>
          registration.kind === kind && registration.typeVersion === typeVersion
      )
  )
  registry.isTriggerMuted.mockReset().mockReturnValue(false)
  orchestrator.dispatchTrigger.mockReset()
  admit({ kind: "run", runId: "run-1" })
  deployments.resolveWorkflowDeployment.mockReset()
  publish({ id: "trigger-node" })
  clearAllTriggerAudit()
})

const emit = (overrides: Partial<DispatchPluginTriggerInput> = {}) =>
  dispatchPluginTrigger({
    pluginId: "foo",
    workflowId: "wf-1",
    kind: "trigger.bar",
    payload: null,
    ...overrides,
  })

describe("dispatchPluginTrigger", () => {
  beforeEach(() => registry.listPluginTriggers.mockReturnValue([FAKE_REG]))

  it("starts the published root and resolves on acceptance, not on the run's end", async () => {
    await expect(emit({ payload: { hello: "world" } })).resolves.toEqual({
      accepted: true,
      runId: "run-1",
      duplicate: false,
    })
    expect(orchestrator.dispatchTrigger).toHaveBeenCalledWith(
      {
        workflowId: "wf-1",
        kind: "trigger.foo.bar",
        triggerId: "trigger-node",
        payload: { hello: "world" },
        originAt: expect.any(Number),
      },
      expect.anything()
    )
    expect(diag.recordSilentFailure).not.toHaveBeenCalled()
    expect(listAllTriggerAuditEntries()).toEqual([
      expect.objectContaining({ pluginId: "foo", kind: "trigger.foo.bar", status: "dispatched" }),
    ])
  })

  it("identifies a repeated event by its id and says whose run it joined", async () => {
    admit({ kind: "run", runId: "run-1", reused: true })
    await expect(emit({ eventId: "delivery-7" })).resolves.toEqual({
      accepted: true,
      runId: "run-1",
      duplicate: true,
    })
    expect(orchestrator.dispatchTrigger.mock.calls[0][0]).toMatchObject({
      occurrenceKey: "delivery-7",
    })
  })

  it("reports a hand-over to the device the workflow is placed on", async () => {
    admit({ kind: "handoff", dispatchId: "job-1", targetRef: "host-b" })
    await expect(emit()).resolves.toEqual({ accepted: true, dispatchId: "job-1" })
  })

  it("rejects an event for a workflow that is not published", async () => {
    deployments.resolveWorkflowDeployment.mockResolvedValue(undefined)
    await expect(emit()).resolves.toEqual({ accepted: false, reason: "not-deployed" })
    expect(orchestrator.dispatchTrigger).not.toHaveBeenCalled()
    expect(listAllTriggerAuditEntries()).toEqual([expect.objectContaining({ status: "rejected" })])
  })

  it.each([
    ["not-deployed", true],
    ["trigger-binding-invalid", true],
    ["paused", false],
  ])("passes on that the runtime declined it as %s", async (reason, isAuthorProblem) => {
    orchestrator.dispatchTrigger.mockResolvedValue({ kind: "ignored", reason })
    await expect(emit()).resolves.toEqual({ accepted: false, reason })
    expect(diag.recordSilentFailure).toHaveBeenCalledTimes(isAuthorProblem ? 1 : 0)
  })

  it("rejects a kind the plugin has not registered", async () => {
    await expect(emit({ kind: "trigger.nonexistent" })).resolves.toEqual({
      accepted: false,
      reason: "not-registered",
    })
    expect(diag.recordSilentFailure).toHaveBeenCalledWith(
      "foo",
      expect.objectContaining({ site: "trigger.dispatch" }),
      expect.any(Error)
    )
  })

  it("does not start a root published against a version the plugin no longer serves", async () => {
    registry.listPluginTriggers.mockReturnValue([{ ...FAKE_REG, typeVersion: 2 }])
    await expect(emit()).resolves.toEqual({ accepted: false, reason: "not-registered" })
    expect(orchestrator.dispatchTrigger).not.toHaveBeenCalled()
  })

  it("starts the version the root was published with, whatever its number", async () => {
    registry.listPluginTriggers.mockReturnValue([
      { ...FAKE_REG, typeVersion: 99 },
      { ...FAKE_REG, typeVersion: 51 },
    ])
    publish({ id: "trigger-node", typeVersion: 51 })
    await expect(emit()).resolves.toMatchObject({ accepted: true })
  })

  it("starts nothing for a source that was stopped, before or while it is admitted (W27)", async () => {
    registry.listPluginTriggers.mockReturnValue([FAKE_REG])
    const stopped = { accepted: false, reason: "stopped" }
    const controller = new AbortController()
    orchestrator.dispatchTrigger.mockImplementation(
      async (_event: unknown, opts: { admissionCheck: () => Promise<() => void> }) => {
        const assertLive = await opts.admissionCheck()
        controller.abort()
        assertLive()
      }
    )
    await expect(emit({ signal: controller.signal })).resolves.toEqual(stopped)
    expect(orchestrator.dispatchTrigger).toHaveBeenCalledTimes(1)

    await expect(emit({ signal: controller.signal })).resolves.toEqual(stopped)
    expect(orchestrator.dispatchTrigger).toHaveBeenCalledTimes(1)
    expect(diag.recordSilentFailure).not.toHaveBeenCalled()
    expect(listAllTriggerAuditEntries()[0]).toMatchObject({ status: "rejected" })
  })

  it("stays quiet about a trigger the user muted", async () => {
    registry.isTriggerMuted.mockReturnValue(true)
    await expect(emit()).resolves.toEqual({ accepted: false, reason: "muted" })
    expect(orchestrator.dispatchTrigger).not.toHaveBeenCalled()
    expect(diag.recordSilentFailure).not.toHaveBeenCalled()
  })

  it.each([
    [new Error("orchestrator boom"), "dispatch-failed"],
    [Object.assign(new Error("full"), { code: "workflow-concurrency-limit" }), "at-capacity"],
    [Object.assign(new Error("full"), { code: "workflow-queue-full" }), "at-capacity"],
  ])("reports %s as %s", async (error, reason) => {
    orchestrator.dispatchTrigger.mockRejectedValueOnce(error)
    await expect(emit()).resolves.toEqual({ accepted: false, reason })
    expect(diag.recordSilentFailure).toHaveBeenCalledWith(
      "foo",
      expect.objectContaining({ message: expect.stringContaining("dispatch failed") }),
      error
    )
  })

  it("leaves a run that fails after acceptance to the run's own record", async () => {
    orchestrator.dispatchTrigger.mockImplementation(
      async (_event: unknown, opts: { onAdmitted: (receipt: unknown) => unknown }) => {
        await opts.onAdmitted({ kind: "run", runId: "run-1" })
        throw new Error("step failed")
      }
    )
    await expect(emit()).resolves.toMatchObject({ accepted: true })
    await Promise.resolve()
    expect(diag.recordSilentFailure).not.toHaveBeenCalled()
  })

  it("needs a triggerId when the published version has several roots of the kind", async () => {
    publish({ id: "root-a" }, { id: "root-b" })
    await expect(emit()).resolves.toEqual({ accepted: false, reason: "ambiguous-trigger" })
    expect(orchestrator.dispatchTrigger).not.toHaveBeenCalled()

    await expect(emit({ triggerId: "root-b" })).resolves.toMatchObject({ accepted: true })
    expect(orchestrator.dispatchTrigger.mock.calls[0][0]).toMatchObject({ triggerId: "root-b" })
  })

  it("rejects an explicit id that is disabled, missing, or owned by another kind", async () => {
    publish({ id: "off", disabled: true }, { id: "other", type: "trigger.manual" })
    for (const triggerId of ["off", "gone", "other"]) {
      await expect(emit({ triggerId })).resolves.toEqual({
        accepted: false,
        reason: "trigger-node-not-found",
      })
    }
    expect(orchestrator.dispatchTrigger).not.toHaveBeenCalled()
  })
})
