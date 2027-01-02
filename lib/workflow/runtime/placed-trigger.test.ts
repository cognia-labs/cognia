jest.mock("@/lib/accounts/active-account-id", () => ({
  getActiveAccountId: jest.fn(() => "account-default"),
}))
jest.mock("@/lib/db/host-dispatch-queue", () => ({
  enqueueHostDispatch: jest.fn(),
}))
jest.mock("@/lib/db/schema", () => ({ getDb: jest.fn() }))
jest.mock("@/lib/db/workflow-deployments", () => ({
  resolveWorkflowDeployment: jest.fn(),
}))
jest.mock("@/lib/remote-host/target-transport", () => ({
  openRemoteHostTarget: jest.fn(),
}))
jest.mock("./execution-authority", () => ({
  assertDeploymentActive: jest.fn(async () => ({ versionId: "version-1" })),
  assertExpectedVersion: jest.fn(),
  assertTriggerNotPaused: jest.fn(),
  executeDeployedWorkflow: jest.fn(),
  invocationId: jest.fn(() => "wfi_occurrence"),
}))

import { enqueueHostDispatch } from "@/lib/db/host-dispatch-queue"
import { getDb } from "@/lib/db/schema"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import type { ResolvedWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { openRemoteHostTarget } from "@/lib/remote-host/target-transport"
import type { TransportCallOptions } from "@/lib/tauri/transport-types"
import { useRemoteHostStore, type RemoteHost } from "@/stores/remote-host/remote-host-store"
import type { HostDispatchJobRow } from "@/types/placement/host-dispatch"
import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import { executeDeployedWorkflow } from "./execution-authority"
import {
  dispatchPlacedWorkflowTrigger,
  listWorkflowExecutionHosts,
  probeWorkflowExecutionHost,
  resolveWorkflowExecutionHost,
  TRIGGER_HANDOFF_OPERATIONS,
  type PlacedTriggerDeps,
} from "./placed-trigger"
import { WORKFLOW_APP_RUN_HANDOFF_OPERATIONS } from "./app-run-handoff"

const event: TriggerEvent = {
  workflowId: "workflow-1",
  kind: "trigger.cron",
  originAt: 123,
  payload: { scheduledAt: 123 },
}

function resolved(runOn: { mode: "colocate" | "auto" } | { mode: "pinned"; ref: string }) {
  return {
    deployment: { id: "deployment-1", accountId: "account-1", environment: "production" },
    version: {
      id: "version-1",
      digest: "wfv1:abc",
      definition: { settings: { concurrency: 4, runOn } },
    },
    workflow: { settings: { concurrency: 4, runOn } },
  } as unknown as ResolvedWorkflowDeployment
}

function queueRow(targetRef: string): HostDispatchJobRow {
  return {
    id: "dispatch-1",
    accountId: "account-1",
    domain: "schedule-handoff",
    targetRef,
    kind: "workflow.trigger",
    payload: {},
    status: "pending",
    attempts: 0,
    maxAttempts: 6,
    createdAt: 1,
    updatedAt: 1,
    nextAttemptAt: 1,
    expiresAt: 10,
    idempotencyKey: "trigger-key",
  }
}

/** What the production adapters read: load by status, and no earlier admission. */
function fakeDb(runsPerStatus = 0) {
  return {
    transaction: (_mode: string, ...rest: unknown[]) => (rest.at(-1) as () => unknown)(),
    workflowInvocations: { get: jest.fn().mockResolvedValue(undefined) },
    hostDispatchQueue: {
      where: jest.fn(() => ({
        equals: jest.fn(() => ({ first: jest.fn().mockResolvedValue(undefined) })),
      })),
    },
    workflowRuns: {
      where: jest.fn(() => ({
        equals: jest.fn(() => ({ count: jest.fn().mockResolvedValue(runsPerStatus) })),
      })),
    },
  } as unknown as ReturnType<typeof getDb>
}

function deps(
  deployment: ResolvedWorkflowDeployment,
  overrides: Partial<PlacedTriggerDeps> = {}
): PlacedTriggerDeps {
  return {
    resolveDeployment: jest.fn().mockResolvedValue(deployment),
    executeLocal: jest.fn().mockResolvedValue({ runId: "run-local" }),
    getLocalActiveUnits: jest.fn().mockResolvedValue(2),
    listRemoteHosts: jest.fn().mockReturnValue([]),
    probeRemote: jest.fn(),
    assertNotPaused: jest.fn().mockResolvedValue(undefined),
    assertDeployed: jest.fn().mockResolvedValue({ versionId: "version-1" }),
    findAdmission: jest.fn().mockResolvedValue(undefined),
    claimHandoff: jest.fn(async (_occurrence, { targetRef }, check) => {
      await check?.()
      return { kind: "handoff" as const, row: queueRow(targetRef), created: true as const }
    }),
    accountId: () => "account-1",
    localHostRef: () => "local",
    now: () => 500,
    ...overrides,
  }
}

describe("dispatchPlacedWorkflowTrigger", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.COGNIA_HOST_ID
    useRemoteHostStore.setState({ activeHostId: null, hosts: [] })
  })

  it("hands nothing over for a trigger this Host's operator paused (T04)", async () => {
    const d = deps(resolved({ mode: "pinned", ref: "other-host" }), {
      assertNotPaused: jest.fn().mockRejectedValue(new Error("paused")),
    })
    const paused = {
      event: { ...event, triggerId: "t" },
      triggeredBy: { source: "trigger" as const },
    }
    await expect(dispatchPlacedWorkflowTrigger(paused, d)).rejects.toThrow("paused")
    expect(d.assertNotPaused).toHaveBeenCalledWith({
      workflowId: event.workflowId,
      triggerId: "t",
      triggeredBy: { source: "trigger" },
    })
  })

  it("runs a draft or missing deployment locally with the full trigger context", async () => {
    const executeLocal = jest.fn().mockResolvedValue({ runId: "run-draft" })
    const d = deps(resolved({ mode: "colocate" }), {
      resolveDeployment: jest.fn().mockResolvedValue(undefined),
      executeLocal,
    })

    await expect(
      dispatchPlacedWorkflowTrigger(
        {
          event: { ...event, triggerId: "trigger-1", binding: { sessionId: "session-1" } },
          idempotencyKey: "draft-key",
          triggeredBy: { source: "desktop" },
        },
        d
      )
    ).resolves.toEqual({ kind: "local", runId: "run-draft" })
    expect(executeLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        caller: "trigger.cron",
        triggerId: "trigger-1",
        triggerBinding: { sessionId: "session-1" },
        triggerOriginAt: 123,
        idempotencyKey: "draft-key",
        triggeredBy: { source: "desktop" },
      })
    )
  })

  it("passes on that a person started it, and never guesses so", async () => {
    const executeLocal = jest.fn().mockResolvedValue({ runId: "run-draft" })
    const d = deps(resolved({ mode: "colocate" }), { executeLocal })
    await dispatchPlacedWorkflowTrigger({ event, attended: true }, d)
    expect(executeLocal.mock.lastCall![0]).toMatchObject({ origin: { attended: true } })
    await dispatchPlacedWorkflowTrigger({ event }, d)
    expect(executeLocal.mock.lastCall![0]).not.toHaveProperty("origin")
  })

  it("keeps the zero-configuration colocate path local", async () => {
    const d = deps(resolved({ mode: "colocate" }))

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key" }, d)
    ).resolves.toEqual({ kind: "local", runId: "run-local" })

    expect(d.executeLocal).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: "workflow-1", triggerKind: "trigger.cron" })
    )
    expect(d.listRemoteHosts).not.toHaveBeenCalled()
    expect(d.claimHandoff).not.toHaveBeenCalled()
  })

  it("defaults an older published definition without runOn to colocated execution", async () => {
    const deployment = resolved({ mode: "auto" })
    delete deployment.version.definition.settings.runOn
    const d = deps(deployment)

    await expect(dispatchPlacedWorkflowTrigger({ event }, d)).resolves.toEqual({
      kind: "local",
      runId: "run-local",
    })
    expect(d.listRemoteHosts).not.toHaveBeenCalled()
  })

  it("pins an exact published digest into one durable remote handoff", async () => {
    const onAdmitted = jest.fn()
    const d = deps(resolved({ mode: "pinned", ref: "cloud-a" }), {
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-a" }]),
      probeRemote: jest.fn().mockResolvedValue({
        compatible: true,
        deploymentDigest: "wfv1:abc",
        activeUnits: 1,
        maxUnits: 8,
      }),
    })

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key", onAdmitted }, d)
    ).resolves.toEqual({ kind: "remote", dispatchId: "dispatch-1", targetRef: "cloud-a" })

    expect(d.probeRemote).not.toHaveBeenCalled()
    expect(d.claimHandoff).toHaveBeenCalledWith(
      { invocationId: "wfi_occurrence", handoffKey: "trigger-key" },
      expect.objectContaining({
        domain: "schedule-handoff",
        targetRef: "cloud-a",
        idempotencyKey: "trigger-key",
        payload: expect.objectContaining({
          deploymentId: "deployment-1",
          expectedVersionDigest: "wfv1:abc",
          trigger: event,
        }),
      }),
      expect.any(Function)
    )
    expect(onAdmitted).toHaveBeenCalledWith({
      kind: "handoff",
      dispatchId: "dispatch-1",
      targetRef: "cloud-a",
    })
    expect(d.executeLocal).not.toHaveBeenCalled()
  })

  it("identifies each run-now handoff without changing the receiving Host's authority", async () => {
    const d = deps(resolved({ mode: "pinned", ref: "cloud-a" }))
    const input = {
      event,
      caller: "scheduler:run-now" as const,
      triggeredBy: { source: "ui" as const },
    }
    await dispatchPlacedWorkflowTrigger(input, d)
    await dispatchPlacedWorkflowTrigger(input, d)
    const keys = jest.mocked(d.claimHandoff).mock.calls.map(([, row]) => row.idempotencyKey)
    expect(new Set(keys).size).toBe(2)
    for (const key of keys) expect(key).toMatch(/^scheduler:run-now:/)
  })

  it.each(["colocate", "pinned"] as const)(
    "checks the final slot claim before a %s admission",
    async (mode) => {
      const d = deps(resolved(mode === "pinned" ? { mode, ref: "cloud-a" } : { mode }))
      const stopped = new Error("stopped")
      const admissionCheck = jest.fn().mockRejectedValue(stopped)
      if (mode === "pinned") {
        d.claimHandoff = jest.fn(async (_occurrence, _input, check) => {
          await check?.()
          throw new Error("checkpoint was skipped")
        })
      } else {
        d.executeLocal = jest.fn(async (input) => {
          await input.admissionCheck?.({ localAccountId: "account-1", now: 0 })
          throw new Error("checkpoint was skipped")
        })
      }
      await expect(
        dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "slot", admissionCheck }, d)
      ).rejects.toBe(stopped)
      expect(admissionCheck).toHaveBeenCalledTimes(1)
    }
  )

  it("T005 refuses a manual handoff that changed activation before the queue opens", async () => {
    jest.mocked(getDb).mockReturnValue(fakeDb())
    jest.mocked(enqueueHostDispatch).mockResolvedValue(queueRow("other-host"))
    let active = true
    const admissionCheck = async () => {
      queueMicrotask(() => {
        active = false
      })
      return () => {
        if (!active) throw new Error("activation changed")
      }
    }
    await expect(
      dispatchPlacedWorkflowTrigger(
        { event, caller: "scheduler:run-now", admissionCheck },
        { resolveDeployment: async () => resolved({ mode: "pinned", ref: "other-host" }) }
      )
    ).rejects.toThrow("activation changed")
    expect(enqueueHostDispatch).not.toHaveBeenCalled()
  })

  it("reports a local admission as a run receipt", async () => {
    const onAdmitted = jest.fn()
    const executeLocal = jest.fn(async (input: { onAdmitted?: (runId: string) => unknown }) => {
      await input.onAdmitted?.("run-local")
      return { runId: "run-local" }
    })
    const d = deps(resolved({ mode: "colocate" }), {
      executeLocal: executeLocal as unknown as PlacedTriggerDeps["executeLocal"],
    })
    await dispatchPlacedWorkflowTrigger({ event, onAdmitted }, d)
    expect(onAdmitted).toHaveBeenCalledWith({ kind: "run", runId: "run-local" })
  })

  it("admits a webhook awaiting a dynamic reply on the receiving Host even when pinned elsewhere (WF-09)", async () => {
    const d = deps(resolved({ mode: "pinned", ref: "cloud-a" }), {})
    const held: TriggerEvent = {
      workflowId: "workflow-1",
      kind: "trigger.webhook",
      triggerId: "hook",
      originAt: 1,
      payload: { body: {}, correlationId: "whr_1", admissionId: "wha_1" },
    }
    await expect(dispatchPlacedWorkflowTrigger({ event: held }, d)).resolves.toEqual({
      kind: "local",
      runId: "run-local",
    })
    expect(d.claimHandoff).not.toHaveBeenCalled()

    // Without a held reply the same webhook follows its pin as before.
    await expect(
      dispatchPlacedWorkflowTrigger(
        { event: { ...held, payload: { body: {}, admissionId: "wha_2" } } },
        d
      )
    ).resolves.toEqual({ kind: "remote", dispatchId: "dispatch-1", targetRef: "cloud-a" })
  })

  it("executes locally when a pinned stable Host identity names this Host", async () => {
    const d = deps(resolved({ mode: "pinned", ref: "cloud-stable" }), {
      localHostRef: () => "cloud-stable",
    })

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key" }, d)
    ).resolves.toEqual({ kind: "local", runId: "run-local" })
    expect(d.executeLocal).toHaveBeenCalledTimes(1)
    expect(d.listRemoteHosts).not.toHaveBeenCalled()
    expect(d.claimHandoff).not.toHaveBeenCalled()
  })

  it("auto-selects the least-loaded exact-version Host", async () => {
    const d = deps(resolved({ mode: "auto" }), {
      getLocalActiveUnits: jest.fn().mockResolvedValue(3),
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-b" }, { ref: "cloud-a" }]),
      probeRemote: jest.fn(async (ref: string) => ({
        compatible: true,
        deploymentDigest: "wfv1:abc",
        activeUnits: ref === "cloud-a" ? 1 : 2,
        maxUnits: 8,
      })),
    })

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key" }, d)
    ).resolves.toMatchObject({ kind: "remote", targetRef: "cloud-a" })
  })

  it("durably waits for a pinned Host whose deployment is temporarily different", async () => {
    const d = deps(resolved({ mode: "pinned", ref: "cloud-a" }), {
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-a" }]),
      probeRemote: jest.fn().mockResolvedValue({
        compatible: false,
        deploymentDigest: "wfv1:different",
        activeUnits: 0,
        maxUnits: 8,
      }),
    })

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key" }, d)
    ).resolves.toMatchObject({ kind: "remote", targetRef: "cloud-a" })
    expect(d.probeRemote).not.toHaveBeenCalled()
    expect(d.claimHandoff).toHaveBeenCalledTimes(1)
  })

  it("persists a pinned occurrence before an unreachable Host can drop it", async () => {
    const d = deps(resolved({ mode: "pinned", ref: "cloud-a" }), {
      listRemoteHosts: jest.fn().mockResolvedValue([{ ref: "cloud-a" }]),
      probeRemote: jest.fn().mockRejectedValue(new Error("offline")),
    })

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key" }, d)
    ).resolves.toMatchObject({ kind: "remote", targetRef: "cloud-a" })
    expect(d.probeRemote).not.toHaveBeenCalled()
  })

  it("keeps the work here when every Host is full, so the overflow policy answers (WF39)", async () => {
    const d = deps(resolved({ mode: "auto" }), {
      getLocalActiveUnits: jest.fn().mockResolvedValue(4),
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-a" }]),
      probeRemote: jest.fn().mockResolvedValue({
        compatible: true,
        deploymentDigest: "wfv1:abc",
        activeUnits: 8,
        maxUnits: 8,
      }),
    })

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key" }, d)
    ).resolves.toEqual({ kind: "local", runId: "run-local" })
    expect(d.claimHandoff).not.toHaveBeenCalled()
  })

  it("falls back to local execution when auto placement selects the local Host", async () => {
    const d = deps(resolved({ mode: "auto" }), {
      getLocalActiveUnits: jest.fn().mockResolvedValue(0),
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-a" }]),
      probeRemote: jest.fn().mockResolvedValue({
        compatible: true,
        deploymentDigest: "wfv1:abc",
        activeUnits: 7,
        maxUnits: 8,
      }),
    })

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "trigger-key" }, d)
    ).resolves.toEqual({ kind: "local", runId: "run-local" })
    expect(d.claimHandoff).not.toHaveBeenCalled()
  })

  it("excludes a remote Host that omits the exact deployment digest", async () => {
    const d = deps(resolved({ mode: "auto" }), {
      getLocalActiveUnits: jest.fn().mockResolvedValue(0),
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-a" }]),
      probeRemote: jest.fn().mockResolvedValue({
        compatible: true,
        activeUnits: 0,
        maxUnits: 8,
      }),
    })

    await expect(dispatchPlacedWorkflowTrigger({ event }, d)).resolves.toEqual({
      kind: "local",
      runId: "run-local",
    })
  })

  it("mints one durable queue key for a single-Host trigger without a shared ledger key", async () => {
    const d = deps(resolved({ mode: "pinned", ref: "cloud-a" }), {
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-a" }]),
      probeRemote: jest.fn().mockResolvedValue({
        compatible: true,
        deploymentDigest: "wfv1:abc",
        activeUnits: 0,
        maxUnits: 8,
      }),
    })

    await dispatchPlacedWorkflowTrigger({ event }, d)

    expect(d.claimHandoff).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^workflow-handoff:/),
      }),
      expect.any(Function)
    )
  })

  it("uses the production adapters for local draft execution", async () => {
    jest.mocked(resolveWorkflowDeployment).mockResolvedValue(undefined)
    jest.mocked(executeDeployedWorkflow).mockResolvedValue({
      runId: "run-default",
    } as Awaited<ReturnType<typeof executeDeployedWorkflow>>)

    await expect(dispatchPlacedWorkflowTrigger({ event })).resolves.toEqual({
      kind: "local",
      runId: "run-default",
    })
    expect(resolveWorkflowDeployment).toHaveBeenCalledWith("workflow-1", undefined)
    expect(executeDeployedWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: "workflow-1", entrypoint: "trigger" })
    )
  })

  it("uses the headless Host identity from the production environment", async () => {
    process.env.COGNIA_HOST_ID = "cloud-stable"
    jest
      .mocked(resolveWorkflowDeployment)
      .mockResolvedValue(resolved({ mode: "pinned", ref: "cloud-stable" }))
    jest.mocked(executeDeployedWorkflow).mockResolvedValue({
      runId: "run-self",
    } as Awaited<ReturnType<typeof executeDeployedWorkflow>>)

    await expect(dispatchPlacedWorkflowTrigger({ event })).resolves.toEqual({
      kind: "local",
      runId: "run-self",
    })
    expect(enqueueHostDispatch).not.toHaveBeenCalled()
  })

  it("discovers capable Hosts, probes capacity, and enqueues through production adapters", async () => {
    const close = jest.fn()
    const call = jest.fn().mockResolvedValue({
      compatible: true,
      deploymentDigest: "wfv1:abc",
      activeUnits: -2,
      maxUnits: 0,
    })
    jest.mocked(resolveWorkflowDeployment).mockResolvedValue(
      resolved({
        mode: "auto",
      })
    )
    jest.mocked(getDb).mockReturnValue(fakeDb(1))
    useRemoteHostStore.setState({
      activeHostId: null,
      hosts: [
        {
          id: "cloud-row",
          label: "Cloud",
          credentialRef: "remote-host:cloud-row",
          addedAt: 1,
          connectionState: "ready",
          config: { serverVersion: "1.0.0", baseUrl: "https://cloud.example", deviceId: "device" },
          featureManifest: {
            schemaVersion: 2,
            hostBuildId: "build",
            platform: "headless",
            generatedAt: 1,
            hostIdentity: { id: "cloud-stable", kind: "cloud" },
            protocol: { min: 1, max: 2 },
            operations: [
              {
                name: "workflow_placement_probe",
                feature: "workflow.execution",
                featureVersion: 1,
                healthy: true,
              },
              {
                name: "workflow_handoff_create",
                feature: "workflow.execution",
                featureVersion: 1,
                healthy: true,
              },
            ],
            deviceGrants: [],
            features: {
              "workflow.execution": {
                version: 1,
                operations: ["workflow_placement_probe", "workflow_handoff_create"],
              },
            },
            limits: {
              rpcJsonBodyBytes: 1,
              skillMaxResources: 1,
              skillMaxResourceBytes: 1,
              skillUploadChunkBytes: 1,
              mcpRequestBodyBytes: 1,
              maxConcurrentProxyCalls: 1,
            },
          },
        },
        {
          id: "legacy-row",
          label: "Legacy",
          credentialRef: "remote-host:legacy-row",
          addedAt: 1,
          connectionState: "ready",
          config: { serverVersion: "1.0.0", baseUrl: "https://legacy.example", deviceId: "legacy" },
        },
      ],
    })
    jest.mocked(openRemoteHostTarget).mockResolvedValue({
      host: useRemoteHostStore.getState().hosts[0]!,
      transport: { call, subscribe: jest.fn(() => () => undefined) },
      close,
    })
    jest.mocked(enqueueHostDispatch).mockResolvedValue(queueRow("cloud-stable"))

    await expect(
      dispatchPlacedWorkflowTrigger({ event, idempotencyKey: "production-key" })
    ).resolves.toEqual({
      kind: "remote",
      dispatchId: "dispatch-1",
      targetRef: "cloud-stable",
    })
    expect(call).toHaveBeenCalledWith(
      "workflow_placement_probe",
      { deploymentId: "deployment-1", expectedVersionDigest: "wfv1:abc" },
      { signal: expect.any(AbortSignal) }
    )
    expect(close).toHaveBeenCalledTimes(1)
    expect(enqueueHostDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "account-default", targetRef: "cloud-stable" })
    )
  })

  it("fails a production probe closed when a Host returns malformed capacity", async () => {
    jest.mocked(resolveWorkflowDeployment).mockResolvedValue(resolved({ mode: "auto" }))
    jest.mocked(getDb).mockReturnValue(fakeDb())
    useRemoteHostStore.setState({
      hosts: [
        {
          id: "cloud-row",
          label: "Cloud",
          credentialRef: "remote-host:cloud-row",
          addedAt: 1,
          connectionState: "ready",
          config: { serverVersion: "1.0.0", baseUrl: "https://cloud.example", deviceId: "device" },
          featureManifest: {
            schemaVersion: 2,
            hostBuildId: "build",
            platform: "headless",
            generatedAt: 1,
            hostIdentity: { id: "cloud-stable", kind: "cloud" },
            protocol: { min: 1, max: 2 },
            operations: [
              {
                name: "workflow_placement_probe",
                feature: "workflow.execution",
                featureVersion: 1,
                healthy: true,
              },
              {
                name: "workflow_handoff_create",
                feature: "workflow.execution",
                featureVersion: 1,
                healthy: true,
              },
            ],
            deviceGrants: [],
            features: {
              "workflow.execution": {
                version: 1,
                operations: ["workflow_placement_probe", "workflow_handoff_create"],
              },
            },
            limits: {
              rpcJsonBodyBytes: 1,
              skillMaxResources: 1,
              skillMaxResourceBytes: 1,
              skillUploadChunkBytes: 1,
              mcpRequestBodyBytes: 1,
              maxConcurrentProxyCalls: 1,
            },
          },
        },
      ],
    })
    const close = jest.fn()
    jest.mocked(openRemoteHostTarget).mockResolvedValue({
      host: useRemoteHostStore.getState().hosts[0]!,
      transport: {
        call: jest.fn().mockResolvedValue({ compatible: true, activeUnits: "many" }),
        subscribe: jest.fn(() => () => undefined),
      },
      close,
    })

    jest.mocked(executeDeployedWorkflow).mockResolvedValue({
      runId: "run-local-after-malformed-probe",
    } as Awaited<ReturnType<typeof executeDeployedWorkflow>>)

    await expect(dispatchPlacedWorkflowTrigger({ event })).resolves.toEqual({
      kind: "local",
      runId: "run-local-after-malformed-probe",
    })
    expect(close).toHaveBeenCalledTimes(1)
  })
})

it("gives up on a Host that does not report its load in time (ET82)", async () => {
  const close = jest.fn()
  jest.mocked(openRemoteHostTarget).mockResolvedValue({
    host: { id: "silent" } as RemoteHost,
    transport: {
      call: <T>(_name: string, _args?: unknown, options?: TransportCallOptions) =>
        new Promise<T>((_resolve, reject) => {
          const signal = options!.signal!
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        }),
      subscribe: jest.fn(() => () => undefined),
    },
    close,
  })

  await expect(
    probeWorkflowExecutionHost(
      "silent",
      { deploymentId: "deployment-1", expectedVersionDigest: "wfv1:abc" },
      10
    )
  ).rejects.toMatchObject({ name: "TimeoutError" })
  expect(close).toHaveBeenCalledTimes(1)
})

describe("resolveWorkflowExecutionHost (the shared Run Policy decision)", () => {
  const input = {
    workflowId: "workflow-1",
    deploymentId: "deployment-1",
    expectedVersionDigest: "wfv1:abc",
    maxUnits: 1,
  }

  it("keeps colocate and a pin to this Host here without asking any Host", async () => {
    const d = deps(resolved({ mode: "colocate" }), { localHostRef: () => "host_self" })
    await expect(
      resolveWorkflowExecutionHost({ ...input, constraint: { mode: "colocate" } }, d)
    ).resolves.toEqual({ kind: "local" })
    await expect(
      resolveWorkflowExecutionHost(
        { ...input, constraint: { mode: "pinned", ref: "host_self" } },
        d
      )
    ).resolves.toEqual({ kind: "local" })
    await expect(
      resolveWorkflowExecutionHost({ ...input, constraint: { mode: "pinned", ref: "local" } }, d)
    ).resolves.toEqual({ kind: "local" })
    expect(d.listRemoteHosts).not.toHaveBeenCalled()
  })

  it("honours a pin elsewhere without a probe and lets auto pick the Host with capacity", async () => {
    const probeRemote = jest.fn().mockResolvedValue({
      compatible: true,
      deploymentDigest: "wfv1:abc",
      activeUnits: 0,
      maxUnits: 4,
    })
    const d = deps(resolved({ mode: "auto" }), {
      getLocalActiveUnits: jest.fn().mockResolvedValue(1),
      listRemoteHosts: jest.fn().mockReturnValue([{ ref: "cloud-stable" }]),
      probeRemote,
    })
    await expect(
      resolveWorkflowExecutionHost(
        { ...input, constraint: { mode: "pinned", ref: "cloud-stable" } },
        d
      )
    ).resolves.toEqual({ kind: "remote", ref: "cloud-stable" })
    expect(probeRemote).not.toHaveBeenCalled()
    await expect(
      resolveWorkflowExecutionHost({ ...input, constraint: { mode: "auto" } }, d)
    ).resolves.toEqual({ kind: "remote", ref: "cloud-stable" })
    expect(probeRemote).toHaveBeenCalledWith("cloud-stable", {
      deploymentId: "deployment-1",
      expectedVersionDigest: "wfv1:abc",
    })
    // A Host whose active version differs is never a candidate.
    probeRemote.mockResolvedValue({
      compatible: false,
      deploymentDigest: "wfv1:old",
      activeUnits: 0,
      maxUnits: 4,
    })
    jest.mocked(d.getLocalActiveUnits).mockResolvedValue(0)
    await expect(
      resolveWorkflowExecutionHost({ ...input, constraint: { mode: "auto" } }, d)
    ).resolves.toEqual({ kind: "local" })
  })

  it("lists only Hosts whose manifest answers every operation the caller needs", async () => {
    useRemoteHostStore.setState({
      activeHostId: null,
      hosts: [
        {
          id: "cloud-row",
          label: "Cloud",
          credentialRef: "remote-host:cloud-row",
          addedAt: 1,
          connectionState: "ready",
          config: { serverVersion: "1.0.0", baseUrl: "https://cloud.example", deviceId: "device" },
          featureManifest: {
            schemaVersion: 2,
            hostBuildId: "build",
            platform: "headless",
            generatedAt: 1,
            hostIdentity: { id: "cloud-stable", kind: "cloud" },
            protocol: { min: 1, max: 2 },
            operations: ["workflow_placement_probe", "workflow_handoff_create"].map((name) => ({
              name,
              feature: "workflow.execution",
              featureVersion: 1,
              healthy: true,
            })),
            deviceGrants: [],
            features: {
              "workflow.execution": {
                version: 1,
                operations: ["workflow_placement_probe", "workflow_handoff_create"],
              },
            },
            limits: {
              rpcJsonBodyBytes: 1,
              skillMaxResources: 1,
              skillMaxResourceBytes: 1,
              skillUploadChunkBytes: 1,
              mcpRequestBodyBytes: 1,
              maxConcurrentProxyCalls: 1,
            },
          },
        },
      ],
    } as never)
    await expect(listWorkflowExecutionHosts(TRIGGER_HANDOFF_OPERATIONS)).resolves.toEqual([
      { ref: "cloud-stable" },
    ])
    // It takes trigger handoffs but could not report on an App run: not a candidate for one.
    await expect(listWorkflowExecutionHosts(WORKFLOW_APP_RUN_HANDOFF_OPERATIONS)).resolves.toEqual(
      []
    )
  })
})
