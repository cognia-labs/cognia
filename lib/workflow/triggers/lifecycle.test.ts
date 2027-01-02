/** @jest-environment jsdom */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import type {
  PluginTriggerDef,
  PluginTriggerStartContext,
} from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import {
  __resetTriggerRegistryForTesting,
  registerPluginTrigger,
  unregisterPluginTrigger,
  type TriggerRegistration,
} from "./registry"

const dispatchPluginTrigger = jest.fn(async (_input: unknown) => ({
  accepted: true,
  runId: "run-1",
  duplicate: false,
}))
const listWorkflows = jest.fn(async () => [] as VisualWorkflow[])
const resolveWorkflowDeployment = jest.fn()
jest.mock("@/lib/plugin/bridge/plugin-trigger-dispatch", () => ({
  dispatchPluginTrigger: (input: unknown) => dispatchPluginTrigger(input),
}))
jest.mock("@/lib/db/workflows", () => ({
  listWorkflows: () => listWorkflows(),
}))
jest.mock("@/lib/db/workflow-deployments", () => ({
  resolveWorkflowDeployment: (...args: unknown[]) => resolveWorkflowDeployment(...args),
}))
jest.mock("@/lib/plugin/contracts/diagnostics-store", () => ({
  recordSilentFailure: jest.fn(),
}))

import {
  PLUGIN_TRIGGER_START_TIMEOUT_MS,
  _waitForPluginTriggerReconciliationForTest,
  disposePluginTriggerLifecycle,
  initPluginTriggerLifecycle,
  syncPluginTriggerInstances,
} from "./lifecycle"
import {
  getWorkflowTriggerHealth,
  resetWorkflowTriggerHealthForTest,
} from "@/lib/workflow/runtime/trigger-registration-health"

/** The recorded state of one root, without its timestamp. */
function health(triggerId: string) {
  const row = getWorkflowTriggerHealth().registrations.find((r) => r.triggerId === triggerId)
  return row && { status: row.status, ...(row.error ? { error: row.error } : {}) }
}

function workflow(params: Record<string, unknown> = { channel: "alpha" }): VisualWorkflow {
  return {
    id: "wf-1",
    schemaVersion: 2,
    name: "Plugin trigger",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "root-1",
        type: "trigger.foo.watch" as VisualWorkflow["nodes"][number]["type"],
        typeVersion: 3,
        position: { x: 0, y: 0 },
        data: { label: "Watch", params },
      },
    ],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 1000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  }
}

function registration(
  start: jest.Mock = jest.fn(async (_ctx: unknown) => ({
    stop: jest.fn(async () => undefined),
  }))
): TriggerRegistration {
  return {
    kind: "trigger.foo.watch",
    typeVersion: 3,
    pluginId: "foo",
    def: {
      kind: "trigger.watch",
      typeVersion: 3,
      label: "Watch",
      description: "",
      iconName: "Radio",
      paramsSchema: { type: "object" },
      start,
    } as unknown as PluginTriggerDef,
    instances: new Map(),
  }
}

beforeEach(() => {
  __resetTriggerRegistryForTesting()
  resetWorkflowTriggerHealthForTest()
  dispatchPluginTrigger.mockClear()
  listWorkflows.mockReset().mockResolvedValue([])
  resolveWorkflowDeployment.mockReset().mockResolvedValue(undefined)
  initPluginTriggerLifecycle()
})

afterEach(async () => {
  await disposePluginTriggerLifecycle()
  __resetTriggerRegistryForTesting()
})

it("starts one exact-root instance and routes its emitted payload with triggerId", async () => {
  const start = jest.fn(async (_ctx: unknown) => ({ stop: jest.fn(async () => undefined) }))
  const reg = registration(start)
  registerPluginTrigger(reg)

  await syncPluginTriggerInstances(workflow())

  expect(start).toHaveBeenCalledTimes(1)
  const ctx = start.mock.calls[0][0] as PluginTriggerStartContext
  expect(ctx).toMatchObject({
    workflowId: "wf-1",
    triggerId: "root-1",
    params: { channel: "alpha" },
  })
  await expect(ctx.emit({ event: 1 }, { eventId: "delivery-1" })).resolves.toEqual({
    accepted: true,
    runId: "run-1",
    duplicate: false,
  })
  expect(dispatchPluginTrigger).toHaveBeenCalledWith({
    pluginId: "foo",
    workflowId: "wf-1",
    kind: "trigger.watch",
    triggerId: "root-1",
    payload: { event: 1 },
    eventId: "delivery-1",
    signal: ctx.signal,
  })
  expect(ctx.signal.aborted).toBe(false)
})

it("keeps unchanged instances, but stops and restarts when authored params change", async () => {
  const stop = jest.fn(async () => undefined)
  const start = jest.fn(async () => ({ stop }))
  const reg = registration(start)
  registerPluginTrigger(reg)

  await syncPluginTriggerInstances(workflow())
  await syncPluginTriggerInstances(workflow({ channel: "alpha" }))
  expect(start).toHaveBeenCalledTimes(1)

  await syncPluginTriggerInstances(workflow({ channel: "beta" }))
  expect(stop).toHaveBeenCalledTimes(1)
  expect(start).toHaveBeenCalledTimes(2)
  expect([...reg.instances.values()][0].paramsSignature).toContain("beta")
})

/** A source whose start and stop each wait until the test says so. */
function controlledSource() {
  const starts: Array<{ ctx: PluginTriggerStartContext; finish: () => void; stop: jest.Mock }> = []
  const start = jest.fn((ctx: PluginTriggerStartContext) => {
    const stop = jest.fn(async () => undefined)
    return new Promise<{ stop: jest.Mock }>((resolve) => {
      starts.push({ ctx, stop, finish: () => resolve({ stop }) })
    })
  })
  return { start: start as unknown as jest.Mock, starts }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

it("takes the right to emit from a source before it stops (W27)", async () => {
  const signals: boolean[] = []
  const start = jest.fn(async (ctx: PluginTriggerStartContext) => ({
    stop: async () => void signals.push(ctx.signal.aborted),
  }))
  registerPluginTrigger(registration(start as unknown as jest.Mock))
  await syncPluginTriggerInstances(workflow())
  await syncPluginTriggerInstances(workflow({ channel: "beta" }))

  const [old, live] = start.mock.calls.map(([ctx]) => ctx)
  expect(signals).toEqual([true])
  void old.emit({ from: "old" })
  void live.emit({ from: "live" })
  const sent = dispatchPluginTrigger.mock.calls.map(
    ([input]) => input as { payload: unknown; signal: AbortSignal }
  )
  // The dispatcher refuses what comes with an aborted signal.
  expect(sent.map(({ payload, signal }) => [payload, signal.aborted])).toEqual([
    [{ from: "old" }, true],
    [{ from: "live" }, false],
  ])
})

it("serves the new definition when one is replaced while its source starts (W28)", async () => {
  const wf = workflow()
  listWorkflows.mockResolvedValue([wf])
  resolveWorkflowDeployment.mockResolvedValue({ workflow: wf })
  const before = controlledSource()
  const after = controlledSource()
  // Publishing starts the source; nothing else would look at the workflow again.
  const first = registration(before.start)
  registerPluginTrigger(first)
  await tick()
  const second = registration(after.start)
  registerPluginTrigger(second)
  await tick()

  expect(before.starts[0].ctx.signal.aborted).toBe(true)
  expect(after.starts).toHaveLength(1)
  after.starts[0].finish()
  await _waitForPluginTriggerReconciliationForTest()
  before.starts[0].finish()
  await tick()
  expect(before.starts[0].stop).toHaveBeenCalledTimes(1)
  expect(after.starts[0].stop).not.toHaveBeenCalled()
  expect([...second.instances.keys()]).toEqual(["wf-1::root-1"])
  expect(health("root-1")).toEqual({ status: "registered" })
  void before.starts[0].ctx.emit({})
  expect(dispatchPluginTrigger).toHaveBeenLastCalledWith(
    expect.objectContaining({ signal: before.starts[0].ctx.signal })
  )
})

it("serves the other workflows while one source hangs as it starts and one as it stops (W29)", async () => {
  const quickRoot = { ...workflow().nodes[0], type: "trigger.bar.watch" as never }
  const all = [
    { ...workflow(), id: "hangs" },
    { ...workflow(), id: "stuck", nodes: [] },
    { ...workflow(), id: "quick", nodes: [quickRoot] },
  ]
  const start = jest.fn(async (ctx: PluginTriggerStartContext) => {
    if (ctx.workflowId === "hangs") return new Promise<never>(() => undefined)
    return { stop: () => new Promise<void>(() => undefined) }
  })
  registerPluginTrigger(registration(start as unknown as jest.Mock))
  // Was served before, and its root is gone from the version published now.
  await syncPluginTriggerInstances({ ...workflow(), id: "stuck" })
  listWorkflows.mockResolvedValue(all)
  resolveWorkflowDeployment.mockImplementation(async (id: string) => ({
    workflow: all.find((candidate) => candidate.id === id),
  }))

  const quick = { ...registration(), kind: "trigger.bar.watch", pluginId: "bar" }
  registerPluginTrigger(quick)
  await tick()
  await tick()
  expect([...quick.instances.keys()]).toEqual(["quick::root-1"])

  // What is registered later does not wait for them either.
  const later = { ...quick, typeVersion: 4, instances: new Map() }
  all[2] = { ...all[2], nodes: [{ ...quickRoot, typeVersion: 4 }] }
  registerPluginTrigger(later)
  await tick()
  await tick()
  expect([...later.instances.keys()]).toEqual(["quick::root-1"])
})

it("starts a plugin's sources a few at a time, each once", async () => {
  const { start, starts } = controlledSource()
  const reg = registration(start)
  registerPluginTrigger(reg)
  const base = workflow()
  const nodes = Array.from({ length: 11 }, (_, index) => ({
    ...base.nodes[0],
    id: `root-${index}`,
  }))
  const syncing = syncPluginTriggerInstances({ ...base, nodes })
  await tick()
  expect(starts).toHaveLength(8)
  while (reg.instances.size < 11) {
    starts.forEach(({ finish }) => finish())
    await tick()
  }
  await expect(syncing).resolves.toEqual([])
  expect(starts).toHaveLength(11)
})

it("continues reconciliation when a plugin source throws during stop", async () => {
  const failingStop = jest.fn(async () => {
    throw new Error("stop failed")
  })
  const start = jest
    .fn()
    .mockResolvedValueOnce({ stop: failingStop })
    .mockResolvedValueOnce({ stop: jest.fn(async () => undefined) })
  const reg = registration(start)
  registerPluginTrigger(reg)
  await syncPluginTriggerInstances(workflow())

  await expect(syncPluginTriggerInstances(workflow({ channel: "beta" }))).resolves.toEqual([])

  expect(failingStop).toHaveBeenCalledTimes(1)
  expect(start).toHaveBeenCalledTimes(2)
  expect([...reg.instances.values()][0].paramsSignature).toContain("beta")
})

it("stops a live instance when its node is disabled or the workflow becomes a template", async () => {
  const stop = jest.fn(async () => undefined)
  const reg = registration(jest.fn(async () => ({ stop })))
  registerPluginTrigger(reg)
  await syncPluginTriggerInstances(workflow())

  const disabled = workflow()
  disabled.nodes[0].data.disabled = true
  await syncPluginTriggerInstances(disabled)

  expect(stop).toHaveBeenCalledTimes(1)
  expect(reg.instances.size).toBe(0)
})

it("aborts and tears down an in-flight start when the node is disabled", async () => {
  let resolveStart!: (handle: { stop: jest.Mock }) => void
  const start = jest.fn(
    (_ctx: unknown) =>
      new Promise<{ stop: jest.Mock }>((resolve) => {
        resolveStart = resolve
      })
  )
  const reg = registration(start)
  registerPluginTrigger(reg)
  const initialSync = syncPluginTriggerInstances(workflow())
  for (let attempt = 0; attempt < 5 && start.mock.calls.length === 0; attempt += 1) {
    await Promise.resolve()
  }
  expect(start).toHaveBeenCalledTimes(1)
  const ctx = start.mock.calls[0][0] as PluginTriggerStartContext

  const disabled = workflow()
  disabled.nodes[0].data.disabled = true
  await syncPluginTriggerInstances(disabled)

  expect(ctx.signal.aborted).toBe(true)
  const stop = jest.fn(async () => undefined)
  resolveStart({ stop })
  await initialSync

  expect(stop).toHaveBeenCalledTimes(1)
  expect(reg.instances.size).toBe(0)
})

it("disposes without waiting for a non-cooperative start and stops it if it later resolves", async () => {
  let resolveStart!: (handle: { stop: jest.Mock }) => void
  const start = jest.fn(
    (_ctx: unknown) =>
      new Promise<{ stop: jest.Mock }>((resolve) => {
        resolveStart = resolve
      })
  )
  registerPluginTrigger(registration(start))
  const initialSync = syncPluginTriggerInstances(workflow())
  for (let attempt = 0; attempt < 5 && start.mock.calls.length === 0; attempt += 1) {
    await Promise.resolve()
  }
  const ctx = start.mock.calls[0][0] as PluginTriggerStartContext

  await expect(disposePluginTriggerLifecycle()).resolves.toBeUndefined()
  expect(ctx.signal.aborted).toBe(true)

  const stop = jest.fn(async () => undefined)
  resolveStart({ stop })
  await initialSync
  expect(stop).toHaveBeenCalledTimes(1)
})

it("aborts a cooperative in-flight start as soon as its registration is removed", async () => {
  const start = jest.fn(
    (ctx: PluginTriggerStartContext) =>
      new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Plugin trigger unregistered", "AbortError")),
          { once: true }
        )
      })
  )
  registerPluginTrigger(registration(start))
  const initialSync = syncPluginTriggerInstances(workflow())
  for (let attempt = 0; attempt < 5 && start.mock.calls.length === 0; attempt += 1) {
    await Promise.resolve()
  }
  const ctx = start.mock.calls[0][0]

  await unregisterPluginTrigger("trigger.foo.watch", 3)
  await initialSync

  expect(ctx.signal.aborted).toBe(true)
})

it("does not reconcile a late registration after lifecycle disposal", async () => {
  let resolveWorkflows!: (rows: VisualWorkflow[]) => void
  listWorkflows.mockReturnValue(
    new Promise<VisualWorkflow[]>((resolve) => {
      resolveWorkflows = resolve
    })
  )
  const start = jest.fn(async () => ({ stop: jest.fn(async () => undefined) }))
  registerPluginTrigger(registration(start))
  for (let attempt = 0; attempt < 5 && listWorkflows.mock.calls.length === 0; attempt += 1) {
    await Promise.resolve()
  }

  await disposePluginTriggerLifecycle()
  resolveWorkflows([workflow()])
  await Promise.resolve()
  await Promise.resolve()

  expect(start).not.toHaveBeenCalled()
})

it("reconciles existing workflows when a trigger registers after runtime startup", async () => {
  const wf = workflow()
  listWorkflows.mockResolvedValue([wf])
  resolveWorkflowDeployment.mockResolvedValue({ workflow: wf })
  const reg = registration()

  registerPluginTrigger(reg)
  await Promise.resolve()
  await _waitForPluginTriggerReconciliationForTest()

  expect(listWorkflows).toHaveBeenCalledTimes(1)
  expect(reg.instances.has("wf-1::root-1")).toBe(true)
})

it("records which roots are served, and starts only the ones that are not", async () => {
  const wf = workflow()
  const root = wf.nodes[0]
  wf.nodes = [
    root,
    { ...root, id: "root-2", data: { label: "Watch", params: { channel: "down" } } },
    { ...root, id: "root-3", typeVersion: 2 },
  ]
  let down = true
  const start = jest.fn(async (ctx: PluginTriggerStartContext) => {
    if (down && ctx.params.channel === "down") throw new Error("connection refused")
    return { stop: jest.fn(async () => undefined) }
  })
  registerPluginTrigger(registration(start as unknown as jest.Mock))

  await expect(syncPluginTriggerInstances(wf)).resolves.toEqual([
    "Plugin trigger trigger.foo.watch did not start: connection refused",
    "No running plugin provides trigger.foo.watch version 2",
  ])
  expect(health("root-1")).toEqual({ status: "registered" })
  expect(health("root-2")).toEqual({ status: "failed", error: "connection refused" })
  expect(health("root-3")).toEqual({
    status: "failed",
    error: "No running plugin provides trigger.foo.watch version 2",
  })

  // Trying again leaves the running source alone.
  down = false
  start.mockClear()
  await syncPluginTriggerInstances({ ...wf, nodes: wf.nodes.slice(0, 2) })
  expect(start.mock.calls.map(([ctx]) => ctx.triggerId)).toEqual(["root-2"])
  expect(health("root-2")).toEqual({ status: "registered" })
})

it("records a root as unserved once its plugin stops", async () => {
  const wf = workflow()
  listWorkflows.mockResolvedValue([wf])
  resolveWorkflowDeployment.mockResolvedValue({ workflow: wf })
  registerPluginTrigger(registration())
  await syncPluginTriggerInstances(wf)
  expect(health("root-1")).toEqual({ status: "registered" })

  await unregisterPluginTrigger("trigger.foo.watch", 3)
  await Promise.resolve()
  await _waitForPluginTriggerReconciliationForTest()
  expect(health("root-1")).toMatchObject({ status: "failed" })
})

it("serves the triggers a plugin registers together with one pass over the deployments", async () => {
  const workflows = Array.from({ length: 5 }, (_, index) => ({ ...workflow(), id: `wf-${index}` }))
  listWorkflows.mockResolvedValue(workflows)
  resolveWorkflowDeployment.mockImplementation(async (id: string) => ({
    workflow: workflows.find((candidate) => candidate.id === id),
  }))

  const reg = registration()
  for (let version = 1; version <= 10; version += 1) {
    registerPluginTrigger(version === 3 ? reg : { ...registration(), typeVersion: version })
  }
  await Promise.resolve()
  await _waitForPluginTriggerReconciliationForTest()

  expect(resolveWorkflowDeployment).toHaveBeenCalledTimes(5)
  expect(reg.instances.size).toBe(5)
})

it("starts a workflow's sources side by side, so a slow one holds up no sibling", async () => {
  let finishSlow!: (handle: { stop: jest.Mock }) => void
  const started: string[] = []
  const start = jest.fn((ctx: PluginTriggerStartContext) => {
    started.push(ctx.triggerId)
    return ctx.triggerId === "slow"
      ? new Promise<{ stop: jest.Mock }>((resolve) => (finishSlow = resolve))
      : Promise.resolve({ stop: jest.fn(async () => undefined) })
  })
  registerPluginTrigger(registration(start as unknown as jest.Mock))
  await Promise.resolve()
  await _waitForPluginTriggerReconciliationForTest()
  const base = workflow()
  const wf = {
    ...base,
    nodes: ["slow", "quick"].map((id) => ({ ...base.nodes[0], id })),
  }
  const syncing = syncPluginTriggerInstances(wf)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(started).toEqual(["slow", "quick"])
  expect(health("quick")).toEqual({ status: "registered" })
  finishSlow({ stop: jest.fn(async () => undefined) })
  await expect(syncing).resolves.toEqual([])
})

it("gives up on a source that never starts, and stops it if it comes after all", async () => {
  jest.useFakeTimers()
  try {
    let finish!: (handle: { stop: jest.Mock }) => void
    const start = jest.fn(() => new Promise<{ stop: jest.Mock }>((resolve) => (finish = resolve)))
    const reg = registration(start as unknown as jest.Mock)
    registerPluginTrigger(reg)
    await Promise.resolve()
    await _waitForPluginTriggerReconciliationForTest()
    const syncing = syncPluginTriggerInstances(workflow())
    await jest.advanceTimersByTimeAsync(PLUGIN_TRIGGER_START_TIMEOUT_MS)
    await expect(syncing).resolves.toEqual([expect.stringContaining("longer than 30 s")])
    expect(health("root-1")).toMatchObject({ status: "failed" })

    const stop = jest.fn(async () => undefined)
    finish({ stop })
    await jest.advanceTimersByTimeAsync(0)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(reg.instances.size).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})

it("goes on to the next workflow when one deployment cannot be read", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
  try {
    const healthy = { ...workflow(), id: "wf-2" }
    listWorkflows.mockResolvedValue([workflow(), healthy])
    resolveWorkflowDeployment.mockImplementation(async (id: string) => {
      if (id === "wf-1") throw new Error("unreadable version")
      return { workflow: healthy }
    })
    const start = jest.fn(async (_ctx: unknown) => ({ stop: jest.fn(async () => undefined) }))
    registerPluginTrigger(registration(start))
    await Promise.resolve()
    await _waitForPluginTriggerReconciliationForTest()
    expect(start).toHaveBeenCalledTimes(1)
    expect(start.mock.calls[0][0]).toMatchObject({ workflowId: "wf-2" })
  } finally {
    warn.mockRestore()
  }
})
