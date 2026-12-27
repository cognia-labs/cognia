// ADR-0028 / T2 — re-exec a plugin JS entry under the verified,
// bundled Node 26.3.1+ runtime
// `--permission` so the entry's filesystem / network / child-process
// surface is bounded by the manifest's declared `PluginPermission[]`.
//
// Composes with T1: even if a plugin spawns `bash`, the SDK builtin Bash
// is disabled in sandbox-enabled sessions (build-options adds it to
// `disallowedTools`) and the model routes through our `sandbox_*` tools
// instead.
//
// The loader builds a Node-target plugin definition from this helper;
// the manager reaches it through the normal load/activate lifecycle and
// kills the spawned process through the definition's deactivate hook.

import { getPluginI18nBundle } from "@/lib/i18n/plugin-i18n-registry"
import { decodeBase64, encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import type { PluginManifest, PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import { invoke } from "@tauri-apps/api/core"

/**
 * Permission scope inputs the plugin manifest carries. `PluginPermission`
 * is an opaque enum of permission strings (`"filesystem:read"`,
 * `"network:fetch"`, etc.); the manifest also separately carries the
 * concrete path / host lists the renderer-side permission UI consumes.
 *
 * Node 26's permission model gives us scoped filesystem flags, but its
 * network and subprocess switches are all-or-nothing. Those permissions
 * remain host-broker-only.
 */
export interface NodePermissionScope {
  /** Permissions declared on the plugin manifest. */
  permissions: ReadonlyArray<PluginPermission>
  /** Concrete read-allowed paths (absolute). */
  readPaths: ReadonlyArray<string>
  /** Concrete write-allowed paths (absolute). */
  writePaths: ReadonlyArray<string>
  /** Concrete host allowlist requested by the manifest. Never emitted as a broad grant. */
  netHosts: ReadonlyArray<string>
  /** Subprocess names requested by the manifest. Never emitted as a broad grant. */
  allowedSubprocesses: ReadonlyArray<string>
}

export type NodePermissionSupport =
  | { available: true }
  | {
      available: false
      reason: "network-broker-missing" | "subprocess-broker-missing"
    }

/** Project the native Node host's currently implemented permission boundary. */
export function nodePermissionSupport(permission: PluginPermission): NodePermissionSupport {
  if (
    permission === "network:fetch" ||
    permission === "network:upload" ||
    permission === "network:websocket"
  ) {
    return { available: false, reason: "network-broker-missing" }
  }
  if (
    permission === "shell:execute" ||
    permission === "process:spawn" ||
    permission === "process:persistent" ||
    permission === "endpoint:program"
  ) {
    return { available: false, reason: "subprocess-broker-missing" }
  }
  return { available: true }
}

export type PluginJsHostInvoker = <T>(command: string, args: Record<string, unknown>) => Promise<T>

export type PluginJsHostSubscriber = <T>(
  event: string,
  handler: (payload: T) => void
) => Promise<() => void> | (() => void)

/** Announces that the native host buffered a frame, or saw the child exit. */
export const NODE_FRAME_EVENT = "plugin:node:frame"

/**
 * Reserved callback id of the resident host: replaces its copy of the host
 * state. The state travels beside `args`, which the native host caps far below
 * the size a config may have. Mirrored in `scripts/plugin/node-plugin-host.mjs`.
 */
export const HOST_STATE_CALLBACK = "$state"

export interface HostPluginProcess {
  killed: boolean
  isRunning(): Promise<boolean>
  kill(): Promise<void>
}

export interface LaunchPluginJsOptions {
  pluginId: string
  entryPath: string
  scope: NodePermissionScope
  extraArgs?: ReadonlyArray<string>
  cwd?: string
  hostInvoker?: PluginJsHostInvoker
  /**
   * Event subscription of the host behind `hostInvoker`; Tauri events when
   * neither is given. A host that reports `frameEvents` at launch announces
   * every frame it buffers as {@link NODE_FRAME_EVENT}, so an idle plugin costs
   * no exchange calls. Any other host is polled.
   */
  hostSubscriber?: PluginJsHostSubscriber
  /**
   * Hear every change to the host state the child holds a copy of (its config
   * and the app locale). It must fire before the plugin's own change callbacks.
   */
  subscribeHostState?: (onChange: () => void) => () => void
  context?: object
  manifest?: PluginManifest
  requestTimeoutMs?: number
}

export interface LaunchPluginJsResult {
  command: string
  argv: string[]
  generation: string
  process: HostPluginProcess
  activation: NodePluginActivationSnapshot
  invokeCallback(callbackId: string, args: unknown[]): Promise<unknown>
  releaseCallback(callbackId: string): void
  deactivate(): Promise<void>
}

export interface NodePluginActivationSnapshot {
  hooks: unknown
  exports: Record<string, unknown>
}

function cleanAllowValues(values: ReadonlyArray<string>): string[] {
  return Array.from(
    new Set(
      values
        .map((value) => value.trim())
        .filter((value) => value.length > 0 && !value.includes("*"))
    )
  )
}

/**
 * Translate a permission scope into safe `--allow-*` flags for Node 26.3.1+.
 * Returns the argv prefix that callers prepend before the entry path.
 *
 * Node 26.3.1+ `--permission` semantics:
 *   - The flag itself ENABLES the permission model (everything is
 *     denied unless allowed).
 *   - Each filesystem path uses its own `--allow-fs-read=<path>` or
 *     `--allow-fs-write=<path>` flag. Node does not accept CSV path lists.
 *   - `--allow-net` is all-or-nothing and is therefore never emitted.
 *   - `--allow-child-process` is all-or-nothing, so it is not used for
 *     manifest subprocess allowlists.
 *
 * Empty lists translate to OMITTED flags, NOT to `*`. The fail-safe is
 * a deny.
 *
 * Pure: no I/O.
 */
export function nodePermissionArgs(scope: NodePermissionScope): string[] {
  const args: string[] = ["--permission"]
  const readPaths = cleanAllowValues(scope.readPaths)
  const writePaths = cleanAllowValues(scope.writePaths)
  const netHosts = cleanAllowValues(scope.netHosts)
  const allowedSubprocesses = cleanAllowValues(scope.allowedSubprocesses)
  if (netHosts.length > 0) {
    throw new Error(
      "Node network grants require a scoped host broker; refusing broad --allow-net access."
    )
  }
  if (allowedSubprocesses.length > 0) {
    throw new Error(
      "Node subprocess grants require a scoped host broker; refusing broad --allow-child-process access."
    )
  }
  if (readPaths.length > 0) {
    args.push(...readPaths.map((path) => `--allow-fs-read=${path}`))
  }
  if (writePaths.length > 0) {
    args.push(...writePaths.map((path) => `--allow-fs-write=${path}`))
  }
  return args
}

/**
 * Convert the manifest's coarse `PluginPermission[]` into the concrete
 * scope fields when the renderer-side permission grant didn't already
 * supply a precise list. Conservative: when a permission category is
 * declared but no specific paths are known, return an empty list so the
 * Node flag is OMITTED entirely. This is intentionally restrictive —
 * the manifest must surface its concrete paths somewhere (e.g.
 * `manifest.fileScope`) for those paths to land in the flag.
 */
export function deriveScopeFromManifest(
  permissions: ReadonlyArray<PluginPermission>,
  concrete: {
    readPaths?: string[]
    writePaths?: string[]
    netHosts?: string[]
    subprocesses?: string[]
  }
): NodePermissionScope {
  return {
    permissions,
    readPaths: concrete.readPaths ?? [],
    writePaths: concrete.writePaths ?? [],
    netHosts: concrete.netHosts ?? [],
    allowedSubprocesses: concrete.subprocesses ?? [],
  }
}

/**
 * Build the full argv to re-exec a plugin JS file. Result is the
 * sequence the native plugin host passes to its verified Node child process.
 */
export function buildLaunchArgv(
  entryPath: string,
  scope: NodePermissionScope,
  extraArgs: ReadonlyArray<string> = []
): string[] {
  return [...nodePermissionArgs(scope), entryPath, ...extraArgs]
}

const UNSAFE_SEGMENTS = new Set(["__proto__", "prototype", "constructor"])
const WIRE_KEYS = [
  "$callback",
  "$undefined",
  "$cogniaSecretRef",
  "$cogniaPlainObject",
  "$hostHandle",
  "$abortSignal",
  "$bytes",
  "$stream",
]
type WireFrame = Record<string, unknown> & { type: string; id?: string }

// Keep the child bootstrap self-contained. Mirror this allowlist in node-plugin-host.mjs.
function errorDetails(value: unknown) {
  const { name, code, retryable } = (value ?? {}) as Record<string, unknown>
  return {
    name: typeof name === "string" ? name.slice(0, 128) : "Error",
    ...(typeof code === "string"
      ? { code: code.slice(0, 256) }
      : Number.isFinite(code)
        ? { code }
        : {}),
    ...(typeof retryable === "boolean" ? { retryable } : {}),
  }
}

function safeSegments(path: string): string[] {
  const segments = path ? path.split(".") : []
  if (segments.some((segment) => !segment || UNSAFE_SEGMENTS.has(segment))) {
    throw new Error(`Node plugin requested an unsafe context path: ${path}`)
  }
  return segments
}

export function encodeNodePluginValue(
  value: unknown,
  onFunction: (value: (...args: never[]) => unknown, path: string[]) => unknown,
  path: string[] = [],
  seen = new WeakSet<object>(),
  onSignal?: (value: AbortSignal) => unknown
): unknown {
  if (typeof value === "function") return onFunction(value as (...args: never[]) => unknown, path)
  if (value === undefined) return { $undefined: true }
  if (value === null || typeof value !== "object") return value
  if (value instanceof Uint8Array) return { $bytes: encodeBase64(value) }
  if (onSignal && value instanceof AbortSignal) return onSignal(value)
  if (seen.has(value)) throw new Error("Node plugin value contains a cycle")
  seen.add(value)
  const entries = Object.entries(value).map(([key, item]) => [
    key,
    encodeNodePluginValue(item, onFunction, [...path, key], seen, onSignal),
  ])
  seen.delete(value)
  if (Array.isArray(value)) return entries.map(([, item]) => item)
  const encoded = Object.fromEntries(entries)
  if (
    Object.getOwnPropertyDescriptor(value, Symbol.for("cognia.plugin.secretRef"))?.value === true
  ) {
    return { $cogniaSecretRef: encoded }
  }
  return WIRE_KEYS.some((key) => Object.hasOwn(value, key))
    ? { $cogniaPlainObject: entries }
    : encoded
}

export function reviveNodePluginValue(
  value: unknown,
  callback: (id: string, args: unknown[]) => Promise<unknown>,
  hostHandle?: (reference: { id: string; path?: string[] }) => unknown,
  onCallbackCreated?: (fn: (...args: unknown[]) => Promise<unknown>, id: string) => void,
  onSignal?: (id: string) => AbortSignal
): unknown {
  const revive = (item: unknown) =>
    reviveNodePluginValue(item, callback, hostHandle, onCallbackCreated, onSignal)
  if (Array.isArray(value)) return value.map(revive)
  if (!value || typeof value !== "object") return value
  const record = value as Record<string, unknown>
  const reviveObject = (object: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(object).map(([key, item]) => [key, revive(item)]))
  if (Object.keys(record).length === 1) {
    if (record.$undefined === true) return undefined
    if (typeof record.$bytes === "string") return decodeBase64(record.$bytes)
    if (record.$abortSignal && onSignal) {
      return onSignal((record.$abortSignal as { id: string }).id)
    }
    if (Array.isArray(record.$cogniaPlainObject)) {
      return Object.fromEntries(
        record.$cogniaPlainObject.map(([key, item]: [string, unknown]) => [key, revive(item)])
      )
    }
    if (record.$cogniaSecretRef && typeof record.$cogniaSecretRef === "object") {
      return Object.defineProperty(
        reviveObject(record.$cogniaSecretRef as Record<string, unknown>),
        Symbol.for("cognia.plugin.secretRef"),
        { value: true }
      )
    }
    if (typeof record.$callback === "string") {
      const callbackId = record.$callback
      const fn = (...args: unknown[]) => callback(callbackId, args)
      onCallbackCreated?.(fn, callbackId)
      return fn
    }
    if (record.$hostHandle && hostHandle)
      return hostHandle(record.$hostHandle as { id: string; path?: string[] })
  }
  return reviveObject(record)
}

function bounded<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Node plugin ${label} timed out`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export async function launchPluginJs(
  options: LaunchPluginJsOptions
): Promise<LaunchPluginJsResult> {
  if (!options.pluginId.trim()) throw new Error("launchPluginJs: pluginId is required")
  if (!options.entryPath.trim())
    throw new Error(`launchPluginJs: entryPath is required for ${options.pluginId}`)
  if (!options.cwd?.trim())
    throw new Error(`launchPluginJs: cwd is required for ${options.pluginId}`)
  const argv = buildLaunchArgv(options.entryPath, options.scope, options.extraArgs ?? [])
  if (argv.some((arg) => arg.includes("*")))
    throw new Error(`launchPluginJs: wildcard grants are forbidden for ${options.pluginId}`)
  const hostInvoker = options.hostInvoker ?? invoke
  const launched = await hostInvoker<{
    command: string
    argv: string[]
    generation: string
    frameEvents?: boolean
  }>("plugin_launch_js", {
    pluginId: options.pluginId,
    pluginPath: options.cwd,
    entry: options.entryPath,
    extraArgs: options.extraArgs ?? [],
  })
  const identity = {
    pluginId: options.pluginId,
    pluginPath: options.cwd,
    entry: options.entryPath,
    generation: launched.generation,
  }
  const context = (options.context ?? {}) as Record<string, unknown>
  const timeoutMs = options.requestTimeoutMs ?? 120_000
  const requests = new Map<
    string,
    {
      resolve: (frame: WireFrame) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
      kind: string
    }
  >()
  const handles = new Map<string, { value: unknown; cleanup: boolean }>()
  const handleCalls = new Map<string, Promise<unknown>>()
  const hostCalls = new Map<string, Set<Promise<unknown>>>()
  const outbox: WireFrame[] = []
  let sequence = 0
  let closed = false
  let terminalError: Error | undefined
  let stopping: Promise<void> | undefined
  let eventPushActive = false
  let unlistenFrameEvents: (() => void) | null = null
  let unsubscribeHostState: (() => void) | undefined
  let wakeSignal = false
  let wakeResolver: (() => void) | null = null
  const wakePump = () => {
    wakeSignal = true
    const resolver = wakeResolver
    wakeResolver = null
    resolver?.()
  }
  const waitForWake = (maxWaitMs: number): Promise<void> => {
    if (wakeSignal || closed) {
      wakeSignal = false
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wakeResolver = null
        wakeSignal = false
        resolve()
      }, maxWaitMs)
      wakeResolver = () => {
        clearTimeout(timer)
        wakeResolver = null
        wakeSignal = false
        resolve()
      }
    })
  }
  const enqueueOutbox = (frame: WireFrame) => {
    if (closed) return
    outbox.push(frame)
    wakePump()
  }
  // Bind listeners to a request (or the whole generation for lifecycle.signal).
  const signals = new Map<string, Map<AbortSignal, { id: string; remove: () => void }>>()
  const encodeSignal = (scope: string, signal: AbortSignal) => {
    let listeners = signals.get(scope)
    if (!listeners) {
      listeners = new Map()
      signals.set(scope, listeners)
    }
    let listener = listeners.get(signal)
    if (!listener) {
      const id = `${scope}:${listeners.size}`
      const abort = () => enqueueOutbox({ type: "abort", signalId: id })
      if (!signal.aborted) signal.addEventListener("abort", abort, { once: true })
      listener = { id, remove: () => signal.removeEventListener("abort", abort) }
      listeners.set(signal, listener)
    }
    return { $abortSignal: { id: listener.id, aborted: signal.aborted } }
  }
  const releaseSignals = (scope: string) => {
    signals.get(scope)?.forEach(({ remove }) => remove())
    signals.delete(scope)
  }
  const releaseCallback = (callbackId: string) => {
    if (closed || !callbackId) return
    enqueueOutbox({ type: "releaseCallback", callbackId })
  }
  const callbackFinalizer =
    typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry<string>((callbackId) => {
          releaseCallback(callbackId)
        })
      : null
  const childSignals = new Map<string, AbortController>()
  const reviveWithCleanup = (value: unknown, onSignal?: (id: string) => AbortSignal): unknown =>
    reviveNodePluginValue(
      value,
      invokeCallback,
      resolveHostHandle,
      callbackFinalizer
        ? (fn, id) => {
            callbackFinalizer.register(fn, id)
          }
        : undefined,
      onSignal
    )
  const errorOf = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
  const disposeHandle = async (value: unknown) => {
    if (typeof value === "function") await value()
    else if (value && typeof value === "object") {
      const handle = value as Record<string, unknown>
      for (const name of ["dispose", "unsubscribe", "unregister", "close"]) {
        if (typeof handle[name] === "function") {
          await (handle[name] as () => unknown).call(handle)
          break
        }
      }
    }
  }
  const cleanupHandles = async () => {
    const entries = [...handles.entries()].filter(([, handle]) => handle.cleanup)
    handles.clear()
    const results = await Promise.allSettled(
      entries.map(([, handle]) => bounded(disposeHandle(handle.value), 5_000, "handle disposal"))
    )
    results.forEach((result, index) => {
      if (result.status === "rejected") handles.set(...entries[index])
    })
    const failure = results.find((result) => result.status === "rejected")
    if (failure?.status === "rejected") throw failure.reason
  }
  const process: HostPluginProcess = {
    killed: false,
    async isRunning() {
      if (process.killed || closed) return false
      return hostInvoker<boolean>("plugin_js_status", {
        pluginId: options.pluginId,
        generation: launched.generation,
      })
    },
    kill() {
      if (stopping) return stopping
      stopping = (async () => {
        closed = true
        wakePump()
        unsubscribeHostState?.()
        unsubscribeHostState = undefined
        const unlisten = unlistenFrameEvents
        unlistenFrameEvents = null
        try {
          unlisten?.()
        } catch {
          // Best-effort event cleanup on teardown.
        }
        for (const pending of requests.values()) {
          clearTimeout(pending.timer)
          pending.reject(new Error("Node plugin stopped"))
        }
        requests.clear()
        for (const scope of signals.keys()) releaseSignals(scope)
        for (const controller of childSignals.values()) controller.abort()
        childSignals.clear()
        hostCalls.clear()
        outbox.length = 0
        let disposalError: unknown
        try {
          await cleanupHandles()
        } catch (error) {
          disposalError = error
        }
        try {
          if (!process.killed)
            await bounded(
              hostInvoker<void>("plugin_stop_js", {
                pluginId: options.pluginId,
                generation: launched.generation,
              }),
              5_000,
              "stop"
            )
        } catch (error) {
          if (disposalError)
            throw new AggregateError(
              [disposalError, error],
              "Node plugin handle cleanup and stop failed"
            )
          throw error
        }
        process.killed = true
        if (disposalError) throw disposalError
      })()
      void stopping.catch(() => {
        stopping = undefined
      })
      return stopping
    },
  }
  const request = (frame: WireFrame, budget = timeoutMs) => {
    if (closed) return Promise.reject(terminalError ?? new Error("Node plugin stopped"))
    const id = frame.id ?? `request:${++sequence}`
    return new Promise<WireFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(id)
        hostCalls.delete(id)
        signals.get(id)?.forEach(({ id: signalId }) => enqueueOutbox({ type: "abort", signalId }))
        reject(new Error("Node plugin request timed out"))
      }, budget)
      requests.set(id, { resolve, reject, timer, kind: frame.type })
      enqueueOutbox({ ...frame, id })
    })
  }
  const encode = (value: unknown, id: string, cleanup = true) => {
    let hasHandle = false
    const encoded = encodeNodePluginValue(
      value,
      (_fn, path) => {
        hasHandle = true
        return { $hostHandle: { id, path } }
      },
      [],
      undefined,
      cleanup ? undefined : (signal) => encodeSignal(id, signal)
    )
    if (value instanceof Uint8Array) return encoded
    hasHandle ||= Boolean(
      value &&
      typeof value === "object" &&
      [...Object.keys(value), "dispose", "unsubscribe", "unregister", "close"].some(
        (key) => typeof (value as Record<string, unknown>)[key] === "function"
      )
    )
    if (hasHandle) handles.set(id, { value, cleanup })
    if (
      hasHandle &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      return { $hostHandle: { id, path: [], properties: encoded } }
    }
    return encoded
  }
  const resolveHostHandle = (reference: { id: string; path?: string[] }) => {
    if (!handles.has(reference.id))
      throw new Error("Node plugin requested an unavailable host handle")
    let value = handles.get(reference.id)?.value
    let owner: unknown
    for (const segment of safeSegments((reference.path ?? []).join("."))) {
      owner = value
      value =
        value && (typeof value === "object" || typeof value === "function")
          ? (value as Record<string, unknown>)[segment]
          : undefined
    }
    return typeof value === "function" && owner ? value.bind(owner) : value
  }
  const prepareArgs = async (value: unknown, signalIds: string[]): Promise<void> => {
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    if (Object.keys(record).length === 1 && record.$hostHandle) {
      const id = (record.$hostHandle as { id: string }).id
      if (handleCalls.has(id)) await handleCalls.get(id)
      return
    }
    if (Object.keys(record).length === 1 && record.$abortSignal) {
      const { id, aborted } = record.$abortSignal as Record<string, unknown>
      if (typeof id !== "string" || typeof aborted !== "boolean" || childSignals.has(id))
        throw new Error("Invalid Node plugin abort signal")
      const controller = new AbortController()
      if (aborted) controller.abort()
      childSignals.set(id, controller)
      signalIds.push(id)
      return
    }
    await Promise.all(Object.values(record).map((item) => prepareArgs(item, signalIds)))
  }
  const invokeCallback = async (callbackId: string, args: unknown[]) => {
    const id = `request:${++sequence}`
    try {
      const frame = await request({
        type: "invoke",
        id,
        callbackId,
        args: encode(args, id, false),
      })
      return reviveWithCleanup(frame.value)
    } finally {
      releaseSignals(id)
    }
  }
  const execute = async (frame: WireFrame, signalIds: string[]) => {
    const id = frame.id as string
    const path = safeSegments(String(frame.path ?? ""))
    // Register signals before yielding so an abort in this same batch reaches the call.
    await prepareArgs(frame.args, signalIds)
    let owner: unknown = context
    if (frame.handle) {
      const handleId = String(frame.handle)
      if (handleCalls.has(handleId)) await handleCalls.get(handleId)
      if (!handles.has(handleId))
        throw new Error("Node plugin requested an unavailable host handle")
      owner = handles.get(handleId)?.value
    } else if (!path.length) throw new Error("Node plugin requested an empty context path")
    let method = owner
    for (const segment of path) {
      if (!method || (typeof method !== "object" && typeof method !== "function"))
        throw new Error("Node plugin requested unavailable context method")
      owner = method
      method = (method as Record<string, unknown>)[segment]
    }
    if (typeof method !== "function")
      throw new Error(`Node plugin requested unavailable context method: ${frame.path}`)
    if (closed) throw new Error("Node plugin stopped")
    const args = reviveWithCleanup(frame.args, (signalId) => childSignals.get(signalId)!.signal)
    if (!Array.isArray(args)) throw new Error("Node plugin context arguments must be an array")
    const value = await method.apply(owner, args)
    if (value && typeof value === "object" && typeof value[Symbol.asyncIterator] === "function") {
      const iterator = value[Symbol.asyncIterator]() as AsyncIterator<unknown>
      const release = () => {
        handles.delete(id)
        for (const signalId of signalIds) childSignals.delete(signalId)
      }
      const stream = {
        async next() {
          try {
            const item = await iterator.next()
            if (item.done) release()
            return item
          } catch (error) {
            release()
            throw error
          }
        },
        async return() {
          release()
          await iterator.return?.()
          return { done: true }
        },
        dispose() {
          return this.return()
        },
      }
      if (closed) return stream.return()
      handles.set(id, { value: stream, cleanup: true })
      return { $stream: id }
    }
    if (
      frame.handle &&
      (!path.length ||
        ["dispose", "unsubscribe", "unregister", "close"].includes(path.at(-1) ?? ""))
    )
      handles.delete(String(frame.handle))
    if (closed) {
      await disposeHandle(value)
      return { $undefined: true }
    }
    return encode(value, id)
  }
  // Rust limits each exchange to 2 MiB. Reserve space for the envelope.
  const bytePartSize = 1024 * 1024
  const maxEncodedBytes = Math.ceil((32 * 1024 * 1024) / 3) * 4
  let binaryWrite: { id: string; parts: string[] } | undefined
  const receive = (frame: WireFrame) => {
    if (closed) return
    if (frame.type === "abort") {
      childSignals.get(String(frame.signalId))?.abort()
      return
    }
    if (frame.type === "bytePart") {
      if (
        typeof frame.id !== "string" ||
        typeof frame.value !== "string" ||
        frame.value.length !== bytePartSize
      )
        throw new Error("Invalid Node binary fragment")
      binaryWrite ??= { id: frame.id, parts: [] }
      if (
        binaryWrite.id !== frame.id ||
        (binaryWrite.parts.length + 1) * bytePartSize > maxEncodedBytes
      )
        throw new Error("Invalid Node binary write sequence")
      binaryWrite.parts.push(frame.value)
      return
    }
    if (frame.type === "call") {
      const id = frame.id as string
      if (binaryWrite) {
        const content = Array.isArray(frame.args) ? frame.args[1] : null
        if (
          id !== binaryWrite.id ||
          frame.path !== "fs.writeBinary" ||
          typeof content?.$bytes !== "string" ||
          binaryWrite.parts.length * bytePartSize + content.$bytes.length > maxEncodedBytes
        )
          throw new Error("Invalid final Node binary fragment")
        content.$bytes = binaryWrite.parts.join("") + content.$bytes
        binaryWrite = undefined
      }
      const signalIds: string[] = []
      const task = bounded(execute(frame, signalIds), timeoutMs, "host call")
      handleCalls.set(id, task)
      const ownerId = String(frame.requestId ?? "")
      if (requests.has(ownerId)) {
        const calls = hostCalls.get(ownerId) ?? new Set<Promise<unknown>>()
        calls.add(task)
        hostCalls.set(ownerId, calls)
      }
      task
        .then(
          (value) => {
            if (closed) return
            if (
              value &&
              typeof value === "object" &&
              "$bytes" in value &&
              typeof value.$bytes === "string"
            ) {
              const data = value.$bytes
              let start = 0
              while (data.length - start > bytePartSize) {
                enqueueOutbox({
                  type: "reply",
                  id,
                  bytePart: data.slice(start, start + bytePartSize),
                })
                start += bytePartSize
              }
              value = { $bytes: data.slice(start) }
            }
            enqueueOutbox({ type: "reply", id, value })
          },
          (error) => {
            for (const signalId of signalIds) childSignals.get(signalId)?.abort()
            if (!closed)
              enqueueOutbox({
                type: "reply",
                id,
                error: errorOf(error).message.slice(0, 8192),
                errorDetails: errorDetails(error),
              })
            const pending = requests.get(ownerId)
            if (pending?.kind === "activate") {
              clearTimeout(pending.timer)
              requests.delete(ownerId)
              pending.reject(errorOf(error))
            }
          }
        )
        .finally(() => {
          if (!handles.has(id)) for (const signalId of signalIds) childSignals.delete(signalId)
          hostCalls.get(ownerId)?.delete(task)
          handleCalls.delete(id)
        })
      return
    }
    const id = frame.id as string
    const pending = requests.get(id)
    if (!pending) return
    if (frame.type === "error") {
      requests.delete(id)
      clearTimeout(pending.timer)
      hostCalls.delete(id)
      pending.reject(
        Object.assign(new Error(String(frame.error)), errorDetails(frame.errorDetails))
      )
      return
    }
    const calls = hostCalls.get(id)
    hostCalls.delete(id)
    const settled =
      pending.kind === "activate" ? Promise.all(calls ?? []) : Promise.allSettled(calls ?? [])
    settled
      .then(
        () => pending.resolve(frame),
        (error) => pending.reject(errorOf(error))
      )
      .finally(() => {
        requests.delete(id)
        clearTimeout(pending.timer)
      })
  }
  const pump = async () => {
    try {
      while (!closed) {
        if (eventPushActive && outbox.length === 0 && !wakeSignal) {
          await waitForWake(requests.size > 0 ? 250 : 15_000)
          if (closed) break
        }
        wakeSignal = false
        const frames: WireFrame[] = []
        let bytes = 0
        while (outbox.length && frames.length < 32) {
          const size = new TextEncoder().encode(JSON.stringify(outbox[0])).length + 1
          if (size > 2 * 1024 * 1024)
            throw new Error("Node plugin frame exceeded the protocol limit")
          if (bytes + size > 2 * 1024 * 1024) break
          bytes += size
          frames.push(outbox.shift() as WireFrame)
        }
        const waitMs = frames.length ? 0 : eventPushActive ? 0 : 100
        const batch = await bounded(
          hostInvoker<{ frames: WireFrame[] }>("plugin_invoke_js_callback", {
            ...identity,
            callbackId: "$exchange",
            args: { frames, waitMs },
          }),
          5_000,
          "exchange"
        )
        if (!Array.isArray(batch.frames)) throw new Error("Invalid Node plugin exchange response")
        for (const frame of batch.frames) receive(frame)
        if (batch.frames.length >= 32 || binaryWrite) {
          wakeSignal = true
        } else if (!eventPushActive && !batch.frames.length && !outbox.length) {
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
      }
    } catch (error) {
      terminalError = errorOf(error)
      for (const pending of requests.values()) {
        clearTimeout(pending.timer)
        pending.reject(errorOf(error))
      }
      requests.clear()
      closed = true
      wakePump()
      try {
        await process.kill()
      } catch (cleanupError) {
        terminalError = new AggregateError(
          [error, cleanupError],
          "Node plugin transport and cleanup failed"
        )
      }
    }
  }
  try {
    const onFrameEvent = (payload?: { pluginId?: string; generation?: string }) => {
      if (payload?.pluginId === options.pluginId && payload.generation === launched.generation)
        wakePump()
    }
    const subscribe: PluginJsHostSubscriber | undefined =
      options.hostSubscriber ??
      (options.hostInvoker
        ? undefined
        : async (event, handler) => {
            const { listen } = await import("@tauri-apps/api/event")
            return listen(event, ({ payload }) => handler(payload as never))
          })
    if (launched.frameEvents && subscribe) {
      try {
        unlistenFrameEvents = await subscribe(NODE_FRAME_EVENT, onFrameEvent)
        eventPushActive = true
      } catch {
        eventPushActive = false
      }
    }
    const i18n = context.i18n as
      | {
          getCurrentLocale?: () => string
          getAvailableLocales?: () => string[]
          getLocaleName?: (locale: string) => string
        }
      | undefined
    const locales = i18n?.getAvailableLocales?.() ?? []
    const permissions = context.permissions as
      { getGrantedPermissions?: () => string[] } | undefined
    const configuration = context.configuration as
      { getAll?: () => Record<string, unknown> } | undefined
    const readConfig = () => context.config ?? configuration?.getAll?.() ?? {}
    const encodeHostState = () =>
      encodeNodePluginValue({ config: readConfig(), locale: i18n?.getCurrentLocale?.() }, () => {
        throw new Error("Node plugin host state contains a function")
      })
    const snapshot = encodeNodePluginValue(
      {
        pluginId: context.pluginId ?? options.pluginId,
        pluginPath: context.pluginPath ?? options.cwd,
        manifest: context.manifest ?? options.manifest ?? {},
        config: readConfig(),
        capabilities: context.capabilities,
        local: {
          permissions: permissions?.getGrantedPermissions?.() ?? [],
          i18n: i18n
            ? {
                locale: i18n.getCurrentLocale?.() ?? "en",
                locales,
                localeNames: Object.fromEntries(
                  locales.map((locale) => [locale, i18n.getLocaleName?.(locale) ?? locale])
                ),
                messages: getPluginI18nBundle(options.pluginId)?.messages ?? {},
              }
            : undefined,
        },
      },
      () => {
        throw new Error("Node plugin snapshot contains a function")
      }
    ) as Record<string, unknown>
    const lifecycle = context.lifecycle as { signal?: AbortSignal } | undefined
    if (lifecycle?.signal instanceof AbortSignal) {
      snapshot.lifecycleSignal = encodeSignal("generation", lifecycle.signal)
    }
    // No await between the snapshot above and this request: a change in between
    // would reach the child before the state it replaces.
    let sentHostState = JSON.stringify(encodeHostState())
    unsubscribeHostState = options.subscribeHostState?.(() => {
      if (closed) return
      const state = encodeHostState()
      const serialized = JSON.stringify(state)
      if (serialized === sentHostState) return
      sentHostState = serialized
      enqueueOutbox({ type: "invoke", callbackId: HOST_STATE_CALLBACK, args: [], state })
    })
    const activationRequest = request({ type: "activate", snapshot }, Math.min(timeoutMs, 30_000))
    void pump()
    const frame = await activationRequest
    const activation: NodePluginActivationSnapshot = {
      hooks: reviveWithCleanup(frame.hooks),
      exports: reviveWithCleanup(frame.exports) as Record<string, unknown>,
    }
    return {
      command: launched.command,
      argv: launched.argv,
      generation: launched.generation,
      process,
      activation,
      invokeCallback,
      releaseCallback,
      async deactivate() {
        if (closed) {
          await process.kill()
          return
        }
        const id = "deactivate"
        const budget = Math.min(timeoutMs, 5_000)
        const completion = request({ type: "deactivate", id }, budget)
        void completion.catch(() => {})
        // The existing native command starts deactivation; the exchange pump
        // continues serving nested calls until its result arrives.
        const queued = outbox.findIndex((frame) => frame.id === id)
        if (queued >= 0) outbox.splice(queued, 1)
        try {
          await bounded(hostInvoker<void>("plugin_deactivate_js", identity), budget, "deactivation")
          await completion
        } catch (error) {
          try {
            await process.kill()
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              "Node plugin deactivation and cleanup failed"
            )
          }
          throw error
        }
        await process.kill()
      },
    }
  } catch (error) {
    try {
      await process.kill()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Node plugin activation and cleanup failed")
    }
    throw error
  }
}
