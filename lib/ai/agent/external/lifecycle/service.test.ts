/** @jest-environment node */

import type { KeyringStore } from "@/lib/credentials/keyring-store"
import type {
  CreateExternalAgentInput,
  ExternalAgentProtocol,
  UpdateExternalAgentInput,
} from "@cognia/plugin-contract/types/agent/external-agent"
import {
  EXTERNAL_AGENT_CLEANUP_STAGES,
  ExternalAgentLifecycleError,
  type ExternalAgentPendingRemoval,
} from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"
import { mergeConfigUpdate } from "@cognia/agent-runtime-kit/lifecycle/config-update"
import { resetAcpRegistryCacheForTests } from "@cognia/agent-acp/registry"

import {
  ExternalAgentLifecycleService,
  type LifecycleAdapterRegistry,
  type LifecycleConfigStore,
  type LifecycleDependencies,
  type LifecycleRuntimeHost,
  type LifecycleRuntimeManager,
} from "./service"
import type { LifecycleAgentConfig } from "./credentials"

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeStore(seed: LifecycleAgentConfig[] = []) {
  const agents = new Map(seed.map((config) => [config.id, { ...config }]))
  const pending = new Map<string, ExternalAgentPendingRemoval>()
  let counter = 0

  const store: LifecycleConfigStore & {
    agents: Map<string, LifecycleAgentConfig>
    pending: Map<string, ExternalAgentPendingRemoval>
    /** What storage answers to every write from now on. */
    refusal: Error | null
  } = {
    agents,
    pending,
    refusal: null,
    getAgent: (id) => agents.get(id),
    getAllAgents: () => [...agents.values()],
    addAgent: (input: CreateExternalAgentInput) => {
      counter += 1
      const id = `agent-${counter}`
      agents.set(id, { id, enabled: true, ...input } as LifecycleAgentConfig)
      return id
    },
    updateAgent: (id, updates: UpdateExternalAgentInput) => {
      const existing = agents.get(id)
      if (existing) agents.set(id, mergeConfigUpdate(existing, updates))
    },
    removeAgent: (id) => {
      agents.delete(id)
    },
    replaceAgentConfig: (id, config) => {
      if (agents.has(id)) agents.set(id, { ...config, id })
    },
    patchLifecycle: (id, fields) => {
      const existing = agents.get(id)
      if (!existing) return
      const next = { ...existing } as Record<string, unknown>
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) delete next[key]
        else next[key] = value
      }
      agents.set(id, next as unknown as LifecycleAgentConfig)
    },
    setConnectionStatus: jest.fn(),
    setConnectFailure: jest.fn(),
    writeFailure: () => store.refusal,
    beginRemoval: (id) => {
      if (store.refusal) {
        throw new ExternalAgentLifecycleError("storage_failed", store.refusal.message)
      }
      const config = agents.get(id)
      if (!config) return
      agents.delete(id)
      pending.set(id, {
        configId: id,
        name: config.name,
        requestedAt: "2026-12-30T00:00:00.000Z",
        remaining: [...EXTERNAL_AGENT_CLEANUP_STAGES],
      })
    },
    settleRemoval: (id, record) => {
      if (record) pending.set(id, record)
      else pending.delete(id)
    },
    getPendingRemovals: () => [...pending.values()],
  }
  return store
}

interface FakeInstance {
  sessions: Map<string, unknown>
  connectionStatus?: string
  name?: string
}

function fakeManager() {
  const instances = new Map<string, FakeInstance>()
  const calls: string[] = []

  const manager: LifecycleRuntimeManager & {
    instances: Map<string, FakeInstance>
    calls: string[]
    busy: Set<string>
    failNextAdd?: Error
  } = {
    busy: new Set(),
    instances,
    calls,
    addAgent: jest.fn(async (config) => {
      if (manager.failNextAdd) {
        const error = manager.failNextAdd
        manager.failNextAdd = undefined
        calls.push(`addAgent:fail:${config.id}`)
        throw error
      }
      calls.push(`addAgent:${config.id}`)
      instances.set(config.id, {
        sessions: new Map(),
        connectionStatus: "disconnected",
        name: config.name,
      })
      return instances.get(config.id)
    }),
    removeAgent: jest.fn(async (id) => {
      calls.push(`removeAgent:${id}`)
      instances.delete(id)
    }),
    connect: jest.fn(async (id) => {
      calls.push(`connect:${id}`)
      const instance = instances.get(id)
      if (instance) instance.connectionStatus = "connected"
    }),
    isAgentBusy: (id) => manager.busy.has(id),
    updateAgentLabels: jest.fn((id, labels) => {
      const instance = instances.get(id)
      if (instance) instance.name = labels.name
    }),
    disconnect: jest.fn(async (id) => {
      calls.push(`disconnect:${id}`)
    }),
    getAgent: (id) => instances.get(id),
    closeSession: jest.fn(async (agentId, sessionId) => {
      calls.push(`closeSession:${agentId}:${sessionId}`)
      instances.get(agentId)?.sessions.delete(sessionId)
    }),
  }
  return manager
}

function memoryKeyring(): KeyringStore & { entries: Map<string, string> } {
  const entries = new Map<string, string>()
  return {
    entries,
    save: async (k, v) => {
      entries.set(k, v)
    },
    load: async (k) => entries.get(k) ?? null,
    delete: async (k) => {
      entries.delete(k)
    },
  }
}

function build(overrides: Partial<LifecycleDependencies> = {}, seed: LifecycleAgentConfig[] = []) {
  const store = overrides.store
    ? (overrides.store as ReturnType<typeof fakeStore>)
    : fakeStore(seed)
  const manager = overrides.manager
    ? (overrides.manager as ReturnType<typeof fakeManager>)
    : fakeManager()
  const keyring = (overrides.keyring as ReturnType<typeof memoryKeyring>) ?? memoryKeyring()
  const adapters: LifecycleAdapterRegistry = overrides.adapters ?? {
    isProtocolAvailable: () => true,
  }

  const deps: LifecycleDependencies = {
    store,
    manager,
    adapters,
    keyring,
    platform: "darwin",
    hostId: "host-1",
    releaseSelections: jest.fn(async () => {}),
    policyRevision: 1,
    now: () => new Date("2026-08-22T12:00:00.000Z"),
    ...overrides,
    // Keep the concrete fakes even when overrides supplied partial ones.
    ...(overrides.store ? {} : { store }),
    ...(overrides.manager ? {} : { manager }),
  }

  return {
    service: new ExternalAgentLifecycleService(deps),
    store,
    manager,
    keyring,
    deps,
  }
}

function stdioConfig(overrides: Partial<LifecycleAgentConfig> = {}): LifecycleAgentConfig {
  return {
    id: "agent-1",
    name: "Codex",
    protocol: "acp",
    transport: "stdio",
    enabled: true,
    process: { command: "codex", args: ["app-server"] },
    ...overrides,
  }
}

// ---------------------------------------------------------------------------

describe("assessReadiness and version certification", () => {
  it("stays ready on an uncertified runtime version — certification is informational", () => {
    // DELIBERATE, and pinned here so it is not "fixed" by accident.
    //
    // `missing` is what a runtime whose binary is not on PATH reports. Feeding
    // the version verdict into readiness would therefore block EVERY agent on
    // any machine that has not installed that particular CLI, which is far worse
    // than the problem it would solve. So the verdict drives the governance
    // panel and the consent receipt, never admission.
    //
    // A runtime that needs a minimum version says so itself, in the adapter
    // that starts it.
    return build()
      .service.assessReadiness(stdioConfig())
      .then((verdict) => {
        expect(verdict.status).toBe("ready")
      })
  })
})

describe("createConfig", () => {
  it("registers an enabled agent with the runtime immediately", async () => {
    const { service, manager } = build()

    const { id } = await service.createConfig(stdioConfig() as unknown as CreateExternalAgentInput)

    // The bug this replaces: Settings persisted the config and the manager did
    // not learn about it until the next app restart.
    expect(manager.addAgent).toHaveBeenCalledTimes(1)
    expect(manager.getAgent(id)).toBeDefined()
  })

  it("does not register a disabled agent", async () => {
    const { service, manager } = build()
    await service.createConfig({
      ...stdioConfig(),
      enabled: false,
    } as unknown as CreateExternalAgentInput)
    expect(manager.addAgent).not.toHaveBeenCalled()
  })

  it("moves an inline secret to the keyring before persisting the config", async () => {
    const { service, store, keyring } = build()

    const { id } = await service.createConfig({
      ...stdioConfig({
        transport: "http",
        network: { endpoint: "https://a.test", apiKey: "sk-secret" },
      }),
    } as unknown as CreateExternalAgentInput)

    expect(JSON.stringify(store.getAgent(id))).not.toContain("sk-secret")
    expect(keyring.entries.get(`${id}:apiKey`)).toBe("sk-secret")
    expect(store.getAgent(id)?.credentialRefs?.apiKey).toBe(`${id}:apiKey`)
  })

  it("keeps the config but records why when registration fails", async () => {
    const { service, store, manager } = build()
    manager.failNextAdd = new Error("spawn ENOENT")

    const { id } = await service.createConfig(stdioConfig() as unknown as CreateExternalAgentInput)

    const saved = store.getAgent(id)
    expect(saved).toBeDefined()
    expect(saved?.enabled).toBe(false)
    expect(saved?.lifecycleStatus).toBe("blocked")
    expect(saved?.lifecycleReason).toContain("spawn ENOENT")
    expect(store.setConnectionStatus).toHaveBeenCalledWith(id, "error")
  })

  it("keeps the agent on and registered when only its connection fails", async () => {
    const { service, store, manager } = build()
    const refused = new Error("connection refused")
    ;(manager.connect as jest.Mock).mockRejectedValueOnce(refused)

    const { id, activation } = await service.createConfig(
      stdioConfig() as unknown as CreateExternalAgentInput
    )

    expect(activation).toEqual({ state: "connect-failed", reason: "connection refused" })

    // A restart would register it and show it as on, so this session must too.
    expect(store.getAgent(id)?.enabled).toBe(true)
    expect(manager.getAgent(id)).toBeDefined()
    expect(store.setConnectionStatus).toHaveBeenLastCalledWith(id, "error")
    expect(store.setConnectFailure).toHaveBeenLastCalledWith(id, refused)
  })

  it("creates nothing when this device cannot store it", async () => {
    const { service, store, manager, keyring } = build()
    store.refusal = new Error("quota exceeded")

    await expect(
      service.createConfig({
        ...stdioConfig({
          transport: "http",
          network: { endpoint: "https://a.test", apiKey: "sk" },
        }),
      } as unknown as CreateExternalAgentInput)
    ).rejects.toMatchObject({ code: "storage_failed" })

    expect(store.getAllAgents()).toEqual([])
    expect(manager.addAgent).not.toHaveBeenCalled()
    expect(keyring.entries.size).toBe(0)
  })
})

describe("duplicateConfig", () => {
  it("creates and registers a copy with its own keyring slots", async () => {
    const { service, store, manager, keyring } = build({}, [
      // Seeded under its own id: the fake store mints `agent-<n>` for new rows.
      stdioConfig({ id: "source", codexOptions: { sandboxMode: "readOnly" }, tags: ["review"] }),
    ])
    await service.updateConfig("source", { network: { apiKey: "sk-secret" } })

    const copyId = await service.duplicateConfig("source", "Codex copy")

    expect(copyId).not.toBe("source")
    expect(store.getAgent(copyId)).toMatchObject({
      name: "Codex copy",
      process: { command: "codex", args: ["app-server"] },
      codexOptions: { sandboxMode: "readOnly" },
      tags: ["review"],
      credentialRefs: { apiKey: `${copyId}:apiKey` },
    })
    expect(JSON.stringify(store.getAgent(copyId))).not.toContain("sk-secret")
    expect(keyring.entries.get(`${copyId}:apiKey`)).toBe("sk-secret")
    expect(manager.getAgent(copyId)).toBeDefined()

    // Removing the source leaves the copy's secrets alone.
    await service.removeConfig("source")
    expect(keyring.entries.get(`${copyId}:apiKey`)).toBe("sk-secret")
  })

  it("does not carry unsandboxed-launch consent over", async () => {
    const consent = { grantedAt: 1 } as unknown as LifecycleAgentConfig["unsandboxedConsent"]
    const { service, store } = build({}, [
      stdioConfig({ id: "source", unsandboxedConsent: consent }),
    ])

    const copyId = await service.duplicateConfig("source", "Codex copy")

    expect(store.getAgent(copyId)?.unsandboxedConsent).toBeUndefined()
  })

  it("refuses an unknown source", async () => {
    const { service } = build()
    await expect(service.duplicateConfig("missing", "x")).rejects.toThrow()
  })

  it("registers the copy without connecting it, with the chosen options", async () => {
    const { service, store, manager } = build({}, [stdioConfig({ id: "source" })])

    const copyId = await service.duplicateConfig("source", {
      name: "Codex work",
      stateIsolation: "shared",
    })

    expect(manager.addAgent).toHaveBeenLastCalledWith(expect.objectContaining({ id: copyId }), {
      connect: false,
    })
    expect(store.getAgent(copyId)).toMatchObject({
      name: "Codex work",
      stateIsolation: "shared",
      duplicatedFromAgentId: "source",
    })
  })

  it("keeps a switched-off source's copy switched off and unregistered", async () => {
    const { service, store, manager } = build({}, [stdioConfig({ id: "source", enabled: false })])

    const copyId = await service.duplicateConfig("source", "Copy")

    expect(store.getAgent(copyId)?.enabled).toBe(false)
    expect(manager.getAgent(copyId)).toBeUndefined()
  })

  it("moves a legacy plaintext server password into the copy's own slot", async () => {
    const { service, store, keyring } = build({}, [
      stdioConfig({
        id: "source",
        process: { command: "opencode", args: ["serve"] },
        metadata: { preset: "opencode", serverPassword: "pw", port: 4096 },
      }),
    ])

    const copyId = await service.duplicateConfig("source", "Copy")

    expect(store.getAgent(copyId)?.metadata).toEqual({ preset: "opencode" })
    expect(store.getAgent(copyId)?.credentialRefs).toEqual({
      serverPassword: `${copyId}:serverPassword`,
    })
    expect(keyring.entries.get(`${copyId}:serverPassword`)).toBe("pw")
  })
})

describe("removeConfig and the state root", () => {
  it("deletes the configuration's private state folder with it", async () => {
    const remove = jest.fn(async () => true)
    const { service } = build({ stateRoots: { remove } }, [
      stdioConfig({ stateIsolation: "isolated" }),
    ])
    await service.removeConfig("agent-1")
    expect(remove).toHaveBeenCalledWith("agent-1")
  })

  it("keeps a folder that cannot be deleted on record, and tries it again", async () => {
    const remove = jest.fn<Promise<unknown>, [string]>().mockRejectedValueOnce(new Error("busy"))
    const { service, store } = build({ stateRoots: { remove } }, [stdioConfig()])

    await expect(service.removeConfig("agent-1")).resolves.toMatchObject({
      configId: "agent-1",
      name: "Codex",
      remaining: ["state-root"],
      failures: { "state-root": "busy" },
    })
    expect(store.getAgent("agent-1")).toBeUndefined()
    expect([...store.pending.keys()]).toEqual(["agent-1"])

    remove.mockResolvedValueOnce(true)
    await expect(service.retryRemoval("agent-1")).resolves.toBeNull()
    expect(remove).toHaveBeenCalledTimes(2)
    expect(store.pending.size).toBe(0)
  })
})

describe("updateConfig", () => {
  it.each<UpdateExternalAgentInput>([
    { protocol: "a2a", transport: "http", network: { endpoint: "https://a.test" } },
    { sandboxPolicy: { network: "off", readableScope: "workspace" } },
    { process: { command: "codex", args: ["--acp"] } },
    { timeout: 5 },
    { metadata: { piExtensionPolicy: "global" } },
  ])("persists and rebuilds the adapter for %j", async (updates) => {
    const { service, manager, store } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.calls.length = 0
    await expect(service.updateConfig("agent-1", updates)).resolves.toEqual({ state: "active" })
    expect(store.getAgent("agent-1")).toMatchObject(updates)
    expect(manager.calls).toEqual(["removeAgent:agent-1", "addAgent:agent-1", "connect:agent-1"])
    expect(manager.addAgent).toHaveBeenLastCalledWith(expect.objectContaining(updates), {
      connect: false,
    })
  })

  it("leaves an agent that was not connected unconnected after a rebuild", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    await service.restore("agent-1")
    manager.calls.length = 0

    await service.updateConfig("agent-1", { timeout: 5 })

    expect(manager.calls).toEqual(["removeAgent:agent-1", "addAgent:agent-1"])
  })

  it("renames the live agent in place when the editor sends its complete form", async () => {
    const saved = stdioConfig({ timeout: 300_000, defaultPermissionMode: "default" })
    const { service, manager, store } = build({}, [saved])
    await service.connect("agent-1")
    const instance = manager.getAgent("agent-1")!
    instance.sessions.set("s1", {})
    manager.calls.length = 0

    // Everything the dialog submits, of which only the name is new.
    await service.updateConfig("agent-1", {
      name: "Renamed",
      protocol: "acp",
      transport: "stdio",
      process: { command: "codex", args: ["app-server"] },
      timeout: 300_000,
      defaultPermissionMode: "default",
      autoApprovePatterns: [],
      metadata: {},
    })

    expect(store.getAgent("agent-1")?.name).toBe("Renamed")
    expect(manager.calls).toEqual([])
    expect(manager.getAgent("agent-1")).toBe(instance)
    expect(instance).toMatchObject({ name: "Renamed", connectionStatus: "connected" })
    expect([...instance.sessions.keys()]).toEqual(["s1"])
  })

  it("renames an agent that is running a turn", async () => {
    const { service, manager, store } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.busy.add("agent-1")
    await service.updateConfig("agent-1", { name: "Renamed" })
    expect(store.getAgent("agent-1")?.name).toBe("Renamed")
  })

  it("refuses to rebuild an agent under a running turn, saving nothing", async () => {
    const { service, manager, store, keyring } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.busy.add("agent-1")
    manager.calls.length = 0

    await expect(service.updateConfig("agent-1", { timeout: 5 })).rejects.toMatchObject({
      code: "active_sessions",
    })
    await expect(
      service.updateConfig("agent-1", { network: { apiKey: "sk" } })
    ).rejects.toMatchObject({ code: "active_sessions" })

    expect(store.getAgent("agent-1")).toEqual(stdioConfig({ lifecycleStatus: "ready" }))
    expect(keyring.entries.size).toBe(0)
    expect(manager.calls).toEqual([])
  })

  it("switches an agent off even while a turn runs on it", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.busy.add("agent-1")
    await service.updateConfig("agent-1", { enabled: false })
    expect(manager.getAgent("agent-1")).toBeUndefined()
  })

  it("leaves the running agent alone when this device cannot store the edit", async () => {
    const { service, manager, store, keyring } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.calls.length = 0
    store.refusal = new Error("quota exceeded")

    await expect(
      service.updateConfig("agent-1", {
        process: { command: "codex", args: ["--acp"], env: { API_KEY: "sk" } },
      })
    ).rejects.toMatchObject({ code: "storage_failed" })

    // A restart reads the old configuration, so the old process must still run.
    expect(manager.calls).toEqual([])
    expect(store.getAgent("agent-1")?.process?.args).toEqual(["app-server"])
    expect(keyring.entries.size).toBe(0)
  })

  it("puts the configuration back when the old process will not stop", async () => {
    const { service, manager, store } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    ;(manager.removeAgent as jest.Mock).mockRejectedValueOnce(new Error("still running"))

    await expect(service.updateConfig("agent-1", { timeout: 5 })).rejects.toThrow("still running")

    expect(store.getAgent("agent-1")?.timeout).toBeUndefined()
    expect(manager.getAgent("agent-1")).toBeDefined()
  })

  it("says that a saved edit could not reconnect, and keeps the agent on", async () => {
    const { service, manager, store } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    ;(manager.connect as jest.Mock).mockRejectedValueOnce(new Error("spawn ENOENT"))

    await expect(
      service.updateConfig("agent-1", { process: { command: "missing-binary" } })
    ).resolves.toEqual({ state: "connect-failed", reason: "spawn ENOENT" })

    expect(store.getAgent("agent-1")).toMatchObject({
      enabled: true,
      process: { command: "missing-binary" },
    })
    expect(manager.getAgent("agent-1")).toBeDefined()
  })

  it("disconnects without waiting for a connect that hangs", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    let release!: () => void
    jest.mocked(manager.connect).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const connecting = service.connect("agent-1")
    await new Promise((resolve) => setTimeout(resolve, 0))
    await service.disconnect("agent-1")
    expect(manager.disconnect).toHaveBeenCalledWith("agent-1")
    release()
    await connecting
  })

  it("says that a saved edit cannot run here, and switches the agent off", async () => {
    const { service, manager, store } = build(
      { adapters: { isProtocolAvailable: (protocol) => protocol === "acp" } },
      [stdioConfig()]
    )
    await service.connect("agent-1")

    await expect(
      service.updateConfig("agent-1", {
        protocol: "a2a",
        transport: "http",
        network: { endpoint: "https://a.test" },
      })
    ).resolves.toMatchObject({ state: "blocked", code: "adapter_unavailable" })

    expect(store.getAgent("agent-1")).toMatchObject({ enabled: false, lifecycleStatus: "blocked" })
    expect(manager.getAgent("agent-1")).toBeUndefined()
  })

  it("tears the runtime down when the agent is disabled", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.calls.length = 0

    await service.updateConfig("agent-1", { enabled: false })

    expect(manager.calls).toEqual(["removeAgent:agent-1"])
    expect(manager.getAgent("agent-1")).toBeUndefined()
  })

  it("registers the agent when it is re-enabled", async () => {
    const { service, manager } = build({}, [stdioConfig({ enabled: false })])

    await service.updateConfig("agent-1", { enabled: true })

    expect(manager.getAgent("agent-1")).toBeDefined()
  })

  it("rebuilds when a new secret is supplied, since the launch env changes", async () => {
    const { service, manager, keyring } = build({}, [
      stdioConfig({ transport: "http", network: { endpoint: "https://a.test" } }),
    ])
    await service.connect("agent-1")
    manager.calls.length = 0

    await service.updateConfig("agent-1", { network: { bearerToken: "tok" } })

    expect(manager.calls).toEqual(["removeAgent:agent-1", "addAgent:agent-1", "connect:agent-1"])
    expect(keyring.entries.get("agent-1:bearerToken")).toBe("tok")
  })

  it("moves OpenCode from a server to a local launch with nothing of the server left", async () => {
    const { service, manager, store, keyring } = build({}, [
      stdioConfig({
        protocol: "opencode",
        transport: "http",
        process: undefined,
        network: { endpoint: "https://old.test", headers: { "x-team": "a" } },
        metadata: { preset: "opencode", autoSpawnServer: false, serverUsername: "sam" },
        credentialRefs: { serverPassword: "agent-1:serverPassword" },
        runtimeBinding: { runtimeId: "opencode", ownership: "remote" },
      }),
    ])
    keyring.entries.set("agent-1:serverPassword", "pw")

    await service.updateConfig("agent-1", {
      process: { command: "opencode", args: ["serve"] },
      metadata: { autoSpawnServer: true },
    })

    const saved = store.getAgent("agent-1")
    expect(saved?.network).toBeUndefined()
    expect(saved?.process).toEqual({ command: "opencode", args: ["serve"] })
    expect(saved?.metadata).toEqual({ preset: "opencode", autoSpawnServer: true })
    expect(saved?.credentialRefs).toEqual({})
    expect(keyring.entries.size).toBe(0)
    // Sessions of the local program must not be counted against the server.
    expect(saved?.runtimeBinding).not.toEqual({ runtimeId: "opencode", ownership: "remote" })
    expect((manager.addAgent as jest.Mock).mock.lastCall?.[0].network).toBeUndefined()
  })

  it("runs changes to one agent one after another", async () => {
    const { service, manager, store } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.calls.length = 0

    await Promise.all([
      service.updateConfig("agent-1", { timeout: 5 }),
      service.updateConfig("agent-1", { enabled: false }),
      service.updateConfig("agent-1", { enabled: true, timeout: 7 }),
    ])

    expect(store.getAgent("agent-1")).toMatchObject({ enabled: true, timeout: 7 })
    expect(manager.calls.filter((call) => call !== "connect:agent-1")).toEqual([
      "removeAgent:agent-1",
      "addAgent:agent-1",
      "removeAgent:agent-1",
      "removeAgent:agent-1",
      "addAgent:agent-1",
    ])
  })

  it("refuses an unknown agent with a stable code", async () => {
    const { service } = build()
    await expect(service.updateConfig("nope", { name: "x" })).rejects.toMatchObject({
      code: "runtime_missing",
    })
  })
})

describe("removeConfig", () => {
  const withSecret = () => {
    const built = build({ stateRoots: { remove: jest.fn(async () => true) } }, [
      stdioConfig({ credentialRefs: { apiKey: "agent-1:apiKey" } }),
    ])
    built.keyring.entries.set("agent-1:apiKey", "sk-secret")
    return built
  }

  it("ends sessions and the process, then clears secrets, folder and selections", async () => {
    const { service, store, manager, keyring, deps } = withSecret()
    await service.connect("agent-1")
    manager.instances.get("agent-1")!.sessions.set("s1", {})
    manager.instances.get("agent-1")!.sessions.set("s2", {})
    manager.calls.length = 0

    await expect(service.removeConfig("agent-1")).resolves.toBeNull()

    expect(manager.calls).toEqual([
      "closeSession:agent-1:s1",
      "closeSession:agent-1:s2",
      "removeAgent:agent-1",
    ])
    expect(store.getAgent("agent-1")).toBeUndefined()
    expect(store.pending.size).toBe(0)
    expect(keyring.entries.size).toBe(0)
    expect(deps.stateRoots?.remove).toHaveBeenCalledWith("agent-1")
    expect(deps.releaseSelections).toHaveBeenCalledWith("agent-1")
  })

  it("cleans nothing up when the deletion cannot be stored", async () => {
    const { service, store, manager, keyring, deps } = withSecret()
    await service.connect("agent-1")
    manager.calls.length = 0
    store.refusal = new Error("quota exceeded")

    await expect(service.removeConfig("agent-1")).rejects.toMatchObject({ code: "storage_failed" })

    // The agent comes back on the next start, with its login still there.
    expect(store.getAgent("agent-1")).toBeDefined()
    expect(manager.calls).toEqual([])
    expect(keyring.entries.get("agent-1:apiKey")).toBe("sk-secret")
    expect(deps.stateRoots?.remove).not.toHaveBeenCalled()
    expect(deps.releaseSelections).not.toHaveBeenCalled()
  })

  it("keeps every later stage back while the process is still running", async () => {
    const { service, manager, keyring, deps } = withSecret()
    await service.connect("agent-1")
    ;(manager.removeAgent as jest.Mock).mockRejectedValue(new Error("still running"))

    await expect(service.removeConfig("agent-1")).resolves.toMatchObject({
      remaining: ["runtime", "credentials", "state-root", "selections"],
      failures: { runtime: "still running" },
    })
    expect(keyring.entries.size).toBe(1)
    expect(deps.stateRoots?.remove).not.toHaveBeenCalled()
  })

  it("finishes after a restart what an earlier session could not", async () => {
    const { service, store, keyring, deps } = withSecret()
    const reallyDelete = keyring.delete
    keyring.delete = jest.fn(async () => {
      throw new Error("keychain locked")
    })
    await expect(service.removeConfig("agent-1")).resolves.toMatchObject({
      remaining: ["credentials"],
      failures: { credentials: "keychain locked" },
    })

    keyring.delete = reallyDelete
    const restarted = new ExternalAgentLifecycleService({ ...deps, manager: fakeManager() })
    await restarted.resumeRemovals()

    expect(keyring.entries.size).toBe(0)
    expect(store.pending.size).toBe(0)
    // The stages that were done are not done again.
    expect(deps.stateRoots?.remove).toHaveBeenCalledTimes(1)
  })

  it("leaves an agent that came back under the same id alone", async () => {
    const { service, store, keyring, deps } = withSecret()
    deps.stateRoots!.remove = jest.fn().mockRejectedValue(new Error("busy"))
    await service.removeConfig("agent-1")
    store.agents.set("agent-1", stdioConfig())
    keyring.entries.set("agent-1:apiKey", "new-secret")

    await expect(service.retryRemoval("agent-1")).resolves.toBeNull()

    expect(deps.stateRoots?.remove).toHaveBeenCalledTimes(1)
    expect(keyring.entries.get("agent-1:apiKey")).toBe("new-secret")
    expect(store.pending.size).toBe(0)
  })

  it("still tears the runtime down when a session refuses to close", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.instances.get("agent-1")!.sessions.set("s1", {})
    manager.closeSession = jest.fn(async () => {
      throw new Error("session wedged")
    })

    await service.removeConfig("agent-1")

    expect(manager.removeAgent).toHaveBeenCalledWith("agent-1")
    expect(manager.getAgent("agent-1")).toBeUndefined()
  })

  it("removes a config that was never registered", async () => {
    const { service, store } = build({}, [stdioConfig({ enabled: false })])
    await service.removeConfig("agent-1")
    expect(store.getAgent("agent-1")).toBeUndefined()
  })

  it("ends a registration that is still under way, leaving no trace of it", async () => {
    const { service, store, manager } = build()
    let cancel: (error: Error) => void = () => {}
    ;(manager.addAgent as jest.Mock).mockImplementationOnce(
      () => new Promise((_resolve, reject) => (cancel = reject))
    )
    ;(manager.removeAgent as jest.Mock).mockImplementationOnce(async () => {
      cancel(new Error("registration cancelled"))
    })
    const created = service.createConfig(stdioConfig() as unknown as CreateExternalAgentInput)
    while (!(manager.addAgent as jest.Mock).mock.calls.length) await Promise.resolve()

    await expect(service.removeConfig("agent-1")).resolves.toBeNull()

    await expect(created).resolves.toEqual({
      id: "agent-1",
      activation: { state: "superseded" },
    })
    expect(store.getAllAgents()).toEqual([])
    expect(manager.connect).not.toHaveBeenCalled()
    expect(store.setConnectionStatus).not.toHaveBeenCalledWith("agent-1", "error")
  })
})

describe("connect", () => {
  it("refuses when no protocol adapter is registered, naming the reason", async () => {
    const { service, store } = build({ adapters: { isProtocolAvailable: () => false } }, [
      // Plugin-contributed protocols are `${pluginId}:${id}` at runtime but are
      // not in the `ExternalAgentProtocol` union, so the cast mirrors what the
      // manager already does when it branches on `protocol.includes(":")`.
      stdioConfig({ protocol: "acme:custom" as ExternalAgentProtocol }),
    ])

    await expect(service.connect("agent-1")).rejects.toMatchObject({
      code: "adapter_unavailable",
    })
    expect(store.getAgent("agent-1")?.lifecycleStatus).toBe("blocked")
    expect(store.getAgent("agent-1")?.lifecycleReason).toContain("acme:custom")
  })

  it("refuses when a credential reference has no keyring entry", async () => {
    const { service } = build({}, [stdioConfig({ credentialRefs: { apiKey: "agent-1:apiKey" } })])

    await expect(service.connect("agent-1")).rejects.toMatchObject({
      code: "credential_missing",
    })
  })

  it("registers first and connects once", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    expect(manager.calls).toEqual(["addAgent:agent-1", "connect:agent-1"])
  })

  it("does not start an agent that is switched off", async () => {
    const { service, manager } = build({}, [stdioConfig({ enabled: false })])
    await expect(service.connect("agent-1")).rejects.toThrow("disabled")
    expect(manager.calls).toEqual([])
  })
})

describe("restore", () => {
  it("registers an enabled agent without connecting it", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    await expect(service.restore("agent-1")).resolves.toEqual({ status: "ready" })
    expect(manager.calls).toEqual(["addAgent:agent-1"])
  })

  it("does not register an agent that is switched off or gone", async () => {
    const { service, manager } = build({}, [stdioConfig({ enabled: false })])
    await expect(service.restore("agent-1")).resolves.toBeUndefined()
    await expect(service.restore("deleted")).resolves.toBeUndefined()
    expect(manager.calls).toEqual([])
  })

  it("leaves an agent that is already running alone", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    await service.connect("agent-1")
    manager.calls.length = 0
    await service.restore("agent-1")
    expect(manager.calls).toEqual([])
  })

  it("keeps the switch on while the plugin with its adapter has not loaded", async () => {
    const { service, manager, store } = build({ adapters: { isProtocolAvailable: () => false } }, [
      stdioConfig(),
    ])
    await expect(service.restore("agent-1")).resolves.toMatchObject({
      reasonCode: "adapter_unavailable",
    })
    expect(store.getAgent("agent-1")).toMatchObject({ enabled: true, lifecycleStatus: "blocked" })
    expect(manager.calls).toEqual([])
  })

  it("counts an agent a turn registered first as restored", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    manager.failNextAdd = new Error("Agent already exists: agent-1")
    await expect(service.restore("agent-1")).resolves.toEqual({ status: "ready" })
  })

  it("passes on why a ready agent could not be registered", async () => {
    const { service, manager, store } = build({}, [stdioConfig()])
    manager.failNextAdd = new Error("no home directory to isolate")
    await expect(service.restore("agent-1")).rejects.toThrow("no home directory")
    expect(store.getAgent("agent-1")?.enabled).toBe(true)
  })

  it("does not bring back an agent whose removal began first", async () => {
    const { service, manager } = build({}, [stdioConfig()])
    const removed = service.removeConfig("agent-1")
    const restored = service.restore("agent-1")
    await Promise.all([removed, restored])
    expect(manager.getAgent("agent-1")).toBeUndefined()
    expect(manager.addAgent).not.toHaveBeenCalled()
  })
})

describe("session accounting", () => {
  it("counts live sessions from the manager rather than assuming zero", async () => {
    const { service, manager } = build({}, [
      stdioConfig({ runtimeBinding: { runtimeId: "deepseek-harness", ownership: "managed" } }),
    ])
    await service.connect("agent-1")
    manager.instances.get("agent-1")!.sessions.set("s1", {})

    expect(service.activeSessionCount("agent-1")).toBe(1)
    expect(service.activeSessionsForRuntime("deepseek-harness")).toBe(1)
  })

  it("sums sessions across every agent bound to the runtime", async () => {
    const binding = { runtimeId: "deepseek-harness", ownership: "managed" as const }
    const { service, manager } = build({}, [
      stdioConfig({ runtimeBinding: binding }),
      stdioConfig({ id: "agent-2", runtimeBinding: binding }),
    ])
    await service.connect("agent-1")
    await service.connect("agent-2")
    manager.instances.get("agent-1")!.sessions.set("s1", {})
    manager.instances.get("agent-2")!.sessions.set("s2", {})
    manager.instances.get("agent-2")!.sessions.set("s3", {})

    expect(service.activeSessionsForRuntime("deepseek-harness")).toBe(3)
  })

  it("reports zero for an unbound runtime", () => {
    const { service } = build({}, [stdioConfig()])
    expect(service.activeSessionsForRuntime("deepseek-harness")).toBe(0)
  })
})

describe("uninstallRuntime", () => {
  function withHost(seed: LifecycleAgentConfig[]) {
    const host: LifecycleRuntimeHost = {
      inspect: jest.fn(),
      install: jest.fn(),
      checkForUpdate: jest.fn(),
      update: jest.fn(),
      rollback: jest.fn(),
      uninstall: jest.fn(async () => {}),
    } as unknown as LifecycleRuntimeHost
    return { ...build({ runtimeHost: host }, seed), host }
  }

  it("refuses while a session is live", async () => {
    const binding = { runtimeId: "deepseek-harness", ownership: "managed" as const }
    const { service, manager, host } = withHost([stdioConfig({ runtimeBinding: binding })])
    await service.connect("agent-1")
    manager.instances.get("agent-1")!.sessions.set("s1", {})

    await expect(service.uninstallRuntime("deepseek-harness")).rejects.toMatchObject({
      code: "active_sessions",
    })
    expect(host.uninstall).not.toHaveBeenCalled()
  })

  it("refuses while a configuration still references it", async () => {
    const binding = { runtimeId: "deepseek-harness", ownership: "managed" as const }
    const { service, host } = withHost([stdioConfig({ enabled: false, runtimeBinding: binding })])

    await expect(service.uninstallRuntime("deepseek-harness")).rejects.toMatchObject({
      code: "runtime_referenced",
    })
    expect(host.uninstall).not.toHaveBeenCalled()
  })

  it("never removes a runtime the user's own package manager owns", async () => {
    const { service, host } = withHost([])
    await expect(service.uninstallRuntime("codex-app-server")).rejects.toMatchObject({
      code: "runtime_referenced",
    })
    expect(host.uninstall).not.toHaveBeenCalled()
  })

  it("removes a managed runtime nothing depends on", async () => {
    const { service, host } = withHost([])
    await service.uninstallRuntime("deepseek-harness")
    expect(host.uninstall).toHaveBeenCalledWith("deepseek-harness")
  })

  it("refuses an unknown runtime", async () => {
    const { service } = withHost([])
    await expect(service.uninstallRuntime("nope")).rejects.toMatchObject({
      code: "runtime_missing",
    })
  })

  it("records the probe only onto configurations that launch the observed runtime", async () => {
    // The consent check compares an approval against the binding. If a probe's
    // findings never land there, the binding has no digest and no version, and
    // the executable/version invalidations can never fire.
    const { service, store, host } = withHost([
      stdioConfig({
        process: { command: "codex-acp" },
        runtimeBinding: { runtimeId: "codex-acp", ownership: "system" },
      }),
      stdioConfig({
        id: "agent-2",
        runtimeBinding: { runtimeId: "droid", ownership: "system" },
      }),
    ])
    ;(host.inspect as jest.Mock).mockResolvedValue({
      assessment: {
        runtimeId: "codex-acp",
        verdict: "supported-uncertified",
        detectedVersion: "1.2.3",
        executablePath: "/usr/bin/codex-acp",
        executableDigest: "e".repeat(64),
        checkedAt: "2026-08-22T12:00:00.000Z",
      },
    })

    for (const [id, command, args] of [
      ["legacy", "npx", ["-y", "@agentclientprotocol/codex-acp"]],
      ["custom", "/custom/codex-acp", []],
    ] as const) {
      store.agents.set(
        id,
        stdioConfig({
          id,
          process: { command, args: [...args] },
          runtimeBinding: { runtimeId: "codex-acp", ownership: "system" },
        })
      )
    }
    const status = await service.inspectRuntime("codex-acp")
    expect(status.otherProgram).toEqual(["legacy", "custom"])
    for (const id of ["legacy", "custom"]) {
      expect(store.getAgent(id)?.runtimeBinding).toEqual({
        runtimeId: "codex-acp",
        ownership: "system",
      })
    }

    expect(store.getAgent("agent-1")?.runtimeBinding).toMatchObject({
      resolvedExecutablePath: "/usr/bin/codex-acp",
      pinnedVersion: "1.2.3",
      executableDigest: "e".repeat(64),
    })
    // …and leaves an agent bound to a different runtime alone.
    expect(store.getAgent("agent-2")?.runtimeBinding).toEqual({
      runtimeId: "droid",
      ownership: "system",
    })
  })

  const droid = (overrides: Partial<LifecycleAgentConfig> = {}) =>
    stdioConfig({
      process: { command: "droid" },
      runtimeBinding: { runtimeId: "droid", ownership: "system" },
      ...overrides,
    })

  const assessed = (assessment: Record<string, unknown>) => ({
    assessment: { runtimeId: "droid", checkedAt: "2026-08-22T12:00:00.000Z", ...assessment },
  })

  it.each([
    { verdict: "unsupported", detectedVersion: "0.1.0", blockingCode: "version_unsupported" },
    { verdict: "supported-uncertified", detectedVersion: "9.9.9" },
    { verdict: "not-checked" },
  ])("starts by hand and at startup whatever the check said: %j", async (assessment) => {
    const { service, manager, host } = withHost([droid(), droid({ id: "agent-2" })])
    ;(host.inspect as jest.Mock).mockResolvedValue(assessed(assessment))
    await service.inspectRuntime("droid")

    await service.connect("agent-1")
    await expect(service.restore("agent-2")).resolves.toEqual({ status: "ready" })

    expect(manager.connect).toHaveBeenCalledWith("agent-1")
    expect(manager.getAgent("agent-2")).toBeDefined()
  })

  it("follows the version through an update", async () => {
    const { service, store, host } = withHost([droid()])
    const inspect = host.inspect as jest.Mock
    inspect.mockResolvedValueOnce(assessed({ verdict: "unsupported", detectedVersion: "1.0.0" }))
    await service.inspectRuntime("droid")
    inspect.mockResolvedValueOnce(assessed({ verdict: "certified", detectedVersion: "2.0.0" }))
    await service.inspectRuntime("droid")

    expect(store.getAgent("agent-1")?.runtimeBinding?.pinnedVersion).toBe("2.0.0")
  })

  it("keeps the last known version when a check could not be made", async () => {
    const { service, store, host } = withHost([droid()])
    const inspect = host.inspect as jest.Mock
    inspect.mockResolvedValueOnce(assessed({ verdict: "certified", detectedVersion: "2.0.0" }))
    await service.inspectRuntime("droid")
    inspect.mockResolvedValueOnce(assessed({ verdict: "not-checked" }))
    await service.inspectRuntime("droid")

    expect(store.getAgent("agent-1")?.runtimeBinding?.pinnedVersion).toBe("2.0.0")
  })

  it("shares a check that is already running, and only that one", async () => {
    const { service, host } = withHost([droid()])
    const inspect = host.inspect as jest.Mock
    inspect.mockResolvedValue(assessed({ verdict: "certified" }))

    await Promise.all([service.inspectRuntime("droid"), service.inspectRuntime("droid")])
    expect(inspect).toHaveBeenCalledTimes(1)

    await service.inspectRuntime("droid")
    expect(inspect).toHaveBeenCalledTimes(2)
  })

  it("reports honestly on a host that cannot install anything", async () => {
    const { service } = build({}, [])
    await expect(service.installRuntime("deepseek-harness")).rejects.toMatchObject({
      code: "platform_unsupported",
    })
  })
})

describe("Windows unsandboxed consent", () => {
  /** A config bound to an eligible runtime, as `createConfig`/`restore` bind it. */
  const boundConfig = (binding: Record<string, unknown> = {}) =>
    stdioConfig({
      runtimeBinding: {
        runtimeId: "codex-acp",
        ownership: "system",
        resolvedExecutablePath: "C:\\tools\\npx.cmd",
        pinnedVersion: "1.0.0",
        ...binding,
      },
    })

  it("reports an eligible runtime blocked when the Host cannot launch the exception", async () => {
    const { service, store, manager } = build({ platform: "win32" }, [boundConfig()])
    await expect(service.grantUnsandboxedWindowsConsent("agent-1")).rejects.toMatchObject({
      code: "platform_unsupported",
    })
    await expect(service.connect("agent-1")).rejects.toMatchObject({ code: "platform_unsupported" })
    expect(store.getAgent("agent-1")?.unsandboxedConsent).toBeUndefined()
    expect(manager.connect).not.toHaveBeenCalled()
  })

  it("refuses on macOS, where the sandbox is mandatory", async () => {
    const { service } = build({ platform: "darwin" }, [boundConfig()])
    await expect(service.grantUnsandboxedWindowsConsent("agent-1")).rejects.toMatchObject({
      code: "platform_unsupported",
    })
  })

  it("refuses on Linux, where the sandbox is mandatory", async () => {
    const { service } = build({ platform: "linux" }, [boundConfig()])
    await expect(service.grantUnsandboxedWindowsConsent("agent-1")).rejects.toMatchObject({
      code: "platform_unsupported",
    })
  })

  it("refuses a runtime the catalog does not mark eligible", async () => {
    const { service } = build({ platform: "win32", allowUnsandboxedWindowsLaunch: true }, [
      boundConfig({ runtimeId: "droid" }),
    ])
    await expect(service.grantUnsandboxedWindowsConsent("agent-1")).rejects.toMatchObject({
      code: "platform_unsupported",
    })
  })

  it("refuses an agent bound to no runtime, rather than approving an unknown command", async () => {
    const { service } = build({ platform: "win32", allowUnsandboxedWindowsLaunch: true }, [
      stdioConfig(),
    ])
    await expect(service.grantUnsandboxedWindowsConsent("agent-1")).rejects.toMatchObject({
      code: "runtime_missing",
    })
  })

  it("binds consent to the host and policy revision it was given under", async () => {
    const { service, store } = build(
      {
        platform: "win32",
        allowUnsandboxedWindowsLaunch: true,
        hostId: "win-host",
        policyRevision: 7,
      },
      [boundConfig()]
    )

    const consent = await service.grantUnsandboxedWindowsConsent("agent-1")

    expect(consent).toMatchObject({
      agentId: "agent-1",
      hostId: "win-host",
      policyRevision: 7,
      confirmedAt: "2026-08-22T12:00:00.000Z",
    })
    expect(store.getAgent("agent-1")?.unsandboxedConsent).toEqual(consent)
    // The approval is now what the readiness check reads, so the agent stops
    // being reported as needing one.
    expect(store.getAgent("agent-1")?.lifecycleStatus).toBe("ready")
  })

  it("describes the command that would run, not one the caller supplied", async () => {
    // The UI used to hand in its own identity; it described what it displayed
    // while the check described what would run.
    const { service, store } = build(
      { platform: "win32", allowUnsandboxedWindowsLaunch: true, hostId: "win-host" },
      [boundConfig({ executableDigest: "c".repeat(64) })]
    )

    const consent = await service.grantUnsandboxedWindowsConsent("agent-1")

    expect(consent.executablePath).toBe("C:\\tools\\npx.cmd")
    expect(consent.executableDigest).toBe("c".repeat(64))
    expect(consent.runtimeVersion).toBe("1.0.0")
    expect(consent).toEqual(
      expect.objectContaining(service.launchIdentity(store.getAgent("agent-1")!)!)
    )
  })

  it("invalidates an approval once the executable underneath it changes", async () => {
    // This could not fire before: the check read the digest out of the consent
    // it was checking, so it compared a value with itself.
    const { service, store } = build(
      { platform: "win32", allowUnsandboxedWindowsLaunch: true, hostId: "win-host" },
      [boundConfig({ executableDigest: "c".repeat(64) })]
    )
    await service.grantUnsandboxedWindowsConsent("agent-1")
    expect(store.getAgent("agent-1")?.lifecycleStatus).toBe("ready")

    store.patchLifecycle("agent-1", {
      runtimeBinding: {
        ...store.getAgent("agent-1")!.runtimeBinding!,
        executableDigest: "d".repeat(64),
      },
    })

    await expect(service.connect("agent-1")).rejects.toMatchObject({ code: "consent_required" })
    expect(store.getAgent("agent-1")?.lifecycleStatus).toBe("needs-consent")
  })

  it("revoking consent removes the record and stops the agent", async () => {
    const { service, store, manager } = build(
      { platform: "win32", allowUnsandboxedWindowsLaunch: true, hostId: "win-host" },
      [boundConfig()]
    )
    await service.grantUnsandboxedWindowsConsent("agent-1")
    await service.connect("agent-1").catch(() => {})
    manager.instances.set("agent-1", { sessions: new Map() })

    await service.revokeConsent("agent-1")

    expect(store.getAgent("agent-1")?.unsandboxedConsent).toBeUndefined()
    expect(manager.getAgent("agent-1")).toBeUndefined()
    expect(store.getAgent("agent-1")?.enabled).toBe(false)
  })

  it("blocks a Windows launch whose consent no longer matches what would run", async () => {
    const { service, store } = build(
      { platform: "win32", allowUnsandboxedWindowsLaunch: true, hostId: "win-host" },
      [
        stdioConfig({
          runtimeBinding: { runtimeId: "codex-acp", ownership: "system" },
        }),
      ]
    )

    await expect(service.connect("agent-1")).rejects.toMatchObject({ code: "consent_required" })
    expect(store.getAgent("agent-1")?.lifecycleStatus).toBe("needs-consent")
  })
})

describe("credentials", () => {
  it("clears one secret and keeps the rest", async () => {
    const { service, store, keyring } = build({}, [
      stdioConfig({ transport: "http", network: { endpoint: "https://a.test" } }),
    ])
    await service.updateConfig("agent-1", { network: { apiKey: "sk", bearerToken: "tok" } })

    await service.updateConfig("agent-1", { clearCredentialSlots: ["bearerToken"] })

    expect([...keyring.entries.keys()]).toEqual(["agent-1:apiKey"])
    expect(store.getAgent("agent-1")?.credentialRefs).toEqual({ apiKey: "agent-1:apiKey" })
  })

  it("does not throw a lifecycle error out of readiness for an unexpected failure", async () => {
    const keyring = memoryKeyring()
    keyring.load = async () => {
      throw new TypeError("keyring exploded")
    }
    const { service } = build({ keyring }, [
      stdioConfig({ credentialRefs: { apiKey: "agent-1:apiKey" } }),
    ])

    // A programming error must surface as itself, not be laundered into a
    // "needs credentials" verdict the user cannot act on.
    await expect(service.connect("agent-1")).rejects.toBeInstanceOf(TypeError)
  })
})

describe("error contract", () => {
  it("every refusal is an ExternalAgentLifecycleError with a stable code", async () => {
    const { service } = build()
    const error = await service.updateConfig("nope", {}).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ExternalAgentLifecycleError)
    expect((error as ExternalAgentLifecycleError).code).toBe("runtime_missing")
  })
})

describe("registry discovery", () => {
  const REGISTRY = {
    version: "1.0.0",
    agents: [
      {
        id: "binary-agent",
        name: "Binary Agent",
        version: "1.2.3",
        description: "installable",
        website: "https://example.test",
        distribution: {
          binary: {
            "darwin-arm64": {
              archive: "https://example.test/a.tar.gz",
              sha256: "c".repeat(64),
              cmd: "bin/agent",
            },
          },
        },
      },
      {
        id: "npx-agent",
        name: "Npx Agent",
        version: "2.0.0",
        description: "discovery only",
        distribution: { npx: { package: "@example/npx-agent" } },
      },
    ],
  }

  beforeEach(() => {
    resetAcpRegistryCacheForTests()
    global.fetch = (async () =>
      new Response(JSON.stringify(REGISTRY), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
  })

  it("classifies the listing and remembers only what it can install", async () => {
    const { service } = build()

    const result = await service.discoverRegistryRuntimes("darwin-arm64")

    expect(result.entries.map((entry) => entry.kind)).toEqual(["managed", "user-managed"])
    // The npx entry is discovery only: there is no approved frozen lock for an
    // arbitrary registry package.
    expect([...service.discoveredRuntimeEntries()].map((entry) => entry.runtimeId)).toEqual([
      "registry:binary-agent",
    ])
  })

  it("certifies nothing about a discovered runtime", async () => {
    const { service } = build()
    await service.discoverRegistryRuntimes("darwin-arm64")

    const [entry] = [...service.discoveredRuntimeEntries()]
    expect(entry.supportedRange).toBeUndefined()
    expect(entry.certifiedVersions).toBeUndefined()
    expect(entry.platforms).toEqual(["darwin"])
  })

  it("lets inspectRuntime resolve a discovered runtime", async () => {
    const runtimeHost = {
      inspect: jest.fn(async () => ({
        assessment: {
          runtimeId: "registry:binary-agent",
          verdict: "supported-uncertified" as const,
          checkedAt: "2026-08-22T12:00:00.000Z",
        },
      })),
      install: jest.fn(),
      checkForUpdate: jest.fn(),
      update: jest.fn(),
      rollback: jest.fn(),
      uninstall: jest.fn(),
    } as unknown as LifecycleRuntimeHost
    const { service } = build({ runtimeHost })
    await service.discoverRegistryRuntimes("darwin-arm64")

    const status = await service.inspectRuntime("registry:binary-agent")

    expect(status.ownership).toBe("managed")
    expect(status.assessment.verdict).toBe("supported-uncertified")
  })

  it("still refuses a runtime nobody discovered or catalogued", async () => {
    const { service } = build({ runtimeHost: {} as unknown as LifecycleRuntimeHost })
    await expect(service.inspectRuntime("registry:ghost")).rejects.toMatchObject({
      code: "runtime_missing",
    })
  })
})

describe("runtime bindings", () => {
  const preset = (id: string, overrides: Partial<LifecycleAgentConfig> = {}) =>
    stdioConfig({ metadata: { preset: id }, ...overrides })

  it("binds a new config to its runtime without the caller knowing one", async () => {
    const { service, store } = build()

    const { id } = await service.createConfig(
      preset("droid", {
        process: { command: "droid", args: ["exec"] },
      }) as unknown as CreateExternalAgentInput
    )

    expect(store.getAgent(id)?.runtimeBinding).toEqual({
      runtimeId: "droid",
      ownership: "system",
    })
  })

  it("honours a binding the caller supplied", async () => {
    const { service, store } = build()
    const { id } = await service.createConfig({
      ...preset("droid"),
      runtimeBinding: { runtimeId: "deepseek-harness", ownership: "managed" },
    } as unknown as CreateExternalAgentInput)

    expect(store.getAgent(id)?.runtimeBinding?.runtimeId).toBe("deepseek-harness")
  })

  it("leaves a config it cannot match unbound rather than guessing", async () => {
    const { service, store } = build()
    const { id } = await service.createConfig(
      stdioConfig({ process: { command: "mystery-binary" } }) as unknown as CreateExternalAgentInput
    )
    expect(store.getAgent(id)?.runtimeBinding).toBeUndefined()
  })

  it("backfills configs saved before the catalog existed", async () => {
    const { service, store } = build({}, [
      preset("droid", { id: "agent-1", process: { command: "droid", args: ["exec"] } }),
      preset("gemini-cli", {
        id: "agent-2",
        process: { command: "npx", args: ["-y", "@google/gemini-cli", "--acp"] },
      }),
      stdioConfig({ id: "agent-3", process: { command: "mystery-binary" } }),
    ])

    for (const id of ["agent-1", "agent-2", "agent-3"]) await service.restore(id)
    expect(store.getAgent("agent-1")?.runtimeBinding?.runtimeId).toBe("droid")
    expect(store.getAgent("agent-2")?.runtimeBinding?.runtimeId).toBe("gemini-cli")
    expect(store.getAgent("agent-3")?.runtimeBinding).toBeUndefined()
  })

  it("never overwrites an existing binding", async () => {
    const { service, store } = build({}, [
      preset("droid", { runtimeBinding: { runtimeId: "deepseek-harness", ownership: "managed" } }),
    ])

    await service.restore("agent-1")
    expect(store.getAgent("agent-1")?.runtimeBinding?.runtimeId).toBe("deepseek-harness")
  })

  it("binds a config that is switched off too, since it still references its runtime", async () => {
    const { service, store } = build({}, [
      preset("droid", { enabled: false, process: { command: "droid", args: ["exec"] } }),
    ])

    await service.restore("agent-1")

    expect(store.getAgent("agent-1")?.runtimeBinding?.runtimeId).toBe("droid")
  })

  it("makes the uninstall guards fire, which they could not without a binding", async () => {
    // This is the consequence that was broken: with no binding, every agent's
    // sessions were attributed to no runtime, so `activeSessionsForRuntime`
    // returned 0 and both uninstall guards were unreachable.
    const runtimeHost = {
      inspect: jest.fn(),
      install: jest.fn(),
      checkForUpdate: jest.fn(),
      update: jest.fn(),
      rollback: jest.fn(),
      uninstall: jest.fn(async () => {}),
    } as unknown as LifecycleRuntimeHost
    const { service, manager } = build({ runtimeHost }, [
      preset("deepseek-harness-readonly", {
        process: { command: "/managed/dsh/bin/agent", args: [] },
      }),
    ])

    await service.restore("agent-1")
    manager.instances.set("agent-1", { sessions: new Map([["s1", {}]]) })

    expect(service.activeSessionsForRuntime("deepseek-harness")).toBe(1)
    await expect(service.uninstallRuntime("deepseek-harness")).rejects.toMatchObject({
      code: "active_sessions",
    })

    manager.instances.get("agent-1")!.sessions.clear()
    await expect(service.uninstallRuntime("deepseek-harness")).rejects.toMatchObject({
      code: "runtime_referenced",
    })
    expect(runtimeHost.uninstall).not.toHaveBeenCalled()
  })
})

describe("model role input validation", () => {
  it("refuses malformed create/update input before store or runtime mutation", async () => {
    const { service, manager, store } = build({}, [stdioConfig()])
    const modelRoles = { version: 2 } as never
    await expect(
      service.createConfig({ name: "bad", protocol: "acp", transport: "stdio", modelRoles })
    ).rejects.toThrow(/model role/)
    await expect(service.updateConfig("agent-1", { modelRoles })).rejects.toThrow(/model role/)
    expect(manager.calls).toEqual([])
    expect(store.getAgent("agent-1")?.modelRoles).toBeUndefined()
  })
})

it("re-registers Cognia binding and role edits so admission reads the saved plan", async () => {
  const { service, manager } = build({}, [
    stdioConfig({ cogniaModel: { providerId: "p", modelId: "primary" } }),
  ])
  await service.connect("agent-1")
  manager.calls.length = 0
  const modelRoles = {
    version: 1 as const,
    slots: { "subagent.default": { kind: "inherit-primary" as const } },
  }
  await service.updateConfig("agent-1", { modelRoles })
  expect(manager.calls).toEqual(["removeAgent:agent-1", "addAgent:agent-1", "connect:agent-1"])
  expect(manager.addAgent).toHaveBeenLastCalledWith(expect.objectContaining({ modelRoles }), {
    connect: false,
  })
  manager.calls.length = 0
  await service.updateConfig("agent-1", { cogniaModel: null })
  expect(manager.calls).toEqual(["removeAgent:agent-1", "addAgent:agent-1", "connect:agent-1"])
  expect(manager.addAgent).toHaveBeenLastCalledWith(
    expect.objectContaining({ cogniaModel: null }),
    { connect: false }
  )
})

describe("permission policy live-instance sync (A13)", () => {
  it.each<UpdateExternalAgentInput>([
    { defaultPermissionMode: "plan" },
    { autoApprovePatterns: ["Read"] },
    { requireApprovalFor: ["Bash"] },
    { declaredCapabilities: { "session.resume": "native" } },
  ])("re-registers a running instance for %j", async (updates) => {
    const { service, manager } = build({}, [stdioConfig({ defaultPermissionMode: "default" })])
    await service.connect("agent-1")
    manager.calls.length = 0

    await service.updateConfig("agent-1", updates)

    expect(manager.calls).toEqual(["removeAgent:agent-1", "addAgent:agent-1", "connect:agent-1"])
    expect(manager.addAgent).toHaveBeenLastCalledWith(expect.objectContaining(updates), {
      connect: false,
    })
  })
})

describe("transactional desktop create/update/credential-clear rollback (A12)", () => {
  it("rolls back store record and keyring entries when createConfig fails during keyring write or registration", async () => {
    const { service, store, keyring } = build({})
    const saveSpy = jest.spyOn(keyring, "save").mockRejectedValueOnce(new Error("keyring locked"))

    await expect(
      service.createConfig({
        name: "Will Fail",
        protocol: "acp",
        transport: "http",
        network: { endpoint: "https://a.invalid", apiKey: "sk-secret" },
        enabled: true,
      })
    ).rejects.toThrow("keyring locked")
    expect(store.getAllAgents()).toEqual([])
    expect(keyring.entries.size).toBe(0)
    saveSpy.mockRestore()

    const { service: svc2, store: store2, keyring: kr2 } = build({})
    const patchSpy = jest.spyOn(store2, "patchLifecycle").mockImplementationOnce(() => {
      throw new Error("storage quota exceeded")
    })
    await expect(
      svc2.createConfig({
        name: "Patch Fail",
        protocol: "acp",
        transport: "http",
        network: { endpoint: "https://b.invalid", apiKey: "sk-secret-2" },
        enabled: true,
      })
    ).rejects.toThrow("storage quota exceeded")
    patchSpy.mockRestore()
    expect(store2.getAllAgents()).toEqual([])
    expect(kr2.entries.size).toBe(0)
  })

  it("keeps live instance and store intact when updateConfig fails during keyring write", async () => {
    const { service, store, manager, keyring } = build({}, [
      stdioConfig({
        name: "Original",
        transport: "http",
        network: { endpoint: "https://a.invalid" },
        credentialRefs: { apiKey: "agent-1:apiKey" },
      }),
    ])
    await keyring.save("agent-1:apiKey", "old-secret")
    await service.connect("agent-1")
    manager.calls.length = 0

    const saveSpy = jest.spyOn(keyring, "save").mockRejectedValueOnce(new Error("keyring busy"))
    await expect(
      service.updateConfig("agent-1", {
        name: "Renamed",
        network: { endpoint: "https://b.invalid", apiKey: "new-secret" },
      })
    ).rejects.toThrow("keyring busy")
    saveSpy.mockRestore()

    // Neither store nor live running instance was touched.
    expect(manager.calls).toEqual([])
    expect(manager.getAgent("agent-1")).toBeDefined()
    expect(store.getAgent("agent-1")?.name).toBe("Original")
    expect(await keyring.load("agent-1:apiKey")).toBe("old-secret")
  })

  it("rolls back store, keyring, and live instance when post-credential update step throws", async () => {
    const { service, store, manager, keyring } = build({}, [
      stdioConfig({
        name: "Stable",
        transport: "http",
        network: { endpoint: "https://a.invalid" },
        credentialRefs: { apiKey: "agent-1:apiKey" },
      }),
    ])
    await keyring.save("agent-1:apiKey", "old-secret")
    await service.connect("agent-1")

    const patchSpy = jest.spyOn(store, "patchLifecycle").mockImplementationOnce(() => {
      throw new Error("store persistence failed")
    })
    await expect(
      service.updateConfig("agent-1", {
        name: "Broken",
        network: { endpoint: "https://broken.invalid", apiKey: "new-secret" },
      })
    ).rejects.toThrow("store persistence failed")
    patchSpy.mockRestore()

    expect(store.getAgent("agent-1")?.name).toBe("Stable")
    expect(store.getAgent("agent-1")?.network?.endpoint).toBe("https://a.invalid")
    expect(await keyring.load("agent-1:apiKey")).toBe("old-secret")
    expect(manager.getAgent("agent-1")).toBeDefined()
  })

  it("clears credential slots atomically inside updateConfig in a single rebuild", async () => {
    const { service, store, manager, keyring } = build({}, [
      stdioConfig({
        name: "OpenCode",
        protocol: "opencode-v2",
        transport: "sse",
        network: { endpoint: "https://oc.invalid" },
        credentialRefs: { serverPassword: "agent-1:serverPassword" },
      }),
    ])
    await keyring.save("agent-1:serverPassword", "pw-123")
    await service.connect("agent-1")
    manager.calls.length = 0

    await service.updateConfig("agent-1", {
      name: "OpenCode Renamed",
      clearCredentialSlots: ["serverPassword"],
    })

    expect(store.getAgent("agent-1")?.name).toBe("OpenCode Renamed")
    expect(store.getAgent("agent-1")?.credentialRefs).toEqual({})
    expect(await keyring.load("agent-1:serverPassword")).toBeNull()
    // One rebuild for the save and the cleared secret together.
    expect(manager.calls).toEqual(["removeAgent:agent-1", "addAgent:agent-1", "connect:agent-1"])
  })

  it("allows repairing or clearing a credential_missing slot without throwing credential_missing (A12)", async () => {
    const { service, store, keyring } = build({}, [
      stdioConfig({
        name: "Broken Secret",
        transport: "http",
        network: { endpoint: "https://a.invalid" },
        // Keyring entry is missing (simulates cleared OS keychain).
        credentialRefs: { apiKey: "agent-1:apiKey" },
      }),
    ])

    // Replacing the missing API key succeeds instead of throwing credential_missing.
    await service.updateConfig("agent-1", {
      network: { endpoint: "https://a.invalid", apiKey: "repaired-key" },
    })
    expect(await keyring.load("agent-1:apiKey")).toBe("repaired-key")

    // Clearing a dangling credential_missing ref also succeeds.
    await keyring.delete("agent-1:apiKey")
    await service.updateConfig("agent-1", { clearCredentialSlots: ["apiKey"] })
    expect(store.getAgent("agent-1")?.credentialRefs).toEqual({})
  })

  it("uses wholesale replaceAgentConfig on rollback so newly-added optional fields do not leak (A12)", async () => {
    const { service, store } = build({}, [
      stdioConfig({ name: "Clean", description: undefined, maxConcurrentSessions: undefined }),
    ])
    const replaceSpy = jest.spyOn(store, "replaceAgentConfig")
    const patchSpy = jest.spyOn(store, "patchLifecycle").mockImplementationOnce(() => {
      throw new Error("patch boom")
    })

    await expect(
      service.updateConfig("agent-1", {
        description: "should-not-remain",
        maxConcurrentSessions: 4,
        runtimeBinding: { runtimeId: "claude-code", ownership: "system" },
      })
    ).rejects.toThrow("patch boom")
    patchSpy.mockRestore()

    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(store.getAgent("agent-1")?.description).toBeUndefined()
    expect(store.getAgent("agent-1")?.maxConcurrentSessions).toBeUndefined()
  })
})
