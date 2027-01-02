/**
 * @jest-environment node
 *
 * Integration test: the REAL headless plugin bootstrap. Boots the actual
 * `PluginManager` + `usePluginStore` (no mocks) the way the CLI session-runner
 * does, and asserts the in-tree first-party plugins load, contribute a tools
 * manifest, and that a tool resolves + executes through the live registry
 * without stalling on the consent broker. Isolated in its own file so the global
 * plugin-manager singleton it creates does not leak into other suites.
 */
import {
  ensurePluginRuntime,
  __resetPluginRuntimeForTesting,
  installPluginRuntimeShims,
} from "./plugin-runtime"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-plugin-runtime-"))
const previousCogniaHome = process.env.COGNIA_HOME

describe("plugin runtime (real bootstrap)", () => {
  beforeEach(() => {
    process.env.COGNIA_HOME = testHome
    __resetPluginRuntimeForTesting()
  })

  // Some in-tree plugins (scheduler, share-watch) start background timers on
  // activation. Disable every enabled plugin so the worker can exit cleanly.
  afterAll(async () => {
    try {
      const { getPluginManager } = await import("@/lib/plugin/core/manager")
      const { usePluginStore } = await import("@/stores/plugin-runtime")
      const manager = getPluginManager()
      for (const [id, p] of Object.entries(usePluginStore.getState().plugins)) {
        if ((p as { status?: string }).status === "enabled") {
          await manager.disablePlugin(id, "test-teardown").catch(() => {})
        }
      }
    } catch {
      // best-effort
    }
    __resetPluginRuntimeForTesting()
    if (previousCogniaHome === undefined) delete process.env.COGNIA_HOME
    else process.env.COGNIA_HOME = previousCogniaHome
    fs.rmSync(testHome, { recursive: true, force: true })
  })

  it("loads in-tree plugins, builds a tools manifest, and resolves a tool handler", async () => {
    const result = await ensurePluginRuntime()
    expect(result.ok).toBe(true)
    // web-tools (2) + clipboard / eval / documents / … — comfortably > 5.
    expect(result.toolCount).toBeGreaterThan(5)

    const { buildPluginToolsManifest } = await import("@/lib/plugin/bridge/sidecar-tools-bridge")
    const names = buildPluginToolsManifest({}).map((m) => m.name)
    // cognia-web-tools works headless (it uses fetch, not Tauri), so its own
    // tools must be present for the CLI agent to reach the web.
    expect(names).toContain("web_download")
    expect(names).toContain("web_research")
    // `web_fetch` is the HOST's promoted tool, which the plugin calls through
    // `ctx.agent.invokeTool` rather than re-registering. Asserting it in the
    // PLUGIN manifest made this suite fail the moment the plugin stopped
    // shadowing it, while proving nothing about whether the agent can fetch.
    expect(names).not.toContain("web_fetch")

    // The execution path: the tool resolves in the live registry (so
    // handlePluginToolExec → invokePluginTool can run it) without a consent stall.
    const { resolvePluginToolByName, invokePluginTool } =
      await import("@/lib/plugin/core/invoke-plugin-tool")
    // workspace-tools is desktop-only (its tools read the project through the
    // desktop filesystem) and is correctly not loaded here; a read-only tool
    // with no approval gate exercises the same execution path.
    const resolved = await resolvePluginToolByName("clipboard_history_list")
    expect(resolved?.pluginId).toBe("cognia-clipboard-history")

    // A session-scoped invocation resolves its sandbox placement from the
    // runtime registry, and refuses outright when the session has none. The
    // CLI binds the host/local placement at session start
    // (`cli/src/agent/rpc/runtime-service.ts`), so bind it the same way here
    // rather than invoking through a session the product would reject.
    const { sandboxSessionRuntime } = await import("@/lib/sandbox/session-runtime")
    const { DEFAULT_SANDBOX_SESSION_BINDING } = await import("@/lib/sandbox/binding")
    await sandboxSessionRuntime.bindSession({
      sessionId: "it",
      binding: DEFAULT_SANDBOX_SESSION_BINDING,
      policy: null,
      confine: null,
      sandboxEnabled: true,
      computerUseEnabled: true,
    })
    const exec = await Promise.race([
      invokePluginTool(
        resolved!.pluginId,
        "clipboard_history_list",
        {},
        {
          sessionId: "it",
          reason: "integration-test",
        }
      ).then(() => "executed"),
      new Promise<string>((r) => setTimeout(() => r("stalled"), 5000)),
    ])
    // It executes (returns) rather than stalling on the consent gate; the tool's
    // own result may be an error on this host, which is fine — we assert no stall.
    expect(exec).toBe("executed")
  }, 30000)

  it("releases durable ownership when the external uninstall flow removes a plugin", async () => {
    expect((await ensurePluginRuntime()).ok).toBe(true)
    const { usePluginStore } = await import("@/stores/plugin-runtime")
    const { createNodePluginRuntimeAdapter } = await import("../serve/plugin-runtime-adapter")
    const { __resetAuthRegistryForTesting, getProvider, registerAuthenticationProvider } =
      await import("@/lib/plugin/auth/auth-provider-registry")
    const manifest = {
      id: "external-auth-owner",
      name: "External auth owner",
      version: "1.0.0",
      description: "External uninstall fixture",
      type: "frontend" as const,
      main: "index.js",
      capabilities: [],
      permissions: [],
    }
    usePluginStore
      .getState()
      .discoverPlugin(manifest, "local", path.join(testHome, "plugins", manifest.id))
    const provider = {
      id: "external-auth-provider",
      label: "External auth provider",
      pluginId: manifest.id,
      getSessions: async () => [],
      createSession: async () => {
        throw new Error("No interactive session in this fixture")
      },
      removeSession: async () => {},
    }
    try {
      registerAuthenticationProvider(provider)
      expect(() => registerAuthenticationProvider({ ...provider, pluginId: "squatter" })).toThrow(
        /owned by another plugin/
      )

      const unloadPlugin = jest.fn(async () => {})
      const adapter = createNodePluginRuntimeAdapter({
        manager: async () => ({
          registerDiskPlugin: async () => {},
          assertPluginRecorded: async () => {},
          getPlugin: () => undefined,
          getPluginLifecycleState: async () => ({ intent: "auto" }),
          setRestartRequired: async () => {},
          loadPlugin: async () => {},
          enablePlugin: async () => {},
          disablePlugin: async () => {},
          suspendPlugin: async () => {},
          unloadPlugin,
          reservePluginRuntimeGraph: () => ({ release: () => {} }) as never,
          releasePluginRuntimeGraph: () => undefined,
          withPluginPackageMutation: async (_id, operation) => operation(),
        }),
      })
      await adapter.reconcile({ action: "uninstalled", pluginId: manifest.id })
      expect(unloadPlugin).toHaveBeenCalledWith(manifest.id)
      expect(usePluginStore.getState().plugins[manifest.id]).toBeUndefined()
      expect(getProvider(provider.id)).toBeUndefined()

      // Restart the ownership backing to prove release reached disk too.
      __resetPluginRuntimeForTesting()
      installPluginRuntimeShims({})
      expect(() =>
        registerAuthenticationProvider({ ...provider, pluginId: "squatter" })
      ).not.toThrow()
    } finally {
      __resetAuthRegistryForTesting()
    }
  }, 30000)

  it("restarting only the headless plugin runtime boots a new manager and restores its tools (N18)", async () => {
    const { getPluginManager } = await import("@/lib/plugin/core/manager")
    const { buildPluginToolsManifest } = await import("@/lib/plugin/bridge/sidecar-tools-bridge")
    const { createNodePluginRuntimeAdapter } = await import("../serve/plugin-runtime-adapter")
    // No native packages on disk: the restart path under test is the shared
    // bootstrap the adapter starts and stops, not native reconciliation.
    const adapter = createNodePluginRuntimeAdapter({ discover: async () => [] })

    await adapter.start()
    const first = getPluginManager()
    expect(first.isInitialized()).toBe(true)
    expect(buildPluginToolsManifest({}).map((m) => m.name)).toContain("web_research")

    if (!adapter.stop) throw new Error("the Node plugin runtime adapter must be stoppable")
    await adapter.stop()
    expect(() => getPluginManager()).toThrow(/not initialized/)

    await adapter.start()
    const second = getPluginManager()
    expect(second).not.toBe(first)
    expect(second.isInitialized()).toBe(true)
    expect(buildPluginToolsManifest({}).map((m) => m.name)).toContain("web_research")
  }, 60000)
})
