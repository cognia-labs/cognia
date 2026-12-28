const mockHooksManager = {
  dispatchWorkflowStart: jest.fn(),
  dispatchWorkflowStepComplete: jest.fn(),
  dispatchWorkflowComplete: jest.fn(),
  dispatchWorkflowError: jest.fn(),
  dispatchWorkflowNodeStart: jest.fn(),
  dispatchWorkflowNodeComplete: jest.fn(),
  dispatchWorkflowNodeError: jest.fn(),
  dispatchWorkflowTriggerFired: jest.fn(),
}
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: jest.fn(() => mockHooksManager),
}))

const mockDesktopCapabilities = jest.fn()
jest.mock("@/lib/automation/client", () => ({
  desktop: { capabilities: () => mockDesktopCapabilities() },
}))

import {
  preflightDesktopSessions,
  remoteCapabilityUnion,
  CAPABILITY_MISSING_CODE_PREFIX,
  formatPreflightFailures,
  preflightCapabilities,
} from "./capability-preflight"
import { runWorkflow } from "./orchestrator"
import { listRunEvents } from "./event-log"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function node(id: string, type: WorkflowNode["type"]): WorkflowNode {
  return { id, type, typeVersion: 1, position: { x: 0, y: 0 }, data: { label: id, params: {} } }
}

describe("preflightDesktopSessions", () => {
  const linux = {
    operations: { appSessions: false },
    hasUia: false,
    hasA11yTree: false,
  }
  const local = node("n_state", "action.desktop.getAppState")
  const sandboxed: WorkflowNode = {
    ...node("n_box", "action.desktop.performAction"),
    data: { label: "n_box", params: { target: { connectionId: "c1" } } },
  }

  beforeEach(() => mockDesktopCapabilities.mockReset())

  it("refuses the steps that would work application windows this computer cannot reach", async () => {
    mockDesktopCapabilities.mockResolvedValue(linux)
    const failures = await preflightDesktopSessions({ nodes: [local, sandboxed] })
    expect(failures.map((failure) => failure.nodeId)).toEqual(["n_state"])
    expect(formatPreflightFailures(failures)).toContain(
      "cannot read or operate application windows"
    )
  })

  it("asks nothing when no included step works the local desktop", async () => {
    const off: WorkflowNode = { ...local, id: "n_off", data: { ...local.data, disabled: true } }
    expect(
      await preflightDesktopSessions(
        { nodes: [node("n_t", "trigger.desktop.event"), sandboxed, off, local] },
        { restrictToNodeIds: ["n_t", "n_box", "n_off"] }
      )
    ).toEqual([])
    expect(
      await preflightDesktopSessions({ nodes: [local] }, { seededNodeIds: ["n_state"] })
    ).toEqual([])
    expect(mockDesktopCapabilities).not.toHaveBeenCalled()
  })

  it("lets the run start where application sessions work, or nobody can tell", async () => {
    mockDesktopCapabilities.mockResolvedValueOnce({ ...linux, operations: { appSessions: true } })
    expect(await preflightDesktopSessions({ nodes: [local] })).toEqual([])
    mockDesktopCapabilities.mockRejectedValueOnce(new Error("no shell"))
    expect(await preflightDesktopSessions({ nodes: [local] })).toEqual([])
  })
})

describe("preflightCapabilities", () => {
  it("passes when every node's requirements are locally available", () => {
    const wf = { nodes: [node("n_t", "trigger.manual"), node("n_git", "action.git.commit")] }
    expect(preflightCapabilities(wf, ["webview", "shell"])).toEqual([])
  })

  it("reports one failure per node with unmet requirements, in node order", () => {
    const wf = {
      nodes: [
        node("n_t", "trigger.manual"),
        node("n_git", "action.git.commit"),
        node("n_state", "action.desktop.getAppState"),
      ],
    }
    expect(preflightCapabilities(wf, ["webview"])).toEqual([
      { nodeId: "n_git", kind: "action.git.commit", missing: ["shell"] },
      { nodeId: "n_state", kind: "action.desktop.getAppState", missing: ["uia-automation"] },
    ])
  })

  it("skips annotation nodes (no execution)", () => {
    const wf = { nodes: [node("n_note", "annotation.note"), node("n_grp", "annotation.group")] }
    expect(preflightCapabilities(wf, [])).toEqual([])
  })

  it("honors restrictToNodeIds (single-node runs ignore unrelated nodes)", () => {
    const wf = { nodes: [node("n_git", "action.git.commit"), node("n_ai", "ai.prompt")] }
    expect(preflightCapabilities(wf, ["webview"], { restrictToNodeIds: ["n_ai"] })).toEqual([])
    expect(preflightCapabilities(wf, ["webview"], { restrictToNodeIds: ["n_git"] })).toHaveLength(1)
  })

  it("honors seededNodeIds (pre-seeded outputs never execute)", () => {
    const wf = { nodes: [node("n_git", "action.git.commit")] }
    expect(preflightCapabilities(wf, ["webview"], { seededNodeIds: ["n_git"] })).toEqual([])
  })

  it("passes requirements covered by a paired device (ADR 0061 P3)", () => {
    const wf = { nodes: [node("n_cam", "action.mobile.camera")] }
    // Desktop baseline lacks "camera"…
    expect(preflightCapabilities(wf, ["webview", "shell"])).toHaveLength(1)
    // …but a paired phone's manifest satisfies it.
    expect(
      preflightCapabilities(wf, ["webview", "shell"], { remoteCapabilities: ["camera"] })
    ).toEqual([])
    // Remote capabilities never mask a genuinely-unsatisfiable requirement.
    expect(
      preflightCapabilities(wf, ["webview"], { remoteCapabilities: ["geolocation"] })
    ).toHaveLength(1)
  })

  it("defaults to the local baseline (web under jsdom lacks shell)", () => {
    const wf = { nodes: [node("n_git", "action.git.commit")] }
    const failures = preflightCapabilities(wf)
    expect(failures).toEqual([{ nodeId: "n_git", kind: "action.git.commit", missing: ["shell"] }])
  })

  it("accepts shell workflows by default in the headless brain", () => {
    ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
    try {
      const wf = { nodes: [node("n_git", "action.git.commit")] }
      expect(preflightCapabilities(wf)).toEqual([])
    } finally {
      delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
    }
  })
})

describe("formatPreflightFailures", () => {
  it("enumerates every failing node with its missing capabilities", () => {
    const message = formatPreflightFailures([
      { nodeId: "n_a", kind: "action.git.commit", missing: ["shell"] },
      { nodeId: "n_b", kind: "action.terminal.session.run", missing: ["pty", "shell"] },
    ])
    expect(message).toContain("n_a (action.git.commit): shell")
    expect(message).toContain("n_b (action.terminal.session.run): pty, shell")
  })
})

describe("runWorkflow capability preflight integration", () => {
  // First getDb() + whenSeeded() on a fresh fake-indexeddb walks the full
  // schema ladder — comfortably over Jest's 5 s default on a busy machine.
  jest.setTimeout(30_000)

  beforeEach(async () => {
    await getDb().workflowRuns.clear()
    await getDb().workflowRunEvents.clear()
    jest.clearAllMocks()
  })

  const trigger: TriggerEvent = {
    workflowId: "wf_cap",
    kind: "trigger.manual",
    payload: {},
    originAt: 1_700_000_000,
  }

  function buildWorkflow(nodes: VisualWorkflow["nodes"]): VisualWorkflow {
    return {
      id: "wf_cap",
      schemaVersion: 2,
      name: "Capability test workflow",
      createdAt: 0,
      updatedAt: 0,
      nodes,
      edges: nodes.slice(1).map((target, index) => ({
        id: `e_${index}`,
        source: nodes[index]!.id,
        target: target.id,
      })),
      settings: {
        errorPolicy: "stop",
        timeoutMs: 60_000,
        concurrency: 1,
        retryDefaults: { attempts: 2, backoff: "fixed", baseMs: 0 },
      },
    }
  }

  it("fails a run at t=0 with a structured code when the platform lacks a capability", async () => {
    // jsdom has no Tauri marker → web baseline → no "shell".
    const wf = buildWorkflow([node("n_t", "trigger.manual"), node("n_git", "action.git.commit")])
    const result = await runWorkflow({ workflow: wf, trigger })

    expect(result.status).toBe("failed")
    expect(result.error?.code).toBe(CAPABILITY_MISSING_CODE_PREFIX + "shell")
    expect(result.error?.nodeId).toBe("n_git")
    expect(result.error?.message).toContain("action.git.commit")

    const row = await getDb().workflowRuns.get(result.runId)
    expect(row?.status).toBe("failed")
    expect(row?.error?.code).toBe(CAPABILITY_MISSING_CODE_PREFIX + "shell")

    const events = await listRunEvents(result.runId)
    const failed = events.find((e) => e.type === "run_failed")
    expect(failed).toBeDefined()
    expect((failed?.payload as { code?: string }).code).toBe(
      CAPABILITY_MISSING_CODE_PREFIX + "shell"
    )
    // No step ever started.
    expect(events.some((e) => e.type === "step_started")).toBe(false)

    // Every run-scoped hook carries the run identity (F32, ADR-0040 2026-11-24
    // amendment): the refusal is reported once, as this run's failed end.
    const hookRun = { runId: result.runId, attempt: 1, source: "native" }
    expect(mockHooksManager.dispatchWorkflowError).toHaveBeenCalledWith(
      "wf_cap",
      expect.any(Error),
      expect.objectContaining(hookRun)
    )
    expect(mockHooksManager.dispatchWorkflowComplete).toHaveBeenCalledTimes(1)
    expect(mockHooksManager.dispatchWorkflowComplete).toHaveBeenCalledWith(
      "wf_cap",
      false,
      undefined,
      { ...hookRun, outcome: "failed" }
    )
  })

  it("refuses a desktop step before any step runs on a computer without application sessions", async () => {
    const { addPairedDevice, recordDeviceCapabilities } = await import("@/lib/db/paired-devices")
    await addPairedDevice({
      deviceId: "desktop-1",
      label: "Desktop",
      platform: "desktop",
      pubkey: "k",
      appVersion: "0.1.0",
      nowMs: Date.now(),
    })
    await recordDeviceCapabilities("desktop-1", ["uia-automation"])
    mockDesktopCapabilities.mockResolvedValue({ operations: { appSessions: false } })
    try {
      const wf = buildWorkflow([
        node("n_t", "trigger.manual"),
        node("n_state", "action.desktop.getAppState"),
      ])
      const result = await runWorkflow({ workflow: wf, trigger })
      expect(result.status).toBe("failed")
      expect(result.error?.code).toBe(CAPABILITY_MISSING_CODE_PREFIX + "uia-automation")
      expect(result.error?.message).toContain("application windows")
      const events = await listRunEvents(result.runId)
      expect(events.some((e) => e.type === "step_started")).toBe(false)
    } finally {
      await getDb().pairedDevices.clear()
    }
  })

  it("does not hold a run back for a step it will never reach", async () => {
    const wf = buildWorkflow([node("n_t", "trigger.manual"), node("n_git", "action.git.commit")])
    const result = await runWorkflow({ workflow: { ...wf, edges: [] }, trigger })
    expect(result.status).toBe("succeeded")
  })

  it("runs capability-clean workflows unchanged on web", async () => {
    const wf = buildWorkflow([
      node("n_t", "trigger.manual"),
      {
        id: "n_set",
        type: "flow.set",
        typeVersion: 1,
        position: { x: 200, y: 0 },
        data: { label: "set", params: { variable: "x", value: "1" } },
      },
    ])
    const result = await runWorkflow({ workflow: wf, trigger })
    expect(result.status).toBe("succeeded")
  })
})

describe("remoteCapabilityUnion", () => {
  const HOST_ID = "host-1"

  afterEach(async () => {
    const store = await import("@/stores/remote-host/remote-host-store")
    store.useRemoteHostStore.setState({ hosts: [], activeHostId: null })
    const { getDb } = await import("@/lib/db/schema")
    await getDb().pairedDevices.clear()
  })

  it("rechecks the requested workspace on recovery and project switch", async () => {
    const { transport } = await import("@/lib/tauri")
    const probe = jest
      .spyOn(transport, "call")
      .mockResolvedValueOnce({ compiled: true, healthy: false })
      .mockResolvedValueOnce({ compiled: true, healthy: true })
      .mockResolvedValueOnce({ capabilities: ["browser"] })
      .mockResolvedValueOnce({ compiled: true, healthy: true })
      .mockResolvedValueOnce({ capabilities: [] })
    try {
      expect(await remoteCapabilityUnion(1, "a")).not.toContain("browser")
      expect(await remoteCapabilityUnion(2, "a")).toContain("browser")
      expect(await remoteCapabilityUnion(3, "b")).not.toContain("browser")
      expect(probe).toHaveBeenCalledWith("browser_runtime_status", { workspaceId: "a" })
      expect(probe).toHaveBeenCalledWith("browser_capability", {
        workspaceId: "b",
        userEnabled: true,
      })
    } finally {
      probe.mockRestore()
    }
  })

  it("includes capabilities reported by paired devices", async () => {
    const { addPairedDevice, recordDeviceCapabilities } = await import("@/lib/db/paired-devices")
    await addPairedDevice({
      deviceId: "phone-1",
      label: "Phone",
      platform: "ios",
      pubkey: "k",
      appVersion: "0.1.0",
      nowMs: 1,
    })
    await recordDeviceCapabilities("phone-1", ["camera"])
    // The fixture's `lastSeenAt` is 1, so the union has to be asked as of a
    // moment when that device is still inside the liveness window.
    expect(await remoteCapabilityUnion(1)).toContain("camera")
  })

  it("includes the host this client is driving, which is not a paired device", async () => {
    // The gap this closes: a remote cloud server is never in `pairedDevices`
    // (pairing runs client -> host), so preflight judged it by the local
    // baseline and rejected always-on / headless work it could have run.
    const store = await import("@/stores/remote-host/remote-host-store")
    store.useRemoteHostStore.setState({
      activeHostId: HOST_ID,
      hosts: [
        {
          id: HOST_ID,
          label: "cloud",
          config: { baseUrl: "https://h", deviceJwt: "j", deviceId: "d", serverVersion: "1" },
          addedAt: 1,
          capabilities: ["always-on", "headless"],
        },
      ] as never,
    })
    const union = await remoteCapabilityUnion()
    expect(union).toEqual(expect.arrayContaining(["always-on", "headless"]))
  })

  it("ignores a remembered host that is not active", async () => {
    // Capabilities of a host you are not driving are not reachable from here.
    const store = await import("@/stores/remote-host/remote-host-store")
    store.useRemoteHostStore.setState({
      activeHostId: null,
      hosts: [
        {
          id: HOST_ID,
          label: "cloud",
          config: { baseUrl: "https://h", deviceJwt: "j", deviceId: "d", serverVersion: "1" },
          addedAt: 1,
          capabilities: ["always-on"],
        },
      ] as never,
    })
    expect(await remoteCapabilityUnion()).not.toContain("always-on")
  })

  it("still reports paired devices when the remote-host store contributes nothing", async () => {
    const { addPairedDevice, recordDeviceCapabilities } = await import("@/lib/db/paired-devices")
    await addPairedDevice({
      deviceId: "phone-2",
      label: "Phone",
      platform: "ios",
      pubkey: "k",
      appVersion: "0.1.0",
      nowMs: 1,
    })
    await recordDeviceCapabilities("phone-2", ["barcode-scan"])
    expect(await remoteCapabilityUnion(1)).toEqual(["barcode-scan"])
  })

  it("excludes a paired device that has been dark past the liveness window", async () => {
    // Preflight decides whether a run *can* start. Counting a phone last seen
    // days ago made the gate pass and the dispatch then hang until it timed
    // out — the check must answer the same question the dispatcher will.
    const { addPairedDevice, recordDeviceCapabilities } = await import("@/lib/db/paired-devices")
    await addPairedDevice({
      deviceId: "phone-stale",
      label: "Old phone",
      platform: "ios",
      pubkey: "k",
      appVersion: "0.1.0",
      nowMs: 1,
    })
    await recordDeviceCapabilities("phone-stale", ["barcode-scan"])

    expect(await remoteCapabilityUnion(1)).toContain("barcode-scan")
    expect(await remoteCapabilityUnion(3 * 86_400_000)).not.toContain("barcode-scan")
  })
})
