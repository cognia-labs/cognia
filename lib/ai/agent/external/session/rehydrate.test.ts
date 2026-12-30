/**
 * @jest-environment node
 *
 * Host-agnostic external-agent rehydration (ADR-0059 T-A10). The desktop React
 * binding is covered by `external-agent-initializer.test.tsx`; this suite drives
 * the extracted logic directly, including the headless orchestration
 * (`startExternalAgentRehydration`) and its lazy-manager guard.
 */

import type { ExternalAgentConfig } from "@cognia/plugin-contract/types/agent/external-agent"
import type { ExternalAgentManager } from "@/lib/ai/agent/external/manager"
import type { ProtocolAdapterRegistryChange } from "@/lib/ai/agent/external/protocol-adapter"
import type { ReadinessVerdict } from "@/lib/ai/agent/external/lifecycle/service"

// --------------------------------------------------------------------------
// Mocks
// --------------------------------------------------------------------------

interface FakeInstance {
  config: ExternalAgentConfig
  connectionStatus: string
  validity?: { executable: boolean; blockingReason?: string }
}

const agentsInManager = new Map<string, FakeInstance>()
const addAgentMock = jest.fn(
  async (config: ExternalAgentConfig, options: { connect?: boolean } = {}) => {
    const inst: FakeInstance = {
      config,
      connectionStatus: "disconnected",
      validity: { executable: true },
    }
    agentsInManager.set(config.id, inst)
    if (config.enabled && options.connect !== false) {
      await connectMock(config.id)
    }
    return inst
  }
)
const connectMock = jest.fn(async (id: string) => {
  const inst = agentsInManager.get(id)
  if (inst) inst.connectionStatus = "connected"
})
const getAgentMock = jest.fn((id: string) => agentsInManager.get(id))
// Only the three methods `rehydrate` actually calls are stubbed; the rest of the
// manager surface is irrelevant here.
const fakeManager = {
  addAgent: addAgentMock,
  connect: connectMock,
  getAgent: getAgentMock,
} as unknown as ExternalAgentManager
// Spied getter so a test can assert the manager (and its health-check interval)
// is NOT instantiated when there is nothing to rehydrate.
const getManagerMock = jest.fn(() => fakeManager)
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: () => getManagerMock(),
}))

const getBlockReasonMock = jest.fn<string | null, [ExternalAgentConfig]>(() => null)
const isExecutableMock = jest.fn(() => true)
jest.mock("@/lib/ai/agent/external/config/config-normalizer", () => ({
  getExternalAgentExecutionBlockReason: (c: ExternalAgentConfig) => getBlockReasonMock(c),
  isExternalAgentExecutable: () => isExecutableMock(),
}))

const hasMock = jest.fn<boolean, [string]>(() => false)
let registryListener: ((c: ProtocolAdapterRegistryChange) => void) | null = null
const unsubscribeMock = jest.fn()
jest.mock("@/lib/ai/agent/external/protocol-adapter", () => ({
  onProtocolAdapterRegistryChange: (l: (c: ProtocolAdapterRegistryChange) => void) => {
    registryListener = l
    return unsubscribeMock
  },
}))

const setConnectionStatusMock = jest.fn()
const setStateMock = jest.fn()
let storeState: {
  autoConnectOnStartup: boolean
  getAllAgents: () => ExternalAgentConfig[]
  getAgent: (id: string) => ExternalAgentConfig | undefined
  pendingRemovals: Record<string, unknown>
  setConnectionStatus: (id: string, status: string) => void
}
jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: Object.assign(() => storeState, {
    getState: () => storeState,
    setState: (...args: unknown[]) => setStateMock(...args),
  }),
}))

// Registers the way the lifecycle service does, which has its own tests.
const restoreMock = jest.fn(async (id: string): Promise<ReadinessVerdict | undefined> => {
  const config = storeState.getAgent(id)
  if (!config?.enabled) return undefined
  if (config.protocol.includes(":") && !hasMock(config.protocol)) {
    return { status: "blocked", reasonCode: "adapter_unavailable" }
  }
  if (!agentsInManager.has(id)) await addAgentMock(config, { connect: false })
  return { status: "ready" }
})
const resumeRemovalsMock = jest.fn(async () => {})
const getLifecycleServiceMock = jest.fn(async () => ({
  restore: restoreMock,
  resumeRemovals: resumeRemovalsMock,
}))
jest.mock("../lifecycle/service", () => ({
  getExternalAgentLifecycleService: () => getLifecycleServiceMock(),
}))

import {
  rehydrateExternalAgent,
  resumeExternalAgentRemovals,
  startExternalAgentRehydration,
} from "./rehydrate"

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

function makeAgent(overrides: Partial<ExternalAgentConfig> = {}): ExternalAgentConfig {
  return {
    id: "a1",
    name: "Agent",
    protocol: "acp",
    transport: "http",
    enabled: true,
    defaultPermissionMode: "default",
    timeout: 1000,
    metadata: {},
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as ExternalAgentConfig
}

/** Let the fire-and-forget async startup settle. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

beforeEach(() => {
  jest.clearAllMocks()
  agentsInManager.clear()
  registryListener = null
  hasMock.mockReturnValue(false)
  isExecutableMock.mockReturnValue(true)
  getBlockReasonMock.mockReturnValue(null)
  storeState = {
    autoConnectOnStartup: true,
    getAllAgents: () => [],
    getAgent: (id) => storeState.getAllAgents().find((agent) => agent.id === id),
    pendingRemovals: {},
    setConnectionStatus: setConnectionStatusMock,
  }
})

// --------------------------------------------------------------------------
// startExternalAgentRehydration — headless orchestration
// --------------------------------------------------------------------------

describe("startExternalAgentRehydration", () => {
  it("rehydrates and auto-connects every persisted executable agent", async () => {
    storeState.getAllAgents = () => [makeAgent({ id: "a1" }), makeAgent({ id: "a2" })]

    const dispose = startExternalAgentRehydration()
    await flush()

    expect(addAgentMock).toHaveBeenCalledTimes(2)
    expect(connectMock).toHaveBeenCalledTimes(2)
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "connected")
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a2", "connected")
    dispose()
  })

  it("does NOT instantiate the manager when there are no persisted agents", async () => {
    storeState.getAllAgents = () => []

    const dispose = startExternalAgentRehydration()
    await flush()

    // Care-point: an empty brain must not spin up the manager's 30s health-check
    // interval (would strand a timer in the headless Node process).
    expect(getManagerMock).not.toHaveBeenCalled()
    dispose()
    expect(unsubscribeMock).toHaveBeenCalledTimes(1)
  })

  it("rehydrates persisted agents when a plugin registers its adapter mid-session", async () => {
    storeState.autoConnectOnStartup = false
    storeState.getAllAgents = () => [makeAgent({ id: "p1", protocol: "plug:demo" as never })]

    const dispose = startExternalAgentRehydration()
    await flush()
    expect(addAgentMock).not.toHaveBeenCalled()
    expect(registryListener).toBeInstanceOf(Function)

    hasMock.mockReturnValue(true)
    registryListener?.({ kind: "register", protocols: ["plug:demo"], pluginId: "plug" })
    await flush()

    expect(addAgentMock.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ id: "p1", protocol: "plug:demo" })
    )
    dispose()
  })

  it("ignores unregister changes and protocols with no persisted agent", async () => {
    storeState.getAllAgents = () => [makeAgent({ id: "p1", protocol: "plug:demo" as never })]

    const dispose = startExternalAgentRehydration()
    await flush()
    addAgentMock.mockClear()

    registryListener?.({ kind: "unregister", protocols: ["plug:demo"], pluginId: "plug" })
    registryListener?.({ kind: "register", protocols: ["other:thing"], pluginId: "other" })
    await flush()

    expect(addAgentMock).not.toHaveBeenCalled()
    dispose()
  })

  it("stops reacting to registry changes after dispose", async () => {
    storeState.getAllAgents = () => [makeAgent({ id: "p1", protocol: "plug:demo" as never })]
    hasMock.mockReturnValue(true)

    const dispose = startExternalAgentRehydration()
    await flush()
    addAgentMock.mockClear()

    dispose()
    expect(unsubscribeMock).toHaveBeenCalledTimes(1)

    registryListener?.({ kind: "register", protocols: ["plug:demo"], pluginId: "plug" })
    await flush()
    expect(addAgentMock).not.toHaveBeenCalled()
  })
})

// --------------------------------------------------------------------------
// rehydrateExternalAgent — per-agent branches
// --------------------------------------------------------------------------

describe("rehydrateExternalAgent", () => {
  const alive = () => true
  /** Rehydrate a config that is in the store, as every saved one is. */
  const rehydrate = (config: ExternalAgentConfig, shouldContinue: () => boolean = alive) => {
    storeState.getAllAgents = () => [config]
    return rehydrateExternalAgent(config, fakeManager, shouldContinue)
  }

  it("registers without connecting when auto-connect is off", async () => {
    storeState.autoConnectOnStartup = false
    await rehydrate(makeAgent({ id: "a1" }))
    expect(addAgentMock).toHaveBeenCalledTimes(1)
    expect(connectMock).not.toHaveBeenCalled()
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "disconnected")
  })

  it("marks the agent errored and records lastError when connect rejects", async () => {
    connectMock.mockRejectedValueOnce(new Error("refused"))
    await rehydrate(makeAgent({ id: "a1" }))
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "error")
    expect(setStateMock).toHaveBeenCalledWith({ lastError: "refused" })
  })

  it("skips a plugin-protocol agent whose adapter is not registered", async () => {
    hasMock.mockReturnValue(false)
    await rehydrate(makeAgent({ id: "p1", protocol: "plug:demo" as never }))
    expect(addAgentMock).not.toHaveBeenCalled()
  })

  it("resolves a runtime-blocked agent to its status without connecting", async () => {
    agentsInManager.set("a1", {
      config: makeAgent({ id: "a1" }),
      connectionStatus: "disconnected",
      validity: { executable: false, blockingReason: "blocked-runtime" },
    })
    await rehydrate(makeAgent({ id: "a1" }))
    expect(connectMock).not.toHaveBeenCalled()
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "disconnected")
  })

  it("resolves an execution-blocked agent without connecting", async () => {
    getBlockReasonMock.mockReturnValue("exec-blocked")
    await rehydrate(makeAgent({ id: "a1" }))
    expect(connectMock).not.toHaveBeenCalled()
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "disconnected")
  })

  it("marks a non-executable config errored", async () => {
    isExecutableMock.mockReturnValue(false)
    await rehydrate(makeAgent({ id: "a1" }))
    expect(connectMock).not.toHaveBeenCalled()
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "error")
  })

  it("bails before connecting when the run is cancelled after registration", async () => {
    await rehydrate(makeAgent({ id: "a1" }), () => false)
    expect(addAgentMock).toHaveBeenCalledTimes(1)
    expect(connectMock).not.toHaveBeenCalled()
  })

  it("bails before stamping connected when cancelled after connect", async () => {
    let calls = 0
    await rehydrate(makeAgent({ id: "a1" }), () => {
      calls += 1
      return calls === 1
    })
    expect(connectMock).toHaveBeenCalledTimes(1)
    expect(setConnectionStatusMock).not.toHaveBeenCalledWith("a1", "connected")
  })

  it("neither registers nor connects an agent that is switched off", async () => {
    await rehydrate(makeAgent({ enabled: false }))
    expect(addAgentMock).not.toHaveBeenCalled()
    expect(connectMock).not.toHaveBeenCalled()
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "disconnected")
  })

  it("writes nothing about an agent deleted while it was coming back", async () => {
    restoreMock.mockImplementationOnce(async () => {
      storeState.getAllAgents = () => []
      throw new Error("Agent registration cancelled: a1")
    })
    await rehydrate(makeAgent())
    expect(setConnectionStatusMock).not.toHaveBeenCalled()
    expect(setStateMock).not.toHaveBeenCalled()
    expect(connectMock).not.toHaveBeenCalled()
  })

  it("leaves the status to the change that ended its connect", async () => {
    connectMock.mockImplementationOnce(async (id) => {
      agentsInManager.set(id, { config: makeAgent(), connectionStatus: "connecting" })
      throw new Error("Agent registration cancelled: a1")
    })
    await rehydrate(makeAgent())
    expect(setConnectionStatusMock).not.toHaveBeenCalled()
    expect(setStateMock).not.toHaveBeenCalled()
  })

  it("does not connect an agent a turn is still registering", async () => {
    restoreMock.mockResolvedValueOnce({ status: "ready" })
    await rehydrate(makeAgent())
    expect(connectMock).not.toHaveBeenCalled()
  })

  it("records lastError when addAgent throws a real (non-race) error", async () => {
    addAgentMock.mockRejectedValueOnce(new Error("spawn failed"))
    await rehydrate(makeAgent({ id: "a1" }))
    expect(setConnectionStatusMock).toHaveBeenCalledWith("a1", "error")
    expect(setStateMock).toHaveBeenCalledWith({ lastError: "spawn failed" })
  })
})

describe("resumeExternalAgentRemovals", () => {
  it("does not load the service when nothing is left over", async () => {
    await resumeExternalAgentRemovals()
    expect(getLifecycleServiceMock).not.toHaveBeenCalled()
  })

  it("continues what an earlier session left, with no agent left", async () => {
    storeState.pendingRemovals = { gone: { configId: "gone" } }
    const dispose = startExternalAgentRehydration()
    await flush()
    expect(resumeRemovalsMock).toHaveBeenCalledTimes(1)
    expect(getManagerMock).not.toHaveBeenCalled()
    dispose()
  })

  it("says why, rather than breaking startup, when the service cannot load", async () => {
    storeState.pendingRemovals = { gone: { configId: "gone" } }
    getLifecycleServiceMock.mockRejectedValueOnce(new Error("vault locked"))
    await resumeExternalAgentRemovals()
    expect(setStateMock).toHaveBeenCalledWith({ lastError: "vault locked" })
  })
})

describe("one agent does not hold up another", () => {
  it("connects the agents that are ready when another is not", async () => {
    storeState.getAllAgents = () => [
      makeAgent({ id: "blocked", protocol: "plug:demo" as never }),
      makeAgent({ id: "ok" }),
    ]
    const dispose = startExternalAgentRehydration()
    await flush()
    dispose()
    expect(addAgentMock.mock.calls.map(([config]) => config.id)).toEqual(["ok"])
    expect(connectMock).toHaveBeenCalledWith("ok")
  })
})
