/**
 * IssueSourceRegistry
 *
 * Holds one `IssueSourceAdapter` per `IssueSourceKind`. Every source
 * (local, GitHub, collaboration, agent task, Agent Team) registers from
 * `bootIssueTracker` (`lib/issues/boot.ts`); a source registered late, or
 * replaced, reaches open boards through `onSourcesChanged`, so `subscribeAll`
 * never needs a reload to see it.
 *
 * Deliberately mirrors `lib/scheduler/sources/registry.ts` — that registry
 * already solved "six independent backends, one page" and the two should be
 * recognisably the same shape.
 *
 * Lifetime: singleton per process. Tests use `createIssueSourceRegistry()` for
 * a fresh instance, or `resetIssueSourceRegistry()` between cases.
 */

import type {
  IssueSourceAdapter,
  IssueSourceKind,
  IssueSourceQuery,
  UnifiedIssueItem,
} from "@/types/issues/unified"
import { compareUnifiedIssues } from "@/types/issues/unified"

/**
 * What the board renders: every source's known rows merged, and where each
 * source stands. A source in neither list is up to date.
 */
export interface IssueSourceSnapshot {
  items: UnifiedIssueItem[]
  /** Sources that have not answered this query yet. */
  loading: IssueSourceKind[]
  /** Sources whose last read failed. Rows they delivered before it stay in `items`. */
  errors: Array<{ kind: IssueSourceKind; error: unknown }>
}

export class IssueSourceRegistry {
  private readonly sources = new Map<IssueSourceKind, IssueSourceAdapter>()
  private readonly changeListeners = new Set<() => void>()

  register(source: IssueSourceAdapter): void {
    if (this.sources.get(source.kind) === source) return
    this.sources.set(source.kind, source)
    this.notifyChanged()
  }

  unregister(kind: IssueSourceKind): void {
    if (this.sources.delete(kind)) this.notifyChanged()
  }

  getSource(kind: IssueSourceKind): IssueSourceAdapter | undefined {
    return this.sources.get(kind)
  }

  /**
   * All registered sources in registration order. Callers must not rely on the
   * order for correctness — `subscribeAll` re-sorts via `compareUnifiedIssues`.
   */
  listAllSources(): ReadonlyArray<IssueSourceAdapter> {
    return Array.from(this.sources.values())
  }

  has(kind: IssueSourceKind): boolean {
    return this.sources.has(kind)
  }

  clear(): void {
    if (this.sources.size === 0) return
    this.sources.clear()
    this.notifyChanged()
  }

  /** Called after a source is registered, replaced or removed. */
  onSourcesChanged(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  private notifyChanged(): void {
    for (const listener of [...this.changeListeners]) listener()
  }

  /**
   * Subscribe every registered source and hand `onChange` the merged rows.
   *
   * Each source stands on its own: its rows are delivered as soon as it has
   * them, and `loading` names the ones still to answer, so one slow read never
   * holds back the rest. Every change to any source delivers a fresh snapshot.
   * Sources registered later (the tracker's boot
   * registers them from an initializer, which can run after the board mounts)
   * are subscribed as they arrive, and a removed source's rows leave.
   *
   * A failing source never fails the board: a broken GitHub token must not
   * blank out the user's local issues. It keeps the rows it last delivered and
   * comes back in `errors`, so the toolbar can say they may be out of date. Its
   * next delivery clears the error.
   */
  subscribeAll(
    query: IssueSourceQuery,
    onChange: (snapshot: IssueSourceSnapshot) => void
  ): () => void {
    interface Subscription {
      source: IssueSourceAdapter
      stop: () => void
      items: UnifiedIssueItem[]
      state: "loading" | "ready" | "error"
      error?: unknown
    }
    const subscriptions = new Map<IssueSourceKind, Subscription>()
    let closed = false
    // Held while `reconcile` subscribes, so a source that answers on subscribe
    // does not emit before the sources after it are even in the map.
    let reconciling = false

    const emit = () => {
      if (closed || reconciling) return
      const items: UnifiedIssueItem[] = []
      const loading: IssueSourceKind[] = []
      const errors: IssueSourceSnapshot["errors"] = []
      for (const [kind, { state, error, items: known }] of subscriptions) {
        items.push(...known)
        if (state === "loading") loading.push(kind)
        else if (state === "error") errors.push({ kind, error })
      }
      onChange({ items: items.sort(compareUnifiedIssues), loading, errors })
    }

    const reconcile = () => {
      if (closed) return
      reconciling = true
      let changed = false
      for (const [kind, subscription] of subscriptions) {
        if (this.sources.get(kind) === subscription.source) continue
        subscription.stop()
        subscriptions.delete(kind)
        changed = true
      }
      for (const [kind, source] of this.sources) {
        if (subscriptions.has(kind)) continue
        const subscription: Subscription = {
          source,
          stop: () => {},
          items: [],
          state: "loading",
        }
        subscriptions.set(kind, subscription)
        changed = true
        const deliver = (change: Partial<Subscription>) => {
          if (subscriptions.get(kind) !== subscription) return
          Object.assign(subscription, change)
          emit()
        }
        try {
          subscription.stop = source.subscribe(query, {
            next: (items) => deliver({ items, state: "ready", error: undefined }),
            error: (error) => deliver({ state: "error", error }),
          })
        } catch (error) {
          deliver({ state: "error", error })
        }
      }
      reconciling = false
      if (changed || subscriptions.size === 0) emit()
    }

    reconcile()
    const stopWatching = this.onSourcesChanged(reconcile)

    return () => {
      if (closed) return
      closed = true
      stopWatching()
      for (const subscription of subscriptions.values()) subscription.stop()
      subscriptions.clear()
    }
  }
}

export function createIssueSourceRegistry(): IssueSourceRegistry {
  return new IssueSourceRegistry()
}

let singletonRegistry: IssueSourceRegistry | null = null

/**
 * Process-wide registry. Created lazily on first access so test files that
 * import a source module before any adapter registers don't inherit leftover
 * state from a previous test.
 */
export function getIssueSourceRegistry(): IssueSourceRegistry {
  if (!singletonRegistry) {
    singletonRegistry = createIssueSourceRegistry()
  }
  return singletonRegistry
}

/** Test-only: reset the singleton between tests. */
export function resetIssueSourceRegistry(): void {
  singletonRegistry = null
}
