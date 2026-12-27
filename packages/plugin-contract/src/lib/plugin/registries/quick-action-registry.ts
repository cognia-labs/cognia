/**
 * Quick-action overlay registry.
 *
 * A quick action IS a command with surface metadata: every registration is
 * mirrored into the unified command registry
 * (`lib/plugin/commands/registry.ts`) so dispatch — palette select, tray
 * click, shortcut accelerator — reuses `executeCommand` instead of growing
 * a fourth dispatch rail. The overlay registry holds the surface metadata
 * (`surfaces`, `when`, `icon`, …) the renderers read.
 *
 * Tray pickup is automatic: `lib/tray/all-commands.ts` folds every
 * command-registry entry into the "plugins" bucket via `getCommands(true)`,
 * which drops `_`-prefixed ids — so actions whose `surfaces` exclude
 * `"tray"` register their mirrored command under `_qa:<id>` and stay out
 * of the tray without any tray-side changes.
 */

import type { PluginQuickActionInput, PluginQuickActionSurface } from "../../../types/plugin"
import type { PluginQuickActionInvocation, PluginQuickActionResult } from "../../../types/plugin"
import { loggers } from "@cognia/logging"
import {
  executeCommand,
  getCommand,
  invokeGuardedCommand,
  registerCommand,
} from "../commands/registry"
import { getPluginHostDispatch, type VerifySelectionDispatch } from "../core/plugin-host-dispatch"
import { reportRegistryConflict } from "../contracts/conflict-reporter"
import { createOverlayRegistry } from "./createOverlayRegistry"

export interface QuickActionEntry extends PluginQuickActionInput {
  /** Namespaced id: `<pluginId>:<localId>`. */
  fullId: string
  pluginId: string
  /** Id of the mirrored command-registry entry (dispatch handle). */
  commandId: string
  /** Resolved surfaces (defaults applied). */
  surfaces: PluginQuickActionSurface[]
}

const ALL_SURFACES: PluginQuickActionSurface[] = ["palette", "composer", "tray"]

const registry = createOverlayRegistry<QuickActionEntry>({
  name: "quick-action",
  conflictPolicy: "first-wins-cross-plugin",
  onConflict: (info) => {
    reportRegistryConflict({
      pluginId: info.incomingPluginId ?? "unknown",
      attemptedId: info.key,
      registry: "quick-action",
      winnerPluginId: info.existingPluginId,
    })
  },
})

/** Disposers for the mirrored command-registry entries, keyed by fullId. */
const commandDisposers = new Map<string, () => void>()

type Listener = () => void

const listeners = new Set<Listener>()

function emit(): void {
  // Invalidate unconditionally — snapshot staleness must not depend on
  // whether anyone is subscribed yet.
  invalidateSnapshot()
  if (listeners.size === 0) return
  queueMicrotask(() => {
    for (const fn of listeners) {
      try {
        fn()
      } catch (err) {
        loggers.plugin.warn("quick-action registry listener threw", { error: String(err) })
      }
    }
  })
}

// `useSyncExternalStore`-stable snapshot: identity changes only on mutation.
let snapshot: readonly QuickActionEntry[] | null = null

function invalidateSnapshot(): void {
  snapshot = null
}

/**
 * A command's answer in the form the action declared: a confirmation for one
 * that only does something, text for one whose output is shown or copied.
 */
function messageResult(entry: QuickActionEntry, message: string): PluginQuickActionResult {
  const output = entry.selection?.output
  return output === "status" || output === "none"
    ? { kind: "status", message }
    : { kind: "text", text: message }
}

/** Run a quick action: inline handler → command id → slash line. */
export async function runQuickAction(
  entry: QuickActionEntry,
  invocation?: PluginQuickActionInvocation,
  verify?: VerifySelectionDispatch
): Promise<PluginQuickActionResult> {
  const selection = invocation?.surface === "selection"
  if (entry.run) {
    const assertDispatch = verify ? await verify() : undefined
    assertDispatch?.()
    return entry.run(invocation)
  }
  if (entry.command) {
    const command = getCommand(entry.command)
    if (command) {
      if (selection) {
        if (command.pluginId !== entry.pluginId) {
          throw new Error("Selection command must belong to the action owner")
        }
        return invokeGuardedCommand<PluginQuickActionResult>(
          command,
          {
            guardArgs: [],
            beforeDispatch: async () => {
              const assertDispatch = verify ? await verify() : undefined
              return () => {
                assertDispatch?.()
                if (getCommand(command.id) !== command) {
                  throw new Error("Selection command changed before dispatch")
                }
              }
            },
          },
          invocation
        )
      }
      return executeCommand<PluginQuickActionResult>(entry.command, invocation)
    }
    // A manifest `commands[]` entry is registered with the plugin registry and
    // the slash registry, not the unified one; a quick action naming one of its
    // own plugin's manifest commands runs it from there, under the same guard.
    const own = await getPluginHostDispatch().findManifestCommand(entry.pluginId, entry.command)
    if (own) {
      const answer = await invokeGuardedCommand<{ message?: string } | void>(
        { id: own.id, pluginId: entry.pluginId, handler: () => own.execute(invocation) },
        selection ? { guardArgs: [], beforeDispatch: verify } : {},
        invocation
      )
      return answer?.message ? messageResult(entry, answer.message) : undefined
    }
    if (selection) throw new Error("Selection command is unavailable")
    return executeCommand<PluginQuickActionResult>(entry.command, invocation)
  }
  if (entry.slash) {
    const line = entry.slash.startsWith("/") ? entry.slash : `/${entry.slash}`
    const host = getPluginHostDispatch()
    const context = invocation ? { quickAction: invocation } : undefined
    const result = selection
      ? await host.dispatchSlashCommand(line, context, { pluginId: entry.pluginId, verify })
      : await host.dispatchSlashCommand(line, context)
    return result?.message ? messageResult(entry, result.message) : undefined
  }
  loggers.plugin.warn("quick action has no dispatch target", {
    pluginId: entry.pluginId,
    id: entry.fullId,
  })
  return undefined
}

/**
 * Register one quick action for `pluginId`. Mirrors a dispatch command into
 * the command registry. Returns a disposer that removes both.
 */
export function registerQuickAction(pluginId: string, action: PluginQuickActionInput): () => void {
  if (!action.run && !action.command && !action.slash) {
    // Still registered (the overlay contract is uniform: every manifest
    // entry round-trips through register/unregisterAllByPlugin) — but
    // dispatch will warn and no-op until the plugin declares a target.
    loggers.plugin.warn(
      "quick action has no dispatch target (run / command / slash) — it will no-op when invoked",
      { pluginId, id: action.id }
    )
  }

  const fullId = `${pluginId}:${action.id}`
  const surfaces = action.surfaces?.length ? [...action.surfaces] : [...ALL_SURFACES]
  // `_`-prefixed command ids are filtered out of `getCommands(true)`, which
  // is exactly the tray's pickup query — see module docs.
  const commandId = surfaces.includes("tray") ? `qa:${fullId}` : `_qa:${fullId}`

  const entry: QuickActionEntry = {
    ...action,
    ...(action.selection && {
      selection: {
        ...action.selection,
        contentTypes: action.selection.contentTypes?.slice(),
        origins: action.selection.origins?.slice(),
      },
    }),
    fullId,
    pluginId,
    commandId,
    surfaces,
  }

  const previous = registry.register(fullId, entry, { pluginId })
  if (previous && previous.pluginId !== pluginId) {
    // first-wins-cross-plugin rejected the registration; don't mirror.
    return () => {}
  }

  // Re-registration by the same plugin (hot reload): drop the stale mirror.
  commandDisposers.get(fullId)?.()
  const disposeCommand = registerCommand({
    id: commandId,
    title: action.title,
    category: action.category ?? "plugins",
    pluginId,
    when: action.when,
    // A `command` / `slash` target reports its own run; only an inline `run`
    // is counted here.
    forwards: !action.run,
    handler: () => runQuickAction(entry),
  })

  // Selection-only actions require a live candidate from the native rail.
  // Other surfaces keep the existing mirrored-command accelerator.
  let disposeAccelerator: (() => void) | null = null
  let acceleratorDisposed = false
  if (action.accelerator) {
    getPluginHostDispatch()
      .bindPluginShortcut({
        pluginId,
        chord: action.accelerator,
        existingCommandId:
          surfaces.length === 1 && surfaces[0] === "selection"
            ? `selection.action:${fullId}`
            : commandId,
        options: { when: action.when },
      })
      .then((d) => {
        if (acceleratorDisposed) d()
        else disposeAccelerator = d
      })
      .catch((err) => {
        loggers.plugin.warn("quick action accelerator bind failed", {
          pluginId,
          id: fullId,
          error: String(err),
        })
      })
  }

  const disposeAll = () => {
    disposeCommand()
    acceleratorDisposed = true
    disposeAccelerator?.()
    disposeAccelerator = null
  }
  commandDisposers.set(fullId, disposeAll)
  emit()

  return () => {
    registry.unregisterById(fullId)
    commandDisposers.get(fullId)?.()
    commandDisposers.delete(fullId)
    emit()
  }
}

/** Bulk cleanup for plugin disable/uninstall. Returns the count removed. */
export function unregisterQuickActionsByPlugin(pluginId: string): number {
  const owned = registry.entries().filter((e) => e.pluginId === pluginId)
  const removed = registry.unregisterByPlugin(pluginId)
  for (const e of owned) {
    commandDisposers.get(e.entry.fullId)?.()
    commandDisposers.delete(e.entry.fullId)
  }
  if (removed > 0) emit()
  return removed
}

export function getQuickAction(fullId: string): QuickActionEntry | undefined {
  return registry.get(fullId)
}

/** List actions, optionally filtered to one surface. Snapshot is
 * `useSyncExternalStore`-stable (identity changes only on mutation). */
export function listQuickActions(surface?: PluginQuickActionSurface): readonly QuickActionEntry[] {
  if (!snapshot) snapshot = registry.entries().map((e) => e.entry)
  if (!surface) return snapshot
  return snapshot.filter((e) => e.surfaces.includes(surface))
}

/** Stable-snapshot read for `useSyncExternalStore`. */
export function getQuickActionSnapshot(): readonly QuickActionEntry[] {
  if (!snapshot) snapshot = registry.entries().map((e) => e.entry)
  return snapshot
}

export function subscribeQuickActions(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Test-only escape hatch. */
export function __resetQuickActionsForTesting(): void {
  for (const dispose of commandDisposers.values()) dispose()
  commandDisposers.clear()
  registry.__resetForTesting()
  listeners.clear()
  invalidateSnapshot()
}
