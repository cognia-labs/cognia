/**
 * Validating overlay registry factory.
 *
 * Three registries — character-pack, agent-team-template and
 * workflow-template — each layered the same ~70-line "register + stamp
 * non-blocking `requires` warnings" pattern on top of a bare
 * `createOverlayRegistry`: a sidecar `warningsBy*Id` map, a `register*`
 * wrapper that validates on insert, a `refreshAll*Warnings` re-validation
 * sweep, `unregister*` variants that drop warnings alongside entries, and a
 * `get*Warnings` reader. This factory hoists that shared shape so the three
 * registries keep only their bespoke validation logic and convenience views.
 *
 * Warnings are non-blocking: the entry is always registered; consumers read
 * `getWarnings(id)` (which returns an empty array, never undefined) and
 * surface chips on the affected rows. The warning surface is held in a
 * sidecar map — separate from the overlay registry's own Map — so
 * `refreshAllWarnings` can clear/recompute a warning (e.g. once a missing
 * dependency arrives) without touching the registered entry.
 */

import { createOverlayRegistry, type CreateOverlayRegistryOptions } from "./createOverlayRegistry"

export interface ValidatingOverlayRegistry<T, W> {
  /**
   * Register an entry and stamp its `requires` warnings. Returns the
   * previously registered entry (if any), matching `OverlayRegistry.register`.
   */
  register(
    id: string,
    entry: T,
    opts?: { pluginId?: string }
  ): { entry: T; pluginId?: string; meta?: Record<string, unknown> } | undefined
  /** Re-run validation for every registered entry. */
  refreshAllWarnings(): void
  /** Drop a single entry (and its warnings) by id. */
  unregisterById(id: string): boolean
  /** Drop every entry (and its warnings) contributed by `pluginId`. */
  unregisterByPlugin(pluginId: string): number
  /** Warnings collected for an entry — empty array (never undefined) when clean. */
  getWarnings(id: string): readonly W[]
  /** Get an entry by id. */
  get(id: string): T | undefined
  /** Get the full registry entry (value + pluginId tag) for an id. */
  getEntry(id: string): { entry: T; pluginId?: string; meta?: Record<string, unknown> } | undefined
  /** Every registered id in registration order. */
  list(): string[]
  /** Every registered entry (id + value + pluginId) in registration order. */
  entries(): Array<{ id: string; entry: T; pluginId?: string; meta?: Record<string, unknown> }>
  /** Listen for entry and warning changes; pair with `getRevision` in React. */
  subscribe(listener: () => void): () => void
  /** Bumped by every registration, removal and refresh that changed a warning. */
  getRevision(): number
  /** Test-only: clear every entry and its warnings. */
  __resetForTesting(): void
}

export interface CreateValidatingOverlayRegistryOptions<T, W> {
  /** Optional registry name for diagnostics. */
  name?: string
  /** Storage key, as in `createOverlayRegistry`. Lookups expect the derived key. */
  keyFn?: CreateOverlayRegistryOptions<T>["keyFn"]
  /**
   * Compute the non-blocking warnings for an entry. Returning an empty array
   * clears any previously stamped warnings for that id.
   */
  validate: (entry: T) => readonly W[]
  /**
   * Structural validation (W4.4). A non-empty result REJECTS the
   * registration with a thrown error — use for contributions that are
   * broken beyond use (missing entry point, malformed shape), keeping the
   * soft `validate` warnings for advisory `requires` checks.
   */
  hardValidate?: (entry: T) => readonly string[]
}

export function createValidatingOverlayRegistry<T, W>(
  options: CreateValidatingOverlayRegistryOptions<T, W>
): ValidatingOverlayRegistry<T, W> {
  const registry = createOverlayRegistry<T>({ name: options.name, keyFn: options.keyFn })
  const warningsById = new Map<string, readonly W[]>()
  const listeners = new Set<() => void>()
  let revision = 0

  function notify(): void {
    revision += 1
    for (const listener of listeners) listener()
  }

  // Recompute and (re)stamp warnings for one entry. Empty result drops the
  // sidecar entry so `getWarnings` returns the clean empty-array default.
  // Returns whether the warnings differ from the ones they replace.
  function stamp(id: string, entry: T): boolean {
    const before = JSON.stringify(warningsById.get(id) ?? [])
    const warnings = options.validate(entry)
    if (warnings.length > 0) {
      warningsById.set(id, Object.freeze(warnings))
    } else {
      warningsById.delete(id)
    }
    return JSON.stringify(warnings) !== before
  }

  return {
    register(id, entry, opts) {
      const problems = options.hardValidate?.(entry) ?? []
      if (problems.length > 0) {
        throw new Error(`${options.name ?? "registry"} rejected "${id}": ${problems.join("; ")}`)
      }
      const previous = registry.register(id, entry, opts)
      const key = options.keyFn?.(id, entry, opts) ?? id
      // Another plugin may hold the key, in which case its entry stayed and the
      // incoming one has no row to warn on.
      if (registry.get(key) === entry) {
        stamp(key, entry)
        notify()
      }
      return previous
    },

    refreshAllWarnings() {
      let changed = false
      for (const { id, entry } of registry.entries()) {
        changed = stamp(id, entry) || changed
      }
      if (changed) notify()
    },

    unregisterById(id) {
      warningsById.delete(id)
      const removed = registry.unregisterById(id)
      if (removed) notify()
      return removed
    },

    unregisterByPlugin(pluginId) {
      for (const { id, pluginId: tag } of registry.entries()) {
        if (tag === pluginId) warningsById.delete(id)
      }
      const removed = registry.unregisterByPlugin(pluginId)
      if (removed > 0) notify()
      return removed
    },

    getWarnings(id) {
      return warningsById.get(id) ?? []
    },

    get: registry.get,
    getEntry: registry.getEntry,
    list: registry.list,
    entries: registry.entries,

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getRevision: () => revision,

    __resetForTesting() {
      warningsById.clear()
      registry.__resetForTesting()
      notify()
    },
  }
}
