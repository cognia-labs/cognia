/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostAuthSecrets } from "@/lib/plugin/auth/connection-credentials"
import type { PluginLifecycleStateAdapter } from "@/lib/plugin/core/lifecycle-state"
import type { PluginManagerConfig } from "@/lib/plugin/core/manager"
import { writeFrontendTrust } from "@/lib/plugin/core/plugins-policy-storage"
import { readPluginState } from "./plugin-state"
import {
  __resetPluginRuntimeForTesting,
  applyDisabledPluginsToManager,
  ensurePluginRuntime,
  installPluginRuntimeShims,
  pluginDiscoveryRoots,
  stopPluginRuntime,
} from "./plugin-runtime"

function makeStore(statuses: Record<string, string>) {
  const plugins = Object.fromEntries(
    Object.entries(statuses).map(([id, status]) => [id, { status }])
  ) as Record<string, { status: string }>
  return {
    plugins,
    setPluginStatus: (id: string, status: "enabled" | "disabled") => {
      plugins[id].status = status
    },
  }
}

describe("installPluginRuntimeShims", () => {
  afterEach(() => __resetPluginRuntimeForTesting())

  it("installs persistent Host auth storage for the resolved COGNIA_HOME", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-runtime-auth-"))
    const previous = process.env.COGNIA_HOME
    process.env.COGNIA_HOME = home
    try {
      installPluginRuntimeShims({})
      const first = new HostAuthSecrets("runtime-test")
      expect(first.isPersistent()).toBe(true)
      await first.compareAndSet("credential", null, "persisted")
      __resetPluginRuntimeForTesting()
      installPluginRuntimeShims({})
      expect(await new HostAuthSecrets("runtime-test").read("credential")).toBe("persisted")
      expect(fs.readdirSync(path.join(home, "auth")).some((file) => file.endsWith(".json"))).toBe(
        true
      )
    } finally {
      if (previous === undefined) delete process.env.COGNIA_HOME
      else process.env.COGNIA_HOME = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it.each([
    ["a server Host, whose paired devices read the rows", true, 1],
    ["the terminal, which has no such devices", false, 0],
  ])("copies a plugin's running state into its row for %s", async (_label, headless, copies) => {
    jest.resetModules()
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-runtime-rows-"))
    const previous = process.env.COGNIA_HOME
    const globals = globalThis as Record<string, unknown>
    process.env.COGNIA_HOME = home
    if (headless) globals.__COGNIA_HEADLESS__ = true
    const initializePluginManager = jest.fn(async (_config: Record<string, unknown>) => undefined)
    const updatePlugin = jest.fn(async () => undefined)
    jest.doMock("@/lib/plugin/core/manager", () => ({ initializePluginManager }))
    jest.doMock("@/lib/db/plugins", () => ({ updatePlugin }))
    try {
      const fresh = await import("./plugin-runtime")
      await fresh.ensurePluginRuntime({
        installShims: () => {},
        installIndexedDb: async () => {},
        configureGuard: () => {},
        applyDisabled: () => {},
        registerDisk: () => {},
        manifestCount: () => 0,
      })
      const adapter = initializePluginManager.mock.calls[0][0]
        .lifecycleStateAdapter as PluginLifecycleStateAdapter
      const saved = await adapter.write("demo", 0, { actual: "active" })
      expect(readPluginState(home).lifecycle.demo).toEqual(saved)
      expect(updatePlugin).toHaveBeenCalledTimes(copies)
      if (copies) expect(updatePlugin).toHaveBeenCalledWith("demo", { lifecycle: saved })
    } finally {
      jest.dontMock("@/lib/plugin/core/manager")
      jest.dontMock("@/lib/db/plugins")
      delete globals.__COGNIA_HEADLESS__
      if (previous === undefined) delete process.env.COGNIA_HOME
      else process.env.COGNIA_HOME = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it.each([
    ["a server Host, which restarts on its own", true, ["demo"]],
    ["the terminal, where it lasts for the session", false, []],
  ])("keeps an approval to run code for %s", (_label, headless, kept) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-runtime-trust-"))
    const previous = process.env.COGNIA_HOME
    const globals = globalThis as Record<string, unknown>
    process.env.COGNIA_HOME = home
    if (headless) globals.__COGNIA_HEADLESS__ = true
    try {
      installPluginRuntimeShims({})
      writeFrontendTrust("demo", true)
      expect(readPluginState(home).trustedFrontendPlugins ?? []).toEqual(kept)
      __resetPluginRuntimeForTesting()
    } finally {
      delete globals.__COGNIA_HEADLESS__
      if (previous === undefined) delete process.env.COGNIA_HOME
      else process.env.COGNIA_HOME = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("installs Map-backed storages, event no-ops, and seeds the plugin policy", () => {
    const g: Record<string, unknown> = {}
    installPluginRuntimeShims(g)
    const ls = g.localStorage as Storage
    ls.setItem("k", "v")
    expect(ls.getItem("k")).toBe("v")
    expect(ls.length).toBe(2) // "k" + the seeded policy
    expect(typeof (g.dispatchEvent as () => boolean)).toBe("function")
    expect((g.dispatchEvent as () => boolean)()).toBe(true)
    expect(typeof g.sessionStorage).toBe("object")
    expect(JSON.parse(ls.getItem("cognia.plugins.policy")!)).toEqual({
      signatureRequired: false,
      autoUpdate: false,
    })
  })

  it("is non-clobbering — keeps an existing storage / policy", () => {
    const existing = {
      store: new Map<string, string>([["cognia.plugins.policy", '{"signatureRequired":true}']]),
      getItem(k: string) {
        return this.store.get(k) ?? null
      },
      setItem(k: string, v: string) {
        this.store.set(k, v)
      },
      removeItem() {},
      clear() {},
      key() {
        return null
      },
      length: 1,
    }
    const g: Record<string, unknown> = { localStorage: existing }
    installPluginRuntimeShims(g)
    expect(g.localStorage).toBe(existing)
    // Existing policy preserved (not overwritten).
    expect(JSON.parse((g.localStorage as Storage).getItem("cognia.plugins.policy")!)).toEqual({
      signatureRequired: true,
    })
  })

  it("replaces Node-style storage accessors without invoking their getters", () => {
    const g: Record<string, unknown> = {}
    const getter = jest.fn(() => {
      throw new Error("warning-producing accessor was read")
    })
    Object.defineProperty(g, "localStorage", {
      configurable: true,
      get: getter,
    })

    expect(() => installPluginRuntimeShims(g)).not.toThrow()
    expect(getter).not.toHaveBeenCalled()
    expect((g.localStorage as Storage).getItem("cognia.plugins.policy")).not.toBeNull()
  })
})

describe("pluginDiscoveryRoots", () => {
  it("adds the shared headless data directory without duplicating existing roots", () => {
    expect(
      pluginDiscoveryRoots(
        { NODE_ENV: "test", COGNIA_DATA_DIR: "/data" },
        "/workspace",
        "/home/cognia"
      )
    ).toEqual(["/workspace", "/home/cognia", "/data"])
    expect(
      pluginDiscoveryRoots(
        { NODE_ENV: "test", COGNIA_DATA_DIR: "/home/cognia" },
        "/workspace",
        "/home/cognia"
      )
    ).toEqual(["/workspace", "/home/cognia"])
  })
})

describe("applyDisabledPluginsToManager", () => {
  it("routes persisted CLI disables through canonical teardown intent", async () => {
    const manager = { setPluginIntent: jest.fn(async () => undefined) }
    const store = makeStore({ a: "enabled", b: "enabled" })

    await applyDisabledPluginsToManager(new Set(["missing", "b"]), manager, store)

    expect(manager.setPluginIntent).toHaveBeenCalledTimes(1)
    expect(manager.setPluginIntent).toHaveBeenCalledWith("b", "disabled", "cli-state-restore")
  })
})

describe("ensurePluginRuntime", () => {
  beforeEach(() => __resetPluginRuntimeForTesting())

  it("registers disk plugins after applying the disabled set, before counting tools", async () => {
    const calls: string[] = []
    await ensurePluginRuntime({
      installShims: () => calls.push("shims"),
      installIndexedDb: async () => void calls.push("idb"),
      configureGuard: () => void calls.push("guard"),
      initManager: async () => void calls.push("init"),
      applyDisabled: () => void calls.push("disabled"),
      registerDisk: () => void calls.push("registerDisk"),
      manifestCount: () => {
        calls.push("count")
        return 0
      },
    })
    expect(calls).toEqual(["shims", "idb", "guard", "init", "disabled", "registerDisk", "count"])
  })

  it("refuses remote workspaces without an enabled disk provider and keeps local startup usable", async () => {
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 1,
    }
    const local = await ensurePluginRuntime(deps)
    expect(local.ok).toBe(true)
    const refused = await ensurePluginRuntime({
      ...deps,
      workflowWorkspace: {
        pluginId: "missing-provider",
        connection: {
          signal: new AbortController().signal,
          expiresAt: Date.now() + 30000,
        } as never,
      },
    })
    expect(refused.ok).toBe(false)
    expect(await ensurePluginRuntime()).toBe(local)
  })

  it("returns a bounded Remote recovery reason without surfacing SDK diagnostics", async () => {
    await jest.isolateModulesAsync(async () => {
      const { WorkspaceRecoveryError } = await import("./workflow-journal")
      const error = new WorkspaceRecoveryError("unconfirmed")
      jest.doMock("./workflow-transport", () => ({
        connectWorkflowWorkspace: jest
          .fn()
          .mockRejectedValueOnce(error)
          .mockRejectedValueOnce(new Error("wss://example.invalid?token=private")),
      }))
      try {
        const deps = {
          installShims: () => {},
          installIndexedDb: async () => {},
          configureGuard: () => {},
          initManager: async () => {},
          applyDisabled: () => {},
          registerDisk: () => {},
          manifestCount: () => 1,
          workflowWorkspace: {
            pluginId: "provider",
            connection: { signal: new AbortController().signal } as never,
          },
        }
        expect((await ensurePluginRuntime(deps)).error).toBe("Remote recovery unconfirmed")
        expect((await ensurePluginRuntime(deps)).error).toBe("Remote workflow admission failed")
      } finally {
        jest.dontMock("./workflow-transport")
      }
    })
  })

  it("keeps Remote leases per session and aborts them on runtime shutdown", async () => {
    let signal: AbortSignal | undefined
    jest.doMock("./workflow-transport", () => ({
      connectWorkflowWorkspace: async (_pluginId: string, connection: { signal: AbortSignal }) => {
        signal = connection.signal
        return { proposalKey: "private" }
      },
    }))
    try {
      const deps = {
        installShims: () => {},
        installIndexedDb: async () => {},
        configureGuard: () => {},
        initManager: async () => {},
        applyDisabled: () => {},
        registerDisk: () => {},
        manifestCount: () => 1,
      }
      const runtime = await ensurePluginRuntime({
        ...deps,
        workflowWorkspace: {
          pluginId: "provider",
          connection: { signal: new AbortController().signal } as never,
        },
      })
      expect(runtime.workflowWorkspace?.proposalKey).toBe("private")
      expect((await ensurePluginRuntime()).workflowWorkspace).toBeUndefined()
      expect(signal?.aborted).toBe(false)
      await stopPluginRuntime(() => {})
      expect(signal?.aborted).toBe(true)
    } finally {
      jest.dontMock("./workflow-transport")
    }
  })
  it("runs registerDev after registerDisk and before counting tools", async () => {
    const calls: string[] = []
    await ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => void calls.push("registerDisk"),
      registerDev: () => void calls.push("registerDev"),
      manifestCount: () => {
        calls.push("count")
        return 0
      },
    })
    expect(calls).toEqual(["registerDisk", "registerDev", "count"])
  })

  it("survives a dev-registration failure (best-effort, never throws)", async () => {
    const result = await ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      registerDev: () => {
        throw new Error("dev boom")
      },
      manifestCount: () => 3,
    })
    expect(result).toEqual({ ok: true, toolCount: 3 })
  })

  it("keeps plugin tools available when the workflow profiles cannot be loaded", async () => {
    const loadWorkflowCatalog = jest.fn(async () => {
      throw new Error("Workflow profiles require a private owner file")
    })
    const result = await ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 4,
      loadWorkflowCatalog,
    })
    expect(loadWorkflowCatalog).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      ok: true,
      toolCount: 4,
      workflowCatalogError: "Workflow profiles require a private owner file",
    })
    // The successful start is cached like any other: no retry storm per session.
    expect(await ensurePluginRuntime()).toBe(result)
  })

  it("survives a disk-registration failure (best-effort, never throws)", async () => {
    const result = await ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {
        throw new Error("disk boom")
      },
      manifestCount: () => 7,
    })
    expect(result).toEqual({ ok: true, toolCount: 7 })
  })

  it("runs the bootstrap steps in order and reports the tool count", async () => {
    const calls: string[] = []
    const result = await ensurePluginRuntime({
      installShims: () => calls.push("shims"),
      installIndexedDb: async () => void calls.push("idb"),
      configureGuard: () => void calls.push("guard"),
      initManager: async () => void calls.push("init"),
      applyDisabled: () => {},
      registerDisk: () => {},
      installOsSandbox: () => void calls.push("os-sandbox"),
      manifestCount: () => 53,
    })
    expect(result).toEqual({ ok: true, toolCount: 53 })
    expect(calls).toEqual(["shims", "idb", "os-sandbox", "guard", "init"])
  })

  it("registers the OS sandbox executor before any plugin tool can dispatch", async () => {
    // Without this the `sandbox_*` tools resolve to `transport.call`, which on
    // the CLI's stdio transport answers `unsupported command "sandbox_exec"`.
    // The session ceiling would still clamp every request against a policy that
    // nothing enforces, which is the dishonest state ADR-0028 forbids.
    let installed = 0
    let initialisedAfter = -1
    await ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      installOsSandbox: () => void installed++,
      configureGuard: () => {},
      initManager: async () => {
        initialisedAfter = installed
      },
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 0,
    })
    expect(installed).toBe(1)
    expect(initialisedAfter).toBe(1)
  })

  it("installs a real executor into the shared bridge by default", async () => {
    // The default path is the one production takes, and an injected-deps module
    // whose default is never exercised is a default nobody has run.
    const { getOsSandboxExec, __resetOsSandboxBridgeForTesting } =
      await import("@/lib/sandbox/os-exec-bridge")
    __resetOsSandboxBridgeForTesting()
    await ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 0,
    })
    const executor = getOsSandboxExec()
    expect(executor).not.toBeNull()
    // It answers the confinement question rather than assuming an answer.
    await expect(executor!.probe()).resolves.toMatchObject({ confined: expect.any(Boolean) })
    __resetOsSandboxBridgeForTesting()
  })

  it("caches — a second call does not re-run the bootstrap", async () => {
    let runs = 0
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => void runs++,
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 1,
    }
    await ensurePluginRuntime(deps)
    await ensurePluginRuntime(deps)
    expect(runs).toBe(1)
  })

  it("widens a sandbox-only runtime once something needs every plugin (P03)", async () => {
    const calls: string[] = []
    let tools = 4
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => void calls.push("init"),
      applyDisabled: () => {},
      registerDisk: () => {},
      startRemaining: async () => {
        calls.push("rest")
        tools = 40
      },
      manifestCount: () => tools,
    }
    const narrow = ensurePluginRuntime({ ...deps, scope: "sandbox" })
    // Asked for while the first start is still running.
    const wide = ensurePluginRuntime(deps)
    await expect(narrow).resolves.toEqual({ ok: true, toolCount: 4 })
    await expect(wide).resolves.toEqual({ ok: true, toolCount: 40 })
    // Both scopes are covered now.
    await expect(ensurePluginRuntime({ ...deps, scope: "sandbox" })).resolves.toEqual({
      ok: true,
      toolCount: 40,
    })
    await ensurePluginRuntime(deps)
    expect(calls).toEqual(["init", "rest"])
  })

  it("keeps the sandbox tools when the other plugins cannot be started, and tries again", async () => {
    let attempts = 0
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      startRemaining: async () => {
        if (++attempts === 1) throw new Error("not now")
      },
      manifestCount: () => 4,
    }
    await ensurePluginRuntime({ ...deps, scope: "sandbox" })
    await expect(ensurePluginRuntime(deps)).resolves.toEqual({
      ok: false,
      toolCount: 0,
      error: "not now",
    })
    await expect(ensurePluginRuntime({ ...deps, scope: "sandbox" })).resolves.toMatchObject({
      ok: true,
    })
    await expect(ensurePluginRuntime(deps)).resolves.toMatchObject({ ok: true })
    expect(attempts).toBe(2)
  })

  it("bootstraps again for a wider caller when the narrower start failed", async () => {
    let boots = 0
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {
        if (++boots < 3) throw new Error("no store")
      },
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      startRemaining: async () => {
        throw new Error("there is no manager to widen")
      },
      manifestCount: () => 4,
    }
    const narrow = ensurePluginRuntime({ ...deps, scope: "sandbox" })
    const wide = ensurePluginRuntime(deps)
    await expect(narrow).resolves.toMatchObject({ ok: false, error: "no store" })
    await expect(wide).resolves.toMatchObject({ ok: false, error: "no store" })
    await expect(ensurePluginRuntime(deps)).resolves.toMatchObject({ ok: true })
  })

  it.each([
    ["sandbox", { builtin: false, sandboxTools: true, disk: true }],
    ["all", undefined],
  ] as const)("names the plugins a %s start may activate", async (scope, expected) => {
    jest.resetModules()
    const initializePluginManager = jest.fn(async (_config: PluginManagerConfig) => undefined)
    jest.doMock("@/lib/plugin/core/manager", () => ({ initializePluginManager }))
    try {
      const { ensurePluginRuntime: ensure } = await import("./plugin-runtime")
      await ensure({
        scope,
        installShims: () => {},
        installIndexedDb: async () => {},
        configureGuard: () => {},
        applyDisabled: () => {},
        registerDisk: () => {},
        manifestCount: () => 0,
      })
    } finally {
      jest.dontMock("@/lib/plugin/core/manager")
    }
    const inScope = initializePluginManager.mock.calls[0]![0].startupScope
    if (!expected) return expect(inScope).toBeUndefined()
    const ask = (id: string, source: "builtin" | "local") =>
      inScope!({ manifest: { id } as never, source })
    expect({
      builtin: ask("cognia-web-tools", "builtin"),
      sandboxTools: ask("cognia-sandboxed-tools", "builtin"),
      disk: ask("someone.notes", "local"),
    }).toEqual(expected)
  })

  it("waits for the default manager's storage writes on shutdown", async () => {
    jest.resetModules()
    const events: string[] = []
    let release!: () => void
    let begin!: () => void
    const started = new Promise<void>((resolve) => {
      begin = resolve
    })
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    jest.doMock("@/lib/plugin/core/manager", () => ({
      disposePluginManager: async () => {
        begin()
        await pending
        events.push("written")
      },
    }))
    try {
      const { stopPluginRuntime: stop } = await import("./plugin-runtime")
      const stopped = stop().then(() => events.push("stopped"))
      await started
      await new Promise<void>((resolve) => setImmediate(resolve))
      release()
      await stopped
      expect(events).toEqual(["written", "stopped"])
    } finally {
      release()
      jest.dontMock("@/lib/plugin/core/manager")
    }
  })

  it("bootstraps a new manager after stopPluginRuntime disposed the previous one (N18)", async () => {
    let boots = 0
    const disposed: number[] = []
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => void boots++,
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 1,
    }
    await ensurePluginRuntime(deps)
    await stopPluginRuntime(() => void disposed.push(boots))
    // A restart must not reuse the first bootstrap's success: its manager is gone.
    await expect(ensurePluginRuntime(deps)).resolves.toEqual({ ok: true, toolCount: 1 })
    expect(boots).toBe(2)
    expect(disposed).toEqual([1])
  })

  it.each([true, false])(
    "serializes restart behind shared shutdown (disposed: %s)",
    async (disposed) => {
      let boots = 0
      const deps = {
        installShims: () => {},
        installIndexedDb: async () => {},
        configureGuard: () => {},
        initManager: async () => void boots++,
        applyDisabled: () => {},
        registerDisk: () => {},
        manifestCount: () => boots,
      }
      await ensurePluginRuntime(deps)
      let finish!: () => void
      const waiting = new Promise<void>((resolve) => {
        finish = resolve
      })
      const dispose = jest.fn(async () => {
        await waiting
        if (!disposed) throw new Error("still busy")
      })
      const stopping = stopPluginRuntime(dispose)
      const otherStop = stopPluginRuntime(dispose)
      const ready = jest.fn()
      const first = ensurePluginRuntime(deps).then(ready)
      const second = ensurePluginRuntime(deps)
      await new Promise<void>((resolve) => setImmediate(resolve))
      const arrivedEarly = ready.mock.calls.length
      finish()
      const results = await Promise.allSettled([stopping, otherStop])
      await first
      await expect(second).resolves.toEqual({ ok: true, toolCount: disposed ? 2 : 1 })
      expect(arrivedEarly).toBe(0)
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(boots).toBe(disposed ? 2 : 1)
      expect(results.every(({ status }) => status === (disposed ? "fulfilled" : "rejected"))).toBe(
        true
      )
    }
  )

  it("keeps the cached bootstrap when disposal refuses, because the manager still lives", async () => {
    let boots = 0
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => void boots++,
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 1,
    }
    await ensurePluginRuntime(deps)
    await expect(
      stopPluginRuntime(() => {
        throw new Error("plugins still own runtime resources: demo")
      })
    ).rejects.toThrow("still own runtime resources")
    await ensurePluginRuntime(deps)
    expect(boots).toBe(1)
  })

  it("lets an in-flight bootstrap settle before disposing its manager", async () => {
    const order: string[] = []
    let finishBoot!: () => void
    const booted = new Promise<void>((resolve) => (finishBoot = resolve))
    const first = ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      initManager: async () => {
        await booted
        order.push("booted")
      },
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 1,
    })
    const stopped = stopPluginRuntime(() => void order.push("disposed"))
    finishBoot()
    await Promise.all([first, stopped])
    expect(order).toEqual(["booted", "disposed"])
  })

  it("degrades gracefully — a bootstrap failure resolves to ok:false, never throws", async () => {
    const result = await ensurePluginRuntime({
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {
        throw new Error("guard boom")
      },
      initManager: async () => {},
      manifestCount: () => 0,
    })
    expect(result).toEqual({ ok: false, toolCount: 0, error: "guard boom" })
  })
  it("retries a failed bootstrap instead of caching unavailable tools permanently", async () => {
    let runs = 0
    const deps = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {
        if (++runs === 1) throw new Error("temporary failure")
      },
      initManager: async () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 4,
    }
    await expect(ensurePluginRuntime(deps)).resolves.toMatchObject({ ok: false })
    await expect(ensurePluginRuntime(deps)).resolves.toEqual({ ok: true, toolCount: 4 })
    expect(runs).toBe(2)
  })

  it.each([false, true])(
    "uses native plugin services only in a supervised brain (stdio %s)",
    async (stdio) => {
      jest.resetModules()
      ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
      const initializePluginManager = jest.fn(async () => undefined)
      const frontendImporter = jest.fn()
      jest.doMock("@/lib/plugin/core/manager", () => ({ initializePluginManager }))
      jest.doMock("./node-importer", () => ({
        makeNodeFrontendImporter: () => frontendImporter,
      }))

      const fresh = await import("./plugin-runtime")
      fresh.__resetPluginRuntimeForTesting()
      const discover = jest.fn()
      jest.doMock("./host", () => ({ defaultDiscoverDiskPlugins: discover }))
      const result = await fresh.ensurePluginRuntime({
        installShims: () => {},
        installIndexedDb: async () => {},
        configureGuard: () => {},
        applyDisabled: () => {},
        manifestCount: () => 0,
        ...(stdio ? { hostTransport: "stdio" as const, externalOnly: true } : {}),
      })

      if (stdio)
        expect(initializePluginManager).toHaveBeenCalledWith(
          expect.objectContaining({ externalOnly: true })
        )
      expect(discover).not.toHaveBeenCalled()
      jest.dontMock("./host")
      expect(result.ok).toBe(true)
      expect(initializePluginManager).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeProfile: "headless",
          enablePython: !stdio,
          frontendImporter,
          nodeHostInvoker: stdio ? undefined : expect.any(Function),
          nodeHostSubscriber: stdio ? undefined : expect.any(Function),
          lifecycleStateAdapter: expect.objectContaining({
            read: expect.any(Function),
            write: expect.any(Function),
          }),
        })
      )

      delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
      jest.dontMock("@/lib/plugin/core/manager")
      jest.dontMock("./node-importer")
    }
  )

  it("admits plugins with the start's configured decision from the first bootstrap (ADR-0260)", async () => {
    jest.resetModules()
    const initializePluginManager = jest.fn(async (_config: Record<string, unknown>) => undefined)
    jest.doMock("@/lib/plugin/core/manager", () => ({ initializePluginManager }))
    const fresh = await import("./plugin-runtime")
    fresh.__resetPluginRuntimeForTesting()
    const port = {
      decision: null,
      mark: async () => {},
      finish: async () => {},
    }
    fresh.configurePluginStartupAdmission(port)
    const seams = {
      installShims: () => {},
      installIndexedDb: async () => {},
      configureGuard: () => {},
      applyDisabled: () => {},
      registerDisk: () => {},
      manifestCount: () => 0,
    }
    await expect(fresh.ensurePluginRuntime(seams)).resolves.toMatchObject({ ok: true })
    expect(initializePluginManager.mock.calls[0][0].startupAdmission).toBe(port)

    // A reset forgets it: a host that configures none admits everything.
    fresh.__resetPluginRuntimeForTesting()
    await fresh.ensurePluginRuntime(seams)
    expect(initializePluginManager.mock.calls[1][0].startupAdmission).toBeUndefined()
    jest.dontMock("@/lib/plugin/core/manager")
  })
})
