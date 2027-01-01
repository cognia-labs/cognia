/**
 * The repositories plugins bring along, kept up to date while the page is
 * open: a repository that says it changed is read again alone, one that says
 * nothing is looked at every few seconds, and a provider that goes takes its
 * rows with it at once.
 */

import type {
  PluginScmRepository,
  PluginScmSnapshot,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import { gitErrorDetail } from "@/lib/git/load"
import { listScmProviders, subscribeScmProviders, type ScmProvider } from "./provider-registry"

/** How often a provider that does not announce changes is looked at. */
export const SCM_PROVIDER_POLL_MS = 10_000
/** Changes come in bursts: a checkout touches many files. */
export const SCM_CHANGE_SETTLE_MS = 150

export interface PluginRepositoryRow {
  /** Unique among the rows of all providers. */
  key: string
  provider: ScmProvider
  repository: PluginScmRepository
  /** `null` until it was read. */
  snapshot: PluginScmSnapshot | null
  /** Why the last look at it failed. `snapshot` is from before then. */
  error: string | null
}

export interface PluginRepositoriesState {
  rows: readonly PluginRepositoryRow[]
  /** Providers that could not say which repositories they have. */
  failures: readonly { provider: ScmProvider; error: string }[]
}

const NOTHING: PluginRepositoriesState = { rows: [], failures: [] }

/** What is known of one provider, and the reads that are under way for it. */
class Watched {
  rows: PluginRepositoryRow[] = []
  error: string | null = null
  private readonly ended = new AbortController()
  private readonly stops: (() => void)[] = []
  /** The newest read of each repository, and of the list under `null`. */
  private readonly reads = new Map<string | null, AbortController>()
  private readonly due = new Set<string | null>()
  private settle: ReturnType<typeof setTimeout> | undefined

  constructor(
    readonly provider: ScmProvider,
    private readonly changed: () => void
  ) {
    let announces = false
    try {
      if (provider.onDidChange) {
        this.stops.push(provider.onDidChange(({ repositoryId }) => this.soon(repositoryId ?? null)))
        announces = true
      }
    } catch {
      // It cannot say when something changed, so it is looked at instead.
    }
    const every = provider.pollMs ?? (announces ? null : SCM_PROVIDER_POLL_MS)
    if (every !== null) {
      const id = setInterval(() => {
        if (document.visibilityState === "visible" && this.reads.size === 0) void this.readAll()
      }, every)
      this.stops.push(() => clearInterval(id))
    }
    void this.readAll()
  }

  stop(): void {
    clearTimeout(this.settle)
    this.ended.abort()
    for (const stop of this.stops) {
      try {
        stop()
      } catch {
        // The plugin is going: its own cleanup failing changes nothing here.
      }
    }
  }

  private soon(repositoryId: string | null): void {
    if (this.ended.signal.aborted) return
    const known = this.rows.some((row) => row.repository.id === repositoryId)
    this.due.add(known ? repositoryId : null)
    this.settle ??= setTimeout(() => {
      this.settle = undefined
      const due = [...this.due]
      this.due.clear()
      if (due.includes(null)) void this.readAll()
      else for (const id of due) void this.readOne(id as string)
    }, SCM_CHANGE_SETTLE_MS)
  }

  /** Run a read that replaces an older one of the same thing. */
  private async newest<T>(
    key: string | null,
    run: (signal: AbortSignal) => Promise<T>,
    settled: (result: { value: T } | { error: string }) => void
  ): Promise<void> {
    this.reads.get(key)?.abort()
    const read = new AbortController()
    this.reads.set(key, read)
    let result: { value: T } | { error: string }
    try {
      result = { value: await run(AbortSignal.any([read.signal, this.ended.signal])) }
    } catch (error) {
      result = { error: gitErrorDetail(error) }
    }
    if (this.reads.get(key) !== read) return
    this.reads.delete(key)
    if (this.ended.signal.aborted) return
    settled(result)
    this.changed()
  }

  async readAll(): Promise<void> {
    await this.newest(
      null,
      (signal) => this.provider.listRepositories(signal),
      (result) => {
        if ("error" in result) {
          this.error = result.error
          return
        }
        this.error = null
        this.rows = result.value.map((repository) => {
          const known = this.rows.find((row) => row.repository.id === repository.id)
          return {
            key: `${this.provider.id}\u0000${repository.id}`,
            provider: this.provider,
            repository,
            snapshot: known?.snapshot ?? null,
            error: known?.error ?? null,
          }
        })
      }
    )
    if (this.error === null)
      await Promise.all(this.rows.map((row) => this.readOne(row.repository.id)))
  }

  async readOne(repositoryId: string): Promise<void> {
    await this.newest(
      repositoryId,
      (signal) => this.provider.readRepository(repositoryId, signal),
      (result) => {
        this.rows = this.rows.map((row) =>
          row.repository.id !== repositoryId
            ? row
            : "error" in result
              ? { ...row, error: result.error }
              : { ...row, snapshot: result.value, error: null }
        )
      }
    )
  }
}

export interface PluginRepositoryWatch {
  /** The same object until something changed. */
  getState(): PluginRepositoriesState
  /** Watches the providers for as long as anybody listens. */
  subscribe(listener: () => void): () => void
  /** Look at one repository again, or at everything. */
  refresh(key?: string): Promise<void>
}

export function createPluginRepositoryWatch(): PluginRepositoryWatch {
  const watched = new Map<ScmProvider, Watched>()
  const listeners = new Set<() => void>()
  let state = NOTHING
  let stopRegistry: (() => void) | null = null

  const publish = () => {
    const all = listScmProviders().flatMap((provider) => watched.get(provider) ?? [])
    const rows = all.flatMap((entry) => entry.rows)
    const failures = all.flatMap(({ provider, error }) =>
      error === null ? [] : [{ provider, error }]
    )
    state = rows.length === 0 && failures.length === 0 ? NOTHING : { rows, failures }
    for (const listener of [...listeners]) listener()
  }
  const sync = () => {
    const now = new Set(listScmProviders())
    for (const [provider, entry] of watched) {
      if (now.has(provider)) continue
      entry.stop()
      watched.delete(provider)
    }
    for (const provider of now) {
      if (!watched.has(provider)) watched.set(provider, new Watched(provider, publish))
    }
    publish()
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      if (!stopRegistry) {
        stopRegistry = subscribeScmProviders(sync)
        sync()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        stopRegistry?.()
        stopRegistry = null
        for (const entry of watched.values()) entry.stop()
        watched.clear()
        state = NOTHING
      }
    },
    async refresh(key) {
      if (key === undefined) {
        await Promise.all([...watched.values()].map((entry) => entry.readAll()))
        return
      }
      const row = state.rows.find((candidate) => candidate.key === key)
      if (row) await watched.get(row.provider)?.readOne(row.repository.id)
    },
  }
}
