/**
 * WASM plugin loader (TS side).
 *
 * WASM plugins execute in `src-tauri/src/plugin_api/wasm/` under wasmtime.
 * This module is a thin IPC client: the heavy work (component compile,
 * capability gating, store lifetime, epoch interruption) all lives in Rust.
 * We expose just enough to integrate with `PluginLoader` so the host can
 * activate / deactivate / invoke WASM plugins symmetrically with `frontend`
 * and `python` types.
 */

import { isHeadlessHost, isTauri } from "@/lib/platform/detect"
import { loggers } from "@cognia/logging"
import type {
  PluginDefinition,
  PluginManifest,
  PluginTool,
} from "@cognia/plugin-contract/types/plugin/index"
import type {
  PluginNodeDef,
  PluginTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import { usePluginStore } from "@/stores/plugin-runtime"
import { persistRuntimeStubWarning, RUNTIME_STUB_WARNINGS } from "./runtime-stub-warning"
import { manifestWithGrantedPreopens } from "../security/wasm-grant"
import {
  pluginDispatchContext,
  pluginExecutionContext,
  withPluginExecutionContext,
} from "./invocation-identity"

const wasmLoaderLogger = loggers.plugin.child("wasm-loader")

export interface WasmInvokeArgs {
  pluginId: string
  manifestJson: string
  pluginPath: string
}

export interface WasmActivateResult {
  /** Names of guest exports the host detected on the loaded component. */
  exports: string[]
}

interface WasmLoadResult {
  pluginApiVersion: string
  generation: string
}

const wasmGenerations = new Map<string, string>()

/**
 * What each running guest was activated with. The host drops a guest whose call
 * trapped, ran out of time or was cancelled, and refuses the calls after it; this
 * is what it takes to start that guest again.
 */
interface WasmActivation {
  generation: string
  configJson: string
  restarting?: Promise<void>
}
const wasmActivations = new Map<string, WasmActivation>()

/** The host's refusal of a call that it did not run, because the guest is gone. */
const INSTANCE_LOST = "INSTANCE_LOST:"

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Start a dropped guest again, once for all the calls that found it gone. When
 * that fails the plugin is in error, which is where the tool and activation paths
 * look: its next use starts the plugin from scratch, or says why it cannot.
 */
async function restartWasmInstance(pluginId: string, generation: string): Promise<void> {
  const activation = wasmActivations.get(pluginId)
  // Stopped or replaced meanwhile: nothing here may bring it back.
  if (activation?.generation !== generation)
    throw new Error(`WASM plugin ${pluginId} is not running`)
  activation.restarting ??= invokeWasmHost("plugin_wasm_activate", {
    pluginId,
    generation,
    configJson: activation.configJson,
  })
    .then(() => {
      wasmLoaderLogger.info("WASM plugin restarted after an interrupted call", { pluginId })
    })
    .catch((error: unknown) => {
      const message = `WASM plugin ${pluginId} could not be restarted: ${messageOf(error)}`
      if (wasmActivations.get(pluginId) === activation) {
        wasmActivations.delete(pluginId)
        usePluginStore.getState().setPluginError(pluginId, message)
      }
      throw new Error(message, { cause: error })
    })
    .finally(() => {
      activation.restarting = undefined
    })
  await activation.restarting
}

function requireWasmGeneration(pluginId: string): string {
  const generation = wasmGenerations.get(pluginId)
  if (!generation) throw new Error(`WASM runtime generation is unavailable for ${pluginId}`)
  return generation
}

export function getWasmRuntimeGeneration(pluginId: string): string | undefined {
  return wasmGenerations.get(pluginId)
}

/** Re-initialize configuration through the existing transactional activation. */
export async function updateWasmPluginConfig(
  pluginId: string,
  config: Record<string, unknown>
): Promise<void> {
  const generation = wasmGenerations.get(pluginId)
  if (!isWasmHostAvailable() || !generation) return
  const configJson = JSON.stringify(config)
  await invokeWasmHost("plugin_wasm_activate", { pluginId, generation, configJson })
  const activation = wasmActivations.get(pluginId)
  if (activation?.generation === generation) activation.configJson = configJson
}

async function invokeWasmHost<T>(
  command: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  const dispatch = async () => {
    const send = isTauri()
      ? (await import("@tauri-apps/api/core")).invoke<T>
      : await import("@/lib/tauri/transport-instance").then(
          ({ transport }) =>
            (name: string, payload?: Record<string, unknown>) =>
              transport.call<T>(name, payload)
        )
    if (!signal) return send(command, args)
    signal.throwIfAborted()
    const id = crypto.randomUUID()
    // Cancellation travels over the same transport and targets one generation
    // and one call. The guest receives its original WIT payload unchanged.
    const cancel = () => {
      void send(command, { ...args, payloadJson: "null", execution: { id, cancel: true } }).catch(
        (error) => wasmLoaderLogger.warn("WASM cancellation failed", { error: String(error) })
      )
    }
    signal.addEventListener("abort", cancel, { once: true })
    try {
      return await send(command, { ...args, execution: { id } })
    } finally {
      signal.removeEventListener("abort", cancel)
      signal.throwIfAborted()
    }
  }
  if (typeof args?.pluginId === "string" && command === "plugin_wasm_call") {
    const pluginId = args.pluginId
    const source = pluginExecutionContext(pluginId) ?? pluginDispatchContext(pluginId)
    const { runPersonalEgressOperation } = await import("@/lib/execution/personal-egress")
    return runPersonalEgressOperation(
      source,
      (operation) => {
        return withPluginExecutionContext(pluginId, operation, dispatch)
      },
      true
    )
  }
  return dispatch()
}

/**
 * Listen for the guest's log lines before its first load, so a line `init`
 * writes cannot be emitted before anyone listens. Desktop only: the events and
 * the drain command are the WebView's. The reference is kept for the life of
 * the page. A failed listen costs the Dev Session its live lines (the host
 * still records them for a drain, and tracing has them), never the load.
 */
async function ensureWasmLogSource(): Promise<void> {
  if (!isTauri()) return
  try {
    const { installWasmLogSource } = await import("@/lib/plugin/wasm-bridge/log-source")
    await installWasmLogSource()
  } catch (error) {
    wasmLoaderLogger.warn("WASM log listener unavailable", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * True when the current runtime can reach a native WASM host. Desktop owns it
 * in-process; the headless brain reaches cognia-server over its service
 * transport. Browser/mobile clients do not execute plugin guests themselves.
 */
export function isWasmHostAvailable(): boolean {
  return isTauri() || isHeadlessHost()
}

/**
 * Build a `PluginDefinition` for a `type === "wasm"` manifest. The returned
 * `activate` / `deactivate` hooks delegate to Tauri commands; the host then
 * instantiates the component inside its capability-gated wasmtime store.
 *
 * Browser/mobile mode returns a stub that warns at activate time, the
 * same pattern as `loadPythonModule` uses for Python-runtime-unavailable.
 */
export async function loadWasmDefinition(
  manifest: PluginManifest,
  pluginPath: string
): Promise<PluginDefinition> {
  if (!manifest.wasmMain) {
    throw new Error(`WASM plugin ${manifest.id} missing 'wasmMain' entry point`)
  }
  if (!manifest.wasm?.apiVersion) {
    throw new Error(`WASM plugin ${manifest.id} missing 'wasm.apiVersion'`)
  }

  if (!isWasmHostAvailable()) {
    return {
      manifest,
      activate: async () => {
        wasmLoaderLogger.warn(
          `WASM plugin ${manifest.id} requires a native Cognia host. Running in stub mode.`
        )
        // A `logger.warn` was the ONLY trace this left. The row went on saying
        // "Enabled" over a runtime that never started, which the Python path
        // had already learned to record. Detached on purpose: a Dexie hiccup
        // must not block plugin load.
        void persistRuntimeStubWarning(manifest.id, RUNTIME_STUB_WARNINGS.wasm)
        return {}
      },
      deactivate: async () => {},
    }
  }

  // The host mounts exactly the preopens in the manifest it loads, for the
  // life of this generation; hand it only the ones the user approved.
  const { manifest: grantedManifest } = await manifestWithGrantedPreopens(manifest)
  const args: WasmInvokeArgs = {
    pluginId: manifest.id,
    manifestJson: JSON.stringify(grantedManifest),
    pluginPath,
  }

  await ensureWasmLogSource()

  try {
    const loaded = await invokeWasmHost<WasmLoadResult>("plugin_wasm_load", { ...args })
    if (!loaded?.generation) {
      throw new Error(`WASM host did not return a runtime generation for ${manifest.id}`)
    }
    wasmGenerations.set(manifest.id, loaded.generation)
  } catch (error) {
    throw new Error(
      `Failed to load WASM plugin ${manifest.id}: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  return {
    manifest,
    activate: async (context) => {
      // Lifecycle logs belong to the host. WASM guests cannot call ctx.logger.
      wasmLoaderLogger.info(`Activating WASM plugin ${manifest.id}`)
      try {
        const generation = requireWasmGeneration(manifest.id)
        const configJson = JSON.stringify(context.config ?? {})
        const result = await invokeWasmHost<WasmActivateResult>("plugin_wasm_activate", {
          pluginId: manifest.id,
          generation,
          configJson,
        })
        wasmActivations.set(manifest.id, { generation, configJson })
        wasmLoaderLogger.debug("WASM plugin activated", {
          pluginId: manifest.id,
          exports: result?.exports ?? [],
        })
      } catch (error) {
        wasmLoaderLogger.error("WASM activate failed", error, { pluginId: manifest.id })
        throw error
      }
      return {}
    },
    deactivate: async () => {
      wasmActivations.delete(manifest.id)
      try {
        await invokeWasmHost("plugin_wasm_deactivate", {
          pluginId: manifest.id,
          generation: requireWasmGeneration(manifest.id),
        })
      } catch (error) {
        wasmLoaderLogger.warn("WASM deactivate failed", {
          pluginId: manifest.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
  }
}

/**
 * Invoke a guest export by name on a loaded WASM plugin. The payload is
 * passed as JSON; the host wraps it in a `list<u8>` for the WIT contract.
 * A guest that an earlier call left dropped is started again first, once.
 */
export async function callWasmExport<T = unknown>(
  pluginId: string,
  exportName: string,
  payload: unknown,
  generation?: string,
  signal?: AbortSignal
): Promise<T> {
  if (!isWasmHostAvailable()) {
    throw new Error("WASM host unavailable in this runtime")
  }
  const boundGeneration = generation ?? requireWasmGeneration(pluginId)
  signal?.throwIfAborted()
  const call = () =>
    invokeWasmHost<string>(
      "plugin_wasm_call",
      {
        pluginId,
        generation: boundGeneration,
        exportName,
        payloadJson: JSON.stringify(payload ?? null),
      },
      signal
    )
  let result: string
  try {
    result = await call()
  } catch (error) {
    // Only a call the host refused without running it. The one that was
    // interrupted may have had effects and keeps its own error.
    if (!messageOf(error).startsWith(INSTANCE_LOST)) throw error
    await restartWasmInstance(pluginId, boundGeneration)
    signal?.throwIfAborted()
    result = await call()
  }
  if (typeof result === "string" && result.length > 0) {
    return JSON.parse(result) as T
  }
  return result as T
}

/**
 * Project a WASM plugin's declared `manifest.tools` into runnable
 * `PluginTool`s. A WASM guest implements a single `tool-execute(tool-name,
 * args)` export. The host unwraps the dispatch name separately so even a
 * business argument named `kind` reaches the guest unchanged. Mirrors the Python tool bridge
 * in `loadPythonPlugin`, but the definitions are declarative (the WIT contract
 * has no tool-listing export) rather than enumerated from the runtime.
 */
export function buildWasmToolDefinitions(
  manifest: PluginManifest,
  generation?: string
): PluginTool[] {
  const pluginId = manifest.id
  const tools = manifest.tools ?? []
  if (tools.length === 0) return []
  const boundGeneration = generation
  return tools.map((toolDef) => ({
    name: `${pluginId}:${toolDef.name}`,
    pluginId,
    // The whole declaration: retry and timeout policy, confinement class,
    // path params, approval and cross-plugin permissions all ride on the
    // definition the invoker resolves its policy from.
    definition: { ...toolDef },
    execute: async (args: Record<string, unknown>, ctx) => {
      if (!boundGeneration) {
        throw new Error(
          `WASM tool ${pluginId}:${toolDef.name} is not bound to a runtime generation`
        )
      }
      return callWasmExport(
        pluginId,
        "tool-execute",
        { kind: toolDef.name, args },
        boundGeneration,
        ctx.signal
      )
    },
  }))
}

/**
 * Project a WASM plugin's declared `manifest.workflows.nodes` into runnable
 * `PluginNodeDef`s. A WASM guest implements a single `workflow-node-execute(
 * node-kind, params)` export that dispatches by kind (the host's `extract_kind`
 * reads the payload `kind`), so every declared node routes through that one
 * export with its UNPREFIXED kind carried in the payload.
 *
 * Without this projection the Rust `workflow-node-execute` dispatch (and the
 * guest's implementation) is unreachable: the orchestrator's `getExecutor`
 * misses and `step-executor` throws `No executor registered for <kind>`. The
 * returned defs are registered through the same `ctx.workflow.registerNode`
 * machinery as frontend plugins (kind-prefixing, catalog entry, unregister on
 * deactivate), so no registration logic is duplicated here.
 */
export function buildWasmNodeDefs(manifest: PluginManifest, generation?: string): PluginNodeDef[] {
  const pluginId = manifest.id
  const nodes = manifest.workflows?.nodes ?? []
  if (nodes.length === 0) return []
  const boundGeneration = generation
  return nodes.map((node) => ({
    ...node,
    // The guest dispatches by the UNPREFIXED manifest kind; the registry uses
    // the pluginId-prefixed kind (applied by registerNode). Pass the resolved
    // params + upstream outputs so the guest node has its inputs.
    execute: async (ctx) => {
      if (!boundGeneration) {
        throw new Error(`WASM node ${pluginId}:${node.kind} is not bound to a runtime generation`)
      }
      const output = await callWasmExport(
        pluginId,
        "workflow-node-execute",
        {
          kind: node.kind,
          params: ctx.params,
          upstream: ctx.upstream,
        },
        boundGeneration,
        ctx.signal
      )
      return { output }
    },
  }))
}

/**
 * Project a WASM plugin's declared `manifest.workflows.triggers` into
 * `PluginTriggerDef`s. The guest is the source: it calls the
 * `workflow.emit-event` import whenever something happens, so there is nothing
 * for the host to start or stop. The registration is what lets those events in.
 */
export function buildWasmTriggerDefs(manifest: PluginManifest): PluginTriggerDef[] {
  return (manifest.workflows?.triggers ?? []).map((trigger) => ({
    ...trigger,
    start: async () => ({ stop: async () => {} }),
  }))
}

/**
 * Permanently remove a loaded WASM plugin from the host. Called by
 * `PluginManager.uninstall` after lifecycle cleanup.
 */
export async function unloadWasmPlugin(pluginId: string, generation?: string): Promise<void> {
  if (!isWasmHostAvailable()) return
  const boundGeneration = generation ?? requireWasmGeneration(pluginId)
  if (wasmActivations.get(pluginId)?.generation === boundGeneration)
    wasmActivations.delete(pluginId)
  try {
    await invokeWasmHost("plugin_wasm_unload", { pluginId, generation: boundGeneration })
    if (wasmGenerations.get(pluginId) === boundGeneration) wasmGenerations.delete(pluginId)
  } catch (error) {
    wasmLoaderLogger.warn("WASM unload failed", {
      pluginId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}
