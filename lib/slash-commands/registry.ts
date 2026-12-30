// Unified slash-command registry.
//
// This is the SINGLE source of truth for any third-party / plugin / settings-
// surfaced slash command (re-exported by `lib/chat/slash-command-registry.ts`
// for backwards compatibility).
//
// Two consumers:
//   1. The plugin manager (`lib/plugin/core/manager.ts`) — registers plugin-
//      contributed commands and bulk-removes them when a plugin is disabled.
//   2. The Slash Commands settings section — enumerates everything in the
//      registry to render a unified browser.
//
// The chat composer's actual dispatch path (`BUILTIN_SLASH_COMMANDS` action
// handlers, templates, custom .md commands) lives in `./builtin.ts` and
// `./custom.ts`. Those carry context-rich `SlashContext` (`activeSessionId`,
// `pushSystemMessage`, `openSettings`, ...) that the registry's lightweight
// `SlashCommandContext` cannot supply. To keep the surfaces aligned, the
// builtin module mirrors itself into THIS registry as descriptor-only entries
// (`source: "builtin"`) with a stub handler that nudges the caller back to
// the composer. See `seedBuiltinSlashCommands()` below.

import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"
import { ensurePluginRuntimeReady } from "@/lib/plugin/core/bootstrap"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { SelectionSlashDispatch } from "@cognia/plugin-contract/lib/plugin/core/plugin-host-dispatch"
import {
  hostCommandExecution,
  withPluginExecutionContext,
  pluginDispatchContext,
} from "@/lib/plugin/core/invocation-identity"
import { measureRange } from "@/lib/perf/perf-marker"
import { reportRegistryConflict } from "@/lib/plugin/contracts/conflict-reporter"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { slashCommandToken, type ManifestSlashCommand } from "./manifest"
import type {
  RegisterSlashCommandResult,
  SlashCommandContext,
  SlashCommandDefinition,
  SlashCommandResult,
} from "@cognia/plugin-contract/lib/slash-commands/registry"
export type {
  RegisterSlashCommandResult,
  SlashCommandContext,
  SlashCommandDefinition,
  SlashCommandHandler,
  SlashCommandResult,
} from "@cognia/plugin-contract/lib/slash-commands/registry"

const registry = new Map<string, SlashCommandDefinition>()
export type LazySlashCommand = ManifestSlashCommand &
  Pick<PluginManifest, "i18n"> & {
    activationId: string
  }
let lazyCommands: (() => LazySlashCommand[]) | undefined

// --- Change notification ------------------------------------------------
// The registry is a bare Map with no built-in reactivity. The chat composer's
// `/` picker subscribes (via `useSyncExternalStore` in
// `hooks/chat/use-plugin-slash-commands.ts`) so newly-registered plugin
// commands appear without a reload. We expose a monotonic version counter as
// the snapshot — cheap to compare, and consumers re-derive their projection
// when it changes.
let version = 0
const listeners = new Set<() => void>()

function notifySlashCommandsChanged(): void {
  version += 1
  for (const cb of listeners) cb()
}

export function bindLazySlashCommands(read: () => LazySlashCommand[]) {
  let declarations: LazySlashCommand[] | undefined
  const current = () => (declarations ??= read())
  lazyCommands = current
  notifySlashCommandsChanged()
  return {
    changed() {
      declarations = undefined
      notifySlashCommandsChanged()
    },
    dispose() {
      if (lazyCommands !== current) return
      lazyCommands = undefined
      notifySlashCommandsChanged()
    },
  }
}

export function listRoutablePluginCommands(): (SlashCommandDefinition | LazySlashCommand)[] {
  const declared = new Map<string, LazySlashCommand>()
  for (const command of lazyCommands?.() ?? []) {
    if (!declared.has(command.id)) declared.set(command.id, command)
  }
  const live = listSlashCommands().filter(
    (command) => command.source === "plugin" && !declared.has(command.id)
  )
  const ordered = Array.from(declared.values(), (command) => {
    const active = registry.get(command.id)
    if (!active) return command
    if (active.pluginId !== command.pluginId || !command.i18n) return active
    return { ...active, i18n: command.i18n }
  })
  return [...live, ...ordered.filter((command) => command.source === "plugin")]
}

function resolveSlashCommand(id: string): SlashCommandDefinition | LazySlashCommand | undefined {
  const exact = registry.get(id)
  if (exact) return exact
  const available = listRoutablePluginCommands()
  return (
    available.find((entry) => entry.id === id) ??
    available.find((entry) => slashCommandToken(entry) === id) ??
    available.find((entry) => entry.pluginId && entry.id === `${entry.pluginId}.${id}`)
  )
}

/** Subscribe to registry mutations; returns an unsubscribe fn. */
export function subscribeSlashCommands(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** Monotonic version, bumped on every register/unregister/seed. */
export function getSlashCommandsVersion(): number {
  return version
}

export function registerSlashCommand(def: SlashCommandDefinition): RegisterSlashCommandResult {
  if (!def.id || typeof def.id !== "string") {
    throw new Error("registerSlashCommand: id is required")
  }
  if (typeof def.handler !== "function") {
    throw new Error(`registerSlashCommand: handler for "${def.id}" must be a function`)
  }
  const existing = registry.get(def.id)

  // First-wins across DIFFERENT plugins: when a plugin tries to register a
  // command id another plugin already owns, the incumbent wins and the later
  // registration is rejected + reported. Builtin (re)seeding and a plugin
  // refreshing its OWN id keep last-wins so hot-reload / re-seed still work.
  if (
    existing &&
    def.source === "plugin" &&
    existing.source === "plugin" &&
    existing.pluginId !== def.pluginId
  ) {
    reportRegistryConflict({
      pluginId: def.pluginId ?? "unknown",
      attemptedId: def.id,
      registry: "slash command",
      winnerPluginId: existing.pluginId,
    })
    return { replaced: false }
  }

  const replaced = existing !== undefined
  registry.set(def.id, def)
  notifySlashCommandsChanged()
  return { replaced }
}

export function unregisterSlashCommand(id: string): boolean {
  const removed = registry.delete(id)
  if (removed) notifySlashCommandsChanged()
  return removed
}

/**
 * Bulk-unregister every command tagged with `pluginId`. Returns the number
 * of commands removed.
 */
export function unregisterCommandsByPlugin(pluginId: string): number {
  let removed = 0
  for (const [id, def] of registry) {
    if (def.pluginId === pluginId) {
      registry.delete(id)
      removed += 1
    }
  }
  if (removed > 0) notifySlashCommandsChanged()
  return removed
}

export function getSlashCommand(id: string): SlashCommandDefinition | undefined {
  return registry.get(id)
}

export function listSlashCommands(): SlashCommandDefinition[] {
  return Array.from(registry.values())
}

export function listCommandsByPlugin(pluginId: string): SlashCommandDefinition[] {
  return listSlashCommands().filter((def) => def.pluginId === pluginId)
}

// --- Who an invocation acts for ------------------------------------------
// A dispatch context object the Host UI created for the local person running
// exactly one command. Kept off the public `SlashCommandContext` so neither a
// plugin nor a serialized context can claim it: only the composer's own
// handler (`plugin-commands.ts`) records it, around its own dispatch call.
const directInvocations = new WeakMap<object, string>()

// Adding the cancellation signal must not start a new recursion chain when
// a registered command forwards its invocation through ctx.commands.
const recursionKeys = new WeakMap<SlashCommandContext, object | undefined>()

export function slashCommandRecursionKey(ctx?: SlashCommandContext): object | undefined {
  return ctx && recursionKeys.has(ctx) ? recursionKeys.get(ctx) : ctx
}

/**
 * Host UI only: run `task` with `ctx` recorded as the local person's own
 * direct invocation of `commandId`. The record is bound to that one command
 * id, so a handler that forwards the same context to a different command does
 * not hand that command the person's authority.
 */
export async function withDirectSlashInvocation<T>(
  ctx: object,
  commandId: string,
  task: () => Promise<T>
): Promise<T> {
  directInvocations.set(ctx, commandId)
  try {
    return await task()
  } finally {
    if (directInvocations.get(ctx) === commandId) directInvocations.delete(ctx)
  }
}

/**
 * Whose personal credentials a command invocation may use: the run the Host
 * bound to this dispatch (the agent's SlashCommand tool), else the local
 * person when the Host UI dispatched exactly `commandId`. Any other dispatch
 * (a plugin's `executeCommand`, a tray click, a context forwarded to another
 * command) acts for nobody and gets `undefined`, which the admission refuses.
 */
export function slashCommandCredentialContext(
  ctx: SlashCommandContext | undefined,
  commandId: string
): PersonalCredentialContext | undefined {
  const execution = hostCommandExecution(ctx)
  if (execution) {
    return {
      ...(execution.sessionId ? { sessionId: execution.sessionId } : {}),
      executionRunId: execution.executionRunId ?? "",
    }
  }
  if (ctx && directInvocations.get(ctx) === commandId) {
    return {
      localAuthorization: LOCAL_PERSON_RUN,
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    }
  }
  return undefined
}

/**
 * Parse and dispatch a slash-command line. Format: `/<command> <rest>` where
 * `<command>` is the command id. Returns `null` when the input is not a
 * slash command or no handler is registered for it; throws when the handler
 * itself throws.
 */
export async function dispatchSlashCommand(
  line: string,
  ctx?: SlashCommandContext,
  selection?: SelectionSlashDispatch,
  {
    expectedPluginId,
    initiatorPluginId,
  }: { expectedPluginId?: string; initiatorPluginId?: string } = {}
): Promise<SlashCommandResult | null> {
  const startedAt = globalThis.performance?.now()
  const trimmed = line.trim()
  if (!trimmed.startsWith("/")) return null
  const space = trimmed.indexOf(" ")
  const id = (space === -1 ? trimmed.slice(1) : trimmed.slice(1, space)).trim()
  const args = space === -1 ? "" : trimmed.slice(space + 1)
  let def = selection ? registry.get(id) : resolveSlashCommand(id)
  if (ctx?.signal?.aborted) return null
  if (
    def &&
    "handler" in def &&
    !selection &&
    !expectedPluginId &&
    !def.pluginId &&
    def.source !== "plugin"
  ) {
    return def.handler(args, ctx)
  }
  const runtime = capturePluginRuntimeOwner()
  const stale = () => runtime.signal.aborted || ctx?.signal?.aborted
  try {
    if (stale()) return null
    const assertDispatch = selection?.verify ? await selection.verify() : undefined
    if (selection) {
      if (stale()) return null
      assertDispatch?.()
      def = registry.get(id)
      if (def?.pluginId !== selection.pluginId) {
        throw new Error("Selection slash command must belong to the action owner")
      }
    }
    if (!def || !("handler" in def)) {
      // Lazy activation: a plugin gated on `onCommand:<id>` is not enabled until
      // its command is first invoked. Fire the activation event, then re-resolve.
      // Dynamic import avoids a static cycle (manager → this registry); the
      // try/catch tolerates an uninitialized manager (SSR / tests / web profile).
      try {
        // Plugin activation may call this API before the same runtime finishes starting.
        if (!initiatorPluginId) await ensurePluginRuntimeReady({ requestBeforeUnlock: true })
        if (stale()) return null
        def ??= resolveSlashCommand(id)
        if (!def || !("handler" in def)) {
          const { getPluginManager } = await import("@/lib/plugin/core/manager")
          const owner = def?.pluginId ?? expectedPluginId
          if (stale() || (expectedPluginId && owner !== expectedPluginId)) return null
          await getPluginManager().handleActivationEvent(`onCommand:${def?.activationId ?? id}`, {
            ...(owner ? { targetPluginId: owner } : {}),
            ...(initiatorPluginId ? { initiatorPluginId } : {}),
            ...(hostCommandExecution(ctx) ? { hostCommandContext: ctx } : {}),
          })
          if (stale()) return null
          def = def ? registry.get(def.id) : resolveSlashCommand(id)
          if (owner && def?.pluginId !== owner) return null
        }
      } catch {
        // Plugin manager not available — fall through to "not registered".
      }
      if (!def || !("handler" in def)) return null
    }
    if (stale() || (expectedPluginId && def.pluginId !== expectedPluginId)) return null
    const execution = hostCommandExecution(ctx)
    // Host and composer contexts already carry the owner signal. Their proof
    // is bound to the original object, so only project plain caller contexts.
    const invocation =
      ctx && (execution || directInvocations.has(ctx))
        ? ctx
        : {
            ...ctx,
            signal: ctx?.signal ? AbortSignal.any([ctx.signal, runtime.signal]) : runtime.signal,
          }
    if (invocation !== ctx) recursionKeys.set(invocation, slashCommandRecursionKey(ctx))
    if (def.pluginId) {
      const { handler, pluginId } = def
      try {
        const result = await withPluginExecutionContext(
          pluginId,
          execution ?? pluginDispatchContext(pluginId),
          async () => handler(args, invocation)
        )
        return runtime.signal.aborted ? null : result
      } finally {
        if (startedAt !== undefined)
          measureRange(`plugin:slash-dispatch:${pluginId}`, startedAt, performance.now())
      }
    }
    const result = await def.handler(args, invocation)
    return runtime.signal.aborted ? null : result
  } finally {
    runtime.dispose()
  }
}

/** Test-only escape hatch. */
export function __resetSlashCommandsForTesting(): void {
  registry.clear()
  lazyCommands = undefined
  notifySlashCommandsChanged()
}

/**
 * Idempotently mirror the chat composer's BUILTIN_SLASH_COMMANDS into the
 * registry as descriptor-only entries. The actual handlers live in the
 * composer's dispatcher (which has the full `SlashContext`); the stubs here
 * exist so settings UIs can list them via `listSlashCommands()` without
 * importing the composer. Calling the stub directly returns a hint message
 * pointing the caller at the composer.
 *
 * `BUILTIN_SLASH_COMMANDS` is passed in to avoid a circular import with
 * `./builtin.ts` (which depends on this module's types via re-export).
 */
export function seedBuiltinSlashCommands(
  builtins: ReadonlyArray<{
    name: string
    description: string
    argumentHint?: string
    disabled?: boolean
    category?: string
  }>
): void {
  for (const cmd of builtins) {
    if (cmd.disabled) continue
    const def: SlashCommandDefinition = {
      id: cmd.name,
      name: cmd.name,
      description: cmd.description,
      shortcut: cmd.argumentHint ?? null,
      source: "builtin",
      category: cmd.category ?? "chat",
      handler: () => ({
        message: `'/${cmd.name}' is a built-in chat command — run it from the chat composer to access its full context.`,
      }),
    }
    registry.set(def.id, def)
  }
}
