import {
  createHostSupervisor,
  getVscodeHostSupervisor,
  MAX_RESTARTS,
  restartDelay,
  STABLE_UPTIME_MS,
  type HostSupervisorDependencies,
} from "./host-supervisor"

const mockManager = {
  getPluginLifecycleState: jest.fn(),
  reloadPlugin: jest.fn(),
  enablePlugin: jest.fn(),
}
jest.mock("@/lib/plugin/core/manager", () => ({ getPluginManager: () => mockManager }))
const mockStore = {
  plugins: {} as Record<string, { status: string }>,
  setPluginError: jest.fn(),
}
jest.mock("@/stores/plugin-runtime/plugin-store", () => ({
  usePluginStore: { getState: () => mockStore },
}))

const crash = { code: 1, signal: null, intentional: false }

function harness(restart: HostSupervisorDependencies["restart"] = async () => "enabled") {
  let now = 0
  const timers: Array<{ callback: () => void; at: number }> = []
  const errors: Array<[string, string | null]> = []
  const deps: HostSupervisorDependencies = {
    restart: jest.fn(restart),
    setError: (pluginId, message) => errors.push([pluginId, message]),
    now: () => now,
    setTimer: (callback, delayMs) => {
      const timer = { callback, at: now + delayMs }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle) => {
      const index = timers.indexOf(handle as never)
      if (index >= 0) timers.splice(index, 1)
    },
  }
  const supervisor = createHostSupervisor(deps)
  return {
    supervisor,
    deps,
    errors,
    timers,
    /** Move time on, run what is due, and let the restarts it began settle. */
    async advance(ms: number) {
      now += ms
      const due = timers.filter((entry) => entry.at <= now)
      for (const timer of due) timers.splice(timers.indexOf(timer), 1)
      for (const timer of due) timer.callback()
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
}

it("backs off 1 s·2ⁿ up to 30 s", () => {
  expect([0, 1, 2, 3, 4, 5, 6].map(restartDelay)).toEqual([
    1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
  ])
})

it("restarts a crashed host after the backoff, and calls it running once it starts", async () => {
  const h = harness(async (pluginId) => {
    h.supervisor.onStarted(pluginId)
    return "enabled"
  })
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  expect(h.supervisor.state("acme")).toMatchObject({
    status: "restarting",
    restarts: 1,
    nextAttemptAt: 1_000,
  })
  await h.advance(999)
  expect(h.deps.restart).not.toHaveBeenCalled()
  await h.advance(1)
  expect(h.deps.restart).toHaveBeenCalledWith("acme")
  expect(h.supervisor.state("acme")).toMatchObject({ status: "running", restarts: 1 })
})

it("gives up after the restart limit and marks the plugin errored", async () => {
  const h = harness(async (pluginId) => {
    h.supervisor.onStarted(pluginId)
    return "enabled"
  })
  h.supervisor.onStarted("acme")
  for (let attempt = 0; attempt < MAX_RESTARTS; attempt += 1) {
    h.supervisor.onExited("acme", crash)
    await h.advance(restartDelay(attempt))
  }
  h.supervisor.onExited("acme", { code: null, signal: 9, intentional: false })
  expect(h.supervisor.state("acme")).toMatchObject({ status: "crashed", restarts: MAX_RESTARTS })
  expect(h.errors.at(-1)).toEqual(["acme", expect.stringContaining("signal 9")])
  // Given up: another exit report changes nothing.
  h.supervisor.onExited("acme", crash)
  expect(h.timers).toHaveLength(0)
  h.supervisor.reset("acme")
  expect(h.supervisor.state("acme")).toBeUndefined()
})

it("forgets old crashes once a host stays up long enough", async () => {
  const h = harness(async (pluginId) => {
    h.supervisor.onStarted(pluginId)
    return "enabled"
  })
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  await h.advance(1_000)
  await h.advance(STABLE_UPTIME_MS)
  h.supervisor.onExited("acme", crash)
  expect(h.supervisor.state("acme")).toMatchObject({
    restarts: 1,
    nextAttemptAt: expect.any(Number),
  })
  expect(h.timers[0].at - STABLE_UPTIME_MS - 1_000).toBe(1_000)
})

it("an intentional exit is not a crash, and cancels a pending restart", () => {
  const h = harness()
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  h.supervisor.onExited("acme", { code: 0, signal: null, intentional: true })
  expect(h.timers).toHaveLength(0)
  expect(h.supervisor.state("acme")).toBeUndefined()
})

it("a restart that fails to start counts as the next failure", async () => {
  const h = harness(async () => {
    throw new Error("no node")
  })
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  await h.advance(1_000)
  expect(h.supervisor.state("acme")).toMatchObject({ status: "restarting", restarts: 2 })
})

it.each([
  ["fails", async () => "failed" as const],
  ["reports the plugin enabled although no host started", async () => "enabled" as const],
])("a restart that %s counts as the next failure (R05)", async (_name, restart) => {
  const h = harness(restart)
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  await h.advance(1_000)
  expect(h.supervisor.state("acme")).toMatchObject({
    status: "restarting",
    restarts: 2,
    nextAttemptAt: 1_000 + 2_000,
  })
})

it("counts a host that starts and dies within one attempt once (R05)", async () => {
  const h = harness(async (pluginId) => {
    h.supervisor.onStarted(pluginId)
    h.supervisor.onExited(pluginId, { code: 7, signal: null, intentional: false })
    // The failed activation then tears its own host down.
    h.supervisor.onExited(pluginId, { code: 0, signal: null, intentional: true })
    return "failed"
  })
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  await h.advance(1_000)
  expect(h.deps.restart).toHaveBeenCalledTimes(1)
  expect(h.timers).toHaveLength(1)
  expect(h.supervisor.state("acme")).toMatchObject({
    status: "restarting",
    restarts: 2,
    lastExit: { code: 7 },
  })
})

it("a start by the user cancels the pending restart and forgets the crashes (R05)", async () => {
  const h = harness()
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  h.supervisor.onStarted("acme")
  expect(h.timers).toHaveLength(0)
  expect(h.supervisor.state("acme")).toMatchObject({ status: "running", restarts: 0 })
})

it("a reset during a restart abandons its outcome", async () => {
  let settle!: (outcome: "failed") => void
  const h = harness(() => new Promise((resolve) => (settle = resolve)))
  h.supervisor.onStarted("acme")
  h.supervisor.onExited("acme", crash)
  await h.advance(1_000)
  h.supervisor.reset("acme")
  settle("failed")
  await h.advance(0)
  expect(h.timers).toHaveLength(0)
  expect(h.supervisor.state("acme")).toBeUndefined()
})

describe("the app's supervisor (R05)", () => {
  const ID = "ext.acme"
  let intent: string
  let actual: string
  /** What the next enables do: throw after the manager's rollback, or start a host. */
  let enables: Array<"fail" | "start">

  // As `PluginManager`: a reload only brings back a plugin whose status says it
  // was running, and a rolled-back enable leaves the status at `error`.
  const enable = jest.fn(async (pluginId: string) => {
    if (intent === "disabled") throw new Error("intent disabled")
    if (enables.shift() === "fail") {
      mockStore.plugins[pluginId] = { status: "error" }
      actual = "error"
      throw new Error("activate boom")
    }
    getVscodeHostSupervisor().onStarted(pluginId)
    mockStore.plugins[pluginId] = { status: "enabled" }
    actual = "active"
  })

  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
    intent = "enabled"
    actual = "active"
    enables = []
    mockStore.plugins = { [ID]: { status: "enabled" } }
    mockManager.getPluginLifecycleState.mockImplementation(async () => ({ intent, actual }))
    mockManager.enablePlugin.mockImplementation(enable)
    mockManager.reloadPlugin.mockImplementation(async (pluginId: string) => {
      const wasRunning = mockStore.plugins[pluginId].status === "enabled"
      mockStore.plugins[pluginId] = { status: "installed" }
      if (wasRunning && intent !== "disabled") await enable(pluginId)
    })
    getVscodeHostSupervisor().reset(ID)
    getVscodeHostSupervisor().onStarted(ID)
    getVscodeHostSupervisor().onExited(ID, crash)
  })
  afterEach(() => jest.useRealTimers())

  it("fails once, then starts the host on the next attempt", async () => {
    enables = ["fail", "start"]
    await jest.advanceTimersByTimeAsync(restartDelay(0))
    expect(getVscodeHostSupervisor().state(ID)).toMatchObject({ status: "restarting", restarts: 2 })
    await jest.advanceTimersByTimeAsync(restartDelay(1))
    expect(enable).toHaveBeenCalledTimes(2)
    expect(mockStore.plugins[ID].status).toBe("enabled")
    expect(getVscodeHostSupervisor().state(ID)).toMatchObject({ status: "running", restarts: 2 })
    expect(jest.getTimerCount()).toBe(0)
  })

  it("gives up as crashed once every attempt failed", async () => {
    enables = Array.from({ length: 20 }, () => "fail" as const)
    await jest.advanceTimersByTimeAsync(10 * 60_000)
    expect(enable).toHaveBeenCalledTimes(MAX_RESTARTS)
    expect(getVscodeHostSupervisor().state(ID)).toMatchObject({ status: "crashed" })
    expect(mockStore.setPluginError).toHaveBeenLastCalledWith(
      ID,
      expect.stringContaining(`restarted ${MAX_RESTARTS} times`)
    )
    expect(jest.getTimerCount()).toBe(0)
  })

  it.each(["enabled", "error"])(
    "stops when the user disables the plugin during the backoff (status %s)",
    async (status) => {
      mockStore.plugins[ID] = { status }
      intent = "disabled"
      await jest.advanceTimersByTimeAsync(10 * 60_000)
      expect(enable).not.toHaveBeenCalled()
      expect(mockManager.reloadPlugin).not.toHaveBeenCalled()
      expect(getVscodeHostSupervisor().state(ID)).toBeUndefined()
    }
  )

  it("stops when the user disables the plugin during an attempt", async () => {
    enables = ["fail"]
    mockManager.reloadPlugin.mockImplementationOnce(async (pluginId: string) => {
      intent = "disabled"
      await enable(pluginId)
    })
    await jest.advanceTimersByTimeAsync(10 * 60_000)
    expect(enable).toHaveBeenCalledTimes(1)
    expect(getVscodeHostSupervisor().state(ID)).toBeUndefined()
    expect(jest.getTimerCount()).toBe(0)
  })

  it.each([
    ["uninstalled", () => delete mockStore.plugins[ID]],
    ["suspended", () => (mockStore.plugins[ID] = { status: "suspended" })],
    ["parked for a dependency", () => (actual = "waiting")],
  ])("leaves a plugin that is %s alone", async (_name, change) => {
    change()
    await jest.advanceTimersByTimeAsync(10 * 60_000)
    expect(enable).not.toHaveBeenCalled()
    expect(getVscodeHostSupervisor().state(ID)).toBeUndefined()
  })
})
