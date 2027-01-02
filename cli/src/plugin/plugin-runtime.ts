/**
 * Headless plugin runtime for the CLI.
 *
 * The desktop loads its in-tree first-party plugins (web-tools, workspace-tools,
 * screenshot, …) through `PluginManager` + the Zustand `usePluginStore`, and
 * `resolveSendOptions` builds the agent's plugin-tool manifest from that store.
 * The standalone CLI has no browser, so those subsystems crash on import (they
 * read `window`/`localStorage`/`sessionStorage` and dispatch DOM events). This
 * module installs the minimal shims, configures the trust posture for
 * first-party plugins, and bootstraps the real `PluginManager` (browser profile)
 * so the SAME `buildPluginToolsManifest` the desktop uses sees the in-tree
 * plugins — no reimplementation.
 *
 * Trust posture (CLI-specific, legitimate): in-tree plugins are compiled into
 * the binary (not user-installed), so signature enforcement is disabled; and the
 * SDK permission gate is the CLI's real consent layer, so the renderer-only
 * plugin consent broker is bypassed via the guard's silent-grant posture. Both
 * mirror documented host options (`signatureRequired:false`,
 * `confirmDangerousByDefault:false`).
 *
 * Everything is wrapped so a bootstrap failure degrades gracefully — the chat
 * keeps working, the agent just sees no plugin tools.
 */
import os from "node:os"
import type { Connection, connectWorkflowWorkspace } from "./workflow-transport"

import { createLogger } from "@cognia/logging"
import { APP_VERSION } from "@/lib/app-version"
import { isHeadlessHost } from "@/lib/platform/detect"
import type { StartupAdmissionPort } from "@/lib/plugin/core/startup-admission"
import { setHostAuthBackend } from "@/lib/plugin/auth/connection-credentials"
import {
  releaseAuthProviderOwnership,
  setAuthProviderOwnershipStore,
} from "@/lib/plugin/auth/auth-provider-registry"
import { withProjectedLifecycle } from "@/lib/plugin/core/lifecycle-state"
import { setFrontendTrustStore } from "@/lib/plugin/core/plugins-policy-storage"

import { installFakeIndexedDb } from "../db/bootstrap"
import { resolveHome } from "../config/load"
import { pluginDiscoveryRoots } from "./discover-plugins"
import { createCliAuthSecretStore } from "./auth-secret-store"
import { createCliFileLock } from "./file-lock"
import {
  createCliAuthProviderOwnershipStore,
  createCliFrontendTrustStore,
  createCliPluginLifecycleStateAdapter,
  readDisabledPlugins,
} from "./plugin-state"

export { pluginDiscoveryRoots }

export function disabledDiskPlugins(): Set<string> {
  return readDisabledPlugins(resolveHome(process.env, os.homedir()))
}

/** Minimal slice of the plugin-runtime store the disabled-set reconciler needs. */
interface PluginStatusStore {
  plugins: Record<string, { status: string }>
}

interface PluginIntentManager {
  setPluginIntent(
    pluginId: string,
    intent: "auto" | "enabled" | "disabled",
    reason?: string
  ): Promise<void>
}

export async function applyDisabledPluginsToManager(
  disabledIds: Set<string>,
  manager: PluginIntentManager,
  store: PluginStatusStore
): Promise<void> {
  for (const pluginId of [...disabledIds].sort()) {
    if (!store.plugins[pluginId]) continue
    await manager.setPluginIntent(pluginId, "disabled", "cli-state-restore")
  }
}

/** A Map-backed `Storage` for the localStorage / sessionStorage shims. */
function makeStorage(): Storage {
  const map = new Map<string, string>()
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size
    },
  } as Storage
}

function installStorageShim(g: Record<string, unknown>, key: "localStorage" | "sessionStorage") {
  const descriptor = Object.getOwnPropertyDescriptor(g, key)
  if (descriptor && "value" in descriptor && descriptor.value) {
    return
  }

  // Node 26 exposes localStorage through a warning-producing accessor unless
  // --localstorage-file is set. Inspecting the descriptor avoids invoking that
  // getter; defineProperty replaces the configurable accessor atomically.
  Object.defineProperty(g, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: makeStorage(),
  })
}

const PLUGIN_POLICY_KEY = "cognia.plugins.policy"

/**
 * Install the browser globals the plugin subsystem reads, and seed the plugin
 * policy so first-party plugins load without a signature. Idempotent and
 * non-clobbering (a real jsdom/browser env is left untouched). Exposed for tests.
 */
export function installPluginRuntimeShims(
  g: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): void {
  installStorageShim(g, "localStorage")
  installStorageShim(g, "sessionStorage")
  const home = resolveHome(process.env, os.homedir())
  setAuthProviderOwnershipStore(createCliAuthProviderOwnershipStore(home))
  // A server restarts on its own, so its grants outlive the process.
  if (isHeadlessHost()) setFrontendTrustStore(createCliFrontendTrustStore(home))
  setHostAuthBackend({
    storeFor: (namespace) => createCliAuthSecretStore(home, namespace),
    lock: createCliFileLock(home),
  })
  if (typeof g.CustomEvent !== "function") {
    g.CustomEvent = class {
      type: string
      detail: unknown
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type
        this.detail = init?.detail
      }
    }
  }
  // Plugin store + manager dispatch DOM events / use EventTarget methods. The
  // CLI has no consumers, so no-ops are correct (consent is handled by the SDK
  // gate, not these events).
  if (typeof g.dispatchEvent !== "function") g.dispatchEvent = () => true
  if (typeof g.addEventListener !== "function") g.addEventListener = () => {}
  if (typeof g.removeEventListener !== "function") g.removeEventListener = () => {}
  // Seed the plugin policy: in-tree plugins are trusted-by-construction.
  const ls = g.localStorage as Storage
  if (!ls.getItem(PLUGIN_POLICY_KEY)) {
    ls.setItem(PLUGIN_POLICY_KEY, JSON.stringify({ signatureRequired: false, autoUpdate: false }))
  }
}

export interface PluginRuntimeResult {
  detachWorkflowChannel?: () => void
  workflowWorkspace?: Awaited<ReturnType<typeof connectWorkflowWorkspace>>
  ok: boolean
  /** Number of plugin-tool manifest entries available after bootstrap. */
  toolCount: number
  /** Failure reason when `ok` is false. */
  error?: string
  /**
   * Why the workflow-workspace profiles (`workflow-workspaces.json`) were not
   * loaded, when the runtime itself started fine. No workflow choices are
   * offered then; plugin tools are unaffected.
   */
  workflowCatalogError?: string
}

/**
 * How much of the plugin runtime a caller needs.
 *
 * - `all`: the first-party plugins and their tools (`--plugin-tools`).
 * - `sandbox`: only the plugin behind the `sandbox_*` tools. Sandboxing is on
 *   by default, so this is what an ordinary turn asks for.
 *
 * Plugins the user installed or enabled load either way. A later `all` starts
 * what an earlier `sandbox` left out.
 */
export type PluginRuntimeScope = "sandbox" | "all"

const SANDBOX_TOOLS_PLUGIN_ID = "cognia-sandboxed-tools"

/** Injectable seams (tests). Defaults wire the real desktop modules. */
export interface PluginRuntimeDeps {
  /** Defaults to `all`. */
  scope?: PluginRuntimeScope
  workflowChannel?: import("./workflow-channel").WorkflowChannel
  /** A dedicated, already spawned local renderer. Never share its channel with an agent. */
  workflowRenderer?: Omit<import("./workflow-channel").WorkflowChannel, "port"> & {
    peer: import("@/lib/task-workspace/workflow-channel").WorkflowIpcPeer
  }
  workflowReviewer?: import("./workflow-review").WorkspaceReviewer
  /** Trusted caller only. A live lease is never cached with the shared manager. */
  workflowWorkspace?: { pluginId: string; connection: Connection }
  /** Standalone stdio has a sidecar but no native plugin service. */
  hostTransport?: "stdio"
  externalOnly?: boolean
  installShims?: (g?: Record<string, unknown>) => void
  installIndexedDb?: () => Promise<void>
  configureGuard?: () => void | Promise<void>
  initManager?: () => Promise<void>
  /** Start the plugins a `sandbox` bootstrap left out. */
  startRemaining?: () => Promise<void>
  /** Reconcile the loaded plugins against the CLI `/plugin disable` overlay.
   * Defaults to reading `~/.cognia/plugin-state.json` and flipping the runtime
   * store. Injected in tests. */
  applyDisabled?: () => void | Promise<void>
  /** Register disk plugins (`~/.cognia/plugins/<id>`) into the manager and
   * load+enable the supported, non-disabled ones. Defaults to the real host
   * wiring. Injected in tests. */
  registerDisk?: () => void | Promise<void>
  /** Register the repo's in-tree `plugins/<id>` as live dev plugins (only when
   * {@link devPluginsDir} resolves). Defaults to the real host wiring + repo
   * discovery. Injected in tests. */
  registerDev?: () => void | Promise<void>
  /** Resolved repo `plugins/` directory to load as dev plugins. Absent ⇒ skip. */
  devPluginsDir?: string
  /** Registers the host's OS-tier sandbox executor. Injected in tests. */
  installOsSandbox?: () => void | Promise<void>
  manifestCount?: () => number | Promise<number>
  /** Load `~/.cognia/workflow-workspaces.json`. Defaults to the real catalog. Injected in tests. */
  loadWorkflowCatalog?: typeof import("./workflow-catalog").loadWorkflowCatalog
  /** This start's admission port (ADR-0260); defaults to the configured one. */
  startupAdmission?: StartupAdmissionPort
}

let cached: Promise<PluginRuntimeResult> | null = null
let stopping: Promise<void> | null = null
/** What {@link cached} covers. Meaningless while nothing is cached. */
let cachedScope: PluginRuntimeScope = "all"
let lifetime = new AbortController()
let configuredStartupAdmission: StartupAdmissionPort | undefined

/**
 * Hand the plugin manager this start's startup admission (ADR-0260): the
 * decision `cognia-server` claimed for a supervised Brain. Set before the
 * first bootstrap, so every caller of {@link ensurePluginRuntime} (the
 * runtime adapter, a chat that arrives first) admits plugins with it. A host
 * that never sets one admits everything.
 */
export function configurePluginStartupAdmission(port: StartupAdmissionPort | undefined): void {
  configuredStartupAdmission = port
}
let stopObservingUninstalls: (() => void) | null = null

/**
 * Register the CLI's OS-tier sandbox executor with the shared bridge.
 *
 * Registered even when the helper binary is missing: the executor then refuses
 * with the reason and the remedy, which is the same fail-closed outcome as
 * registering nothing but says why. Dynamic import so the Node-only spawn path
 * never enters a bundle that does not run it.
 */
async function installOsSandboxExecutor(): Promise<void> {
  const [{ setOsSandboxExec }, { createNodeOsSandboxExecutor }] = await Promise.all([
    import("@/lib/sandbox/os-exec-bridge"),
    import("../runtime/sandbox/os-sandbox-exec"),
  ])
  setOsSandboxExec(createNodeOsSandboxExecutor())
}

async function countPluginTools(deps: PluginRuntimeDeps): Promise<number> {
  if (deps.manifestCount) return deps.manifestCount()
  const { buildPluginToolsManifest } = await import("@/lib/plugin/bridge/sidecar-tools-bridge")
  return buildPluginToolsManifest({}).length
}

/** Widen a running `sandbox` runtime to every startup plugin. */
async function startRemainingPlugins(
  running: PluginRuntimeResult,
  deps: PluginRuntimeDeps
): Promise<PluginRuntimeResult> {
  try {
    if (deps.startRemaining) await deps.startRemaining()
    else {
      const { getPluginManager } = await import("@/lib/plugin/core/manager")
      await getPluginManager().startRemainingPlugins()
    }
    return { ...running, toolCount: await countPluginTools(deps) }
  } catch (err) {
    return { ok: false, toolCount: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

async function bootstrap(deps: PluginRuntimeDeps): Promise<PluginRuntimeResult> {
  try {
    ;(deps.installShims ?? installPluginRuntimeShims)()
    await (deps.installIndexedDb ?? installFakeIndexedDb)()

    // The OS sandbox tier has to exist before the first `sandbox_*` tool call.
    // `transport.call("sandbox_exec")` is a Tauri `invoke` and this host has no
    // Tauri, so without a registered executor the tier is simply absent while
    // the session ceiling still clamps every request against a policy nothing
    // enforces. This is the choke point every rail already passes through
    // before it can dispatch a plugin tool, which is what the sandboxed tools
    // are.
    await (deps.installOsSandbox ?? installOsSandboxExecutor)()

    const configureGuard =
      deps.configureGuard ??
      (async () => {
        // Silent-grant posture so plugin permissions don't fire the renderer
        // consent broker (the SDK gate is the CLI's consent layer). Must run
        // before the manager registers plugins. ESM dynamic import (not
        // `require`, which is undefined under tsx/ESM and resolves to a DISTINCT
        // module instance under the esbuild bundle — the latter split the plugin
        // store so the manifest read an empty copy and surfaced zero tools).
        const { getPermissionGuard } = await import("@/lib/plugin/security/permission-guard")
        getPermissionGuard({ confirmDangerousByDefault: false })
      })
    await configureGuard()

    const initManager =
      deps.initManager ??
      (async () => {
        const { initializePluginManager } = await import("@/lib/plugin/core/manager")
        const { makeNodeFrontendImporter } = await import("./node-importer")
        const { makeNodeBuiltinAssetFetcher } = await import("./builtin-asset-fetcher")
        const home = resolveHome(process.env, os.homedir())
        const headless = isHeadlessHost()
        const hasNativeService = headless && deps.hostTransport !== "stdio"
        const nodeHostInvoker = hasNativeService
          ? async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
              const { transport } = await import("@/lib/tauri")
              return transport.call<T>(command, args)
            }
          : undefined
        const nodeHostSubscriber = hasNativeService
          ? async <T>(event: string, handler: (payload: T) => void): Promise<() => void> => {
              // Importing from the same CLI bundle module as nodeHostInvoker
              // keeps calls and subscriptions on the transport instance that
              // serve-command configured after the bridge handshake.
              const { transport } = await import("@/lib/tauri")
              return transport.subscribe<T>(event, handler)
            }
          : undefined
        await initializePluginManager({
          pluginDirectory: "",
          runtimeProfile: headless ? "headless" : "browser",
          externalOnly: deps.externalOnly,
          // The supervised brain owns the host-neutral Python subprocess
          // registry through its service transport. A standalone CLI has no
          // companion service, so it keeps the established browser-only path.
          enablePython: hasNativeService,
          // Read installed bundles from disk and bind their externals to the
          // same SDK / React instances that the host manager uses.
          frontendImporter: makeNodeFrontendImporter(),
          // The five generated built-ins ship as chunks addressed by a
          // root-relative URL; Node's fetch cannot parse one, so without this
          // reader each of them fails to enable with `Failed to parse URL`.
          builtinAssetFetcher: makeNodeBuiltinAssetFetcher(),
          nodeHostInvoker,
          nodeHostSubscriber,
          startupAdmission: deps.startupAdmission ?? configuredStartupAdmission,
          ...(deps.scope === "sandbox"
            ? {
                startupScope: (plugin) =>
                  plugin.source !== "builtin" || plugin.manifest.id === SANDBOX_TOOLS_PLUGIN_ID,
              }
            : {}),
          lifecycleStateAdapter: headless
            ? withProjectedLifecycle(
                createCliPluginLifecycleStateAdapter(home),
                async (pluginId, lifecycle) => {
                  const { updatePlugin } = await import("@/lib/db/plugins")
                  await updatePlugin(pluginId, { lifecycle })
                }
              )
            : createCliPluginLifecycleStateAdapter(home),
          hostVersion: APP_VERSION,
          lifecycleFeatures: {
            ledgerV2: true,
            runtimeServices: true,
            scopedRealms: true,
          },
        })
        // Native/external uninstalls bypass PluginManager.uninstallPlugin but
        // remove the store projection and emit this terminal lifecycle event.
        const { usePluginStore } = await import("@/stores/plugin-runtime")
        stopObservingUninstalls?.()
        stopObservingUninstalls = usePluginStore
          .getState()
          .addEventListener("plugin:uninstalled", (event) => {
            if (event.type === "plugin:uninstalled") releaseAuthProviderOwnership(event.pluginId)
          })
      })
    await initManager()

    // Honor the CLI's `/plugin disable` overlay against the just-loaded plugins.
    // Best-effort: failing to read the file or reach the store must never break
    // chat — the agent just sees the un-filtered tool set.
    const applyDisabled =
      deps.applyDisabled ??
      (async () => {
        const home = resolveHome(process.env, os.homedir())
        const disabled = readDisabledPlugins(home)
        const { getPluginManager } = await import("@/lib/plugin/core/manager")
        const { usePluginStore } = await import("@/stores/plugin-runtime")
        await applyDisabledPluginsToManager(
          disabled,
          getPluginManager(),
          usePluginStore.getState() as PluginStatusStore
        )
      })
    try {
      await applyDisabled()
    } catch {
      // ignore — disabled-set reconciliation is non-critical
    }

    // Register disk plugins (`~/.cognia/plugins/<id>`) onto the same manager so
    // their tools reach the model and lifecycle (enable/disable/reload/uninstall)
    // is real. Best-effort: a failure leaves the builtins-only tool set intact.
    const registerDisk =
      deps.registerDisk ??
      (async () => {
        const home = resolveHome(process.env, os.homedir())
        // The supervised adapter registers the entire mixed-runtime graph in one pass.
        if (isHeadlessHost()) return
        const roots = pluginDiscoveryRoots(process.env, process.cwd(), home)
        const disabled = disabledDiskPlugins()
        const { getPluginManager } = await import("@/lib/plugin/core/manager")
        const { usePluginStore } = await import("@/stores/plugin-runtime")
        const { makeHostManager } = await import("./host-manager")
        const { registerDiskPlugins, defaultDiscoverDiskPlugins } = await import("./host")
        const { recoverInterruptedInstalls } = await import("./install-swap")
        const notify = (message: string) => console.warn(`[plugin-runtime] ${message}`)
        const manager = makeHostManager({
          manager: getPluginManager() as never,
          getPlugins: () =>
            usePluginStore.getState().plugins as unknown as Record<
              string,
              {
                manifest: import("@cognia/plugin-contract/types/plugin/index").PluginManifest
                path: string
                status: string
              }
            >,
        })
        await registerDiskPlugins({
          manager,
          discover: async () => {
            await recoverInterruptedInstalls(home, notify)
            return defaultDiscoverDiskPlugins(roots)
          },
          disabled,
          notify,
        })
      })
    try {
      await registerDisk()
    } catch {
      // ignore — disk-plugin registration is non-critical
    }

    // Register the repo's in-tree `plugins/<id>` as live dev plugins (dev mode).
    // Supplements the compiled-in builtins: ids already in the store are skipped
    // so re-registering them doesn't fail. Best-effort, like disk registration.
    const devPluginsDir = deps.devPluginsDir
    const registerDev =
      deps.registerDev ??
      (devPluginsDir
        ? async () => {
            const home = resolveHome(process.env, os.homedir())
            const disabled = readDisabledPlugins(home)
            const { getPluginManager } = await import("@/lib/plugin/core/manager")
            const { usePluginStore } = await import("@/stores/plugin-runtime")
            const { makeHostManager } = await import("./host-manager")
            const { registerDiskPlugins } = await import("./host")
            const { discoverDevPlugins } = await import("./dev-plugins")
            const getPlugins = () =>
              usePluginStore.getState().plugins as unknown as Record<
                string,
                {
                  manifest: import("@cognia/plugin-contract/types/plugin/index").PluginManifest
                  path: string
                  status: string
                }
              >
            const manager = makeHostManager({ manager: getPluginManager() as never, getPlugins })
            const skipIds = new Set(Object.keys(getPlugins()))
            await registerDiskPlugins({
              manager,
              discover: () => discoverDevPlugins(devPluginsDir, skipIds),
              disabled,
              notify: () => {},
            })
          }
        : () => {})
    try {
      await registerDev()
    } catch {
      // ignore — dev-plugin registration is non-critical
    }

    const toolCount = await countPluginTools(deps)
    // The workflow-workspace profiles are one optional feature of the runtime:
    // an unreadable or malformed `workflow-workspaces.json` offers no workflow
    // choices and says why, but never takes every plugin tool down with it.
    let workflowCatalogError: string | undefined
    try {
      const loadCatalog =
        deps.loadWorkflowCatalog ?? (await import("./workflow-catalog")).loadWorkflowCatalog
      await loadCatalog(
        resolveHome(process.env, os.homedir()),
        lifetime.signal,
        deps.workflowReviewer
      )
    } catch (error) {
      workflowCatalogError = error instanceof Error ? error.message : String(error)
      createLogger("cli.plugin-runtime").warn("Workflow workspace profiles were not loaded", {
        error: workflowCatalogError,
      })
    }
    return { ok: true, toolCount, ...(workflowCatalogError ? { workflowCatalogError } : {}) }
  } catch (err) {
    return { ok: false, toolCount: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Bootstrap the in-tree plugin runtime once (cached). Never throws — returns a
 * result describing success + tool count, or the failure reason. Safe to call on
 * every session; successful initialization is reused, failures can be retried.
 */
export function ensurePluginRuntime(deps: PluginRuntimeDeps = {}): Promise<PluginRuntimeResult> {
  if (stopping) {
    const resume = () => ensurePluginRuntime(deps)
    return stopping.then(resume, resume)
  }
  if (deps.workflowRenderer) {
    const {
      workflowRenderer: { peer, ...binding },
      ...options
    } = deps
    return import("@/lib/task-workspace/workflow-channel").then(({ workflowIpcPort }) =>
      ensurePluginRuntime({
        ...options,
        workflowChannel: { ...binding, port: workflowIpcPort(peer) },
      })
    )
  }
  if (deps.workflowChannel) {
    const { workflowChannel, ...options } = deps
    const signal = lifetime.signal
    return ensurePluginRuntime(options).then(async (runtime) => {
      if (!runtime.ok) return runtime
      try {
        const { bindWorkflowChannel } = await import("./workflow-channel")
        return {
          ...runtime,
          detachWorkflowChannel: await bindWorkflowChannel(workflowChannel, signal),
        }
      } catch (error) {
        const { WorkspaceRecoveryError } = await import("./workflow-journal")
        return {
          ok: false,
          toolCount: 0,
          error:
            error instanceof WorkspaceRecoveryError
              ? error.message
              : "Workspace channel unavailable",
        }
      }
    })
  }
  if (deps.workflowWorkspace) {
    const { workflowWorkspace, ...bootstrapDeps } = deps
    const { pluginId, connection } = workflowWorkspace
    const signal = AbortSignal.any([lifetime.signal, connection.signal])
    return ensurePluginRuntime(bootstrapDeps).then(async (runtime) => {
      if (!runtime.ok) return runtime
      try {
        const { connectWorkflowWorkspace } = await import("./workflow-transport")
        const workflowWorkspace = await connectWorkflowWorkspace(pluginId, {
          ...connection,
          signal,
        })
        return { ...runtime, workflowWorkspace }
      } catch (error) {
        const { WorkspaceRecoveryError } = await import("./workflow-journal")
        return {
          ok: false,
          toolCount: 0,
          error:
            error instanceof WorkspaceRecoveryError
              ? error.message
              : "Remote workflow admission failed",
        }
      }
    })
  }
  const scope = deps.scope ?? "all"
  if (!cached || (scope === "all" && cachedScope === "sandbox")) {
    const narrower = cached
    const start = async (): Promise<PluginRuntimeResult> => {
      const running = await narrower
      const result = running?.ok
        ? await startRemainingPlugins(running, deps)
        : await bootstrap(deps)
      if (!result.ok && cached === pending) {
        // A failure can be retried. What ran before a failed widening still runs.
        cached = running?.ok ? narrower : null
        cachedScope = "sandbox"
      }
      return result
    }
    const pending: Promise<PluginRuntimeResult> = start()
    cached = pending
    cachedScope = scope
  }
  return cached
}

async function disposeDefaultManager(): Promise<void> {
  const { disposePluginManager } = await import("@/lib/plugin/core/manager")
  await disposePluginManager()
}

/**
 * Tear the bootstrapped runtime down: dispose the PluginManager, then forget
 * the cached bootstrap so the next {@link ensurePluginRuntime} builds a new
 * manager and restores its plugins. Without the second half a restart reused
 * the first bootstrap's success while no manager existed any more.
 *
 * The caller unloads its plugins first: the manager refuses to dispose while
 * any of them still owns runtime resources. When disposal throws, the manager
 * is still alive, so the cache keeps describing it.
 */
export function stopPluginRuntime(
  dispose: () => void | Promise<void> = disposeDefaultManager
): Promise<void> {
  if (stopping) return stopping
  const pending = cached
  stopping = Promise.resolve(pending)
    .then(() => dispose())
    .then(() => {
      lifetime.abort()
      lifetime = new AbortController()
      cached = null
      stopObservingUninstalls?.()
      stopObservingUninstalls = null
    })
    .finally(() => {
      stopping = null
    })
  return stopping
}

/** Test-only: forget the cached bootstrap so the next call re-runs. */
export function __resetPluginRuntimeForTesting(): void {
  lifetime.abort()
  lifetime = new AbortController()
  cached = null
  configuredStartupAdmission = undefined
  stopObservingUninstalls?.()
  stopObservingUninstalls = null
  setAuthProviderOwnershipStore(null)
  setFrontendTrustStore(null)
  setHostAuthBackend(null)
}
