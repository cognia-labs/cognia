/**
 * Routes `host_request` frames from a Python plugin onto the host's `ctx.*`
 * API surface (ADR-0145).
 *
 * A Python plugin has no direct access to anything: its process speaks NDJSON
 * over stdio and nothing else. `cognia.ctx.agent.run(...)` therefore writes a
 * `host_request` frame, which Rust forwards here, which resolves the dotted
 * method against the plugin's own `PluginContext` and answers with
 * `plugin_python_host_response`.
 *
 * **Permissions are not enforced here, deliberately.** The context handed to
 * this router is the one `createFullPluginContext` already wrapped in
 * `createGuardedAPI`, so every namespace carries the same manifest-permission
 * gate a TypeScript plugin hits. Re-checking here would mean a second copy of
 * the permission table to drift out of sync — the failure mode ADR-0087
 * recorded when the contract started lying about python capabilities.
 */

import { PLUGIN_API_NAMESPACE_CONTRACTS } from "@cognia/plugin-contract/contracts/catalog"
import { decodeBase64, encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import type { PersistentProcessErrorShape } from "@cognia/plugin-contract/types/plugin/index"
import type { PluginContext, PluginLogger } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginAgentRun } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"

/** One plugin → host RPC frame, as it arrives from the Rust runtime. */
export interface PythonHostRequestFrame {
  pluginId: string
  /** Host lifecycle generation; echoed back so a respawn can't be answered. */
  generation: string
  /** Plugin-assigned id, unique within one host process. */
  requestId: number
  /** Dotted path into the context, e.g. `agent.run`, `agent.sessions.send`. */
  method: string
  params: unknown
  /**
   * The tool call that asks, as the plugin's process names it. A call that the
   * Host has not opened, or that is over, stands for no workspace.
   */
  invocationId?: string
}

/** What the router decided; the caller writes it back over the wire. */
export type PythonHostCallOutcome = { ok: true; result: unknown } | { ok: false; error: string }

export interface PythonHostRequestDeps {
  /** The plugin's guarded context, or null/undefined when it isn't loaded. */
  getContext: (pluginId: string) => PluginContext | null | undefined
}

/**
 * Segments that must never be traversed. `__proto__` / `prototype` /
 * `constructor` are the prototype-pollution triple; a leading underscore is
 * how the rest of the plugin surface marks something private, and the Python
 * side refuses to *emit* those — this refuses to *honour* them, so a
 * hand-written frame can't reach further than the SDK can.
 */
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"])

function isTraversable(value: unknown): value is Record<string, unknown> {
  return (typeof value === "object" && value !== null) || typeof value === "function"
}

/**
 * Split a `host_request` params object back into a call's arguments.
 *
 * Mirrors `_pack_params` in `host.py`: keyword calls arrive as the object
 * itself, positional calls as a lone `args` array. A mixed call (`f(a, b=1)`)
 * packs both, and unpacks here as the single object it became — the SDK's
 * typed layer keeps callers off that path.
 */
export function unpackHostCallArgs(params: unknown): unknown[] {
  if (params === undefined || params === null) return []
  if (Array.isArray(params)) return params
  if (typeof params !== "object") return [params]
  const record = params as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) return []
  if (keys.length === 1 && keys[0] === "args" && Array.isArray(record.args)) {
    return record.args
  }
  return [record]
}

/**
 * Calls whose options name the tool call that they belong to, with the position
 * of the options. A Python tool does not see that id, so the router adds it:
 * with two tool calls at once the Host could not tell otherwise whose workspace
 * is meant.
 */
const INVOCATION_OPTIONS: ReadonlyMap<string, number> = new Map([["persistentProcesses.start", 1]])

function nameInvocation(method: string, args: unknown[], invocationId: string | undefined): void {
  const position = INVOCATION_OPTIONS.get(method)
  if (position === undefined || !invocationId) return
  const options = args[position] ?? {}
  // Anything else is refused by the call itself.
  if (!isTraversable(options)) return
  args[position] = { ...options, invocationId: options.invocationId ?? invocationId }
}

/** Only the text of an error crosses to Python, so its reason has to be in it. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const { reason } = error as Partial<PersistentProcessErrorShape>
  return error.name === "PersistentProcessError" && reason
    ? `${reason}: ${error.message}`
    : error.message
}

/**
 * Why a Python plugin cannot call `method` at all, or undefined when it can. The
 * catalog decides, so `ctx.supports()` and the refusal of a call cannot disagree.
 * A raw path the catalog does not list resolves against the context instead.
 */
function pythonRefusal(method: string): string | undefined {
  const [namespaceId, ...rest] = method.split(".")
  const namespace = PLUGIN_API_NAMESPACE_CONTRACTS.find((entry) => entry.id === namespaceId)
  const methodPath = rest.join(".")
  const contract = namespace?.methods.find(
    (entry) => entry.name === methodPath || methodPath.startsWith(`${entry.name}.`)
  )
  if (namespace && !(contract?.runtimes ?? namespace.runtimes).includes("python")) {
    return `host call '${method}' is unavailable to python plugins`
  }
  if (contract?.takesCallback || contract?.resourceEffect.kind === "returned-disposer") {
    return `host call '${method}' registers a host-side callback; declare the contribution in plugin.json instead`
  }
  if (contract && contract.name !== methodPath) {
    return `host call '${method}' traverses a callable method`
  }
  return undefined
}

function isCataloguedPythonMethod(method: string): boolean {
  const [namespaceId, ...rest] = method.split(".")
  return (
    PLUGIN_API_NAMESPACE_CONTRACTS.find((entry) => entry.id === namespaceId)?.methods.some(
      (entry) => entry.name === rest.join(".")
    ) === true && pythonRefusal(method) === undefined
  )
}

/**
 * The logger a Python child logger stands for. A logger cannot cross, so Python
 * keeps the steps that made it and sends them with every line.
 */
function derivedLogger(logger: PluginLogger, steps: unknown): PluginLogger {
  if (!Array.isArray(steps)) throw new Error("Invalid Python logger")
  return steps.reduce<PluginLogger>((current, step) => {
    const [kind, value] = Array.isArray(step) ? step : []
    if (kind === "child" && typeof value === "string" && current.child) return current.child(value)
    if (kind === "withContext" && isTraversable(value) && current.withContext)
      return current.withContext(value)
    throw new Error("Invalid Python logger")
  }, logger)
}

/**
 * An agent run as a pull stream: first the run's id, which a TypeScript plugin
 * reads off the run, then its events. Closing the stream aborts the run through
 * the signal it was started with.
 */
function agentRunEvents(run: PluginAgentRun): AsyncIterable<unknown> {
  const events = run[Symbol.asyncIterator]()
  let announced = false
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (announced) return events.next()
        announced = true
        return Promise.resolve({
          done: false,
          value: { type: "run-start", agentId: run.agentId },
        })
      },
      return: () => events.return?.() ?? Promise.resolve({ done: true, value: undefined }),
    }),
  }
}

interface PythonStream {
  iterator: AsyncIterator<unknown>
  /** The read a quiet stream has not answered yet; the next pull waits for it too. */
  reading?: Promise<IteratorResult<unknown>>
  close: () => Promise<void>
  release: () => void
  pulling: boolean
  lastActiveAt: number
}

const MAX_PYTHON_STREAMS = 64
const PYTHON_STREAM_IDLE_TTL_MS = 5 * 60 * 1000
/**
 * How long one pull waits before it says that nothing came yet. Well under the
 * plugin's host-call timeout, which would otherwise end a run whose tool is busy.
 */
const PYTHON_STREAM_QUIET_MS = 30 * 1000
const MAX_COLLAPSED_CHUNKS = 4096
const MAX_COLLAPSED_BYTES = 16 * 1024 * 1024

const pythonStreams = new WeakMap<PluginContext, Map<string, PythonStream>>()

function sweepIdlePythonStreams(streams: Map<string, PythonStream>, now: number): void {
  for (const stream of [...streams.values()]) {
    if (!stream.pulling && now - stream.lastActiveAt >= PYTHON_STREAM_IDLE_TTL_MS) {
      void stream.close().catch(() => undefined)
    }
  }
}

// Chat, agent runs and streaming RPC share one pull protocol. Chat and agent runs
// can also be awaited whole. Each stream allows one pending read and an explicit close.
async function streamCall(
  context: PluginContext,
  generation: string,
  method: string,
  params: unknown,
  invoke: (...args: unknown[]) => AsyncIterable<unknown>
) {
  if (!isTraversable(params)) throw new Error("Missing Python stream command")
  const command = params.$stream
  if (!isTraversable(command) || typeof command.id !== "string" || !command.id)
    throw new Error("Invalid Python stream command")
  const key = JSON.stringify([generation, method, command.id])
  const streams = pythonStreams.get(context) ?? new Map<string, PythonStream>()
  const now = Date.now()
  sweepIdlePythonStreams(streams, now)
  if (command.action === "open") {
    if (streams.has(key)) throw new Error("Python stream already open")
    if (streams.size >= MAX_PYTHON_STREAMS) {
      throw new Error(`Python stream concurrency limit (${MAX_PYTHON_STREAMS}) exceeded`)
    }
    const signal = context.lifecycle?.signal
    signal?.throwIfAborted()
    if (!Array.isArray(params.args)) throw new Error("Missing Python stream arguments")
    const controller = new AbortController()
    let source: AsyncIterable<unknown>
    if (method === "ai.chat") {
      const [messages, options] = params.args
      source = invoke(messages, { ...options, signal: controller.signal })
    } else if (method === "agent.runStreamed") {
      const [prompt, options] = params.args
      source = agentRunEvents(
        invoke(prompt, { ...options, abortSignal: controller.signal }) as PluginAgentRun
      )
    } else {
      const [target, name, args = [], options] = params.args
      if (typeof target !== "string" || typeof name !== "string" || !Array.isArray(args))
        throw new Error("Invalid Python streaming RPC arguments")
      const timeoutMs = options?.timeoutMs
      if (timeoutMs !== undefined && !Number.isFinite(timeoutMs))
        throw new Error("Invalid Python streaming RPC timeout")
      source = invoke(target, name, args, { timeoutMs, signal: controller.signal })
    }
    const iterator = source[Symbol.asyncIterator]()
    let released = false
    const release = () => {
      if (released) return
      released = true
      streams.delete(key)
      signal?.removeEventListener("abort", cancel)
    }
    const close = async () => {
      if (released) return
      release()
      controller.abort()
      await iterator.return?.()
    }
    const cancel = () =>
      void close().catch(() => {
        // The plugin is gone and cannot receive the provider's close error.
      })
    signal?.addEventListener("abort", cancel, { once: true })
    streams.set(key, { iterator, close, pulling: false, release, lastActiveAt: now })
    pythonStreams.set(context, streams)
    return null
  }
  const stream = streams.get(key)
  if (command.action === "close") {
    await stream?.close()
    return null
  }
  if (!stream || command.action !== "next") throw new Error("Unknown Python stream")
  if (stream.pulling) throw new Error("Python stream already has a pending read")
  stream.pulling = true
  stream.lastActiveAt = now
  try {
    if (!stream.reading) {
      stream.reading = stream.iterator.next()
      // Nobody waits for it when the stream is closed between two pulls.
      stream.reading.catch(() => undefined)
    }
    let quiet: ReturnType<typeof setTimeout> | undefined
    const item = await Promise.race([
      stream.reading,
      new Promise<undefined>((resolve) => {
        quiet = setTimeout(resolve, PYTHON_STREAM_QUIET_MS, undefined)
      }),
    ]).finally(() => clearTimeout(quiet))
    stream.lastActiveAt = Date.now()
    if (!item) return { done: false, waiting: true }
    stream.reading = undefined
    if (item.done) {
      stream.release()
      return { done: true }
    }
    return { done: false, value: toWireValue(item.value) }
  } catch (error) {
    // A failed serialization can leave the provider suspended at a yield.
    await stream.close().catch(() => {
      // Preserve the original read error.
    })
    throw error
  } finally {
    stream.pulling = false
  }
}

/**
 * Resolve a dotted method path against a context and invoke it.
 *
 * Returns an outcome rather than throwing: every failure mode — unloaded
 * plugin, unknown namespace, permission denial from the guarded API — has to
 * reach the plugin as a value, because the alternative is a frame nobody
 * answers and a plugin that stalls until its own timeout.
 */
export async function routePythonHostRequest(
  frame: PythonHostRequestFrame,
  deps: PythonHostRequestDeps
): Promise<PythonHostCallOutcome> {
  if (frame.method === "ctx.supports") {
    const [method] = unpackHostCallArgs(frame.params)
    return { ok: true, result: typeof method === "string" && isCataloguedPythonMethod(method) }
  }
  const segments = frame.method.split(".").filter((part) => part.length > 0)
  if (segments.length < 2) {
    return {
      ok: false,
      error: `invalid host call '${frame.method}': expected '<namespace>.<method>'`,
    }
  }
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment) || segment.startsWith("_")) {
      return { ok: false, error: `host call '${frame.method}' traverses a private path` }
    }
  }

  // The catalog is authoritative for runtime availability as well as the SDK
  // proxy. Raw ctx.call frames must not resurrect JS-only callback/module APIs.
  // Preserve existing raw aliases not yet catalogued in an available namespace;
  // they still resolve against the permission-guarded context below.
  const refusal = pythonRefusal(segments.join("."))
  if (refusal) return { ok: false, error: refusal }
  if (frame.method === "logger.child" || frame.method === "logger.withContext") {
    return {
      ok: false,
      error: `host call '${frame.method}' returns a logger, which cannot cross; use ctx.${frame.method}(...), which keeps it in the plugin`,
    }
  }
  const contract = PLUGIN_API_NAMESPACE_CONTRACTS.find(
    (entry) => entry.id === segments[0]
  )?.methods.find((entry) => entry.name === segments.slice(1).join("."))

  const context = deps.getContext(frame.pluginId)
  if (!context) {
    return {
      ok: false,
      error: `plugin ${frame.pluginId} has no active context; host calls are unavailable`,
    }
  }

  let holder: unknown = context
  for (const segment of segments.slice(0, -1)) {
    if (!isTraversable(holder)) {
      return { ok: false, error: `host call '${frame.method}': '${segment}' is not available` }
    }
    holder = (holder as Record<string, unknown>)[segment]
    if (holder === undefined || holder === null) {
      return { ok: false, error: `host call '${frame.method}': '${segment}' is not available` }
    }
  }

  const methodName = segments[segments.length - 1]
  let params = frame.params
  if (segments[0] === "logger" && isTraversable(params) && "$logger" in params) {
    try {
      holder = derivedLogger(context.logger, params.$logger)
    } catch (error) {
      return { ok: false, error: describeFailure(error) }
    }
    params = { args: params.args }
  }
  if (!isTraversable(holder)) {
    return { ok: false, error: `host call '${frame.method}' is not available` }
  }
  const fn = (holder as Record<string, unknown>)[methodName]
  if (typeof fn !== "function") {
    return { ok: false, error: `host call '${frame.method}' is not a function` }
  }

  try {
    if (
      contract?.id.endsWith(".callStream") ||
      ((contract?.id === "ai.chat" || contract?.id === "agent.runStreamed") &&
        isTraversable(frame.params) &&
        "$stream" in frame.params)
    ) {
      const result = await streamCall(
        context,
        frame.generation,
        contract.id,
        frame.params,
        (...args) => fn.apply(holder, args)
      )
      return { ok: true, result }
    }
    const args = [...unpackHostCallArgs(params)]
    if (frame.method === "fs.writeBinary") {
      const content = args[1]
      if (
        Array.isArray(content) &&
        content.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
      )
        args[1] = Uint8Array.from(content)
      else if (
        content &&
        typeof content === "object" &&
        "$bytes" in content &&
        typeof content.$bytes === "string"
      )
        args[1] = decodeBase64(content.$bytes)
      else throw new TypeError("fs.writeBinary requires a byte sequence")
    }
    nameInvocation(frame.method, args, frame.invocationId)
    const result = await (fn as (...args: unknown[]) => unknown).apply(holder, args)
    if (frame.method === "fs.readBinary" && result instanceof Uint8Array)
      return { ok: true, result: { $bytes: encodeBase64(result) } }
    // Awaited whole, a run is its outcome; its events are for the one who streams it.
    if (contract?.id === "agent.runStreamed")
      return { ok: true, result: toWireValue(await (result as PluginAgentRun).result) }
    return { ok: true, result: toWireValue(await collapseAsyncIterable(result)) }
  } catch (error) {
    return { ok: false, error: describeFailure(error) }
  }
}

/**
 * Drain a method that returns an async iterable into one JSON value.
 *
 * The boundary cannot ship a live generator — `ctx.ai.chat` is the case in
 * point: its `AsyncIterable<AIChatChunk>` would cross the wire as `{}`, a
 * reply that reads like an empty answer. Draining turns the stream into the
 * value a Python caller can actually use: concatenated `text`, plus the
 * last-seen `finishReason` and `usage` when the chunks carry them. Chunks
 * that are neither strings nor content-bearing objects are kept verbatim in
 * `chunks` so nothing is silently dropped.
 */
async function collapseAsyncIterable(result: unknown): Promise<unknown> {
  if (result === null || typeof result !== "object" || !(Symbol.asyncIterator in result)) {
    return result
  }
  const parts: string[] = []
  const rest: unknown[] = []
  let finishReason: unknown
  let usage: unknown
  let totalChunks = 0
  let totalBytes = 0
  for await (const chunk of result as AsyncIterable<unknown>) {
    totalChunks += 1
    if (totalChunks > MAX_COLLAPSED_CHUNKS) {
      throw new Error(`Python stream exceeded maximum chunk count (${MAX_COLLAPSED_CHUNKS})`)
    }
    if (typeof chunk === "string") {
      totalBytes += chunk.length * 2
      if (totalBytes > MAX_COLLAPSED_BYTES) {
        throw new Error(
          `Python stream exceeded maximum payload size (${MAX_COLLAPSED_BYTES} bytes)`
        )
      }
      parts.push(chunk)
      continue
    }
    if (chunk && typeof chunk === "object" && "content" in chunk) {
      const record = chunk as Record<string, unknown>
      if (typeof record.content === "string") {
        totalBytes += record.content.length * 2
        if (totalBytes > MAX_COLLAPSED_BYTES) {
          throw new Error(
            `Python stream exceeded maximum payload size (${MAX_COLLAPSED_BYTES} bytes)`
          )
        }
        parts.push(record.content)
      }
      if (record.finishReason !== undefined) finishReason = record.finishReason
      if (record.usage !== undefined) usage = record.usage
      continue
    }
    const approx = JSON.stringify(chunk)?.length ?? 0
    totalBytes += approx
    if (totalBytes > MAX_COLLAPSED_BYTES) {
      throw new Error(`Python stream exceeded maximum payload size (${MAX_COLLAPSED_BYTES} bytes)`)
    }
    rest.push(chunk)
  }
  const collapsed: Record<string, unknown> = { text: parts.join("") }
  if (finishReason !== undefined) collapsed.finishReason = finishReason
  if (usage !== undefined) collapsed.usage = usage
  if (rest.length > 0) collapsed.chunks = rest
  return collapsed
}

/**
 * Coerce a return value into something `JSON.stringify` survives.
 *
 * `undefined` becomes `null` (the wire has no undefined), and anything that
 * cannot be serialized — a class instance holding a socket, a cycle — is
 * reported as an error string rather than silently arriving as `{}` in the
 * plugin, which is the shape bugs hide in.
 */
function toWireValue(result: unknown): unknown {
  if (result === undefined) return null
  try {
    JSON.stringify(result)
    return result
  } catch {
    throw new Error(`host call returned a value that is not JSON-serializable (${typeof result})`)
  }
}
