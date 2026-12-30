/**
 * Plugin Loader - Handles loading plugin modules dynamically
 */

import { detectPlatform, isTauri } from "@/lib/platform/detect"
import type {
  Plugin,
  PluginContext,
  PluginDefinition,
  PluginManifest,
  PluginPermission,
} from "@cognia/plugin-contract/types/plugin/index"
import { TimeoutError, withTimeout } from "@cognia/primitives"
import { recordSilentFailure } from "../contracts/diagnostics-store"
import {
  getBrowserBuiltinRegistryEntry,
  type BrowserBuiltinAsset,
} from "./browser-builtin-registry"
import { fetchAndVerifyBrowserBuiltinAsset } from "./browser-builtin-assets"
import { getWasmRuntimeGeneration, loadWasmDefinition, unloadWasmPlugin } from "./wasm-loader"
import {
  getVscodeRuntimeGeneration,
  loadVscodeDefinition,
  unloadVscodeExtension,
} from "./vscode-loader"
import {
  deriveScopeFromManifest,
  launchPluginJs,
  type LaunchPluginJsResult,
  type PluginJsHostInvoker,
  type PluginJsHostSubscriber,
} from "../launcher/launchPluginJs"
import { subscribePluginHostState } from "../launcher/host-state"
import { resolvePluginPath, normalizePluginRelativePath } from "./plugin-path"
import { effectivePluginNetworkAccess } from "./plugin-user-overrides"
import {
  primeSharedModules,
  primeSharedModulesFor,
  sharedModulesReferencedBy,
  type PluginChunkLoader,
} from "./shared-modules"
import { evaluatePluginBundleAsync, PluginEvaluationError } from "./evaluate-plugin-bundle"
export { PluginEvaluationError } from "./evaluate-plugin-bundle"
import { persistRuntimeStubWarning, RUNTIME_STUB_WARNINGS } from "./runtime-stub-warning"

/**
 * Per-runtime teardown budget. WASM / VSCode unload calls cross an IPC
 * boundary and can stall under host pressure; 5s is enough for clean
 * paths while keeping a hung teardown from blocking
 * `disablePlugin` / `uninstallPlugin` indefinitely. On expiry the
 * runtime call is left running in the background, the failure is
 * recorded via `recordSilentFailure`, and the plugin is marked dirty
 * via `dirtyTeardowns` so a subsequent `load()` can react.
 */
export const DEFAULT_TEARDOWN_TIMEOUT_MS = 5_000

// =============================================================================
// Types
// =============================================================================

interface LoadedModule {
  definition: PluginDefinition
  exports: Record<string, unknown>
  runtimeGeneration?: string
  /** False only for VS Code contributions that never needed a native runtime. */
  requiresRuntimeTeardown?: boolean
}

/**
 * Reason a plugin's previous teardown did not finish cleanly. Stored
 * per-pluginId so the manager (or a future re-load policy) can decide
 * whether to refuse, force-clean, or proceed.
 */
export type DirtyTeardownReason = "timeout" | "error"

export interface DirtyTeardownRecord {
  reason: DirtyTeardownReason
  /** Manifest type the previous unload targeted (wasm / vscode-extension). */
  manifestType: string
  /** Wall-clock ms when the dirty event was recorded. */
  at: number
  /** Original error message, when one was thrown / produced. */
  message: string
  /** Opaque isolated-runtime generation that cleanup is allowed to remove. */
  runtimeGeneration?: string
}

/** A frontend plugin that runs in its own Node process rather than the webview. */
export function isNodeTargetFrontend(manifest: PluginManifest): boolean {
  return Boolean(
    manifest.engines?.node || manifest.runtimeCompatibility?.tauri?.entrypoint === "node"
  )
}

function resolveRuntimeEntry(pluginPath: string, entry: string | undefined): string {
  if (!entry?.trim()) {
    throw new Error("Node-target frontend plugin missing 'main' entry point")
  }
  return resolvePluginPath(pluginPath, entry)
}

/**
 * The entry for this runtime. A plugin whose screen code cannot be imported
 * without a page gives a Host without one its own, through
 * `runtimeCompatibility.headless.entrypoint`.
 */
function selectRuntimeEntry(manifest: PluginManifest): string | undefined {
  const platform = detectPlatform()
  const runtime = platform === "web" ? "browser" : platform
  const override = manifest.runtimeCompatibility?.[runtime]?.entrypoint
  return override && override !== "node" ? override : manifest.main
}

/**
 * Whether a contribution's entry is the module that activates here. One that
 * names `main` means that module on every runtime, also where the runtime's own
 * entry replaces `main`.
 */
function isRunningEntry(manifest: PluginManifest, relativeEntry: string): boolean {
  const entry = normalizePluginRelativePath(relativeEntry)
  return [manifest.main, selectRuntimeEntry(manifest)].some(
    (candidate) => candidate && normalizePluginRelativePath(candidate) === entry
  )
}

/** The compiled, hash-pinned file behind one entry of a built-in. */
function builtinEntryAsset(
  asset: BrowserBuiltinAsset | undefined,
  manifest: PluginManifest,
  relativeEntry: string
): BrowserBuiltinAsset {
  const entry = normalizePluginRelativePath(relativeEntry)
  if (asset && manifest.main && entry === normalizePluginRelativePath(manifest.main)) return asset
  const sha256 = asset?.entryHashes?.[entry]
  if (!asset?.resourcesUrl || !sha256) {
    throw new Error(`Browser builtin entry has no verified artifact: ${manifest.id}/${entry}`)
  }
  return { ...asset, url: resolvePluginPath(asset.resourcesUrl, entry), sha256 }
}

function hasPermission(manifest: PluginManifest, permission: PluginPermission): boolean {
  return (manifest.permissions ?? []).includes(permission)
}

function deriveNodePermissionScope(manifest: PluginManifest) {
  const permissions = manifest.permissions ?? []
  const fileScope = manifest.fileScope ?? {}
  const hasNetwork =
    hasPermission(manifest, "network:fetch") || hasPermission(manifest, "network:websocket")
  const canSpawn =
    hasPermission(manifest, "shell:execute") || hasPermission(manifest, "process:spawn")
  return deriveScopeFromManifest(permissions, {
    readPaths: hasPermission(manifest, "filesystem:read") ? (fileScope.readPaths ?? []) : [],
    writePaths: hasPermission(manifest, "filesystem:write") ? (fileScope.writePaths ?? []) : [],
    // The person's allowlist edits apply here too; the scope is fixed when the
    // Node process starts, so an edit reaches it at the next load.
    netHosts: hasNetwork
      ? (effectivePluginNetworkAccess(manifest.id, manifest.networkAccess)?.allowedDomains ?? [])
      : [],
    subprocesses: canSpawn ? (manifest.shellCommands ?? []) : [],
  })
}

// =============================================================================
// Plugin Loader
// =============================================================================

export interface PluginLoaderOptions {
  /**
   * Override the per-runtime teardown timeout. Defaults to
   * `DEFAULT_TEARDOWN_TIMEOUT_MS` (5s). Tests can shrink this to keep
   * fake-timer suites fast.
   */
  teardownTimeoutMs?: number

  /**
   * Inject a frontend-module importer (CLI / Node hosts). When set, non-builtin
   * `frontend` plugins load through this instead of the Tauri / fetch / eval
   * strategies in {@link PluginLoader.importModule}, which don't exist under
   * Node. Receives the absolute `main` path, the plugin id (the id lets the
   * importer cache-bust per plugin for hot reload) and the plugin's lazy-chunk
   * loader, which a published bundle calls as `require.__cogniaImportChunk`.
   */
  frontendImporter?: (
    absPath: string,
    pluginId: string,
    loadChunk?: PluginChunkLoader
  ) => Promise<Record<string, unknown>>
  /**
   * Inject a fetcher for the generated browser built-in plugin chunks
   * (`/_cognia/builtin-plugins/<id>/<sha>.cjs`). Those URLs are root-relative,
   * which only resolves inside a document: under Node `fetch()` rejects with
   * `Failed to parse URL`, so every asset-delivered built-in failed to enable
   * on the CLI / brain. A Node host supplies a fetcher that reads the staged
   * chunk off disk; the digest verification in
   * {@link fetchAndVerifyBrowserBuiltinAsset} is unchanged either way.
   */
  builtinAssetFetcher?: typeof fetch
  builtinLifetime?: { signal: AbortSignal; wait(): Promise<void> | undefined }
  /** Host-neutral native lifecycle transport used by Node-target plugins. */
  nodeHostInvoker?: PluginJsHostInvoker
  /** Event subscription of the same host; lets idle Node plugins sleep. */
  nodeHostSubscriber?: PluginJsHostSubscriber
}

function normalizeDynamicChunkExports(raw: unknown): Record<string, unknown> {
  if (raw === null || (typeof raw !== "object" && typeof raw !== "function")) {
    return { default: raw }
  }
  const record = raw as Record<string, unknown>
  if (record.__esModule) return record
  const namespace: Record<string, unknown> = { default: raw }
  for (const key of Object.keys(record)) {
    if (key !== "default") namespace[key] = record[key]
  }
  return namespace
}

export class PluginLoader {
  private loadedModules: Map<string, LoadedModule> = new Map()
  private loadingPromises: Map<string, Promise<PluginDefinition>> = new Map()
  private loadedChunks: Map<string, Promise<Record<string, unknown>>> = new Map()
  private dirtyTeardowns: Map<string, DirtyTeardownRecord> = new Map()
  private readonly teardownTimeoutMs: number
  private readonly frontendImporter?: PluginLoaderOptions["frontendImporter"]
  private readonly builtinAssetFetcher?: typeof fetch
  private readonly builtinLifetime?: PluginLoaderOptions["builtinLifetime"]
  private readonly nodeHostInvoker?: PluginJsHostInvoker
  private readonly nodeHostSubscriber?: PluginJsHostSubscriber

  constructor(options: PluginLoaderOptions = {}) {
    this.teardownTimeoutMs = options.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS
    this.frontendImporter = options.frontendImporter
    this.builtinAssetFetcher = options.builtinAssetFetcher
    this.builtinLifetime = options.builtinLifetime
    this.nodeHostInvoker = options.nodeHostInvoker
    this.nodeHostSubscriber = options.nodeHostSubscriber
  }

  /**
   * Load a plugin module
   */
  async load(plugin: Plugin, signal?: AbortSignal): Promise<PluginDefinition> {
    signal?.throwIfAborted()
    const pluginId = plugin.manifest.id

    // Return cached if already loaded
    if (this.loadedModules.has(pluginId)) {
      return this.loadedModules.get(pluginId)!.definition
    }

    // Return existing loading promise to avoid duplicate loads
    if (this.loadingPromises.has(pluginId)) {
      return this.loadingPromises.get(pluginId)!
    }

    // Create loading promise
    const loadPromise = this.loadModule(plugin, signal)
    this.loadingPromises.set(pluginId, loadPromise)

    try {
      const definition = await loadPromise
      return definition
    } finally {
      this.loadingPromises.delete(pluginId)
    }
  }

  /**
   * Load a plugin module based on type
   */
  private async loadModule(plugin: Plugin, signal?: AbortSignal): Promise<PluginDefinition> {
    const { manifest, path } = plugin

    switch (manifest.type) {
      case "frontend":
        return this.loadFrontendModule(manifest, path, signal)
      case "python":
        return this.loadPythonModule(manifest)
      case "hybrid":
        return this.loadHybridModule(manifest, path, signal)
      case "wasm":
        return this.loadWasmModule(manifest, path)
      case "vscode-extension":
        return this.loadVscodeModule(manifest, path)
      default:
        throw new Error(`Unknown plugin type: ${manifest.type}`)
    }
  }

  /**
   * Load a VS Code extension. The Node sidecar lives in
   * `sidecar/vscode-ext-host/` and is managed by Tauri; this loader is
   * a thin IPC client mirror of `loadWasmModule`. See
   * `lib/plugin/core/vscode-loader.ts` for the IPC contract.
   */
  private async loadVscodeModule(
    manifest: PluginManifest,
    pluginPath: string
  ): Promise<PluginDefinition> {
    const definition = await loadVscodeDefinition(manifest, pluginPath)
    const runtimeGeneration = getVscodeRuntimeGeneration(manifest.id)
    this.loadedModules.set(manifest.id, {
      definition,
      exports: { default: definition },
      runtimeGeneration,
      requiresRuntimeTeardown: Boolean(manifest.vscodeMain || runtimeGeneration),
    })
    return definition
  }

  /**
   * Load a WASM Component Model plugin. The actual wasmtime engine lives in
   * `src-tauri/src/plugin_api/wasm/`; this loader thin-wraps the IPC client.
   */
  private async loadWasmModule(
    manifest: PluginManifest,
    pluginPath: string
  ): Promise<PluginDefinition> {
    const definition = await loadWasmDefinition(manifest, pluginPath)
    this.loadedModules.set(manifest.id, {
      definition,
      exports: { default: definition },
      runtimeGeneration: getWasmRuntimeGeneration(manifest.id),
    })
    return definition
  }

  /**
   * Load a frontend (JavaScript/TypeScript) plugin
   */
  private async loadFrontendModule(
    manifest: PluginManifest,
    pluginPath: string,
    signal?: AbortSignal
  ): Promise<PluginDefinition> {
    if (!manifest.main) {
      throw new Error(`Frontend plugin ${manifest.id} missing 'main' entry point`)
    }

    if (isNodeTargetFrontend(manifest)) {
      return this.loadNodeFrontendModule(manifest, pluginPath)
    }

    try {
      const builtinRegistryEntry = pluginPath.startsWith("builtin://")
        ? getBrowserBuiltinRegistryEntry(manifest.id)
        : undefined
      if (builtinRegistryEntry?.asset) {
        const moduleExports = await this.evaluateBuiltinEntry(
          manifest.id,
          pluginPath,
          builtinEntryAsset(builtinRegistryEntry.asset, manifest, selectRuntimeEntry(manifest)!),
          signal
        )
        signal?.throwIfAborted()
        const definition = this.extractDefinition(moduleExports, manifest)
        this.loadedModules.set(manifest.id, {
          definition,
          exports: moduleExports as Record<string, unknown>,
        })
        return definition
      }
      if (builtinRegistryEntry?.load) {
        await primeSharedModules([
          "@cognia/plugin-sdk/api/effort-surface",
          "@cognia/plugin-sdk/api/i18n",
        ])
        signal?.throwIfAborted()
        const definition = await builtinRegistryEntry.load()
        signal?.throwIfAborted()
        this.loadedModules.set(manifest.id, {
          definition,
          // Prefer the entry's full export namespace when provided (built-ins
          // whose manifest declares connectors[] and expose a named factory);
          // otherwise the default-only shape is enough for the common case.
          exports: builtinRegistryEntry.moduleExports ?? { default: definition },
        })
        return definition
      }

      // Dynamic import of the plugin module
      // In production, plugins would be bundled and served from a known location
      const runtimeEntry = selectRuntimeEntry(manifest)
      const modulePath = resolveRuntimeEntry(pluginPath, runtimeEntry)

      // CLI / Node hosts inject a `frontendImporter` (the Tauri / fetch / eval
      // strategies below don't exist under Node). Otherwise fall back to the
      // browser / Tauri strategies in `importModule`.
      const moduleExports = this.frontendImporter
        ? await this.frontendImporter(
            modulePath,
            manifest.id,
            this.createPluginChunkLoader(manifest.id, pluginPath)
          )
        : await this.importInstalledEntry(manifest.id, pluginPath, runtimeEntry!, modulePath)

      // Extract the plugin definition
      const definition = this.extractDefinition(moduleExports, manifest)

      // Cache the loaded module
      this.loadedModules.set(manifest.id, {
        definition,
        exports: moduleExports as Record<string, unknown>,
      })

      return definition
    } catch (error) {
      signal?.throwIfAborted()
      throw new Error(`Failed to load frontend plugin ${manifest.id}: ${error}`)
    }
  }

  private async loadNodeFrontendModule(
    manifest: PluginManifest,
    pluginPath: string
  ): Promise<PluginDefinition> {
    const entryPath = selectRuntimeEntry(manifest)
    resolveRuntimeEntry(pluginPath, entryPath)
    const validatedEntryPath = entryPath as string
    const scope = deriveNodePermissionScope(manifest)
    let launch: LaunchPluginJsResult | null = null
    let activeHooks: unknown
    const definition: PluginDefinition = {
      manifest,
      activate: async (context) => {
        if (launch && (await launch.process.isRunning())) return activeHooks as never
        if (launch) await launch.process.kill()
        launch = await launchPluginJs({
          pluginId: manifest.id,
          entryPath: validatedEntryPath,
          cwd: pluginPath,
          scope,
          hostInvoker: this.nodeHostInvoker,
          hostSubscriber: this.nodeHostSubscriber,
          subscribeHostState: (onChange) => subscribePluginHostState(manifest.id, onChange),
          context,
          manifest,
        })
        activeHooks = launch.activation.hooks
        const namedExports = launch.activation.exports
        this.loadedModules.set(manifest.id, {
          definition,
          exports: { default: definition, ...namedExports },
          runtimeGeneration: launch.generation,
        })
        return activeHooks as never
      },
      deactivate: async () => {
        if (!launch) return
        try {
          await launch.deactivate()
        } finally {
          if (!launch.process.killed) await launch.process.kill()
          launch = null
          activeHooks = undefined
        }
      },
    }
    this.loadedModules.set(manifest.id, {
      definition,
      exports: { default: definition },
    })
    return definition
  }

  /**
   * Create the definition used for manager-owned Python execution.
   *
   * The manager owns native Python loading, hooks and teardown. The loader
   * only supplies the definition and warns on hosts without that runtime.
   */
  private async loadPythonModule(manifest: PluginManifest): Promise<PluginDefinition> {
    // Both native hosts use the manager's generation-aware `plugin_python_*`
    // lifecycle. Do not start a duplicate runtime or stamp a degraded warning.
    if (detectPlatform() === "headless" || (await this.checkTauriAvailable())) {
      return {
        manifest,
        activate: async () => ({}),
        deactivate: async () => {},
      }
    }

    // Fallback: return stub definition for non-Tauri environments (web dev)
    return {
      manifest,
      activate: async (context) => {
        context.logger.warn(
          `Python plugin ${manifest.id} requires Tauri runtime. Running in stub mode.`
        )
        // Persist a runtime warning on the plugin row so the UI can render
        // a degraded badge. Fire-and-forget so activate doesn't block on
        // a Dexie write (the runtime is happy regardless).
        void persistRuntimeStubWarning(manifest.id, RUNTIME_STUB_WARNINGS.python)
        return {}
      },
      deactivate: async () => {},
    }
  }

  /**
   * Check if Tauri runtime is available
   */
  private async checkTauriAvailable(): Promise<boolean> {
    try {
      return isTauri()
    } catch {
      return false
    }
  }

  /**
   * Load a hybrid plugin (both frontend and Python)
   *
   * Hybrid plugins have both a TypeScript/JS frontend part and a Python backend part.
   * The frontend is loaded via the standard module loader, and the Python part
   * is loaded via Tauri IPC.
   */
  private async loadHybridModule(
    manifest: PluginManifest,
    pluginPath: string,
    signal?: AbortSignal
  ): Promise<PluginDefinition> {
    // Load frontend part if exists
    let frontendDefinition: PluginDefinition | null = null
    if (manifest.main) {
      frontendDefinition = await this.loadFrontendModule(manifest, pluginPath, signal)
    }

    // Load Python part
    let pythonDefinition: PluginDefinition | null = null
    if (manifest.pythonMain) {
      pythonDefinition = await this.loadPythonModule(manifest)
    }

    // Return combined definition that coordinates both parts
    return {
      manifest,
      activate: async (context) => {
        const allHooks: Record<string, unknown> = {}

        // Activate frontend part
        if (frontendDefinition) {
          const result = await frontendDefinition.activate(context)
          if (result) {
            Object.assign(allHooks, result)
          }
          context.logger.info(`Hybrid plugin ${manifest.id} frontend activated`)
        }

        // Activate Python part
        if (pythonDefinition) {
          const result = await pythonDefinition.activate(context)
          if (result) {
            // Python hooks are merged; frontend hooks take priority on conflict
            for (const [key, value] of Object.entries(result)) {
              if (!(key in allHooks)) {
                allHooks[key] = value
              }
            }
          }
          context.logger.info(`Hybrid plugin ${manifest.id} Python activated`)
        }

        return allHooks
      },
      deactivate: async (ctx: PluginContext) => {
        // Deactivate both parts, Python first to clean up native resources.
        // Forward the context: plugin teardown routinely guards on
        // `ctx?.pluginId` (slash-command unregistration, interval cleanup),
        // so dropping it here would silently no-op both halves.
        if (pythonDefinition?.deactivate) {
          await pythonDefinition.deactivate(ctx)
        }
        if (frontendDefinition?.deactivate) {
          await frontendDefinition.deactivate(ctx)
        }
      },
    }
  }

  /**
   * Import a module dynamically
   *
   * In Tauri, file system paths cannot be used directly as script src.
   * We use multiple strategies:
   * 1. Tauri asset protocol (convertFileSrc) for loading bundled plugins
   * 2. Fetch + eval for loading plugin code from the file system
   * 3. Script tag with blob URL as fallback
   *
   * The fallback chain only covers *transport* failures — "this path could not
   * be reached this way". A `PluginEvaluationError` means the opposite: the
   * code was fetched and then threw. Retrying that over another transport
   * fetches the same bytes and fails the same way, so it is rethrown instead.
   * Swallowing it would replace an author's actionable diagnostic (an
   * unavailable `require`, a syntax error) with a blob-URL script tag that
   * never resolves.
   */
  private async importModule(modulePath: string, loadChunk?: PluginChunkLoader): Promise<unknown> {
    // Strategy 1: Try Tauri asset protocol if available
    try {
      const { convertFileSrc } = await import("@tauri-apps/api/core")
      const assetUrl = convertFileSrc(modulePath)
      return await this.loadViaFetch(assetUrl, modulePath, loadChunk)
    } catch (error) {
      if (error instanceof PluginEvaluationError) throw error
      // Tauri not available or convertFileSrc failed
    }

    // Strategy 2: Try fetch + eval with file:// protocol or direct path
    try {
      return await this.loadViaFetch(modulePath, modulePath, loadChunk)
    } catch (error) {
      if (error instanceof PluginEvaluationError) throw error
      // Fetch failed
    }

    // Strategy 3: Fallback to script tag with blob URL
    return this.loadAsScript(modulePath)
  }

  /**
   * Load module by fetching its content and evaluating it
   */
  private async loadViaFetch(
    url: string,
    originalPath: string,
    loadChunk?: PluginChunkLoader
  ): Promise<unknown> {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error(`Failed to fetch plugin: ${response.status} ${response.statusText}`)
    }

    const code = await response.text()
    await primeSharedModulesFor(code)
    return this.evaluatePluginCode(code, originalPath, loadChunk)
  }

  /**
   * Evaluate a CJS plugin bundle.
   *
   * `require` resolves the host's shared-module whitelist (React and friends)
   * and throws for everything else — see `shared-modules.ts` for why sharing
   * React is load-bearing rather than a convenience. Callers must have awaited
   * `primeSharedModulesFor(code)` first: `require` is synchronous, so the instances
   * have to already be in hand by the time the bundle runs.
   */
  private evaluatePluginCode(
    code: string,
    originalPath: string,
    loadChunk?: PluginChunkLoader,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    return evaluatePluginBundleAsync(code, originalPath, { loadChunk, signal })
  }

  private createPluginChunkLoader(pluginId: string, pluginRoot: string): PluginChunkLoader {
    return async (chunkPath: string) => {
      const normalized = normalizePluginRelativePath(chunkPath)
      if (!/^dist\/chunks\/[a-zA-Z0-9._-]+\.cjs$/.test(normalized)) {
        throw new Error(`Invalid lazy plugin chunk path for ${pluginId}: ${chunkPath}`)
      }
      const cacheKey = `${pluginId}:${normalized}`
      const existing = this.loadedChunks.get(cacheKey)
      if (existing) return existing
      const absolutePath = resolvePluginPath(pluginRoot, normalized)
      const pending = this.importInstalledEntry(pluginId, pluginRoot, normalized, absolutePath)
        .then((raw) => normalizeDynamicChunkExports(raw))
        .catch((error) => {
          if (this.loadedChunks.get(cacheKey) === pending) {
            this.loadedChunks.delete(cacheKey)
          }
          throw error
        })
      this.loadedChunks.set(cacheKey, pending)
      return pending
    }
  }

  private async evaluateBuiltinEntry(
    pluginId: string,
    pluginRoot: string,
    asset: BrowserBuiltinAsset,
    signal?: AbortSignal
  ): Promise<unknown> {
    const fetcher: typeof fetch | undefined = signal
      ? (input, init) => (this.builtinAssetFetcher ?? fetch)(input, { ...init, signal })
      : this.builtinAssetFetcher
    const code = await fetchAndVerifyBrowserBuiltinAsset(asset, fetcher)
    signal?.throwIfAborted()
    await primeSharedModules([...asset.sharedModules, ...sharedModulesReferencedBy(code)])
    return this.evaluatePluginCode(
      code,
      asset.url,
      this.createPluginChunkLoader(pluginId, pluginRoot),
      signal
    )
  }

  private async importInstalledEntry(
    pluginId: string,
    pluginRoot: string,
    relativeEntry: string,
    absolutePath: string
  ): Promise<unknown> {
    // A named Bot handler in the main entry shares activate()'s module state.
    // Re-importing that entry creates an unactivated generation under Node
    // and fetch/eval loaders. Dedicated secondary/library entries stay fresh.
    const loaded = this.loadedModules.get(pluginId)
    if (loaded?.definition.manifest && isRunningEntry(loaded.definition.manifest, relativeEntry)) {
      return loaded.exports
    }
    if (pluginRoot.startsWith("builtin://")) {
      const active = this.builtinLifetime?.wait()
      if (active) await active
      const signal = this.builtinLifetime?.signal
      signal?.throwIfAborted()
      const entry = normalizePluginRelativePath(relativeEntry)
      const builtin = getBrowserBuiltinRegistryEntry(pluginId)
      if (!builtin) throw new Error(`Unknown browser builtin plugin: ${pluginId}`)
      if (isRunningEntry(builtin.manifest, entry)) {
        const restoredExports = this.loadedModules.get(pluginId)?.exports
        if (restoredExports) return restoredExports
        await this.loadFrontendModule(builtin.manifest, pluginRoot, signal)
        return this.loadedModules.get(pluginId)!.exports
      }
      return this.evaluateBuiltinEntry(
        pluginId,
        pluginRoot,
        builtinEntryAsset(builtin.asset, builtin.manifest, entry),
        signal
      )
    }
    if (!isTauri()) {
      const loadChunk = this.createPluginChunkLoader(pluginId, pluginRoot)
      return this.frontendImporter
        ? this.frontendImporter(absolutePath, pluginId, loadChunk)
        : this.importModule(absolutePath, loadChunk)
    }
    const { invoke } = await import("@tauri-apps/api/core")
    const code = await invoke<string>("plugin_read_entry", {
      pluginId,
      pluginPath: pluginRoot,
      entry: relativeEntry,
    })
    await primeSharedModulesFor(code)
    return this.evaluatePluginCode(
      code,
      absolutePath,
      this.createPluginChunkLoader(pluginId, pluginRoot)
    )
  }

  /**
   * Load module as script tag with blob URL (fallback)
   */
  private async loadAsScript(modulePath: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      // Create a unique global variable name for the plugin to export to
      const exportVar = `__pluginExport_${Date.now()}_${Math.random().toString(36).slice(2)}`

      // Set up the global receiver
      ;(window as unknown as Record<string, unknown>)[exportVar] = undefined

      // For script tag loading, the plugin must call window[exportVar] = { activate, deactivate }
      // or assign to window.__cognia_plugin
      const checkExport = () => {
        const result =
          (window as unknown as Record<string, unknown>)[exportVar] ||
          (window as unknown as Record<string, unknown>).__cognia_plugin
        delete (window as unknown as Record<string, unknown>)[exportVar]
        delete (window as unknown as Record<string, unknown>).__cognia_plugin
        return result
      }

      const script = document.createElement("script")
      script.type = "text/javascript"

      // Try to convert file path to asset URL for Tauri
      script.src = modulePath
      let settled = false
      const finish = (outcome: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        script.onload = null
        script.onerror = null
        script.remove()
        outcome()
      }
      script.onload = () => {
        const result = checkExport()
        finish(() => {
          if (result) {
            resolve(result)
          } else {
            reject(new Error(`Plugin loaded but did not export anything: ${modulePath}`))
          }
        })
      }
      script.onerror = () => {
        checkExport()
        finish(() => {
          reject(new Error(`Failed to load script: ${modulePath}`))
        })
      }

      // Timeout after 30 seconds. Armed before the script is attached so
      // `finish` (reached only from these callbacks) always sees it.
      const timeoutId = setTimeout(() => {
        const result = checkExport()
        finish(() => {
          if (result) {
            resolve(result)
          } else {
            reject(new Error(`Timeout loading script: ${modulePath}`))
          }
        })
      }, 30000)

      document.head.appendChild(script)
    })
  }

  /**
   * Extract plugin definition from module exports
   */
  private extractDefinition(moduleExports: unknown, manifest: PluginManifest): PluginDefinition {
    const exports = moduleExports as Record<string, unknown>

    if (exports.default && this.isPluginDefinition(exports.default)) {
      return exports.default as PluginDefinition
    }

    // Check for named 'plugin' export
    if (exports.plugin && this.isPluginDefinition(exports.plugin)) {
      return exports.plugin as PluginDefinition
    }

    if (typeof exports.activate === "function") {
      return {
        manifest,
        activate: exports.activate as PluginDefinition["activate"],
        deactivate: exports.deactivate as PluginDefinition["deactivate"],
      }
    }

    throw new Error(`Plugin ${manifest.id} does not export a valid plugin definition`)
  }

  /**
   * Check if an object is a valid plugin definition
   */
  private isPluginDefinition(obj: unknown): obj is PluginDefinition {
    if (typeof obj !== "object" || obj === null) return false
    const def = obj as Record<string, unknown>
    return typeof def.activate === "function" || typeof def.manifest === "object"
  }

  /**
   * Unload a plugin module. Awaits the per-runtime teardown (WASM /
   * VSCode) with a timeout so the caller (`disablePlugin` /
   * `uninstallPlugin`) can be confident the next activation starts
   * from a clean slate. On timeout or failure, the call is dropped
   * into the background (no JS-side cancellation available), the
   * failure is recorded via `recordSilentFailure`, and the plugin id
   * is marked dirty via `dirtyTeardowns`.
   *
   * The `loadedModules` and `loadingPromises` entries are cleared
   * unconditionally — once the unload starts the plugin is no longer
   * usable, regardless of whether the runtime call resolved.
   */
  async unload(pluginId: string): Promise<void> {
    const entry = this.loadedModules.get(pluginId)
    const manifestType = entry?.definition?.manifest?.type

    if (manifestType === "wasm") {
      await this.runTeardown(
        pluginId,
        manifestType,
        "loader.unloadWasmPlugin",
        () => unloadWasmPlugin(pluginId, entry?.runtimeGeneration),
        entry?.runtimeGeneration
      )
    } else if (manifestType === "vscode-extension" && entry?.requiresRuntimeTeardown !== false) {
      await this.runTeardown(
        pluginId,
        manifestType,
        "loader.unloadVscodeExtension",
        () => unloadVscodeExtension(pluginId, entry?.runtimeGeneration),
        entry?.runtimeGeneration
      )
    }

    this.loadedModules.delete(pluginId)
    this.loadingPromises.delete(pluginId)
    const chunkPrefix = `${pluginId}:`
    for (const key of this.loadedChunks.keys()) {
      if (key.startsWith(chunkPrefix)) this.loadedChunks.delete(key)
    }
  }

  private async runTeardown(
    pluginId: string,
    manifestType: string,
    site: string,
    runner: () => Promise<void>,
    runtimeGeneration?: string
  ): Promise<boolean> {
    try {
      await withTimeout(runner(), this.teardownTimeoutMs, site)
      this.dirtyTeardowns.delete(pluginId)
      return true
    } catch (error) {
      const reason: DirtyTeardownReason = error instanceof TimeoutError ? "timeout" : "error"
      const message = error instanceof Error ? error.message : String(error)
      this.dirtyTeardowns.set(pluginId, {
        reason,
        manifestType,
        at: Date.now(),
        message,
        runtimeGeneration,
      })
      recordSilentFailure(
        pluginId,
        {
          site,
          message:
            reason === "timeout"
              ? `${manifestType} unload exceeded ${this.teardownTimeoutMs}ms — abandoned`
              : `Failed to unload ${manifestType} plugin during teardown`,
          expected: false,
        },
        error
      )
      return false
    }
  }

  async recoverDirtyTeardown(pluginId: string): Promise<boolean> {
    const dirty = this.dirtyTeardowns.get(pluginId)
    if (!dirty) return true
    if (dirty.manifestType === "wasm") {
      return this.runTeardown(pluginId, dirty.manifestType, "loader.recoverWasmPlugin", () =>
        unloadWasmPlugin(pluginId, dirty.runtimeGeneration)
      )
    }
    if (dirty.manifestType === "vscode-extension") {
      return this.runTeardown(
        pluginId,
        dirty.manifestType,
        "loader.recoverVscodeExtension",
        () => unloadVscodeExtension(pluginId, dirty.runtimeGeneration),
        dirty.runtimeGeneration
      )
    }
    return false
  }

  /**
   * Returns the dirty-teardown record for a plugin, or `null` when the
   * previous unload completed cleanly. Manager / re-load policy can
   * consult this before resurrecting a plugin.
   */
  getDirtyTeardown(pluginId: string): DirtyTeardownRecord | null {
    return this.dirtyTeardowns.get(pluginId) ?? null
  }

  /**
   * Clear the dirty marker for a plugin (call after a successful
   * forced re-load, or when the user explicitly accepts the risk).
   */
  clearDirtyTeardown(pluginId: string): boolean {
    return this.dirtyTeardowns.delete(pluginId)
  }

  /**
   * Check if a plugin is loaded
   */
  isLoaded(pluginId: string): boolean {
    return this.loadedModules.has(pluginId)
  }

  /**
   * Get loaded module exports
   */
  getModuleExports(pluginId: string): Record<string, unknown> | undefined {
    return this.loadedModules.get(pluginId)?.exports
  }

  getRuntimeGeneration(pluginId: string): string | undefined {
    return this.loadedModules.get(pluginId)?.runtimeGeneration
  }

  /**
   * Import a secondary plugin entry module (e.g. an `ocrProviders[].entry`
   * file) by absolute path, reusing the same cross-runtime strategy as the
   * main-module loader (Tauri asset protocol → fetch+eval → script tag).
   * Used by the module-bridge capabilities (`module-bridge-map.ts`) as the
   * default `importer` so lazy-factory entries resolve identically to the
   * plugin's main bundle. Tests inject their own importer and never hit this.
   */
  async importEntry(
    absolutePath: string,
    pluginId?: string,
    pluginRoot?: string
  ): Promise<Record<string, unknown>> {
    if (!pluginId || !pluginRoot) {
      return (await this.importModule(absolutePath)) as Record<string, unknown>
    }
    const normalizedRoot = pluginRoot.replace(/[\\/]+$/, "")
    const prefix = `${normalizedRoot}/`
    if (!absolutePath.startsWith(prefix)) {
      throw new Error(`Plugin entry is outside the declared root: ${absolutePath}`)
    }
    const relativeEntry = absolutePath.slice(prefix.length)
    return (await this.importInstalledEntry(
      pluginId,
      pluginRoot,
      relativeEntry,
      absolutePath
    )) as Record<string, unknown>
  }

  /** Dedicated CJS entries are freshly evaluated; never reuse the provider's main exports. */
  async importLibraryEntry(plugin: Plugin, entry: string): Promise<Record<string, unknown>> {
    const relative = normalizePluginRelativePath(entry)
    if (
      !relative.endsWith(".cjs") ||
      (plugin.manifest.main && relative === normalizePluginRelativePath(plugin.manifest.main))
    ) {
      throw new Error("Library modules require a dedicated bundled .cjs entry")
    }
    return this.importEntry(
      resolvePluginPath(plugin.path, relative),
      plugin.manifest.id,
      plugin.path
    )
  }

  /**
   * Get loaded plugin definition
   */
  getDefinition(pluginId: string): PluginDefinition | undefined {
    return this.loadedModules.get(pluginId)?.definition
  }

  restoreModule(
    pluginId: string,
    definition: PluginDefinition,
    exports: Record<string, unknown> = {}
  ): void {
    this.loadedModules.set(pluginId, {
      definition,
      exports,
    })
  }

  /**
   * Clear all loaded modules
   */
  clear(): void {
    this.loadedModules.clear()
    this.loadingPromises.clear()
    this.loadedChunks.clear()
  }
}
