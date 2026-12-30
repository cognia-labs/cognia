/**
 * Unified command registry for cognia.
 *
 * VS Code extensions reuse-layer (see `~/.claude/plans/vscode-snug-squid.md`)
 * needs a single command bus so `vscode.commands.registerCommand` /
 * `vscode.commands.executeCommand` / `vscode.commands.getCommands` can be
 * implemented in the sidecar's `vscode-shim/commands.ts` by RPC-ing into
 * this registry from the renderer.
 *
 * Mirrors `lib/workflow/nodes/registry.ts`:
 *   • synchronous mutation, microtask-deferred listener dispatch (so React
 *     effects subscribing after registration still observe initial state),
 *   • idempotent unregister,
 *   • per-plugin tracking via `pluginId` so a plugin's commands can be
 *     bulk-unregistered when it disables.
 *
 * Cognia-native commands (slash commands, settings, plugins) register through
 * the same surface — the registry doesn't distinguish between cognia-side and
 * VS Code-extension-side callers.
 */

import { hasInterceptors, requireGuardPass } from "../interceptors"
import { reportRegistryConflict } from "../contracts/conflict-reporter"
import {
  getReservedPluginKeyOwner,
  rememberReservedPluginKey,
} from "../registries/createOverlayRegistry"

export type CommandHandler = (...args: unknown[]) => unknown | Promise<unknown>

export interface CommandRegistration {
  /** Canonical command identifier, e.g. `"editor.action.formatDocument"`. */
  id: string
  /** Display title (used by command palette + keybinding sheets). */
  title?: string
  /** Optional category for command-palette grouping. */
  category?: string
  /** Owning plugin id. `null` for cognia-native commands. */
  pluginId: string | null
  /** Optional `when` clause (parsed by the consumer — we just store it). */
  when?: string
  /** The handler function. */
  handler: CommandHandler
  /**
   * The handler only hands the run to another command or a slash line, which
   * reports the run itself (a quick action or tray item that names a target).
   * Telemetry does not count this entry, so one click is one call.
   */
  forwards?: boolean
}

export type CommandRegistryEventType = "register" | "unregister"

export interface CommandRegistryEvent {
  type: CommandRegistryEventType
  id: string
  pluginId: string | null
}

export type CommandRegistryListener = (event: CommandRegistryEvent) => void

const registry = new Map<string, CommandRegistration>()
const ownershipScope = Symbol("commands")

const listeners = new Set<CommandRegistryListener>()

function emit(event: CommandRegistryEvent): void {
  queueMicrotask(() => {
    for (const fn of listeners) {
      try {
        fn(event)
      } catch (err) {
        // Listeners must not throw across the registry boundary.

        console.warn("Command registry listener threw:", err)
      }
    }
  })
}

/**
 * Keep the incumbent across owners; the same owner can refresh its handler.
 * A rejected registration gets an inert disposer, so it cannot remove the winner.
 */
export function registerCommand(reg: CommandRegistration): () => void {
  const existing = registry.get(reg.id)
  const reservedOwner = getReservedPluginKeyOwner(ownershipScope, reg.id)
  if ((existing || reservedOwner) && (reservedOwner ?? existing?.pluginId) !== reg.pluginId) {
    reportRegistryConflict({
      pluginId: reg.pluginId ?? "cognia",
      attemptedId: reg.id,
      registry: "command",
      winnerPluginId: reservedOwner ?? existing?.pluginId ?? "cognia",
    })
    return () => {}
  }
  // Each call owns a distinct entry, even if the caller reuses `reg`.
  const entry = { ...reg }
  registry.set(entry.id, entry)
  emit({ type: "register", id: reg.id, pluginId: reg.pluginId })
  return () => {
    if (registry.get(entry.id) === entry) unregisterCommand(entry.id)
  }
}

/**
 * Idempotent — silently no-ops if the command isn't registered.
 */
export function unregisterCommand(id: string): void {
  const entry = registry.get(id)
  if (!entry) return
  rememberReservedPluginKey(entry.pluginId, ownershipScope, id)
  registry.delete(id)
  emit({ type: "unregister", id, pluginId: entry.pluginId })
}

/**
 * Bulk-remove every command registered by a plugin. Called when the plugin
 * deactivates / uninstalls. Returns the count removed for logging.
 */
export function unregisterCommandsByPlugin(pluginId: string): number {
  let removed = 0
  for (const [id, entry] of registry) {
    if (entry.pluginId === pluginId) {
      rememberReservedPluginKey(pluginId, ownershipScope, id)
      registry.delete(id)
      emit({ type: "unregister", id, pluginId })
      removed += 1
    }
  }
  return removed
}

export function getCommand(id: string): CommandRegistration | undefined {
  return registry.get(id)
}

/**
 * VS Code's `getCommands(filterInternal)` returns either every command id
 * or a subset filtered by the `filterInternal` flag (commands whose id
 * starts with `_` are considered internal). We model the same behaviour.
 */
export function getCommands(filterInternal = false): string[] {
  const out: string[] = []
  for (const id of registry.keys()) {
    if (filterInternal && id.startsWith("_")) continue
    out.push(id)
  }
  return out.sort()
}

export function listCommandsByPlugin(pluginId: string): CommandRegistration[] {
  const out: CommandRegistration[] = []
  for (const entry of registry.values()) {
    if (entry.pluginId === pluginId) out.push(entry)
  }
  return out
}

/**
 * Execute a registered command. Returns the handler's return value (or
 * resolves the promise). Throws `CommandNotFoundError` when the id is
 * unknown — VS Code throws the same.
 */
export async function executeCommand<T = unknown>(id: string, ...args: unknown[]): Promise<T> {
  return executeCommandWithOptions<T>(id, {}, ...args)
}

/** What a `ui.action.invoke` guard is asked about. */
export interface UiActionInvokeValue {
  /** Command id about to run. */
  commandId: string
  /** Plugin that owns the command, when one does. */
  pluginId?: string
  /** Where the invocation came from. Provenance, NOT authorization. */
  origin: UiActionOrigin
  args: readonly unknown[]
}

/**
 * How a command invocation was started.
 *
 * A user gesture and an automated trigger are different facts about the same
 * call, and a guard is entitled to treat them differently — but neither is a
 * grant. `"user"` does not mean "already authorized"; it means a human was
 * present, and the permission checks downstream still run either way.
 */
export type UiActionOrigin = "user" | "model" | "automation"

export interface ExecuteCommandOptions {
  origin?: UiActionOrigin
  /** Host projection of arguments visible to command interceptors. */
  guardArgs?: readonly unknown[]
  /** Revalidate the protected dispatch after the interceptor chain has settled. */
  beforeDispatch?: () => Promise<() => void>
}

/**
 * `executeCommand` with invocation provenance attached.
 *
 * Passes through the `ui.action.invoke` guard chain (ADR-0189) before running
 * the handler. The point is fail-closed: a guard that throws or times out
 * denies, because "the policy check crashed" must never read as "the policy
 * allowed it".
 */
export async function executeCommandWithOptions<T = unknown>(
  id: string,
  options: ExecuteCommandOptions,
  ...args: unknown[]
): Promise<T> {
  const entry = registry.get(id)
  if (!entry) {
    throw new CommandNotFoundError(id)
  }
  return invokeGuardedCommand<T>(entry, options, ...args)
}

/**
 * Run a handler under the same `ui.action.invoke` guard chain as a
 * registered command. For dispatch paths that resolve a command outside this
 * registry (a plugin's manifest command, reached from its own quick action),
 * so they cannot skip the policy a registered command would meet.
 */
export async function invokeGuardedCommand<T = unknown>(
  entry: Pick<CommandRegistration, "id" | "pluginId" | "handler" | "forwards">,
  options: ExecuteCommandOptions,
  ...args: unknown[]
): Promise<T> {
  const registered = registry.get(entry.id) === entry
  if (hasInterceptors("ui.action.invoke")) {
    await requireGuardPass<UiActionInvokeValue>(
      "ui.action.invoke",
      {
        commandId: entry.id,
        ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
        origin: options.origin ?? "user",
        args: options.guardArgs ?? args,
      },
      { operationId: `command:${entry.id}` }
    )
  }
  const assertDispatch = options.beforeDispatch ? await options.beforeDispatch() : undefined
  assertDispatch?.()
  if (registered && registry.get(entry.id) !== entry) throw new CommandNotFoundError(entry.id)
  // A plugin's own registered command is reported here, the one boundary its
  // palette, shortcut, API and quick-action invocations share. A manifest
  // command reached from a quick action is not a registry entry: the plugin's
  // `onCommand` dispatch reports it. An entry that only forwards is reported
  // by the command it reaches.
  const observers =
    registered && entry.pluginId && !entry.forwards && executionObservers.size
      ? [...executionObservers]
      : undefined
  const startedAt = observers ? now() : 0
  try {
    const result = await entry.handler(...args)
    if (observers) notifyExecution(observers, entry, startedAt, true)
    return result as T
  } catch (error) {
    if (observers) notifyExecution(observers, entry, startedAt, false, error)
    throw error
  }
}

/** A plugin-owned command's handler finished (ADR-0271 telemetry). */
export interface CommandExecutionRecord {
  pluginId: string
  commandId: string
  durationMs: number
  ok: boolean
  /** What the handler threw, when it failed. */
  error?: unknown
}

export type CommandExecutionObserver = (record: CommandExecutionRecord) => void

const executionObservers = new Map<CommandExecutionObserver, symbol>()

const now = () => globalThis.performance?.now() ?? Date.now()

function notifyExecution(
  observers: [CommandExecutionObserver, symbol][],
  entry: Pick<CommandRegistration, "id" | "pluginId">,
  startedAt: number,
  ok: boolean,
  error?: unknown
): void {
  const record: CommandExecutionRecord = {
    pluginId: entry.pluginId!,
    commandId: entry.id,
    durationMs: Math.max(0, now() - startedAt),
    ok,
    ...(ok ? {} : { error }),
  }
  for (const [observer, subscription] of observers) {
    if (executionObservers.get(observer) !== subscription) continue
    try {
      observer(record)
    } catch (err) {
      // An observer never changes what the command returned or threw.
      console.warn("Command execution observer threw:", err)
    }
  }
}

/**
 * Observe every finished handler of a plugin-owned registered command, once
 * per invocation. The host's telemetry installs one. Returns its disposer.
 */
export function observeCommandExecutions(observer: CommandExecutionObserver): () => void {
  const subscription = Symbol()
  executionObservers.set(observer, subscription)
  return () => {
    if (executionObservers.get(observer) === subscription) executionObservers.delete(observer)
  }
}

export function subscribeCommandRegistry(listener: CommandRegistryListener): () => void {
  listeners.add(listener)
  // Emit a "register" event for each existing registration in the next
  // microtask so subscribers can rehydrate without polling.
  queueMicrotask(() => {
    for (const entry of registry.values()) {
      try {
        listener({ type: "register", id: entry.id, pluginId: entry.pluginId })
      } catch (err) {
        console.warn("Command registry listener threw on rehydrate:", err)
      }
    }
  })
  return () => listeners.delete(listener)
}

/**
 * Test-only: drop everything. Production code should never call this.
 */
export function __resetCommandRegistryForTesting(): void {
  registry.clear()
  listeners.clear()
  executionObservers.clear()
}

export class CommandNotFoundError extends Error {
  constructor(public readonly id: string) {
    super(`Command not found: ${id}`)
    this.name = "CommandNotFoundError"
  }
}
